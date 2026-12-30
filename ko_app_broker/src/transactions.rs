use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    num::NonZeroU64,
};

use ko_wire::protocol::tools::{ErrorKind, Message, invoke::InvocationId, transaction::Handle};

/// It ends endless recursion.
const MAX_CHILDREN: usize = 256;
/// The open transactions of one connection. It only bounds the memory of a faulty client.
const MAX_OPEN_PER_CONNECTION: usize = 16_384;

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
    /// The transaction closed before its owner ended it.
    Closed(ErrorKind),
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
            Self::Closed(_) => "transaction closed",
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
    read_only: bool,
}
impl Job {
    pub(super) fn key(self) -> NonZeroU64 {
        self.root.get()
    }

    /// Whether the transaction of the job is read-only.
    pub(super) fn read_only(self) -> bool {
        self.read_only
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
    ExecuteRejected(ErrorKind),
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
    /// Stops a dispatched job whose result nobody wants.
    Cancel(Job),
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
    /// Storage holds nothing; the owner has not ended the transaction yet.
    Closed,
    Unconfirmed,
}

#[derive(Debug)]
struct Active<P, T> {
    root: Frame<P>,
    children: Vec<Frame<P>>,
    participants: BTreeSet<P>,
    read_only: bool,
    sequence: u64,
    poisoned: bool,
    phase: Phase<T>,
    /// The first reason which closed the transaction without its owner.
    closed: Option<ErrorKind>,
    /// The text of the statement of the owner which closed the transaction.
    text: Option<Message>,
    /// The end of the owner, which waits until storage confirms the close.
    end: Option<(Operation, T)>,
    /// The owner has the handle.
    begun: bool,
    /// Nobody will end the transaction.
    orphan: bool,
    /// The handles of the frames which `unwind` closed. They stay in the index until the root goes.
    unwound: Vec<Handle>,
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
        matches!(&self.phase, Phase::Pending(pending)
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
            read_only: self.read_only,
        }
    }

    fn rollback(&mut self, root: RootKey, effects: &mut Vec<Effect<T>>) {
        effects.push(Effect::Storage(self.stage(root, Operation::Rollback, None)));
    }

    fn unwind(&mut self, effects: &mut Vec<Effect<T>>) {
        let unwound = &mut self.unwound;
        effects.extend(self.children.drain(..).rev().filter_map(|child| {
            unwound.push(child.handle);
            child
                .invocation
                .map(|invocation| Effect::Interrupt { invocation })
        }));
    }

    fn reply_end(&mut self, effects: &mut Vec<Effect<T>>, unconfirmed: bool) -> bool {
        let Some((operation, ticket)) = self.end.take() else {
            return false;
        };
        let outcome = match operation {
            _ if unconfirmed => Err(Error::UnknownOutcome),
            Operation::Rollback => Ok(Reply::RolledBack),
            Operation::Begin => Err(Error::Aborted),
            _ => Err(Error::Closed(self.closed.unwrap_or(ErrorKind::Cancelled))),
        };
        effects.push(Effect::Reply { ticket, outcome });
        true
    }

    /// Storage holds nothing now. Returns whether the root stays.
    fn settle(&mut self, effects: &mut Vec<Effect<T>>) -> bool {
        self.unwind(effects);
        self.closed.get_or_insert(ErrorKind::Cancelled);
        self.phase = Phase::Closed;
        !self.reply_end(effects, false) && self.begun && !self.orphan
    }

    fn invalidate(&mut self, root: RootKey, effects: &mut Vec<Effect<T>>) -> bool {
        self.unwind(effects);
        match &mut self.phase {
            Phase::Ready => {
                self.closed.get_or_insert(ErrorKind::Cancelled);
                self.rollback(root, effects);
            }
            Phase::Pending(pending) => {
                if pending.irrevocable() {
                    return true;
                }
                self.closed.get_or_insert(ErrorKind::Cancelled);
                let Some(ticket) = pending.ticket.take() else {
                    return true;
                };
                let (operation, dispatch) = (pending.operation, pending.dispatch);
                if operation == Operation::Commit
                    || (operation, dispatch) == (Operation::Begin, Dispatch::Dispatched)
                {
                    // An end, and a begin which runs, get their reply after the close.
                    self.end = Some((operation, ticket));
                } else {
                    let error = match dispatch {
                        Dispatch::Staged => Error::Cancelled,
                        Dispatch::Dispatched => Error::Aborted,
                    };
                    effects.push(Effect::Reply {
                        ticket,
                        outcome: Err(error),
                    });
                }
                if dispatch == Dispatch::Dispatched
                    && matches!(operation, Operation::Begin | Operation::Execute(_))
                {
                    effects.push(Effect::Cancel(Job {
                        root,
                        operation,
                        read_only: self.read_only,
                    }));
                }
                match (operation, dispatch) {
                    (Operation::Begin, Dispatch::Staged) => return false,
                    (Operation::Execute(_) | Operation::Commit, Dispatch::Staged) => {
                        self.rollback(root, effects)
                    }
                    _ => {}
                }
            }
            Phase::Closed => return !self.orphan,
            Phase::Unconfirmed => {}
        }
        true
    }
}

#[derive(Debug)]
pub(super) struct Transactions<P, T> {
    roots: BTreeMap<RootKey, Active<P, T>>,
    /// The root of each handle, also of the handles of children.
    handles: BTreeMap<String, RootKey>,
    /// The number of roots of each owner.
    open: BTreeMap<P, usize>,
    /// The root of each invocation which began one.
    invocations: BTreeMap<String, RootKey>,
    /// `MAX_OPEN_PER_CONNECTION`, except in a test.
    limit: usize,
    last_key: u64,
}

impl<P: Copy + Ord, T: Copy + Ord> Transactions<P, T> {
    pub(super) fn new() -> Self {
        Self {
            roots: BTreeMap::new(),
            handles: BTreeMap::new(),
            open: BTreeMap::new(),
            invocations: BTreeMap::new(),
            limit: MAX_OPEN_PER_CONNECTION,
            last_key: 0,
        }
    }

    fn mint(&self) -> Result<Handle, Error> {
        let handle = Handle::try_from(ko_sys::entropy::hex(16).map_err(|_| Error::Busy)?)
            .map_err(|_| Error::Busy)?;
        if self.handles.contains_key(handle.as_ref()) {
            return Err(Error::Busy);
        }
        Ok(handle)
    }

    pub(super) fn begin(
        &mut self,
        owner: P,
        ticket: T,
        invocation: Option<InvocationId>,
        read_only: bool,
    ) -> Result<Job, Error> {
        // One invocation has one transaction at a time.
        if invocation
            .as_ref()
            .is_some_and(|invocation| self.invocations.contains_key(invocation.as_ref()))
        {
            return Err(Error::Inactive);
        }
        if self
            .open
            .get(&owner)
            .is_some_and(|&open| open >= self.limit)
        {
            return Err(Error::Busy);
        }
        let key = self
            .last_key
            .checked_add(1)
            .and_then(NonZeroU64::new)
            .ok_or(Error::Busy)?;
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
            read_only,
            sequence: 0,
            poisoned: false,
            phase: Phase::Ready,
            closed: None,
            text: None,
            end: None,
            begun: false,
            orphan: false,
            unwound: Vec::new(),
        };
        let job = tx.stage(root, Operation::Begin, Some(ticket));
        self.handles
            .insert(tx.root.handle.as_ref().to_owned(), root);
        if let Some(invocation) = &tx.root.invocation {
            self.invocations
                .insert(invocation.as_ref().to_owned(), root);
        }
        let open = self.open.entry(owner).or_default();
        *open = open.saturating_add(1);
        self.roots.insert(root, tx);
        self.last_key = key.get();
        Ok(job)
    }

    /// The root of the transaction which has a frame with this handle, or had one.
    fn root(&self, handle: &Handle) -> Option<(RootKey, &Active<P, T>)> {
        let &key = self.handles.get(handle.as_ref())?;
        Some((key, self.roots.get(&key)?))
    }

    /// The transaction whose owner has this handle.
    fn owned(&self, peer: P, handle: &Handle) -> Option<&Active<P, T>> {
        let (_, tx) = self.root(handle)?;
        tx.root.matches(peer, handle).then_some(tx)
    }

    fn remove(&mut self, root: RootKey) {
        let Some(tx) = self.roots.remove(&root) else {
            return;
        };
        for handle in tx.frames().map(|frame| &frame.handle).chain(&tx.unwound) {
            self.handles.remove(handle.as_ref());
        }
        if let Some(invocation) = &tx.root.invocation {
            self.invocations.remove(invocation.as_ref());
        }
        if let Some(open) = self.open.get_mut(&tx.root.peer) {
            *open = open.saturating_sub(1);
            if *open == 0 {
                self.open.remove(&tx.root.peer);
            }
        }
    }

    fn frame(&mut self, peer: P, handle: &Handle) -> Result<(RootKey, &mut Active<P, T>), Error> {
        let &key = self.handles.get(handle.as_ref()).ok_or(Error::Inactive)?;
        self.roots
            .get_mut(&key)
            .filter(|tx| tx.active_frame(peer, handle))
            .map(|tx| (key, tx))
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
        if tx.children.len() >= MAX_CHILDREN {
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
        self.handles.insert(child.as_ref().to_owned(), key);
        Ok(child)
    }

    pub(super) fn leave(
        &mut self,
        peer: P,
        handle: &Handle,
        invocation: &InvocationId,
    ) -> Result<(), Error> {
        let &key = self.handles.get(handle.as_ref()).ok_or(Error::Inactive)?;
        let tx = self
            .roots
            .get_mut(&key)
            .filter(|tx| {
                tx.frames().zip(&tx.children).any(|(parent, child)| {
                    parent.matches(peer, handle) && child.invocation.as_ref() == Some(invocation)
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
        if let Some(child) = tx.children.pop() {
            self.handles.remove(child.handle.as_ref());
        }
        Ok(())
    }

    /// Why the transaction of this owner closed, if it did.
    pub(super) fn closed(&self, peer: P, handle: &Handle) -> Option<ErrorKind> {
        self.owned(peer, handle).and_then(|tx| tx.closed)
    }

    /// The text of the own statement which closed the transaction of this owner.
    pub(super) fn text(&self, peer: P, handle: &Handle) -> Option<&Message> {
        self.owned(peer, handle).and_then(|tx| tx.text.as_ref())
    }

    /// The kind which the failed call in this frame replies with: its transaction closed, so
    /// nothing was saved. `None` if the transaction goes on, or storage could not confirm.
    pub(super) fn call_close(&self, peer: P, handle: &Handle) -> Option<ErrorKind> {
        let Some((_, tx)) = self
            .root(handle)
            .filter(|(_, tx)| tx.frames().any(|frame| frame.matches(peer, handle)))
        else {
            return Some(ErrorKind::Cancelled);
        };
        match tx.phase {
            Phase::Unconfirmed => None,
            Phase::Closed => tx.closed,
            // The close still runs.
            _ => tx.closed.map(|_| ErrorKind::Cancelled),
        }
    }

    pub(super) fn execute(&mut self, peer: P, handle: &Handle, ticket: T) -> Result<Job, Error> {
        if let Some(kind) = self.closed(peer, handle) {
            return Err(Error::Closed(kind));
        }
        let (root, tx) = self.frame(peer, handle)?;
        let Some(sequence) = tx.sequence.checked_add(1) else {
            tx.poisoned = true;
            return Err(Error::MustAbort);
        };
        tx.sequence = sequence;
        Ok(tx.stage(root, Operation::Execute(sequence), Some(ticket)))
    }

    /// The one end of the owner. It returns the storage job, or `None` when the
    /// reply is in the effects or follows the close which runs.
    fn end(
        &mut self,
        peer: P,
        handle: &Handle,
        ticket: T,
        operation: Operation,
    ) -> Result<(Option<Job>, Vec<Effect<T>>), Error> {
        let &root = self.handles.get(handle.as_ref()).ok_or(Error::Inactive)?;
        let tx = self
            .roots
            .get_mut(&root)
            .filter(|tx| tx.root.matches(peer, handle))
            .ok_or(Error::Inactive)?;
        let ending = matches!(&tx.phase, Phase::Pending(pending)
            if pending.ticket.is_some()
                && matches!(pending.operation, Operation::Commit | Operation::Rollback));
        if tx.end.is_some() || ending {
            return Err(Error::Inactive);
        }
        if matches!(tx.phase, Phase::Unconfirmed) {
            return Err(Error::UnknownOutcome);
        }
        if tx.active_frame(peer, handle) && tx.children.is_empty() {
            return Ok((Some(tx.stage(root, operation, Some(ticket))), Vec::new()));
        }
        tx.closed.get_or_insert(match operation {
            Operation::Commit if !tx.poisoned => ErrorKind::Refused,
            _ => ErrorKind::Cancelled,
        });
        let mut effects = Vec::new();
        tx.end = Some((operation, ticket));
        let keep = if matches!(tx.phase, Phase::Closed) {
            tx.settle(&mut effects)
        } else {
            tx.invalidate(root, &mut effects)
        };
        if !keep {
            self.remove(root);
        }
        Ok((None, effects))
    }

    pub(super) fn commit(
        &mut self,
        peer: P,
        handle: &Handle,
        ticket: T,
    ) -> Result<(Option<Job>, Vec<Effect<T>>), Error> {
        self.end(peer, handle, ticket, Operation::Commit)
    }

    pub(super) fn rollback(
        &mut self,
        peer: P,
        handle: &Handle,
        ticket: T,
    ) -> Result<(Option<Job>, Vec<Effect<T>>), Error> {
        self.end(peer, handle, ticket, Operation::Rollback)
    }

    pub(super) fn current(&self, job: Job) -> bool {
        self.roots.get(&job.root).is_some_and(|tx| {
            (job.operation == Operation::Rollback || !tx.poisoned)
                && tx.matches_pending(job, Dispatch::Staged)
        })
    }

    pub(super) fn is_dispatched(&self, job: Job) -> bool {
        self.roots
            .get(&job.root)
            .is_some_and(|tx| tx.matches_pending(job, Dispatch::Dispatched))
    }

    /// Whether this frame is in a transaction which holds the write lock.
    pub(super) fn writes(&self, peer: P, handle: &Handle) -> bool {
        self.root(handle).is_some_and(|(_, tx)| {
            !tx.read_only && tx.begun && tx.frames().any(|frame| frame.matches(peer, handle))
        })
    }

    /// Whether the transaction of an active frame is read-only.
    pub(super) fn frame_read_only(&self, peer: P, handle: &Handle) -> bool {
        self.root(handle)
            .is_some_and(|(_, tx)| tx.read_only && tx.active_frame(peer, handle))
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
            tx.reply_end(&mut effects, true);
            tx.phase = Phase::Unconfirmed;
            effects.push(Effect::Unconfirmed(job.root));
        } else if !tx.invalidate(job.root, &mut effects) {
            self.remove(job.root);
        }
        Ok(effects)
    }

    /// Keeps the text of a rejected statement, before its acknowledge. A statement of a nested
    /// tool leaves none: its text is not for the owner.
    pub(super) fn keep_text(&mut self, job: Job, text: Message) {
        if let Some(tx) = self.roots.get_mut(&job.root)
            && tx.closed.is_none()
            && tx.children.is_empty()
        {
            tx.text = Some(text);
        }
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
        let reply = |effects: &mut Vec<Effect<T>>, outcome| {
            if let Some(ticket) = ticket {
                effects.push(Effect::Reply { ticket, outcome });
            }
        };
        let keep = match (job.operation, ack) {
            (Operation::Begin, Ack::Began) if ticket.is_some() && !tx.poisoned => {
                tx.begun = true;
                tx.phase = Phase::Ready;
                reply(&mut effects, Ok(Reply::Begun(tx.root.handle.clone())));
                true
            }
            (Operation::Execute(_), Ack::Executed) if ticket.is_some() && !tx.poisoned => {
                tx.phase = Phase::Ready;
                reply(&mut effects, Ok(Reply::Executed));
                true
            }
            // Nobody wants this result, or the frames are invalid.
            (Operation::Begin, Ack::Began) | (Operation::Execute(_), Ack::Executed) => {
                tx.closed.get_or_insert(ErrorKind::Cancelled);
                tx.unwind(&mut effects);
                tx.rollback(job.root, &mut effects);
                reply(&mut effects, Err(Error::Aborted));
                true
            }
            (Operation::Commit, Ack::Committed) => {
                tx.unwind(&mut effects);
                reply(&mut effects, Ok(Reply::Committed));
                false
            }
            (Operation::Rollback, Ack::RolledBack) if ticket.is_none() => tx.settle(&mut effects),
            (Operation::Rollback, Ack::RolledBack) => {
                tx.unwind(&mut effects);
                reply(&mut effects, Ok(Reply::RolledBack));
                false
            }
            (Operation::Execute(_), Ack::ExecuteRejected(kind)) => {
                tx.closed.get_or_insert(kind);
                tx.unwind(&mut effects);
                reply(&mut effects, Err(Error::Storage));
                tx.settle(&mut effects)
            }
            (Operation::Begin, Ack::BeginRefused)
            | (Operation::Commit | Operation::Rollback, Ack::EndRejected) => {
                tx.unwind(&mut effects);
                reply(&mut effects, Err(Error::Storage));
                tx.reply_end(&mut effects, false);
                false
            }
            (_, Ack::Unconfirmed) => {
                tx.unwind(&mut effects);
                tx.phase = Phase::Unconfirmed;
                effects.push(Effect::Unconfirmed(job.root));
                reply(&mut effects, Err(Error::UnknownOutcome));
                tx.reply_end(&mut effects, true);
                true
            }
            _ => return Err(Error::UnexpectedAck),
        };
        if !keep {
            self.remove(job.root);
        }
        Ok(effects)
    }

    fn invalidate(&mut self, matches: impl Fn(&Active<P, T>) -> bool) -> Vec<Effect<T>> {
        let mut effects = Vec::new();
        let mut gone = Vec::new();
        for (&key, tx) in &mut self.roots {
            if matches(tx) && !tx.invalidate(key, &mut effects) {
                gone.push(key);
            }
        }
        for key in gone {
            self.remove(key);
        }
        effects
    }

    /// `invalidate` for one root, which an index found.
    fn invalidate_root(
        &mut self,
        key: Option<RootKey>,
        matches: impl Fn(&Active<P, T>) -> bool,
    ) -> Vec<Effect<T>> {
        let mut effects = Vec::new();
        if let Some(key) = key
            && let Some(tx) = self.roots.get_mut(&key)
            && matches(tx)
            && !tx.invalidate(key, &mut effects)
        {
            self.remove(key);
        }
        effects
    }

    fn key(&self, handle: &Handle) -> Option<RootKey> {
        self.handles.get(handle.as_ref()).copied()
    }

    pub(super) fn fail(&mut self, peer: P, handle: &Handle) -> Vec<Effect<T>> {
        self.invalidate_root(self.key(handle), |tx| {
            tx.frames().any(|frame| frame.matches(peer, handle))
        })
    }

    pub(super) fn frame_ready(&self, peer: P, handle: &Handle) -> bool {
        self.root(handle)
            .is_some_and(|(_, tx)| tx.active_frame(peer, handle))
    }

    pub(super) fn fail_active(&mut self, peer: P, handle: &Handle) -> Vec<Effect<T>> {
        self.invalidate_root(self.key(handle), |tx| tx.active_frame(peer, handle))
    }

    /// The owner cancelled its queued commit, so it sends no other end.
    pub(super) fn veto_commit(&mut self, peer: P, handle: &Handle) -> Vec<Effect<T>> {
        let key = self.key(handle);
        if let Some(tx) = key.and_then(|key| self.roots.get_mut(&key))
            && tx.root.matches(peer, handle)
        {
            tx.orphan = true;
        }
        self.invalidate_root(key, |tx| tx.root.matches(peer, handle))
    }

    fn orphan(&mut self, matches: impl Fn(&Active<P, T>) -> bool) {
        for tx in self.roots.values_mut().filter(|tx| matches(tx)) {
            tx.orphan = true;
        }
    }

    pub(super) fn cancel_request(&mut self, ticket: T) -> Vec<Effect<T>> {
        self.invalidate(
            |tx| matches!(&tx.phase, Phase::Pending(pending) if pending.ticket == Some(ticket)),
        )
    }

    pub(super) fn cancel_invocation(&mut self, invocation: &InvocationId) -> Vec<Effect<T>> {
        self.orphan(|tx| tx.root.invocation.as_ref() == Some(invocation));
        self.invalidate(|tx| {
            tx.frames()
                .any(|frame| frame.invocation.as_ref() == Some(invocation))
        })
    }

    pub(super) fn finish_invocation(&mut self, invocation: &InvocationId) -> Vec<Effect<T>> {
        let key = self.invocations.get(invocation.as_ref()).copied();
        if let Some(tx) = key.and_then(|key| self.roots.get_mut(&key)) {
            tx.orphan = true;
        }
        self.invalidate_root(key, |tx| {
            !matches!(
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
        self.orphan(|tx| tx.root.peer == peer);
        self.invalidate(|tx| tx.participants.contains(&peer))
    }
}

#[cfg(test)]
mod tests;
