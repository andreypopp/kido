use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::num::NonZeroU64;
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use ko_sys::event::Interest;
use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome, Version, Watch},
};

use super::frame::{self, Input, Output};
use super::{
    Failure, Reply, Request, ToolOp, ToolResult, TxOp, TxResult, checked_statement, invalid,
};

static EPOCH: AtomicU64 = AtomicU64::new(1);
const PEERS: usize = 128;
const PARKED: usize = 128;
const FRAME_TIME: Duration = Duration::from_secs(10);
const ADMISSION_TIME: Duration = Duration::from_secs(25);
const DECISION_TIME: Duration = Duration::from_secs(35);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Receipt(NonZeroU64, NonZeroU64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PeerHandle(NonZeroU64, NonZeroU64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dispatch {
    Live,
    Pending,
    Stale,
}

#[derive(Debug)]
pub struct Completion<T = Outcome> {
    pub receipt: Receipt,
    pub result: Result<T, Failure>,
}

#[derive(Debug)]
struct Job {
    receipt: Receipt,
    expected: JobKind,
    deadline: Instant,
    cancelled: bool,
    state: State,
}

#[derive(Debug)]
enum JobKind {
    Data(PeerHandle, Expected),
    Tool(PeerHandle, ToolExpected),
    Tx(TxExpected),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Data,
    Tool,
    Tx,
}

#[derive(Debug)]
enum Finished {
    Data(Completion),
    Tool(Completion<ToolResult>),
    Tx(Completion<TxResult>),
}

#[derive(Debug)]
enum State {
    Writing(Output, Instant),
    Deciding { pending: bool, frame_end: Instant },
    Sent,
    Discarded,
}

#[derive(Debug)]
pub struct DataLink {
    stream: UnixStream,
    epoch: NonZeroU64,
    sequence: u64,
    generation: u64,
    peers: BTreeMap<PeerHandle, Service>,
    active: Option<Job>,
    parked: BTreeMap<Receipt, Job>,
    cancels: BTreeSet<Receipt>,
    retires: BTreeSet<PeerHandle>,
    cleanup: Option<(Output, Instant)>,
    input: Input,
    completion: Option<Finished>,
    dispatched: Option<Receipt>,
    failed: bool,
}

fn next(value: &mut u64) -> io::Result<NonZeroU64> {
    let next = value
        .checked_add(1)
        .and_then(NonZeroU64::new)
        .ok_or_else(invalid)?;
    *value = next.get();
    Ok(next)
}

impl AsFd for DataLink {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.stream.as_fd()
    }
}

impl DataLink {
    pub(in crate::storage::worker) fn new(stream: UnixStream) -> io::Result<Self> {
        let epoch = EPOCH
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
                value.checked_add(1)
            })
            .ok()
            .and_then(NonZeroU64::new)
            .ok_or_else(invalid)?;
        Ok(Self {
            stream,
            epoch,
            sequence: 0,
            generation: 0,
            peers: BTreeMap::new(),
            active: None,
            parked: BTreeMap::new(),
            cancels: BTreeSet::new(),
            retires: BTreeSet::new(),
            cleanup: None,
            input: Input::default(),
            completion: None,
            dispatched: None,
            failed: false,
        })
    }

    #[cfg(test)]
    pub(crate) fn fixture(stream: UnixStream) -> io::Result<Self> {
        Self::new(stream)
    }

    pub fn open_peer(&mut self, actor: Service) -> io::Result<PeerHandle> {
        if self.failed || self.peers.len() >= PEERS {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let peer = PeerHandle(self.epoch, next(&mut self.generation)?);
        self.peers.insert(peer, actor);
        Ok(peer)
    }

    pub fn capacity(&self) -> bool {
        !self.failed
            && self.active.is_none()
            && self.completion.is_none()
            && self.dispatched.is_none()
            && self.cleanup.is_none()
            && self.cancels.is_empty()
            && self.retires.is_empty()
    }

    pub fn submit(
        &mut self,
        peer: PeerHandle,
        op: Operation,
        deadline: Instant,
    ) -> io::Result<Receipt> {
        if !self.capacity() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let actor = self
            .peers
            .get(&peer)
            .filter(|_| !self.retires.contains(&peer))
            .ok_or_else(invalid)?;
        op.validate().map_err(|_| invalid())?;
        let receipt = Receipt(self.epoch, next(&mut self.sequence)?);
        let expected = Expected::from(&op);
        let request = Request::Prepare {
            sequence: receipt.1,
            peer: peer.1,
            actor: actor.clone(),
            op,
        };
        self.stage(receipt, JobKind::Data(peer, expected), request, deadline)
    }

    pub(crate) fn submit_tool(
        &mut self,
        peer: PeerHandle,
        op: ToolOp,
        deadline: Instant,
    ) -> io::Result<Receipt> {
        if !self.capacity() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let actor = self.peers.get(&peer).ok_or_else(invalid)?;
        let receipt = Receipt(self.epoch, next(&mut self.sequence)?);
        let expected = match &op {
            ToolOp::Register { .. } => ToolExpected::Register,
            ToolOp::Search { .. } => ToolExpected::Search,
            ToolOp::Describe { name } => ToolExpected::Describe(name.clone()),
        };
        let request = Request::PrepareTool {
            sequence: receipt.1,
            peer: peer.1,
            actor: actor.clone(),
            op,
        };
        self.stage(receipt, JobKind::Tool(peer, expected), request, deadline)
    }

    pub(crate) fn submit_tx(
        &mut self,
        key: NonZeroU64,
        op: TxOp,
        deadline: Instant,
    ) -> io::Result<Receipt> {
        if !self.capacity() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let receipt = Receipt(self.epoch, next(&mut self.sequence)?);
        let (expected, op) = match op {
            TxOp::Begin => (TxExpected::Begin, TxOp::Begin),
            TxOp::Execute { actor, statement } => (
                TxExpected::Execute,
                TxOp::Execute {
                    actor,
                    statement: checked_statement(statement).map_err(|_| invalid())?,
                },
            ),
            TxOp::Commit => (TxExpected::Commit, TxOp::Commit),
            TxOp::Rollback => (TxExpected::Rollback, TxOp::Rollback),
        };
        let request = Request::PrepareTx {
            sequence: receipt.1,
            key,
            op,
        };
        self.stage(receipt, JobKind::Tx(expected), request, deadline)
    }

    fn stage(
        &mut self,
        receipt: Receipt,
        expected: JobKind,
        request: Request,
        deadline: Instant,
    ) -> io::Result<Receipt> {
        let encoded = Output::record(&request)?;
        self.active = Some(Job {
            receipt,
            expected,
            deadline,
            cancelled: false,
            state: State::Writing(encoded, super::super::until(FRAME_TIME)?),
        });
        Ok(receipt)
    }

    pub fn cancel(&mut self, receipt: Receipt) -> io::Result<()> {
        if let Some(job) = self.active.as_mut().filter(|job| job.receipt == receipt) {
            job.cancelled = true;
            if matches!(job.state, State::Sent) && job.is_next() {
                self.cancels.insert(receipt);
            }
        } else if let Some(job) = self.parked.get_mut(&receipt) {
            job.cancelled = true;
            self.cancels.insert(receipt);
        }
        Ok(())
    }

    pub fn retire_peer(&mut self, peer: PeerHandle) -> io::Result<()> {
        if self.peers.contains_key(&peer) {
            self.retires.insert(peer);
            if let Some(job) = self
                .active
                .as_mut()
                .filter(|job| matches!(job.expected, JobKind::Data(found, _) | JobKind::Tool(found, _) if found == peer))
            {
                job.cancelled = true;
            }
        }
        Ok(())
    }

    pub fn interest(&self) -> Interest {
        if self.failed || self.dispatched.is_some() {
            return Interest::of(false, false);
        }
        let staged = self
            .active
            .as_ref()
            .is_some_and(|job| matches!(job.state, State::Writing(..) | State::Deciding { .. }));
        let write = if self.cleanup.is_some() {
            true
        } else if staged {
            self.active.as_ref().is_some_and(|job| {
                job.cancelled
                    || !matches!(job.state, State::Deciding { pending: true, .. })
                    || !self.cancels.is_empty()
                    || !self.retires.is_empty()
            })
        } else {
            !self.cancels.is_empty() || !self.retires.is_empty()
        };
        Interest::of(self.completion.is_none(), write)
    }

    pub fn deadline(&self) -> Option<Instant> {
        let active = self.active.as_ref().map(|job| match job.state {
            State::Writing(_, end) | State::Deciding { frame_end: end, .. } if job.cancelled => end,
            State::Writing(_, end) | State::Deciding { frame_end: end, .. } => {
                job.deadline.min(end)
            }
            _ => job.deadline,
        });
        [
            active,
            self.dispatched.is_some().then(Instant::now),
            self.input.deadline(),
            (self.completion.is_none() && self.input.buffered()).then(Instant::now),
            self.cleanup.as_ref().map(|(_, end)| *end),
            self.parked.values().map(|job| job.deadline).min(),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    /// Drain all completions after link loss. Never retry an unknown outcome.
    /// The caller must clean up a successful Watch that it cannot deliver.
    pub fn take_completion(&mut self) -> Option<Completion> {
        match self.take_finished(Kind::Data)? {
            Finished::Data(completion) => Some(completion),
            _ => None,
        }
    }

    pub(crate) fn tool_completion_ready(&self) -> bool {
        matches!(self.completion, Some(Finished::Tool(_)))
            || self.failed
                && self
                    .active
                    .as_ref()
                    .is_some_and(|job| job.kind() == Kind::Tool)
    }

    pub(crate) fn take_tool_completion(&mut self) -> Option<Completion<ToolResult>> {
        match self.take_finished(Kind::Tool)? {
            Finished::Tool(completion) => Some(completion),
            _ => None,
        }
    }

    pub(crate) fn take_tx_completion(&mut self) -> Option<Completion<TxResult>> {
        match self.take_finished(Kind::Tx)? {
            Finished::Tx(completion) => Some(completion),
            _ => None,
        }
    }

    fn take_finished(&mut self, kind: Kind) -> Option<Finished> {
        if self.dispatched.is_some() {
            return None;
        }
        if let Some(completion) = &self.completion {
            let finished = match completion {
                Finished::Data(_) => Kind::Data,
                Finished::Tool(_) => Kind::Tool,
                Finished::Tx(_) => Kind::Tx,
            };
            return if finished == kind {
                self.completion.take()
            } else {
                None
            };
        }
        if !self.failed {
            return None;
        }
        let job = if self.active.as_ref().is_some_and(|job| job.kind() == kind) {
            self.active.take()?
        } else if kind == Kind::Data {
            self.parked.pop_first()?.1
        } else {
            return None;
        };
        Some(job.error(job.lost()))
    }

    pub(crate) fn take_dispatched(&mut self) -> Option<Receipt> {
        self.dispatched.take()
    }

    pub(crate) fn fail(&mut self) {
        self.failed = true;
    }

    pub(crate) fn receive_available(&mut self) -> io::Result<bool> {
        if self.failed {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        if self.completion.is_some() || self.dispatched.is_some() {
            return Ok(false);
        }
        let pending = self.input.pending_bytes();
        if let Some(reply) = self.input.record(&self.stream, FRAME_TIME)? {
            self.receive(reply)?;
            return Ok(true);
        }
        Ok(self.input.pending_bytes() != pending)
    }

    /// Also call this after local changes, including when a pending lease
    /// becomes live. That transition does not produce socket readiness.
    pub fn turn(
        &mut self,
        now: Instant,
        mut verify: impl FnMut(Receipt) -> io::Result<Dispatch>,
    ) -> io::Result<()> {
        let result = self.advance(now, &mut verify);
        if result.is_err() {
            self.fail();
        }
        result
    }

    fn advance(
        &mut self,
        now: Instant,
        verify: &mut impl FnMut(Receipt) -> io::Result<Dispatch>,
    ) -> io::Result<()> {
        if self.dispatched.is_some() {
            return Ok(());
        }
        self.receive_available()?;
        if self.active.as_ref().is_some_and(|job| {
            (matches!(job.state, State::Sent | State::Discarded)
                || matches!(job.expected, JobKind::Tx(TxExpected::Rollback)))
                && job.deadline <= now
        }) || self.parked.values().any(|job| job.deadline <= now)
        {
            return Err(io::ErrorKind::TimedOut.into());
        }
        if self.cleanup.is_some() {
            return self.write_cleanup(now);
        }
        if let Some(job) = self.active.as_mut() {
            if let State::Writing(output, frame_end) = &mut job.state {
                if *frame_end <= now {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                job.cancelled |= job.deadline <= now;
                if job.cancelled && !output.started() && self.completion.is_none() {
                    self.completion = Some(job.error(Failure::Cancelled));
                    self.active = None;
                    return Ok(());
                }
                if !output.write(&self.stream)? {
                    return Ok(());
                }
                job.deadline = job.deadline.min(super::super::until(ADMISSION_TIME)?);
                job.state = State::Deciding {
                    pending: false,
                    frame_end: super::super::until(DECISION_TIME)?,
                };
            }
            if let State::Deciding { pending, frame_end } = &mut job.state {
                if *frame_end <= now {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                let decision = if job.cancelled {
                    Dispatch::Stale
                } else {
                    verify(job.receipt)?
                };
                job.cancelled |= job.deadline <= Instant::now() || decision == Dispatch::Stale;
                *pending = !job.cancelled && decision == Dispatch::Pending;
                if !*pending {
                    let byte = if job.cancelled { b'-' } else { b'+' };
                    let timeout = if job.cancelled {
                        FRAME_TIME
                    } else if job.is_next() {
                        Duration::from_secs(30)
                    } else {
                        Duration::from_secs(15)
                    };
                    if frame::send(&self.stream, &[byte])? == 1 {
                        job.state = if job.cancelled {
                            State::Discarded
                        } else {
                            if job.is_tx() {
                                self.dispatched = Some(job.receipt);
                            }
                            State::Sent
                        };
                        job.deadline = super::super::until(timeout)?;
                    }
                    return Ok(());
                }
                if self.cancels.is_empty() && self.retires.is_empty()
                    || frame::send(&self.stream, b"!")? == 0
                {
                    return Ok(());
                }
            }
        }
        {
            let request = if let Some(peer) = self.retires.pop_first() {
                self.peers.remove(&peer);
                Some(Request::Retire { peer: peer.1 })
            } else {
                self.cancels
                    .pop_first()
                    .map(|receipt| Request::Cancel { target: receipt.1 })
            };
            if let Some(request) = request {
                self.cleanup = Some((Output::record(&request)?, super::super::until(FRAME_TIME)?));
            }
        }
        self.write_cleanup(now)
    }

    fn write_cleanup(&mut self, now: Instant) -> io::Result<()> {
        if let Some((frame, deadline)) = &mut self.cleanup {
            if *deadline <= now {
                return Err(io::ErrorKind::TimedOut.into());
            }
            if frame.write(&self.stream)? {
                self.cleanup = None
            }
        }
        Ok(())
    }

    fn receive(&mut self, reply: Reply) -> io::Result<()> {
        let sequence = match &reply {
            Reply::Parked { sequence } => {
                let job = self.active.take().ok_or_else(invalid)?;
                if job.receipt.1 != *sequence
                    || !matches!(job.state, State::Sent)
                    || !job.is_next()
                    || self.parked.len() >= PARKED
                {
                    self.active = Some(job);
                    return Err(invalid());
                }
                self.parked.insert(job.receipt, job);
                return Ok(());
            }
            Reply::Result { sequence, .. }
            | Reply::ToolResult { sequence, .. }
            | Reply::TxResult { sequence, .. } => *sequence,
            Reply::Error {
                kind: Failure::UnknownOutcome,
                ..
            } => return Err(invalid()),
            Reply::Error { sequence, .. } => *sequence,
        };
        let receipt = Receipt(self.epoch, sequence);
        let active = self
            .active
            .as_ref()
            .is_some_and(|job| job.receipt == receipt);
        let job = if active {
            self.active.as_ref()
        } else {
            self.parked.get(&receipt)
        }
        .ok_or_else(invalid)?;
        let completion = match (reply, &job.expected, &job.state) {
            (Reply::Result { outcome, .. }, JobKind::Data(_, expected), State::Sent)
                if expected.matches(&outcome) =>
            {
                Finished::Data(Completion {
                    receipt,
                    result: Ok(outcome),
                })
            }
            (Reply::TxResult { outcome, .. }, JobKind::Tx(expected), State::Sent)
                if expected.matches(&outcome) =>
            {
                Finished::Tx(Completion {
                    receipt,
                    result: Ok(outcome),
                })
            }
            (Reply::ToolResult { outcome, .. }, JobKind::Tool(_, expected), State::Sent)
                if expected.matches(&outcome) =>
            {
                Finished::Tool(Completion {
                    receipt,
                    result: Ok(outcome),
                })
            }
            (
                Reply::Error {
                    kind: Failure::Cancelled,
                    ..
                },
                JobKind::Tx(_) | JobKind::Tool(..),
                State::Sent,
            ) => {
                return Err(invalid());
            }
            (Reply::Error { kind, .. }, _, State::Sent)
            | (
                Reply::Error {
                    kind: kind @ Failure::Cancelled,
                    ..
                },
                _,
                State::Discarded,
            ) => job.error(kind),
            _ => return Err(invalid()),
        };
        if active {
            self.active = None
        } else {
            self.parked.remove(&receipt);
        }
        self.cancels.remove(&receipt);
        self.completion = Some(completion);
        Ok(())
    }
}

impl Job {
    fn is_tx(&self) -> bool {
        self.kind() == Kind::Tx
    }

    fn kind(&self) -> Kind {
        match self.expected {
            JobKind::Data(..) => Kind::Data,
            JobKind::Tool(..) => Kind::Tool,
            JobKind::Tx(_) => Kind::Tx,
        }
    }

    fn is_next(&self) -> bool {
        matches!(self.expected, JobKind::Data(_, Expected::Next { .. }))
    }

    fn lost(&self) -> Failure {
        if matches!(self.state, State::Sent) {
            Failure::UnknownOutcome
        } else {
            Failure::Cancelled
        }
    }

    fn error(&self, error: Failure) -> Finished {
        let receipt = self.receipt;
        match self.kind() {
            Kind::Data => Finished::Data(Completion {
                receipt,
                result: Err(error),
            }),
            Kind::Tool => Finished::Tool(Completion {
                receipt,
                result: Err(error),
            }),
            Kind::Tx => Finished::Tx(Completion {
                receipt,
                result: Err(error),
            }),
        }
    }
}

#[derive(Debug)]
enum ToolExpected {
    Register,
    Search,
    Describe(ko_wire::protocol::tools::ToolName),
}

impl ToolExpected {
    fn matches(&self, result: &ToolResult) -> bool {
        match (self, result) {
            (Self::Register, ToolResult::Registered {})
            | (Self::Search, ToolResult::Found { .. }) => true,
            (Self::Describe(name), ToolResult::Described { contract }) => name == &contract.name,
            _ => false,
        }
    }
}

#[derive(Debug)]
enum TxExpected {
    Begin,
    Execute,
    Commit,
    Rollback,
}

impl TxExpected {
    fn matches(&self, result: &TxResult) -> bool {
        matches!(
            (self, result),
            (Self::Begin, TxResult::Begun)
                | (Self::Execute, TxResult::Executed { .. })
                | (Self::Commit, TxResult::Committed)
                | (Self::Rollback, TxResult::RolledBack)
        )
    }
}

#[derive(Debug)]
enum Expected {
    Define,
    Execute,
    Batch(usize),
    Watch,
    Next {
        watch: Watch,
        after: Option<Version>,
    },
    Unwatch(Watch),
}

impl From<&Operation> for Expected {
    fn from(op: &Operation) -> Self {
        match op {
            Operation::Define { .. } => Self::Define,
            Operation::Execute { .. } => Self::Execute,
            Operation::ExecuteBatch { statements } => Self::Batch(statements.len()),
            Operation::Watch { .. } => Self::Watch,
            Operation::Next { watch, after } => Self::Next {
                watch: *watch,
                after: *after,
            },
            Operation::Unwatch { watch } => Self::Unwatch(*watch),
        }
    }
}

impl Expected {
    fn matches(&self, outcome: &Outcome) -> bool {
        match (self, outcome) {
            (Self::Define, Outcome::Defined {})
            | (Self::Execute, Outcome::Executed { .. })
            | (Self::Watch, Outcome::Reset { .. }) => true,
            (Self::Batch(count), Outcome::Batch { results }) => *count == results.len(),
            (Self::Unwatch(watch), Outcome::Unwatched { watch: returned }) => watch == returned,
            (
                Self::Next { watch, after },
                Outcome::Reset {
                    watch: returned,
                    version,
                    ..
                },
            ) => {
                watch == returned
                    && after.is_none_or(|after| NonZeroU64::from(after) < (*version).into())
            }
            (
                Self::Next { watch, after },
                Outcome::Patch {
                    watch: returned,
                    from,
                    ..
                },
            ) => watch == returned && *after == Some(*from),
            (
                Self::Next { watch, after },
                Outcome::Idle {
                    watch: returned,
                    version,
                },
            ) => watch == returned && *after == Some(*version),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests;
