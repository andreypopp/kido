use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    num::NonZeroU64,
    time::{Duration, Instant},
};

use ko_wire::protocol::tools::{invoke::InvocationId, transaction::Handle};

const MAX_ROOTS: usize = 8;
const MAX_CHILDREN: usize = 31;
const MAX_PARTICIPANTS: usize = 128;
const LIFETIME: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Error {
    Busy,
    Inactive,
    MustAbort,
    Cancelled,
    Aborted,
    UnknownOutcome,
    Storage,
    UnexpectedAck,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Busy => "transaction capacity unavailable",
            Self::Inactive => "inactive transaction frame",
            Self::MustAbort => "transaction frame must abort",
            Self::Cancelled => "transaction operation cancelled before dispatch",
            Self::Aborted => "transaction aborted",
            Self::UnknownOutcome => "transaction outcome unknown",
            Self::Storage => "transaction storage operation failed",
            Self::UnexpectedAck => "unexpected transaction storage acknowledgment",
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct RootKey(NonZeroU64);

impl RootKey {
    pub(super) fn get(self) -> NonZeroU64 {
        self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Operation {
    Begin,
    Execute(u64),
    Commit,
    Rollback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Job {
    root: RootKey,
    operation: Operation,
    deadline: Instant,
}
impl Job {
    pub(super) fn key(self) -> NonZeroU64 {
        self.root.get()
    }

    pub(super) fn deadline(self) -> Instant {
        self.deadline
    }

    pub(super) fn operation(self) -> Operation {
        self.operation
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Ack {
    Began,
    BeginRefused,
    Executed,
    ExecuteRejected,
    Committed,
    RolledBack,
    EndRejected,
    Unconfirmed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Reply {
    Begun(Handle),
    Executed,
    Committed,
    RolledBack,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Effect<T> {
    Storage(Job),
    Reply {
        ticket: T,
        outcome: Result<Reply, Error>,
    },
    Interrupt {
        invocation: InvocationId,
    },
    Unconfirmed(RootKey),
}

#[derive(Debug)]
struct Frame<P> {
    peer: P,
    handle: Handle,
    invocation: Option<InvocationId>,
}

impl<P: Eq> Frame<P> {
    fn matches(&self, peer: P, handle: &Handle) -> bool {
        self.peer == peer && self.handle == *handle
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Dispatch {
    Staged,
    Dispatched,
}

#[derive(Debug)]
struct Pending<T> {
    operation: Operation,
    ticket: Option<T>,
    dispatch: Dispatch,
}

impl<T> Pending<T> {
    fn irrevocable(&self) -> bool {
        matches!(
            (self.operation, self.dispatch),
            (Operation::Rollback, _) | (Operation::Commit, Dispatch::Dispatched)
        )
    }
}

#[derive(Debug)]
enum Phase<T> {
    Pending(Pending<T>),
    Ready,
    Unconfirmed,
}

#[derive(Debug)]
struct Active<P, T> {
    root: Frame<P>,
    children: Vec<Frame<P>>,
    participants: BTreeSet<P>,
    deadline: Instant,
    sequence: u64,
    poisoned: bool,
    phase: Phase<T>,
}

impl<P: Copy + Ord, T: Copy> Active<P, T> {
    fn top(&self) -> &Frame<P> {
        self.children.last().unwrap_or(&self.root)
    }

    fn frames(&self) -> impl Iterator<Item = &Frame<P>> {
        std::iter::once(&self.root).chain(&self.children)
    }

    fn active_frame(&self, peer: P, handle: &Handle) -> bool {
        !self.poisoned && matches!(self.phase, Phase::Ready) && self.top().matches(peer, handle)
    }

    fn matches_pending(&self, job: Job, dispatch: Dispatch) -> bool {
        job.deadline == self.deadline
            && matches!(&self.phase, Phase::Pending(pending)
                if pending.operation == job.operation && pending.dispatch == dispatch)
    }

    fn stage(&mut self, root: RootKey, operation: Operation, ticket: Option<T>) -> Job {
        self.phase = Phase::Pending(Pending {
            operation,
            ticket,
            dispatch: Dispatch::Staged,
        });
        Job {
            root,
            operation,
            deadline: self.deadline,
        }
    }

    fn rollback(&mut self, root: RootKey, effects: &mut Vec<Effect<T>>) {
        effects.push(Effect::Storage(self.stage(root, Operation::Rollback, None)));
    }

    fn needs_deadline(&self) -> bool {
        match &self.phase {
            Phase::Ready => true,
            Phase::Pending(pending) => pending.ticket.is_some() && !pending.irrevocable(),
            Phase::Unconfirmed => false,
        }
    }

    fn unwind(&mut self, effects: &mut Vec<Effect<T>>) {
        effects.extend(self.children.drain(..).rev().filter_map(|child| {
            child
                .invocation
                .map(|invocation| Effect::Interrupt { invocation })
        }));
    }

    fn invalidate(&mut self, root: RootKey, effects: &mut Vec<Effect<T>>) -> bool {
        self.unwind(effects);
        match &mut self.phase {
            Phase::Ready => self.rollback(root, effects),
            Phase::Pending(pending) => {
                if pending.irrevocable() {
                    return true;
                }
                let Some(ticket) = pending.ticket.take() else {
                    return true;
                };
                let error = match pending.dispatch {
                    Dispatch::Staged => Error::Cancelled,
                    Dispatch::Dispatched => Error::Aborted,
                };
                effects.push(Effect::Reply {
                    ticket,
                    outcome: Err(error),
                });
                match (pending.operation, pending.dispatch) {
                    (Operation::Begin, Dispatch::Staged) => return false,
                    (Operation::Execute(_) | Operation::Commit, Dispatch::Staged) => {
                        self.rollback(root, effects)
                    }
                    _ => {}
                }
            }
            Phase::Unconfirmed => {}
        }
        true
    }
}

#[derive(Debug)]
pub(super) struct Transactions<P, T> {
    roots: BTreeMap<RootKey, Active<P, T>>,
    last_key: u64,
}

impl<P: Copy + Ord, T: Copy + Ord> Transactions<P, T> {
    pub(super) fn new() -> Self {
        Self {
            roots: BTreeMap::new(),
            last_key: 0,
        }
    }

    fn mint(&self) -> Result<Handle, Error> {
        let handle = Handle::try_from(ko_sys::entropy::hex(16).map_err(|_| Error::Busy)?)
            .map_err(|_| Error::Busy)?;
        if self.roots.values().any(|tx| {
            std::iter::once(&tx.root)
                .chain(&tx.children)
                .any(|frame| frame.handle == handle)
        }) {
            return Err(Error::Busy);
        }
        Ok(handle)
    }

    pub(super) fn begin(
        &mut self,
        owner: P,
        ticket: T,
        invocation: Option<InvocationId>,
        now: Instant,
    ) -> Result<Job, Error> {
        if self.roots.len() >= MAX_ROOTS {
            return Err(Error::Busy);
        }
        let key = self
            .last_key
            .checked_add(1)
            .and_then(NonZeroU64::new)
            .ok_or(Error::Busy)?;
        let deadline = now.checked_add(LIFETIME).ok_or(Error::Busy)?;
        let handle = self.mint()?;
        let root = RootKey(key);
        let mut tx = Active {
            root: Frame {
                peer: owner,
                handle,
                invocation,
            },
            children: Vec::new(),
            participants: BTreeSet::from([owner]),
            deadline,
            sequence: 0,
            poisoned: false,
            phase: Phase::Ready,
        };
        let job = tx.stage(root, Operation::Begin, Some(ticket));
        self.roots.insert(root, tx);
        self.last_key = key.get();
        Ok(job)
    }

    fn frame(&mut self, peer: P, handle: &Handle) -> Result<(RootKey, &mut Active<P, T>), Error> {
        self.roots
            .iter_mut()
            .find_map(|(&key, tx)| tx.active_frame(peer, handle).then_some((key, tx)))
            .ok_or(Error::Inactive)
    }

    pub(super) fn enter(
        &mut self,
        peer: P,
        handle: &Handle,
        callee: P,
        invocation: InvocationId,
    ) -> Result<Handle, Error> {
        let (key, tx) = self.frame(peer, handle)?;
        if tx.children.len() >= MAX_CHILDREN
            || (tx.participants.len() >= MAX_PARTICIPANTS && !tx.participants.contains(&callee))
        {
            tx.poisoned = true;
            return Err(Error::MustAbort);
        }
        let child = self.mint();
        let tx = self.roots.get_mut(&key).ok_or(Error::Inactive)?;
        let Ok(child) = child else {
            tx.poisoned = true;
            return Err(Error::MustAbort);
        };
        tx.children.push(Frame {
            peer: callee,
            handle: child.clone(),
            invocation: Some(invocation),
        });
        tx.participants.insert(callee);
        Ok(child)
    }

    pub(super) fn leave(
        &mut self,
        peer: P,
        handle: &Handle,
        invocation: &InvocationId,
    ) -> Result<(), Error> {
        let tx = self
            .roots
            .values_mut()
            .find(|tx| {
                std::iter::once(&tx.root)
                    .chain(&tx.children)
                    .zip(&tx.children)
                    .any(|(parent, child)| {
                        parent.matches(peer, handle)
                            && child.invocation.as_ref() == Some(invocation)
                    })
            })
            .ok_or(Error::Inactive)?;
        if tx.poisoned
            || !matches!(tx.phase, Phase::Ready)
            || !tx
                .children
                .last()
                .is_some_and(|child| child.invocation.as_ref() == Some(invocation))
        {
            tx.poisoned = true;
            return Err(Error::MustAbort);
        }
        tx.children.pop();
        Ok(())
    }

    pub(super) fn execute(&mut self, peer: P, handle: &Handle, ticket: T) -> Result<Job, Error> {
        let (root, tx) = self.frame(peer, handle)?;
        let Some(sequence) = tx.sequence.checked_add(1) else {
            tx.poisoned = true;
            return Err(Error::MustAbort);
        };
        tx.sequence = sequence;
        Ok(tx.stage(root, Operation::Execute(sequence), Some(ticket)))
    }

    fn end(
        &mut self,
        peer: P,
        handle: &Handle,
        ticket: T,
        operation: Operation,
    ) -> Result<Job, Error> {
        let (root, tx) = self.frame(peer, handle)?;
        if !tx.children.is_empty() {
            return Err(Error::Inactive);
        }
        Ok(tx.stage(root, operation, Some(ticket)))
    }

    pub(super) fn commit(&mut self, peer: P, handle: &Handle, ticket: T) -> Result<Job, Error> {
        self.end(peer, handle, ticket, Operation::Commit)
    }

    pub(super) fn rollback(&mut self, peer: P, handle: &Handle, ticket: T) -> Result<Job, Error> {
        self.end(peer, handle, ticket, Operation::Rollback)
    }

    pub(super) fn current(&self, job: Job, now: Instant) -> bool {
        self.roots.get(&job.root).is_some_and(|tx| {
            (job.operation == Operation::Rollback || (!tx.poisoned && now < tx.deadline))
                && tx.matches_pending(job, Dispatch::Staged)
        })
    }

    pub(super) fn dispatched(&mut self, job: Job) -> Result<(), Error> {
        let tx = self.roots.get_mut(&job.root).ok_or(Error::Inactive)?;
        if !tx.matches_pending(job, Dispatch::Staged)
            || (tx.poisoned && job.operation != Operation::Rollback)
        {
            return Err(Error::Inactive);
        }
        let Phase::Pending(pending) = &mut tx.phase else {
            return Err(Error::Inactive);
        };
        pending.dispatch = Dispatch::Dispatched;
        Ok(())
    }

    pub(super) fn reject_unsent(&mut self, job: Job) -> Result<Vec<Effect<T>>, Error> {
        let mut effects = Vec::new();
        let Some(tx) = self.roots.get_mut(&job.root) else {
            return Ok(effects);
        };
        if tx.matches_pending(job, Dispatch::Dispatched) {
            return Err(Error::UnexpectedAck);
        }
        if !tx.matches_pending(job, Dispatch::Staged) {
            return Ok(effects);
        }
        if job.operation == Operation::Rollback {
            if let Phase::Pending(Pending {
                ticket: Some(ticket),
                ..
            }) = &tx.phase
            {
                effects.push(Effect::Reply {
                    ticket: *ticket,
                    outcome: Err(Error::UnknownOutcome),
                });
            }
            tx.phase = Phase::Unconfirmed;
            effects.push(Effect::Unconfirmed(job.root));
        } else if !tx.invalidate(job.root, &mut effects) {
            self.roots.remove(&job.root);
        }
        Ok(effects)
    }

    pub(super) fn acknowledge(&mut self, job: Job, ack: Ack) -> Result<Vec<Effect<T>>, Error> {
        let tx = self.roots.get_mut(&job.root).ok_or(Error::UnexpectedAck)?;
        if !tx.matches_pending(job, Dispatch::Dispatched) {
            return Err(Error::UnexpectedAck);
        }
        let Phase::Pending(pending) = &tx.phase else {
            return Err(Error::UnexpectedAck);
        };
        let ticket = pending.ticket;
        let mut effects = Vec::new();
        let (outcome, closed) = match (job.operation, ack) {
            (Operation::Begin, Ack::Began) => (
                ticket.map(|_| Ok(Reply::Begun(tx.root.handle.clone()))),
                false,
            ),
            (Operation::Execute(_), Ack::Executed) => (Some(Ok(Reply::Executed)), false),
            (Operation::Commit, Ack::Committed) => (Some(Ok(Reply::Committed)), true),
            (Operation::Rollback, Ack::RolledBack) => (Some(Ok(Reply::RolledBack)), true),
            (Operation::Begin, Ack::BeginRefused)
            | (Operation::Execute(_), Ack::ExecuteRejected)
            | (Operation::Commit | Operation::Rollback, Ack::EndRejected) => {
                (Some(Err(Error::Storage)), true)
            }
            (_, Ack::Unconfirmed) => {
                tx.unwind(&mut effects);
                tx.phase = Phase::Unconfirmed;
                effects.push(Effect::Unconfirmed(job.root));
                if let Some(ticket) = ticket {
                    effects.push(Effect::Reply {
                        ticket,
                        outcome: Err(Error::UnknownOutcome),
                    });
                }
                return Ok(effects);
            }
            _ => return Err(Error::UnexpectedAck),
        };
        let poisoned = tx.poisoned && !closed;
        if closed {
            tx.unwind(&mut effects);
            self.roots.remove(&job.root);
        } else if ticket.is_some() && !poisoned {
            tx.phase = Phase::Ready;
        } else {
            tx.unwind(&mut effects);
            tx.rollback(job.root, &mut effects);
        }
        if let Some((ticket, outcome)) = ticket.zip(outcome) {
            effects.push(Effect::Reply {
                ticket,
                outcome: if poisoned {
                    Err(Error::Aborted)
                } else {
                    outcome
                },
            });
        }
        Ok(effects)
    }

    fn invalidate(&mut self, matches: impl Fn(&Active<P, T>) -> bool) -> Vec<Effect<T>> {
        let mut effects = Vec::new();
        self.roots
            .retain(|&key, tx| !matches(tx) || tx.invalidate(key, &mut effects));
        effects
    }

    pub(super) fn fail(&mut self, peer: P, handle: &Handle) -> Vec<Effect<T>> {
        self.invalidate(|tx| tx.frames().any(|frame| frame.matches(peer, handle)))
    }

    pub(super) fn frame_ready(&self, peer: P, handle: &Handle) -> bool {
        self.roots.values().any(|tx| tx.active_frame(peer, handle))
    }

    pub(super) fn fail_active(&mut self, peer: P, handle: &Handle) -> Vec<Effect<T>> {
        self.invalidate(|tx| tx.active_frame(peer, handle))
    }

    pub(super) fn veto_commit(&mut self, peer: P, handle: &Handle) -> Vec<Effect<T>> {
        self.invalidate(|tx| tx.root.matches(peer, handle))
    }

    pub(super) fn cancel_request(&mut self, ticket: T) -> Vec<Effect<T>> {
        self.invalidate(
            |tx| matches!(&tx.phase, Phase::Pending(pending) if pending.ticket == Some(ticket)),
        )
    }

    pub(super) fn cancel_invocation(&mut self, invocation: &InvocationId) -> Vec<Effect<T>> {
        self.invalidate(|tx| {
            tx.frames()
                .any(|frame| frame.invocation.as_ref() == Some(invocation))
        })
    }

    pub(super) fn finish_invocation(&mut self, invocation: &InvocationId) -> Vec<Effect<T>> {
        self.invalidate(|tx| {
            tx.root.invocation.as_ref() == Some(invocation)
                && !matches!(
                    &tx.phase,
                    Phase::Pending(Pending {
                        operation: Operation::Commit,
                        dispatch: Dispatch::Dispatched,
                        ..
                    })
                )
        })
    }

    pub(super) fn disconnect(&mut self, peer: P) -> Vec<Effect<T>> {
        self.invalidate(|tx| tx.participants.contains(&peer))
    }

    pub(super) fn expire(&mut self, now: Instant) -> Vec<Effect<T>> {
        self.invalidate(|tx| tx.needs_deadline() && tx.deadline <= now)
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        self.roots
            .values()
            .filter(|tx| tx.needs_deadline())
            .map(|tx| tx.deadline)
            .min()
    }

    pub(super) fn due(&self, now: Instant) -> bool {
        self.deadline().is_some_and(|deadline| deadline <= now)
    }
}

#[cfg(test)]
mod tests;
