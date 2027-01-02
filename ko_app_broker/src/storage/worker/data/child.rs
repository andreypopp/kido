use std::io;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, SyncSender, TryRecvError};
use std::time::Instant;

use ko_sys::event::Wake;
use ko_wire::protocol::tools::{
    Message, Service,
    data::{Operation, Outcome},
};
use uuid::Uuid;

use super::frame::Output;
use super::job;
use super::relay::HELD;
use super::watches::{Report, Watches};
use super::{Failure, Refused, Reply, ToolOp, TxOp, TxResult, invalid};
use crate::storage::{
    Database,
    cancel::Cancel,
    catalog::ServiceMetadata,
    checkpoint::{Checkpoint, Gauge, Limits, Step},
    memory, sql, sql_error,
    transactions::{Key, Slots},
    watch::{Peer, Read, Registry, Run},
    worker,
};

/// No new work makes output while the link holds more than this.
pub(super) const UNSENT: usize = 64 * 1024 * 1024;

#[derive(Debug)]
pub(in crate::storage::worker) enum Work {
    Job {
        sequence: NonZeroU64,
        peer: NonZeroU64,
        actor: Service,
        op: Operation,
        /// The rows of the table functions that the job has called.
        rows: Vec<Arc<sql::Rows>>,
    },
    Tool {
        sequence: NonZeroU64,
        actor: Option<Service>,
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
    /// Gives a held write the answer of its service.
    Settle {
        sequence: NonZeroU64,
        key: NonZeroU64,
        refused: Option<Refused>,
    },
    /// Ends the write transaction of `key`, which was silent while a job waited for the lock.
    Expire { key: NonZeroU64 },
    /// A read of the watch of `actor`.
    Run { actor: Service, read: Read },
}

/// From the link thread.
#[derive(Debug)]
pub(in crate::storage::worker) enum ToStorage {
    /// The one job of the schedule. `FromStorage::Done` ends it.
    Queued(Work, Cancel),
    /// An `Unwatch` or a rollback that does not wait for the schedule.
    Direct(Work),
    /// Cancels a parked `Watch` or `Next`.
    Cancel(NonZeroU64),
    Retire(NonZeroU64),
    /// The unsent output is below the limit again.
    Resume,
    /// A read ended while a checkpoint waits.
    ReadEnded,
    /// A reader is ready to start the snapshot of `run`.
    Snapshot {
        run: Run,
        go: SyncSender<()>,
        acknowledged: Receiver<()>,
        /// A portion of the run takes one credit, and gets it back when it is used.
        credit: Sender<()>,
    },
    Report(Run, Report),
    /// The rows of a call of a view, or why there are none.
    Called(NonZeroU64, Result<sql::Rows, job::Refusal>),
}

/// A job which waits for the rows of its call.
#[derive(Debug)]
pub(in crate::storage::worker) struct Missing {
    pub(super) work: Work,
    pub(super) call: sql::Call,
}

/// The state of the transaction of a job after it.
#[derive(Debug)]
pub(in crate::storage::worker) enum Ended {
    Closed,
    Open,
    /// The job calls a table function, and nothing of it is saved.
    Call(Box<Missing>),
    /// The job asks the service of a source table.
    Held {
        sequence: NonZeroU64,
        key: NonZeroU64,
        /// `Reply::Write`. The link thread knows the held write before it sends it.
        write: Output,
    },
}

/// A write which waits for the service of a source table.
struct Held {
    sequence: NonZeroU64,
    key: NonZeroU64,
    /// The reply of the job which made the SQL.
    output: Output,
    /// The `Reply::Write` of the job which runs, for its end.
    write: Option<Output>,
}

/// To the link thread.
#[derive(Debug)]
pub(in crate::storage::worker) enum FromStorage {
    Data(Output),
    Parked(NonZeroU64, Output),
    /// The end of a parked `Watch` or `Next`.
    Answered(NonZeroU64, Output),
    Catalog(worker::Reply),
    Done(Ended),
    /// A view asks for the rows of a call, with a number and the caller.
    Call(NonZeroU64, Service, Box<sql::Call>),
    /// The view of the call is gone.
    StopCall(NonZeroU64),
    /// Only wakes the link thread, which reads the gauge.
    Large,
    /// Start no new read for a time, so that a checkpoint can restart the WAL.
    Hold,
    Release,
    /// Post this `Work::Run` to the schedule.
    Run(Box<Work>),
    StopRun(Run),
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
    held: Option<Held>,
    /// The job which ran and misses rows.
    missing: Option<Box<Missing>>,
    pub(super) registry: Registry,
    pub(super) watches: Watches,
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
            held: None,
            missing: None,
            registry: Registry::with_allowance(database, allowance),
            watches: Watches::default(),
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
            // After each call which can end runs, before the next report of a reader.
            self.ended(database)?;
            self.checkpoint(database)?;
            let refreshed = self.refresh_one(database)?;
            self.ended(database)?;
            let sliced = self.slice(database)?;
            self.ended(database)?;
            if refreshed || sliced || busy {
                continue;
            }
            let deadline = self.watches.cutoff().filter(|_| self.has_room());
            let message = match deadline {
                Some(end) => inbox.recv_timeout(end.saturating_duration_since(Instant::now())),
                None => inbox.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match message {
                Ok(message) => {
                    self.handle(database, message)?;
                    self.ended(database)?;
                }
                Err(RecvTimeoutError::Timeout) => (),
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
        }
    }

    fn checkpoint(&mut self, database: &mut Database) -> io::Result<()> {
        let transaction = self.slots.active();
        let large = self.gauge.large.load(Ordering::SeqCst);
        let step = self
            .checkpoint
            .run(&database.store.connection, transaction, &self.gauge)
            .map_err(sql_error)?;
        self.gauge
            .wanted
            .store(self.checkpoint.waits(), Ordering::SeqCst);
        if self.checkpoint.past_stop() {
            self.stop_scans(database)?;
        }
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
                database.store.cancel = if matches!(
                    work,
                    Work::Tool { .. } | Work::Tx { .. } | Work::Settle { .. }
                ) || matches!(&work, Work::Job { op, .. }
                        if !matches!(op, Operation::Watch { .. } | Operation::Next { .. }))
                {
                    cancel.clone()
                } else {
                    self.stop.clone()
                };
                let key = match &work {
                    Work::Tx { key, .. } | Work::Settle { key, .. } | Work::Expire { key } => {
                        Some(Key::new(*key))
                    }
                    _ => None,
                };
                let result = self.run(database, work, &cancel);
                database.store.cancel = self.stop.clone();
                result?;
                let open = key.is_some_and(|key| self.slots.holds(key));
                let asked = self.held.as_mut().and_then(|held| {
                    let write = held.write.take()?;
                    Some(Ended::Held {
                        sequence: held.sequence,
                        key: held.key,
                        write,
                    })
                });
                let called = self.missing.take().map(Ended::Call);
                let ended = match asked.or(called) {
                    Some(ended) => ended,
                    None if open => Ended::Open,
                    None => Ended::Closed,
                };
                self.post(FromStorage::Done(ended))
            }
            ToStorage::ReadEnded => {
                self.checkpoint.retry();
                Ok(())
            }
            ToStorage::Direct(work) => self.run(database, work, &Cancel::new()),
            ToStorage::Cancel(sequence) => self.cancel_waiter(sequence),
            ToStorage::Snapshot {
                run,
                go,
                acknowledged,
                credit,
            } => {
                self.snapshot(run, &go, &acknowledged, credit);
                Ok(())
            }
            ToStorage::Report(run, report) => self.report(database, run, report),
            ToStorage::Called(number, answer) => self.fetched(number, answer),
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
                let output = job::tool(database, &mut self.registry, sequence, actor.as_ref(), op)?;
                self.queue(output)
            }
            Work::Tx { sequence, key, op } => self.transaction(database, sequence, key, op),
            Work::Settle {
                sequence,
                key,
                refused,
            } => {
                let held = self.held.take().filter(|held| held.sequence == sequence);
                let held = held.ok_or_else(invalid)?;
                let registry = &mut self.registry;
                let change = self
                    .slots
                    .settle(database, registry, Key::new(key), refused)?;
                self.step(held, change)
            }
            Work::Expire { key } => match self.held.take_if(|held| held.key == key) {
                Some(held) => {
                    self.slots
                        .rollback(database, Key::new(key))?
                        .map_err(|_| invalid())?;
                    let text = "the write took more than 10 seconds while other work waited; \
                                nothing is saved in the table";
                    let text = Message::try_from(text.to_owned()).ok();
                    self.queue(job::refusal(held.sequence, (Failure::Expired, text))?)
                }
                None => self.slots.expire(database, Key::new(key)),
            },
            Work::Run { .. } => Err(invalid()),
            Work::Job {
                sequence,
                peer,
                actor,
                op,
                rows,
            } => self.data(database, (sequence, peer), actor, (op, rows), cancel),
        }
    }

    fn data(
        &mut self,
        database: &mut Database,
        (sequence, peer): (NonZeroU64, NonZeroU64),
        actor: Service,
        (op, rows): (Operation, Vec<Arc<sql::Rows>>),
        cancel: &Cancel,
    ) -> io::Result<()> {
        if matches!(op, Operation::Watch { .. } | Operation::Next { .. }) && cancel.is_cancelled() {
            return self.queue(error(sequence, Failure::Cancelled)?);
        }
        match op {
            Operation::Changed { functions } => {
                self.registry.changed(&actor, &functions);
                self.send(&Reply::Result {
                    sequence,
                    outcome: Outcome::Changed {},
                })
            }
            Operation::Unwatch { watch } => {
                self.registry.unwatch(Peer::new(peer), watch);
                self.cancel_waiters(peer, Some(watch))?;
                self.send(&Reply::Result {
                    sequence,
                    outcome: Outcome::Unwatched { watch },
                })
            }
            Operation::Next { watch, after } => {
                self.next_watch(database, (sequence, peer), actor, (watch, after))
            }
            Operation::Watch { statement } => {
                self.open_watch(database, (sequence, peer), actor, statement)
            }
            op => {
                if matches!(op, Operation::Migrate { .. }) {
                    self.slots.release_capture(database)?;
                }
                let loaded = database.store.connection.functions().load(rows.clone());
                let executed = job::execute(database, &mut self.registry, sequence, &actor, &op)?;
                let missing = loaded.take_missing();
                drop(loaded);
                let call = match executed {
                    // A run with a missing call failed: its reply is dropped.
                    job::Executed::Output(output) => match missing {
                        None => return self.queue(output),
                        missing => missing,
                    },
                    job::Executed::Held(statements) => {
                        let statements = statements.ok_or_else(invalid)?;
                        self.hold(database, sequence, &actor, &statements, &rows)?
                    }
                };
                self.missing = call.map(|call| {
                    let work = Work::Job {
                        sequence,
                        peer,
                        actor,
                        op,
                        rows,
                    };
                    Box::new(Missing { work, call })
                });
                Ok(())
            }
        }
    }

    /// Runs the statements of one job in a transaction of its own, which stays open.
    fn hold(
        &mut self,
        database: &mut Database,
        sequence: NonZeroU64,
        actor: &Service,
        statements: &job::Statements,
        rows: &[Arc<sql::Rows>],
    ) -> io::Result<Option<sql::Call>> {
        let raw = NonZeroU64::new(sequence.get() | HELD).ok_or_else(invalid)?;
        let key = Key::new(raw);
        if let Err(kind) = self.slots.begin(database, key)? {
            self.queue(job::refusal(sequence, (kind, None))?)?;
            return Ok(None);
        }
        let loaded = self.slots.functions().load(rows.to_vec());
        let write = statements.write().ok_or_else(invalid)?;
        let registry = &self.registry;
        let done = |results| job::encode(sequence, statements.outcome(results)?);
        match self
            .slots
            .run(database, registry, key, actor, write, done)?
        {
            Ok(output) => {
                let change = self.slots.commit(database, &mut self.registry, key)?;
                let held = Held {
                    sequence,
                    key: raw,
                    output,
                    write: None,
                };
                self.step(held, change)?;
                Ok(None)
            }
            Err(kind) => {
                let message = self.slots.take_message();
                if let Some(call) = loaded.take_missing() {
                    return Ok(Some(call));
                }
                self.queue(job::refusal(sequence, (kind, message))?)?;
                Ok(None)
            }
        }
    }

    /// Asks for the next change, or answers the job of a write which ended.
    fn step(&mut self, held: Held, result: Result<Option<sql::Change>, Failure>) -> io::Result<()> {
        match result {
            Ok(Some(sql::Change { owner, change })) => {
                let write = Output::record(&Reply::Write {
                    sequence: held.sequence,
                    owner,
                    change,
                })?;
                self.count(&write);
                self.held = Some(Held {
                    write: Some(write),
                    ..held
                });
                Ok(())
            }
            Ok(None) => self.queue(held.output),
            Err(Failure::UnknownOutcome) => {
                Err(io::Error::other("transaction commit outcome is unknown"))
            }
            Err(kind) => {
                let message = self.slots.take_message();
                self.queue(job::refusal(held.sequence, (kind, message))?)
            }
        }
    }

    fn transaction(
        &mut self,
        database: &mut Database,
        sequence: NonZeroU64,
        raw: NonZeroU64,
        op: TxOp,
    ) -> io::Result<()> {
        let key = Key::new(raw);
        let execute = matches!(&op, TxOp::Execute { .. });
        let result = match op {
            // A read transaction runs on the read threads.
            TxOp::Begin { read_only: true } => return Err(invalid()),
            TxOp::Begin { read_only: false } => {
                self.slots.begin(database, key)?.map(|()| TxResult::Begun)
            }
            TxOp::Execute { actor, command } => self
                .slots
                .command(database, &self.registry, key, &actor, command)?
                .map(|outcome| TxResult::Executed { outcome }),
            TxOp::Commit => {
                let outcome = TxResult::Committed;
                let output = Output::record(&Reply::TxResult { sequence, outcome })?;
                let change = self.slots.commit(database, &mut self.registry, key)?;
                let held = Held {
                    sequence,
                    key: raw,
                    output,
                    write: None,
                };
                return self.step(held, change);
            }
            TxOp::Rollback => self
                .slots
                .rollback(database, key)?
                .map(|()| TxResult::RolledBack),
        };
        match result {
            Ok(outcome) => match Output::record(&Reply::TxResult { sequence, outcome }) {
                Ok(output) => self.queue(output),
                Err(_) if execute => {
                    self.slots.rollback(database, key)?.map_err(|_| invalid())?;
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

    pub(super) fn has_room(&self) -> bool {
        self.unsent.load(Ordering::SeqCst) <= UNSENT
    }

    pub(super) fn count(&self, output: &Output) {
        self.unsent.fetch_add(output.len(), Ordering::SeqCst);
    }

    pub(super) fn answer(
        &self,
        sequence: NonZeroU64,
        output: io::Result<Output>,
    ) -> io::Result<()> {
        let output = output?;
        self.count(&output);
        self.post(FromStorage::Answered(sequence, output))
    }

    fn send(&self, reply: &Reply) -> io::Result<()> {
        self.queue(Output::record(reply)?)
    }

    pub(super) fn queue(&self, output: Output) -> io::Result<()> {
        self.count(&output);
        self.post(FromStorage::Data(output))
    }

    pub(super) fn post(&self, message: FromStorage) -> io::Result<()> {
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

    use ko_wire::protocol::tools::{
        Message,
        data::{FunctionRows, Watch},
    };

    use super::*;
    use crate::storage::{
        sql::{Column, QueryResult},
        tests::Project,
        transactions::Pool,
    };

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

    fn decoded(mut output: Output) -> Reply {
        let (sender, receiver) = std::os::unix::net::UnixStream::pair().unwrap();
        assert!(output.write(&sender).unwrap());
        let mut line = String::new();
        std::io::BufRead::read_line(&mut std::io::BufReader::new(receiver), &mut line).unwrap();
        ko_wire::protocol::decode(line.as_bytes()).unwrap()
    }

    /// A storage thread without readers, on which a test reports the end of each run.
    fn with_child(
        test: impl FnOnce(&mut Child<'_>, &mut Database, &Service, &Receiver<FromStorage>),
    ) {
        let project = Project::new();
        let (mut database, actor) = database(&project);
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
        test(&mut child, &mut database, &actor, &receiver);
        child.close().unwrap();
        pool.close().unwrap();
        database.close().unwrap();
    }

    fn job(actor: &Service, sequence: u64, peer: u64, op: Operation) -> ToStorage {
        let work = Work::Job {
            sequence: NonZeroU64::new(sequence).unwrap(),
            peer: NonZeroU64::new(peer).unwrap(),
            actor: actor.clone(),
            op,
            rows: Vec::new(),
        };
        ToStorage::Queued(work, Cancel::new())
    }

    /// The replies, and the run that the storage thread started.
    fn said(receiver: &Receiver<FromStorage>) -> (Vec<Reply>, Option<Run>) {
        let mut run = None;
        let replies = receiver
            .try_iter()
            .filter_map(|message| match message {
                FromStorage::Data(output) | FromStorage::Answered(_, output) => {
                    Some(decoded(output))
                }
                FromStorage::Run(work) => {
                    if let Work::Run { read, .. } = *work {
                        run = Some(read.run);
                    }
                    None
                }
                _ => None,
            })
            .collect();
        (replies, run)
    }

    fn answered() -> Report {
        Report::Answered(QueryResult {
            columns: vec![Column {
                name: "1".to_owned(),
                json: false,
            }],
            rows: Vec::new(),
            row_count: 0,
            sources: Default::default(),
        })
    }

    fn opened(reply: &Reply) -> Watch {
        match reply {
            Reply::Result {
                outcome: Outcome::Reset { watch, .. },
                ..
            } => *watch,
            other => panic!("expected a watch: {other:?}"),
        }
    }

    fn watch(sql: &str) -> Operation {
        operation(&format!(
            r#"{{"type":"watch","statement":{{"sql":"{sql}","params":[]}}}}"#
        ))
    }

    #[test]
    fn a_cancelled_watch_is_removed_and_leaves_other_watches_alone() {
        with_child(|child, database, actor, receiver| {
            child
                .handle(database, job(actor, 1, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            let first = opened(&said(receiver).0[0]);
            child
                .handle(database, job(actor, 2, 2, watch("SELECT 2")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child
                .handle(database, ToStorage::Cancel(NonZeroU64::new(2).unwrap()))
                .unwrap();
            assert!(matches!(
                said(receiver).0[..],
                [Reply::Error {
                    kind: Failure::Cancelled,
                    ..
                }]
            ));
            assert_eq!(child.registry.take_ended(), [run]);
            let peer = Peer::new(NonZeroU64::MIN);
            assert!(child.registry.unwatch(peer, first));
        });
    }

    #[test]
    fn a_cancel_of_one_waiter_leaves_the_run_to_the_other() {
        with_child(|child, database, actor, receiver| {
            for (sequence, peer) in [(1, 1), (2, 2)] {
                child
                    .handle(database, job(actor, sequence, peer, watch("SELECT 1")))
                    .unwrap();
            }
            let run = said(receiver).1.unwrap();
            child
                .handle(database, ToStorage::Cancel(NonZeroU64::MIN))
                .unwrap();
            child.ended(database).unwrap();
            said(receiver);
            child.registry.acknowledged(run);
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            opened(&said(receiver).0[0]);
        });
    }

    #[test]
    fn a_statement_error_reaches_each_waiter_of_its_run() {
        with_child(|child, database, actor, receiver| {
            for (sequence, peer) in [(1, 1), (2, 2)] {
                child
                    .handle(database, job(actor, sequence, peer, watch("SELECT 1")))
                    .unwrap();
            }
            let run = said(receiver).1.unwrap();
            let text = Message::try_from("no such thing".to_owned()).unwrap();
            let failed = Report::Failed(Failure::Invalid, Some(text.clone()));
            child
                .handle(database, ToStorage::Report(run, failed))
                .unwrap();
            let replies = said(receiver).0;
            assert_eq!(replies.len(), 2);
            for reply in replies {
                assert!(matches!(
                    reply,
                    Reply::Error {
                        kind: Failure::Invalid,
                        message: Some(said),
                        ..
                    } if said == text
                ));
            }
        });
    }

    #[test]
    fn an_error_after_the_answer_of_a_run_reaches_no_waiter() {
        with_child(|child, database, actor, receiver| {
            let define = operation(
                r#"{"type":"define","definition":{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}}"#,
            );
            child.handle(database, job(actor, 1, 1, define)).unwrap();
            said(receiver);
            let scanned = watch(r#"SELECT id FROM \"sales.item\""#);
            child.handle(database, job(actor, 2, 1, scanned)).unwrap();
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            let answer = Report::Answered(QueryResult {
                columns: vec![Column {
                    name: "id".to_owned(),
                    json: false,
                }],
                rows: Vec::new(),
                row_count: 0,
                sources: ["sales.item".into()].into(),
            });
            child
                .handle(database, ToStorage::Report(run, answer))
                .unwrap();
            let first = opened(&said(receiver).0[0]);
            let next = Operation::Next {
                watch: first,
                after: Some(NonZeroU64::MIN.into()),
            };
            child.handle(database, job(actor, 3, 1, next)).unwrap();
            said(receiver);
            assert!(child.watches.holds(run), "the seed goes on");
            // The registry gives no such waiter today.
            child.watches.join(NonZeroU64::new(3).unwrap(), run, false);
            let failed = Report::Failed(Failure::Invalid, None);
            child
                .handle(database, ToStorage::Report(run, failed))
                .unwrap();
            let replies = said(receiver).0;
            assert!(replies.is_empty(), "{replies:?}");
        });
    }

    #[test]
    fn a_run_without_a_reader_gives_each_waiter_busy_and_a_later_watch_works() {
        with_child(|child, database, actor, receiver| {
            for sequence in [1, 2] {
                child
                    .handle(database, job(actor, sequence, sequence, watch("SELECT 1")))
                    .unwrap();
            }
            let run = said(receiver).1.unwrap();
            // What the link reports for `NoThread`, or for an open error it can try again.
            let busy = Report::Failed(Failure::Busy, None);
            child
                .handle(database, ToStorage::Report(run, busy))
                .unwrap();
            let replies = said(receiver).0;
            assert!(
                matches!(
                    replies[..],
                    [
                        Reply::Error {
                            kind: Failure::Busy,
                            ..
                        },
                        Reply::Error {
                            kind: Failure::Busy,
                            ..
                        }
                    ]
                ),
                "{replies:?}"
            );
            child
                .handle(database, job(actor, 3, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            opened(&said(receiver).0[0]);
        });
    }

    #[test]
    fn a_next_whose_time_ended_during_a_run_is_idle_when_it_is_current() {
        with_child(|child, database, actor, receiver| {
            child
                .handle(database, job(actor, 1, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            let next = Operation::Next {
                watch: opened(&said(receiver).0[0]),
                after: Some(NonZeroU64::MIN.into()),
            };
            child.handle(database, job(actor, 2, 1, next)).unwrap();
            said(receiver);
            let sequence = NonZeroU64::new(2).unwrap();
            child.watches.expire(sequence);
            child.deliver(sequence, false).unwrap();
            let replies = said(receiver).0;
            assert!(
                matches!(
                    replies[..],
                    [Reply::Result {
                        outcome: Outcome::Idle { .. },
                        ..
                    }]
                ),
                "{replies:?}"
            );
        });
    }

    #[test]
    fn the_answer_of_a_run_which_ended_is_dropped() {
        with_child(|child, database, actor, receiver| {
            child
                .handle(database, job(actor, 1, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            // The reader has its answer ready, and the run ends before it arrives.
            child
                .handle(database, ToStorage::Cancel(NonZeroU64::MIN))
                .unwrap();
            child.ended(database).unwrap();
            said(receiver);
            let before = child.registry.stats().sqlite_queries;
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            assert!(said(receiver).0.is_empty());
            assert_eq!(child.registry.stats().sqlite_queries, before);
        });
    }

    #[test]
    fn a_storage_fault_of_a_run_which_ended_stays_fatal() {
        with_child(|child, database, actor, receiver| {
            child
                .handle(database, job(actor, 1, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child
                .handle(database, ToStorage::Cancel(NonZeroU64::MIN))
                .unwrap();
            child.ended(database).unwrap();
            let fault = Report::Fatal(io::ErrorKind::InvalidData.into());
            let result = child.handle(database, ToStorage::Report(run, fault));
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
        });
    }

    #[test]
    fn a_reader_of_a_run_which_ended_gets_no_go() {
        with_child(|child, database, actor, receiver| {
            child
                .handle(database, job(actor, 1, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child
                .handle(database, ToStorage::Cancel(NonZeroU64::MIN))
                .unwrap();
            child.ended(database).unwrap();
            let (go, started) = mpsc::sync_channel(1);
            let (_acknowledge, acknowledged) = mpsc::sync_channel(0);
            let snapshot = ToStorage::Snapshot {
                run,
                go,
                acknowledged,
                credit: mpsc::channel().0,
            };
            child.handle(database, snapshot).unwrap();
            assert_eq!(started.try_recv(), Err(mpsc::TryRecvError::Disconnected));
        });
    }

    #[test]
    fn answers_wait_while_the_link_has_no_room() {
        with_child(|child, database, actor, receiver| {
            for (sequence, peer) in [(1, 1), (2, 2)] {
                child
                    .handle(database, job(actor, sequence, peer, watch("SELECT 1")))
                    .unwrap();
            }
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            // Room for one answer.
            child.unsent.store(UNSENT, Ordering::SeqCst);
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            assert_eq!(said(receiver).0.len(), 1);
            assert!(!child.refresh_one(database).unwrap());
            child.unsent.store(0, Ordering::SeqCst);
            assert!(child.refresh_one(database).unwrap());
            opened(&said(receiver).0[0]);
        });
    }

    #[test]
    fn a_result_which_does_not_fit_takes_the_watch_of_each_waiter() {
        with_child(|child, database, actor, receiver| {
            child.registry =
                Registry::with_allowance(database.id(), sql::Allowance::with_reserve(1_000_000, 0));
            child
                .handle(database, job(actor, 1, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            let first = opened(&said(receiver).0[0]);
            child.registry.invalidate();
            let next = Operation::Next {
                watch: first,
                after: None,
            };
            child.handle(database, job(actor, 2, 1, next)).unwrap();
            let run = said(receiver).1.unwrap();
            let large = Report::Answered(QueryResult {
                columns: vec![Column {
                    name: "x".repeat(2_000_000),
                    json: false,
                }],
                rows: Vec::new(),
                row_count: 0,
                sources: Default::default(),
            });
            child
                .handle(database, ToStorage::Report(run, large))
                .unwrap();
            assert!(matches!(
                said(receiver).0[..],
                [Reply::Error {
                    kind: Failure::Busy,
                    ..
                }]
            ));
            let peer = Peer::new(NonZeroU64::MIN);
            assert!(!child.registry.unwatch(peer, first));
            let close = Operation::Unwatch { watch: first };
            child.handle(database, job(actor, 3, 1, close)).unwrap();
            assert!(matches!(
                said(receiver).0[..],
                [Reply::Result {
                    outcome: Outcome::Unwatched { .. },
                    ..
                }]
            ));
        });
    }

    #[test]
    fn a_connection_at_the_watch_guard_gets_its_text_until_it_closes_a_watch() {
        with_child(|child, database, actor, receiver| {
            child.registry.watch_guard(2);
            for sequence in [1, 2] {
                child
                    .handle(database, job(actor, sequence, 1, watch("SELECT 1")))
                    .unwrap();
            }
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            let first = opened(&said(receiver).0[0]);
            child
                .handle(database, job(actor, 3, 1, watch("SELECT 1")))
                .unwrap();
            let (replies, _) = said(receiver);
            let [Reply::Error { kind, message, .. }] = &replies[..] else {
                panic!("expected a refusal: {replies:?}")
            };
            let text = message
                .as_ref()
                .map(|text| AsRef::<String>::as_ref(text).as_str());
            assert_eq!(
                (*kind, text),
                (
                    Failure::Busy,
                    Some("this connection has 2 open watches, which is the limit; close some")
                )
            );
            child
                .handle(database, job(actor, 4, 2, watch("SELECT 1")))
                .unwrap();
            opened(&said(receiver).0[0]);
            let close = Operation::Unwatch { watch: first };
            child.handle(database, job(actor, 5, 1, close)).unwrap();
            said(receiver);
            child
                .handle(database, job(actor, 6, 1, watch("SELECT 1")))
                .unwrap();
            opened(&said(receiver).0[0]);
        });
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
        let result = job::execute(&mut db, &mut registry, NonZeroU64::MIN, &actor, &op)
            .map(job::Executed::output);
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
            Ok(FromStorage::Done(Ended::Open))
        ));
        assert!(matches!(
            receiver.try_recv(),
            Ok(FromStorage::Done(Ended::Closed))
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

    /// What the storage thread does after each message.
    fn settle(child: &mut Child<'_>, database: &mut Database) {
        child.ended(database).unwrap();
        while child.refresh_one(database).unwrap() {}
        child.ended(database).unwrap();
    }

    #[test]
    fn a_next_whose_call_is_fetched_again_is_idle_after_its_time() {
        with_child(|child, database, actor, receiver| {
            let ids = r#"{"name":"ids","args":[],"schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"}},"required":["id"]}}"#;
            let define = format!(r#"{{"type":"functions","functions":[{ids}]}}"#);
            child
                .handle(database, job(actor, 1, 1, operation(&define)))
                .unwrap();
            said(receiver);
            child
                .handle(database, job(actor, 2, 1, watch("SELECT 1")))
                .unwrap();
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            let call =
                sql::Call::fixture(actor, &ko_wire::protocol::decode(ids.as_bytes()).unwrap());
            child
                .handle(
                    database,
                    ToStorage::Report(run, Report::Missing(call.clone())),
                )
                .unwrap();
            settle(child, database);
            let number = receiver
                .try_iter()
                .find_map(|message| match message {
                    FromStorage::Call(number, ..) => Some(number),
                    _ => None,
                })
                .unwrap();
            let rows = FunctionRows {
                columns: vec!["id".to_owned()],
                rows: Vec::new(),
            };
            let memory = sql::Memory::new(&rows, &Default::default()).unwrap();
            let rows = sql::Rows::new(call, rows, memory).unwrap();
            child
                .handle(database, ToStorage::Called(number, Ok(rows)))
                .unwrap();
            settle(child, database);
            let run = said(receiver).1.unwrap();
            child.registry.acknowledged(run);
            child
                .handle(database, ToStorage::Report(run, answered()))
                .unwrap();
            let opened = opened(&said(receiver).0[0]);
            let changed = r#"{"type":"changed","functions":["ids"]}"#;
            child
                .handle(database, job(actor, 3, 2, operation(changed)))
                .unwrap();
            said(receiver);
            let next = Operation::Next {
                watch: opened,
                after: Some(NonZeroU64::MIN.into()),
            };
            child.handle(database, job(actor, 4, 1, next)).unwrap();
            settle(child, database);
            let messages: Vec<_> = receiver.try_iter().collect();
            assert!(
                messages
                    .iter()
                    .any(|message| matches!(message, FromStorage::Call(..))),
                "{messages:?}"
            );
            let sequence = NonZeroU64::new(4).unwrap();
            child.watches.expire(sequence);
            child.deliver(sequence, false).unwrap();
            settle(child, database);
            let messages: Vec<_> = receiver.try_iter().collect();
            assert!(
                !messages
                    .iter()
                    .any(|message| matches!(message, FromStorage::StopCall(_))),
                "{messages:?}"
            );
            let idle = messages.into_iter().any(|message| match message {
                FromStorage::Data(output) | FromStorage::Answered(_, output) => matches!(
                    decoded(output),
                    Reply::Result {
                        outcome: Outcome::Idle { .. },
                        ..
                    }
                ),
                _ => false,
            });
            assert!(idle);
        });
    }
}
