use std::collections::BTreeMap;
use std::io;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::time::{Duration, Instant};

use ko_sys::event::Wake;
use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome, Version, Watch},
};
use uuid::Uuid;

use super::frame::Output;
use super::job::{self, Next};
use super::{Failure, Reply, ToolOp, TxOp, TxResult, invalid};
use crate::storage::{
    Database,
    cancel::Cancel,
    catalog::ServiceMetadata,
    checkpoint::{Checkpoint, Gauge, Limits, Step},
    memory, sql, sql_error,
    transactions::{Key, Slots},
    watch::{Peer, Registry},
    worker,
};

const WAIT_TIME: Duration = Duration::from_secs(20);
/// No new work makes output while the link holds more than this.
pub(super) const UNSENT: usize = 64 * 1024 * 1024;

#[derive(Debug)]
pub(in crate::storage::worker) enum Work {
    Job {
        sequence: NonZeroU64,
        peer: NonZeroU64,
        actor: Service,
        op: Operation,
    },
    Tool {
        sequence: NonZeroU64,
        actor: Service,
        peer: NonZeroU64,
        op: ToolOp,
    },
    Tx {
        sequence: NonZeroU64,
        key: NonZeroU64,
        op: TxOp,
    },
    /// An `Enroll` or `Auth` record of the control socket.
    Catalog(worker::Request),
    /// Ends the write transaction of `key`, which was silent while a job waited for the lock.
    Expire { key: NonZeroU64 },
}

/// From the link thread.
#[derive(Debug)]
pub(in crate::storage::worker) enum ToStorage {
    /// The one job of the schedule. `FromStorage::Done` ends it.
    Queued(Work, Cancel),
    /// An `Unwatch` or a rollback that does not wait for the schedule.
    Direct(Work),
    /// Cancels a parked `Next`.
    Cancel(NonZeroU64),
    Retire(NonZeroU64),
    /// The unsent output is below the limit again.
    Resume,
    /// A read ended while a checkpoint waits.
    ReadEnded,
}

/// To the link thread.
#[derive(Debug)]
pub(in crate::storage::worker) enum FromStorage {
    Data(Output),
    Parked(NonZeroU64, Output),
    /// The end of a parked `Next`.
    Answered(NonZeroU64, Output),
    Catalog(worker::Reply),
    Done {
        /// Whether the transaction of the job is still open.
        open: bool,
    },
    /// Only wakes the link thread, which reads the gauge.
    Large,
    /// Start no new read for a time, so that a checkpoint can restart the WAL.
    Hold,
    Release,
}

#[derive(Debug)]
struct Waiter {
    peer: NonZeroU64,
    actor: Service,
    watch: Watch,
    after: Option<Version>,
    cutoff: Instant,
}

/// A statement that makes the storage thread panic.
#[cfg(test)]
pub(super) const PANIC: &str = r#"INSERT INTO "example.item" VALUES ('koapp test panic')"#;
/// A statement that makes a read thread panic.
#[cfg(test)]
pub(super) const READ_PANIC: &str = "SELECT 'koapp test panic'";

/// The part of the storage process that runs SQL.
pub(in crate::storage::worker) struct Child<'pool> {
    slots: Slots<'pool>,
    registry: Registry,
    parked: BTreeMap<NonZeroU64, Waiter>,
    refreshed: Option<NonZeroU64>,
    link: Sender<FromStorage>,
    wake: Arc<Wake>,
    unsent: Arc<AtomicUsize>,
    /// The link thread sets it when it ends.
    stop: Cancel,
    checkpoint: Checkpoint,
    gauge: Arc<Gauge>,
}

impl<'pool> Child<'pool> {
    pub(in crate::storage::worker) fn new(
        database: Uuid,
        slots: Slots<'pool>,
        link: Sender<FromStorage>,
        (wake, unsent): (Arc<Wake>, Arc<AtomicUsize>),
        stop: Cancel,
        gauge: Arc<Gauge>,
        limits: Limits,
    ) -> Self {
        let memory = ko_sys::host::memory_limit().ok();
        let allowance = sql::Allowance::new(memory::watch_bytes(memory));
        Self {
            slots,
            registry: Registry::with_allowance(database, allowance),
            parked: BTreeMap::new(),
            refreshed: None,
            link,
            wake,
            unsent,
            stop,
            checkpoint: Checkpoint::new(limits),
            gauge,
        }
    }

    pub(in crate::storage::worker) fn close(mut self) -> io::Result<()> {
        self.slots.abort_all()
    }

    /// Runs until the link thread ends.
    pub(in crate::storage::worker) fn serve(
        &mut self,
        database: &mut Database,
        inbox: &Receiver<ToStorage>,
    ) -> io::Result<()> {
        database.store.cancel = self.stop.clone();
        loop {
            let message = match inbox.try_recv() {
                Ok(message) => Some(message),
                Err(TryRecvError::Empty) => None,
                Err(TryRecvError::Disconnected) => return Ok(()),
            };
            let busy = message.is_some();
            if let Some(message) = message {
                self.handle(database, message)?;
            }
            self.checkpoint(database)?;
            if self.refresh_one(database)? || busy {
                continue;
            }
            let deadline = self
                .parked
                .values()
                .map(|waiter| waiter.cutoff)
                .min()
                .filter(|_| self.has_room());
            let message = match deadline {
                Some(end) => inbox.recv_timeout(end.saturating_duration_since(Instant::now())),
                None => inbox.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match message {
                Ok(message) => self.handle(database, message)?,
                Err(RecvTimeoutError::Timeout) => (),
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
        }
    }

    fn checkpoint(&mut self, database: &Database) -> io::Result<()> {
        let transaction = self.slots.active();
        let large = self.gauge.large.load(Ordering::SeqCst);
        let step = self
            .checkpoint
            .run(&database.store.connection, transaction, &self.gauge)
            .map_err(sql_error)?;
        self.gauge
            .wanted
            .store(self.checkpoint.waits(), Ordering::SeqCst);
        if !large && self.gauge.large.load(Ordering::SeqCst) {
            self.post(FromStorage::Large)?;
        }
        match step {
            Step::Hold => self.post(FromStorage::Hold),
            Step::Restarted => self.post(FromStorage::Release),
            Step::Kept if self.gauge.running.load(Ordering::SeqCst) == 0 => {
                self.post(FromStorage::Release)
            }
            Step::Kept | Step::Nothing => Ok(()),
        }
    }

    fn handle(&mut self, database: &mut Database, message: ToStorage) -> io::Result<()> {
        match message {
            ToStorage::Queued(work, cancel) => {
                // The SQL of a `Watch` or `Next` does not get the job's flag: an interrupted
                // refresh invalidates the watches of all apps.
                database.store.cancel = if matches!(work, Work::Tool { .. } | Work::Tx { .. })
                    || matches!(&work, Work::Job { op, .. }
                        if !matches!(op, Operation::Watch { .. } | Operation::Next { .. }))
                {
                    cancel.clone()
                } else {
                    self.stop.clone()
                };
                let key = match &work {
                    Work::Tx { key, .. } | Work::Expire { key } => Some(Key::new(*key)),
                    _ => None,
                };
                let result = self.run(database, work, &cancel);
                database.store.cancel = self.stop.clone();
                result?;
                let open = key.is_some_and(|key| self.slots.holds(key));
                self.post(FromStorage::Done { open })
            }
            ToStorage::ReadEnded => {
                self.checkpoint.retry();
                Ok(())
            }
            ToStorage::Direct(work) => self.run(database, work, &Cancel::new()),
            ToStorage::Cancel(sequence) => {
                if self.parked.remove(&sequence).is_some() {
                    self.answer(sequence, error(sequence, Failure::Cancelled))?;
                }
                Ok(())
            }
            ToStorage::Retire(peer) => {
                self.registry.retire_peer(Peer::new(peer));
                self.cancel_waiters(peer, None)
            }
            ToStorage::Resume => Ok(()),
        }
    }

    fn run(&mut self, database: &mut Database, work: Work, cancel: &Cancel) -> io::Result<()> {
        #[cfg(test)]
        if let Work::Job {
            op: Operation::Execute { statement },
            ..
        } = &work
        {
            assert_ne!(statement.sql, PANIC, "the test panics the storage thread");
            super::probe::started(&format!("write {}", statement.sql));
        }
        match work {
            Work::Catalog(request) => {
                let reply = catalog(database, request)?;
                self.post(FromStorage::Catalog(reply))
            }
            Work::Tool {
                sequence,
                actor,
                op,
                ..
            } => {
                let output = job::tool(database, &mut self.registry, sequence, &actor, op)?;
                self.queue(output)
            }
            Work::Tx { sequence, key, op } => {
                self.transaction(database, sequence, Key::new(key), op)
            }
            Work::Expire { key } => self.slots.expire(database, Key::new(key)),
            Work::Job {
                sequence,
                peer,
                actor,
                op,
            } => self.data(database, (sequence, peer), actor, op, cancel),
        }
    }

    fn data(
        &mut self,
        database: &mut Database,
        (sequence, peer): (NonZeroU64, NonZeroU64),
        actor: Service,
        op: Operation,
        cancel: &Cancel,
    ) -> io::Result<()> {
        if matches!(op, Operation::Watch { .. } | Operation::Next { .. }) && cancel.is_cancelled() {
            return self.queue(error(sequence, Failure::Cancelled)?);
        }
        match op {
            Operation::Unwatch { watch } => {
                self.registry.unwatch(Peer::new(peer), watch);
                self.cancel_waiters(peer, Some(watch))?;
                self.send(&Reply::Result {
                    sequence,
                    outcome: Outcome::Unwatched { watch },
                })
            }
            Operation::Next { watch, after } => {
                if self
                    .parked
                    .values()
                    .any(|entry| entry.peer == peer && entry.watch == watch)
                {
                    return self.queue(error(sequence, Failure::Busy)?);
                }
                match job::next(
                    database,
                    &mut self.registry,
                    Peer::new(peer),
                    &actor,
                    sequence,
                    (watch, after),
                )? {
                    Next::Current(_) => {
                        self.parked.insert(
                            sequence,
                            Waiter {
                                peer,
                                actor,
                                watch,
                                after,
                                cutoff: super::super::until(WAIT_TIME)?,
                            },
                        );
                        let output = Output::record(&Reply::Parked { sequence })?;
                        self.count(&output);
                        self.post(FromStorage::Parked(sequence, output))
                    }
                    Next::Ready(output) => self.queue(output),
                    Next::Error(kind) => self.queue(error(sequence, kind)?),
                }
            }
            op => {
                let output = job::execute(
                    database,
                    &mut self.registry,
                    sequence,
                    Peer::new(peer),
                    &actor,
                    op,
                    cancel,
                )?;
                self.queue(output)
            }
        }
    }

    fn cancel_waiters(&mut self, peer: NonZeroU64, watch: Option<Watch>) -> io::Result<()> {
        let gone: Vec<_> = self
            .parked
            .extract_if(.., |_, entry| {
                entry.peer == peer && watch.is_none_or(|watch| entry.watch == watch)
            })
            .map(|(sequence, _)| sequence)
            .collect();
        for sequence in gone {
            self.answer(sequence, error(sequence, Failure::Cancelled))?;
        }
        Ok(())
    }

    fn transaction(
        &mut self,
        database: &mut Database,
        sequence: NonZeroU64,
        key: Key,
        op: TxOp,
    ) -> io::Result<()> {
        let execute = matches!(&op, TxOp::Execute { .. });
        let result = match op {
            // A read transaction runs on the read threads.
            TxOp::Begin { read_only: true } => return Err(invalid()),
            TxOp::Begin { read_only: false } => {
                self.slots.begin(database, key)?.map(|()| TxResult::Begun)
            }
            TxOp::Execute { actor, statement } => self
                .slots
                .execute(database, &self.registry, key, &actor, statement)?
                .map(|result| TxResult::Executed { result }),
            TxOp::Commit => match self.slots.end(database, &mut self.registry, key, true)? {
                Err(Failure::UnknownOutcome) => {
                    return Err(io::Error::other("transaction commit outcome is unknown"));
                }
                outcome => outcome.map(|_| TxResult::Committed),
            },
            TxOp::Rollback => self
                .slots
                .end(database, &mut self.registry, key, false)?
                .map(|_| TxResult::RolledBack),
        };
        match result {
            Ok(outcome) => match Output::record(&Reply::TxResult { sequence, outcome }) {
                Ok(output) => self.queue(output),
                Err(_) if execute => {
                    self.slots
                        .end(database, &mut self.registry, key, false)?
                        .map_err(|_| invalid())?;
                    self.queue(error(sequence, Failure::Refused)?)
                }
                Err(error) => Err(error),
            },
            Err(kind) => {
                let message = self.slots.take_message();
                self.queue(job::refusal(sequence, (kind, message))?)
            }
        }
    }

    fn needs_refresh(&self, waiter: &Waiter) -> bool {
        self.registry
            .needs_refresh(Peer::new(waiter.peer), waiter.watch, waiter.after)
            .unwrap_or(true)
    }

    fn has_room(&self) -> bool {
        self.unsent.load(Ordering::SeqCst) <= UNSENT
    }

    /// Looks at one parked `Next` that can have a result, in turn.
    fn refresh_one(&mut self, database: &mut Database) -> io::Result<bool> {
        if !self.has_room() {
            return Ok(false);
        }
        let now = Instant::now();
        let ready =
            |(_, entry): &(&NonZeroU64, &Waiter)| entry.cutoff <= now || self.needs_refresh(entry);
        let after = self.refreshed;
        let Some(sequence) = self
            .parked
            .iter()
            .filter(|(sequence, _)| Some(**sequence) > after)
            .find(ready)
            .or_else(|| self.parked.iter().find(ready))
            .map(|(sequence, _)| *sequence)
        else {
            return Ok(false);
        };
        self.refreshed = Some(sequence);
        let entry = self.parked.get(&sequence).ok_or_else(invalid)?;
        let output = match job::next(
            database,
            &mut self.registry,
            Peer::new(entry.peer),
            &entry.actor,
            sequence,
            (entry.watch, entry.after),
        )? {
            Next::Current(version) if entry.cutoff <= now => Output::record(&Reply::Result {
                sequence,
                outcome: Outcome::Idle {
                    watch: entry.watch,
                    version,
                },
            })?,
            Next::Current(_) => return Ok(true),
            Next::Ready(output) => output,
            Next::Error(kind) => error(sequence, kind)?,
        };
        self.parked.remove(&sequence);
        self.answer(sequence, Ok(output))?;
        Ok(true)
    }

    fn count(&self, output: &Output) {
        self.unsent.fetch_add(output.len(), Ordering::SeqCst);
    }

    fn answer(&self, sequence: NonZeroU64, output: io::Result<Output>) -> io::Result<()> {
        let output = output?;
        self.count(&output);
        self.post(FromStorage::Answered(sequence, output))
    }

    fn send(&self, reply: &Reply) -> io::Result<()> {
        self.queue(Output::record(reply)?)
    }

    fn queue(&self, output: Output) -> io::Result<()> {
        self.count(&output);
        self.post(FromStorage::Data(output))
    }

    fn post(&self, message: FromStorage) -> io::Result<()> {
        // A link thread that ended closes the inbox: `serve` then returns.
        if self.link.send(message).is_ok() {
            self.wake.wake();
        }
        Ok(())
    }
}

pub(super) fn error(sequence: NonZeroU64, kind: Failure) -> io::Result<Output> {
    job::refusal(sequence, (kind, None))
}

fn catalog(database: &mut Database, request: worker::Request) -> io::Result<worker::Reply> {
    let (sequence, result) = match request {
        worker::Request::Enroll {
            sequence,
            name,
            secret,
            title,
            description,
        } => (
            sequence,
            database.enroll(&name, &secret, title.as_ref(), description.as_ref()),
        ),
        worker::Request::Auth {
            sequence,
            credential,
            title,
            description,
        } => (
            sequence,
            database.authenticate(&credential, title.as_ref(), description.as_ref()),
        ),
        worker::Request::Open { .. } | worker::Request::Close {} => return Err(invalid()),
    };
    let result = result
        .map_err(|error| io::Error::new(error.kind(), "dashboard storage operation failed"))?;
    Ok(match result {
        Ok(ServiceMetadata {
            service,
            title,
            description,
        }) => worker::Reply::Accepted {
            sequence,
            service,
            title,
            description,
        },
        Err(kind) => worker::Reply::Rejected { sequence, kind },
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::panic, clippy::arithmetic_side_effects)]

    use std::sync::mpsc;

    use super::*;
    use crate::storage::{tests::Project, transactions::Pool};

    fn database(project: &Project) -> (Database, Service) {
        let mut database = project.open();
        let actor = database
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        (database, actor)
    }

    fn operation(json: &str) -> Operation {
        ko_wire::protocol::decode(json.as_bytes()).unwrap()
    }

    #[test]
    fn a_cancelled_watch_is_removed_and_leaves_other_watches_alone() {
        let project = Project::new();
        let (mut db, actor) = database(&project);
        let mut registry = Registry::new(db.id());
        let peer = |n: u64| Peer::new(NonZeroU64::new(n).unwrap());
        let mut run = |registry: &mut Registry, n: u64, op, cancel: &Cancel| {
            job::execute(
                &mut db,
                registry,
                NonZeroU64::MIN,
                peer(n),
                &actor,
                op,
                cancel,
            )
            .unwrap()
        };
        let live = Cancel::new();
        let define = operation(
            r#"{"type":"define","definition":{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}}"#,
        );
        run(&mut registry, 1, define, &live);
        let watch =
            r#"{"type":"watch","statement":{"sql":"SELECT id FROM \"sales.item\"","params":[]}}"#;
        let mut output = run(&mut registry, 1, operation(watch), &live);
        let (sender, receiver) = std::os::unix::net::UnixStream::pair().unwrap();
        assert!(output.write(&sender).unwrap());
        let mut line = String::new();
        std::io::BufRead::read_line(&mut std::io::BufReader::new(receiver), &mut line).unwrap();
        let Ok(Reply::Result {
            outcome:
                Outcome::Reset {
                    watch: token,
                    version,
                    ..
                },
            ..
        }) = ko_wire::protocol::decode(line.as_bytes())
        else {
            panic!("expected a watch")
        };
        let before = registry.stats();
        let cancelled = Cancel::new();
        cancelled.cancel();
        let output = run(&mut registry, 2, operation(watch), &cancelled);
        let expected = error(NonZeroU64::MIN, Failure::Cancelled).unwrap();
        assert_eq!(output.len(), expected.len());
        let after = registry.stats();
        // One reset is the first result of the watch that is then removed.
        assert_eq!(
            (after.resets, after.reseeds, after.retained_bytes),
            (before.resets + 1, before.reseeds, before.retained_bytes)
        );
        assert!(
            !registry
                .needs_refresh(peer(1), token, Some(version))
                .unwrap()
        );
        db.close().unwrap();
    }

    #[test]
    fn a_connection_at_the_watch_guard_gets_its_text_until_it_closes_a_watch() {
        let project = Project::new();
        let (mut db, actor) = database(&project);
        let mut registry = Registry::new(db.id());
        registry.watch_guard(2);
        let mut run = |registry: &mut Registry, n: u64, op| {
            let mut output = job::execute(
                &mut db,
                registry,
                NonZeroU64::MIN,
                Peer::new(NonZeroU64::new(n).unwrap()),
                &actor,
                op,
                &Cancel::new(),
            )
            .unwrap();
            let (sender, receiver) = std::os::unix::net::UnixStream::pair().unwrap();
            assert!(output.write(&sender).unwrap());
            let mut line = String::new();
            std::io::BufRead::read_line(&mut std::io::BufReader::new(receiver), &mut line).unwrap();
            ko_wire::protocol::decode::<Reply>(line.as_bytes()).unwrap()
        };
        let watch = || operation(r#"{"type":"watch","statement":{"sql":"SELECT 1","params":[]}}"#);
        let opened = |reply| match reply {
            Reply::Result {
                outcome: Outcome::Reset { watch, .. },
                ..
            } => watch,
            other => panic!("expected a watch: {other:?}"),
        };
        let first = opened(run(&mut registry, 1, watch()));
        opened(run(&mut registry, 1, watch()));
        let Reply::Error { kind, message, .. } = run(&mut registry, 1, watch()) else {
            panic!("expected a refusal")
        };
        assert_eq!(
            (
                kind,
                message
                    .as_ref()
                    .map(|text| AsRef::<String>::as_ref(text).as_str())
            ),
            (
                Failure::Busy,
                Some("this connection has 2 open watches, which is the limit; close some")
            )
        );
        opened(run(&mut registry, 2, watch()));
        registry.unwatch(Peer::new(NonZeroU64::MIN), first);
        opened(run(&mut registry, 1, watch()));
        db.close().unwrap();
    }

    #[test]
    fn a_fatal_error_stays_fatal_when_the_job_is_cancelled() {
        let project = Project::new();
        let (mut db, actor) = database(&project);
        let other = rusqlite::Connection::open(project.state().join("db")).unwrap();
        other.execute_batch("DELETE FROM koapp_database").unwrap();
        drop(other);
        let cancel = Cancel::new();
        cancel.cancel();
        db.store.cancel = cancel.clone();
        let mut registry = Registry::new(db.id());
        let op = operation(r#"{"type":"execute","statement":{"sql":"SELECT 1","params":[]}}"#);
        let result = job::execute(
            &mut db,
            &mut registry,
            NonZeroU64::MIN,
            Peer::new(NonZeroU64::MIN),
            &actor,
            op,
            &cancel,
        );
        assert_eq!(result.err().unwrap().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn an_expired_key_learns_it_once() {
        let project = Project::new();
        let mut database = project.open();
        let mut pool = Pool::open(&mut database).unwrap();
        let (sender, receiver) = mpsc::channel();
        let mut child = Child::new(
            database.id(),
            pool.slots(),
            sender,
            (Arc::new(Wake::new().unwrap()), Arc::default()),
            Cancel::new(),
            Arc::default(),
            Limits::default(),
        );
        let number = NonZeroU64::MIN;
        let begin = Work::Tx {
            sequence: number,
            key: number,
            op: TxOp::Begin { read_only: false },
        };
        for work in [begin, Work::Expire { key: number }] {
            child
                .handle(&mut database, ToStorage::Queued(work, Cancel::new()))
                .unwrap();
        }
        assert!(matches!(receiver.try_recv(), Ok(FromStorage::Data(_))));
        assert!(matches!(
            receiver.try_recv(),
            Ok(FromStorage::Done { open: true })
        ));
        assert!(matches!(
            receiver.try_recv(),
            Ok(FromStorage::Done { open: false })
        ));
        let commit = |child: &mut Child<'_>, database: &mut Database| {
            child
                .slots
                .end(database, &mut child.registry, Key::new(number), true)
                .unwrap()
        };
        assert_eq!(commit(&mut child, &mut database), Err(Failure::Expired));
        assert_eq!(commit(&mut child, &mut database), Err(Failure::Refused));
        child.close().unwrap();
        pool.close().unwrap();
        database.close().unwrap();
    }
}
