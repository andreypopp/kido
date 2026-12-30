use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::num::NonZeroU64;
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use ko_sys::event::Interest;
use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome, Version, Watch},
};
use uuid::Uuid;

use super::frame::{Input, Output};
use super::job::{self, Next};
use super::{Failure, Reply, Request, ToolOp, TxOp, TxResult, invalid};
use crate::storage::{
    Database,
    transactions::{Key, LIFETIME, Slots},
    watch::{Peer, Registry},
};

const PARKED: usize = 128;
const PER_PEER: usize = 16;
const DECISION_TIME: Duration = Duration::from_secs(40);
const WAIT_TIME: Duration = Duration::from_secs(20);
const SAMPLE_TIME: Duration = Duration::from_secs(1);

#[derive(Debug)]
struct Prepared {
    sequence: NonZeroU64,
    work: Work,
    decision: Decision,
    end: Instant,
}

#[derive(Debug)]
enum Work {
    Job {
        peer: NonZeroU64,
        actor: Service,
        op: Operation,
    },
    Tool {
        peer: NonZeroU64,
        actor: Service,
        op: ToolOp,
    },
    Tx {
        key: Key,
        op: TxOp,
    },
}

impl Work {
    fn belongs_to(&self, wanted: NonZeroU64) -> bool {
        matches!(self, Self::Job { peer, .. } | Self::Tool { peer, .. } if *peer == wanted)
    }
}

#[derive(Debug)]
enum Decision {
    Waiting,
    Cleanup,
    Dispatch,
}

#[derive(Debug)]
struct Waiter {
    peer: NonZeroU64,
    actor: Service,
    watch: Watch,
    after: Option<Version>,
    cutoff: Instant,
}

pub(in crate::storage::worker) struct Child<'pool> {
    stream: UnixStream,
    slots: Slots<'pool>,
    registry: Registry,
    input: Input,
    output: Option<(Output, Instant)>,
    control: VecDeque<(NonZeroU64, Failure)>,
    staged: Option<Prepared>,
    parked: BTreeMap<NonZeroU64, Waiter>,
    sample: Option<Instant>,
    previous: Option<NonZeroU64>,
}

impl AsFd for Child<'_> {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.stream.as_fd()
    }
}

impl<'pool> Child<'pool> {
    pub(in crate::storage::worker) fn new(
        stream: UnixStream,
        database: Uuid,
        slots: Slots<'pool>,
    ) -> Self {
        Self {
            stream,
            slots,
            registry: Registry::new(database),
            input: Input::default(),
            output: None,
            control: VecDeque::new(),
            staged: None,
            parked: BTreeMap::new(),
            sample: None,
            previous: None,
        }
    }

    pub(in crate::storage::worker) fn close(mut self) -> io::Result<()> {
        self.slots.abort_all()
    }

    pub(in crate::storage::worker) fn interest(&self) -> Interest {
        Interest::of(true, self.output.is_some())
    }

    pub(in crate::storage::worker) fn deadline(&self, sql: bool) -> Option<Instant> {
        let work = self.output.is_none()
            && (!self.control.is_empty()
                || sql
                    && self
                        .staged
                        .as_ref()
                        .is_some_and(|job| matches!(job.decision, Decision::Dispatch))
                || sql && self.parked.values().any(|entry| self.needs_refresh(entry)));
        [
            (self.input.buffered() || work).then(Instant::now),
            self.input.deadline(),
            self.slots.next_deadline(),
            self.output.as_ref().map(|(_, end)| *end),
            self.staged.as_ref().map(|job| job.end),
            (self.output.is_none() && sql)
                .then_some(self.sample)
                .flatten(),
            (self.output.is_none() && sql)
                .then(|| self.parked.values().map(|waiter| waiter.cutoff).min())
                .flatten(),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    pub(in crate::storage::worker) fn turn(
        &mut self,
        database: &mut Database,
        now: Instant,
        timeout: Duration,
        sql: bool,
    ) -> io::Result<()> {
        self.slots.expire(now)?;
        if self.staged.as_ref().is_some_and(|job| job.end <= now) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        if let Some((output, end)) = &mut self.output {
            if *end <= now {
                return Err(io::ErrorKind::TimedOut.into());
            }
            if output.write(&self.stream)? {
                self.output = None;
            }
        }
        self.read(timeout)?;
        if self.output.is_some() {
            return Ok(());
        }
        if let Some((sequence, kind)) = self.control.pop_front() {
            return self.send(Reply::Error { sequence, kind }, timeout);
        }
        if !sql {
            return Ok(());
        }
        if self
            .staged
            .as_ref()
            .is_some_and(|job| matches!(job.decision, Decision::Dispatch))
        {
            let job = self.staged.take().ok_or_else(invalid)?;
            return self.dispatch(database, job, timeout);
        }
        if self.parked.is_empty() {
            self.sample = None;
            return Ok(());
        }
        if let Some((&sequence, _)) = self
            .parked
            .iter()
            .find(|(_, entry)| entry.cutoff <= now || self.needs_refresh(entry))
        {
            return self.refresh(database, sequence, now, timeout);
        }
        if self.sample.is_some_and(|end| end <= now) {
            job::sample(database, &mut self.registry)?;
            self.sample = Some(super::super::until(SAMPLE_TIME)?);
        }
        Ok(())
    }

    fn read(&mut self, timeout: Duration) -> io::Result<()> {
        if let Some(job) = self
            .staged
            .as_mut()
            .filter(|job| matches!(job.decision, Decision::Waiting))
        {
            match self.input.byte(&self.stream)? {
                None => (),
                Some(b'+') => job.decision = Decision::Dispatch,
                Some(b'!') => job.decision = Decision::Cleanup,
                Some(b'-') => {
                    let sequence = job.sequence;
                    self.staged = None;
                    self.cancelled(sequence)?;
                }
                Some(_) => return Err(invalid()),
            }
            return Ok(());
        }
        let request = self.input.record(&self.stream, timeout)?;
        if request.is_some()
            && let Some(job) = self
                .staged
                .as_mut()
                .filter(|job| matches!(job.decision, Decision::Cleanup))
        {
            match &request {
                Some(Request::Cancel { target }) if *target != job.sequence => (),
                Some(Request::Retire { peer }) if !job.work.belongs_to(*peer) => (),
                _ => return Err(invalid()),
            }
            job.decision = Decision::Waiting;
        }
        match request {
            Some(Request::Prepare {
                sequence,
                peer,
                actor,
                op,
            }) => self.prepare(sequence, Work::Job { peer, actor, op })?,
            Some(Request::PrepareTool {
                sequence,
                peer,
                actor,
                op,
            }) => {
                self.prepare(sequence, Work::Tool { peer, actor, op })?;
            }
            Some(Request::PrepareTx { sequence, key, op }) => {
                self.prepare(
                    sequence,
                    Work::Tx {
                        key: Key::new(key),
                        op,
                    },
                )?;
            }
            Some(Request::Cancel { target }) => {
                if self.parked.remove(&target).is_some() {
                    self.cancelled(target)?;
                } else if self.staged.as_ref().is_some_and(|job| {
                    job.sequence == target && matches!(&job.work, Work::Job { .. })
                }) {
                    self.staged = None;
                    self.cancelled(target)?;
                }
            }
            Some(Request::Retire { peer }) => {
                self.registry.retire_peer(Peer::new(peer));
                self.cancel_waiters(peer, None)?;
                if self.staged.as_ref().is_some_and(
                    |job| matches!(&job.work, Work::Job { peer: owner, .. } if *owner == peer),
                ) {
                    let job = self.staged.take().ok_or_else(invalid)?;
                    self.cancelled(job.sequence)?;
                }
            }
            None => (),
        }
        Ok(())
    }

    fn prepare(&mut self, sequence: NonZeroU64, work: Work) -> io::Result<()> {
        if self.staged.is_some() || Some(sequence) <= self.previous {
            return Err(invalid());
        }
        self.previous = Some(sequence);
        self.staged = Some(Prepared {
            sequence,
            work,
            decision: Decision::Waiting,
            end: super::super::until(DECISION_TIME)?,
        });
        Ok(())
    }

    fn cancelled(&mut self, sequence: NonZeroU64) -> io::Result<()> {
        push_cancelled(&mut self.control, sequence)
    }

    fn cancel_waiters(&mut self, peer: NonZeroU64, watch: Option<Watch>) -> io::Result<()> {
        for (sequence, _) in self.parked.extract_if(.., |_, entry| {
            entry.peer == peer && watch.is_none_or(|watch| entry.watch == watch)
        }) {
            push_cancelled(&mut self.control, sequence)?;
        }
        Ok(())
    }

    fn dispatch(
        &mut self,
        database: &mut Database,
        job: Prepared,
        timeout: Duration,
    ) -> io::Result<()> {
        let sequence = job.sequence;
        let (peer, actor, op) = match job.work {
            Work::Job { peer, actor, op } => (peer, actor, op),
            Work::Tool { actor, op, .. } => {
                let output = job::tool(database, &mut self.registry, sequence, &actor, op)?;
                return self.queue(output, timeout);
            }
            Work::Tx { key, op } => return self.transaction(database, sequence, key, op, timeout),
        };
        match op {
            Operation::Unwatch { watch } => {
                self.registry.unwatch(Peer::new(peer), watch);
                self.cancel_waiters(peer, Some(watch))?;
                self.send(
                    Reply::Result {
                        sequence,
                        outcome: Outcome::Unwatched { watch },
                    },
                    timeout,
                )
            }
            Operation::Next { watch, after } => {
                let same_peer = self.parked.values().filter(|entry| entry.peer == peer);
                if self.parked.len() >= PARKED
                    || same_peer.clone().count() >= PER_PEER
                    || same_peer.clone().any(|entry| entry.watch == watch)
                {
                    return self.send(
                        Reply::Error {
                            sequence,
                            kind: Failure::Busy,
                        },
                        timeout,
                    );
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
                        if self.sample.is_none() {
                            self.sample = Some(super::super::until(SAMPLE_TIME)?);
                        }
                        self.send(Reply::Parked { sequence }, timeout)
                    }
                    Next::Ready(output) => self.queue(output, timeout),
                    Next::Error(kind) => self.send(Reply::Error { sequence, kind }, timeout),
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
                )?;
                self.queue(output, timeout)
            }
        }
    }

    fn transaction(
        &mut self,
        database: &mut Database,
        sequence: NonZeroU64,
        key: Key,
        op: TxOp,
        timeout: Duration,
    ) -> io::Result<()> {
        let execute = matches!(&op, TxOp::Execute { .. });
        let result = match op {
            TxOp::Begin => self
                .slots
                .begin(database, key, super::super::until(LIFETIME)?)?
                .map(|()| TxResult::Begun),
            TxOp::Execute { actor, statement } => self
                .slots
                .execute(database, key, &actor, statement)?
                .map(|result| TxResult::Executed { result }),
            TxOp::Commit => {
                let result = self.slots.end(database, key, true);
                if matches!(
                    &result,
                    Ok(Ok(true) | Err(Failure::UnknownOutcome)) | Err(_)
                ) {
                    self.registry.invalidate();
                }
                match result? {
                    Err(Failure::UnknownOutcome) => {
                        return Err(io::Error::other("transaction commit outcome is unknown"));
                    }
                    outcome => outcome.map(|_| TxResult::Committed),
                }
            }
            TxOp::Rollback => self
                .slots
                .end(database, key, false)?
                .map(|_| TxResult::RolledBack),
        };
        match result {
            Ok(outcome) => match Output::record(&Reply::TxResult { sequence, outcome }) {
                Ok(output) => self.queue(output, timeout),
                Err(_) if execute => {
                    self.slots
                        .end(database, key, false)?
                        .map_err(|_| invalid())?;
                    self.send(
                        Reply::Error {
                            sequence,
                            kind: Failure::Refused,
                        },
                        timeout,
                    )
                }
                Err(error) => Err(error),
            },
            Err(kind) => self.send(Reply::Error { sequence, kind }, timeout),
        }
    }

    fn needs_refresh(&self, waiter: &Waiter) -> bool {
        self.registry
            .needs_refresh(Peer::new(waiter.peer), waiter.watch, waiter.after)
            .unwrap_or(true)
    }

    fn refresh(
        &mut self,
        database: &mut Database,
        sequence: NonZeroU64,
        now: Instant,
        timeout: Duration,
    ) -> io::Result<()> {
        let entry = self.parked.get(&sequence).ok_or_else(invalid)?;
        let reply = match job::next(
            database,
            &mut self.registry,
            Peer::new(entry.peer),
            &entry.actor,
            sequence,
            (entry.watch, entry.after),
        )? {
            Next::Current(version) if entry.cutoff <= now => Reply::Result {
                sequence,
                outcome: Outcome::Idle {
                    watch: entry.watch,
                    version,
                },
            },
            Next::Current(_) => return Ok(()),
            Next::Ready(output) => {
                self.parked.remove(&sequence);
                return self.queue(output, timeout);
            }
            Next::Error(kind) => Reply::Error { sequence, kind },
        };
        self.parked.remove(&sequence);
        self.send(reply, timeout)
    }

    fn send(&mut self, reply: Reply, timeout: Duration) -> io::Result<()> {
        self.queue(Output::record(&reply)?, timeout)
    }

    fn queue(&mut self, output: Output, timeout: Duration) -> io::Result<()> {
        if self.output.is_some() {
            return Err(invalid());
        }
        self.output = Some((output, super::super::until(timeout)?));
        Ok(())
    }
}

fn push_cancelled(
    control: &mut VecDeque<(NonZeroU64, Failure)>,
    sequence: NonZeroU64,
) -> io::Result<()> {
    if control.len() >= PARKED.saturating_add(1) {
        return Err(invalid());
    }
    control.push_back((sequence, Failure::Cancelled));
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use ko_wire::protocol;

    use super::*;
    use crate::storage::{tests::Project, transactions::Pool};

    #[test]
    fn transaction_expires_behind_output_and_sequences_cannot_be_reused() {
        let project = Project::new();
        let mut database = project.open();
        let mut pool = Pool::open(&mut database).unwrap();
        let (mut client, stream) = UnixStream::pair().unwrap();
        stream.set_nonblocking(true).unwrap();
        let mut child = Child::new(stream, database.id(), pool.slots());
        let number = NonZeroU64::MIN;
        let key = Key::new(number);
        let timeout = Duration::from_secs(40);
        let request = Request::PrepareTx {
            sequence: number,
            key: number,
            op: TxOp::Begin,
        };
        writeln!(client, "{}", protocol::json(&request)).unwrap();
        child
            .turn(&mut database, Instant::now(), timeout, true)
            .unwrap();
        assert_eq!(child.slots.next_deadline(), None);
        let retire = Request::Retire { peer: number };
        write!(client, "!{}\n+", protocol::json(&retire)).unwrap();
        for _ in 0..2 {
            child
                .turn(&mut database, Instant::now(), timeout, true)
                .unwrap();
            assert_eq!(child.slots.next_deadline(), None);
        }
        child
            .turn(&mut database, Instant::now(), timeout, true)
            .unwrap();
        let expiry = child.slots.next_deadline().unwrap();
        assert!(child.output.is_some());
        super::super::super::tests::fill_output(&child.stream);
        assert_eq!(child.deadline(false), Some(expiry));
        child.turn(&mut database, expiry, timeout, false).unwrap();
        assert!(child.output.is_some());
        assert_eq!(child.slots.next_deadline(), None);
        assert_eq!(
            child.slots.end(&mut database, key, true).unwrap(),
            Err(Failure::Refused)
        );

        writeln!(client, "{}", protocol::json(&request)).unwrap();
        assert_eq!(
            child
                .turn(&mut database, Instant::now(), timeout, true)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        child.close().unwrap();
        pool.close().unwrap();
        database.close().unwrap();
    }
}
