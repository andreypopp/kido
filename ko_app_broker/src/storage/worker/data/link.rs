use ko_wire::protocol::tools::Message;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io;
use std::num::NonZeroU64;
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use ko_sys::event::Interest;
use ko_wire::protocol::tools::{
    Service,
    data::{Cell, FunctionRows, Operation, Outcome, TableChange, Version, Watch},
};

use super::frame::{Input, Output};
use super::{
    Command, Failure, Refused, Reply, Request, ToolOp, ToolResult, TxOp, TxResult, WATCH_CALL,
    checked_command, invalid,
};

static EPOCH: AtomicU64 = AtomicU64::new(1);
const PEERS: usize = 128;
/// The storage process keeps each request until its job ends or parks. No new request is taken
/// while the requests that it keeps have this many bytes. A rollback is always taken.
const HELD: usize = 64 * 1024 * 1024;
/// The time for a record that is partly sent or partly received.
const FRAME_TIME: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(10);
const PONG_TIME: Duration = Duration::from_secs(30);
/// Replies that one turn reads.
const RECORDS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Receipt(NonZeroU64, NonZeroU64);

impl Receipt {
    /// Whether this is the call of a view, which has no job.
    pub(crate) fn of_watch(self) -> bool {
        self.1.get() & WATCH_CALL != 0
    }
}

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
    /// The text of a statement error.
    pub message: Option<Message>,
}

/// A job which waits for the rows of a table function.
#[derive(Debug)]
pub(crate) struct FunctionCall {
    pub(crate) receipt: Receipt,
    pub(crate) caller: Service,
    pub(crate) owner: Service,
    /// The name without the service.
    pub(crate) function: String,
    pub(crate) args: Vec<Cell>,
}

/// A job which waits for the service of a source table.
#[derive(Debug)]
pub(crate) struct SourceWrite {
    pub(crate) receipt: Receipt,
    pub(crate) owner: Service,
    pub(crate) change: TableChange,
}

#[derive(Debug)]
struct Job {
    receipt: Receipt,
    expected: JobKind,
    /// The end of the wait for `go`.
    cancelled: bool,
    /// Zero after `Parked`.
    bytes: usize,
    state: State,
}

#[derive(Debug)]
enum JobKind {
    Data(PeerHandle, Expected),
    Tool(PeerHandle, ToolExpected),
    Tx(NonZeroU64, TxExpected),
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
    /// The prepare record is not started.
    Queued(Output),
    Writing,
    Prepared,
    /// A `cancel` or `retire` record ends the job: it gets no `go`.
    Discarded,
    /// The first byte of `go` is sent.
    Sent,
    Parked,
}

#[derive(Debug)]
struct Record {
    output: Output,
    end: Instant,
    /// The job of a prepare record.
    prepare: Option<Receipt>,
}

#[derive(Debug)]
pub struct DataLink {
    stream: UnixStream,
    epoch: NonZeroU64,
    sequence: u64,
    generation: u64,
    /// `None` is the supervisor's own peer.
    peers: BTreeMap<PeerHandle, Option<Service>>,
    jobs: BTreeMap<Receipt, Job>,
    writing: Option<Record>,
    control: VecDeque<Request>,
    /// One job at a time holds the write lock, so at most one `Write` is here.
    write: Option<SourceWrite>,
    calls: VecDeque<FunctionCall>,
    /// The calls of views which are gone.
    stopped: VecDeque<Receipt>,
    prepares: VecDeque<Receipt>,
    prepared: BTreeSet<Receipt>,
    /// Bytes of the requests of the jobs that did not end or park.
    held: usize,
    /// `HELD`, except in a test.
    limit: usize,
    /// A `go` waits for room in the socket.
    go_blocked: bool,
    input: Input,
    completions: VecDeque<Finished>,
    dispatched: VecDeque<Receipt>,
    /// The control socket waits for a reply.
    catalog: bool,
    /// The caller cannot take a tool completion now.
    tools_held: bool,
    ping: Option<Heartbeat>,
    pings: u64,
    ping_every: Duration,
    pong_time: Duration,
    failed: bool,
}

#[derive(Debug)]
struct Heartbeat {
    send: Instant,
    /// Set while a sent ping has no `pong`.
    fail: Option<Instant>,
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
            jobs: BTreeMap::new(),
            writing: None,
            control: VecDeque::new(),
            write: None,
            calls: VecDeque::new(),
            stopped: VecDeque::new(),
            prepares: VecDeque::new(),
            prepared: BTreeSet::new(),
            held: 0,
            limit: HELD,
            tools_held: false,
            go_blocked: false,
            input: Input::default(),
            completions: VecDeque::new(),
            dispatched: VecDeque::new(),
            catalog: false,
            ping: None,
            pings: 0,
            ping_every: PING_EVERY,
            pong_time: PONG_TIME,
            failed: false,
        })
    }

    #[cfg(test)]
    pub(crate) fn hold_at_most(&mut self, bytes: usize) {
        self.limit = bytes;
    }

    #[cfg(test)]
    pub(crate) fn fixture(stream: UnixStream) -> io::Result<Self> {
        Self::new(stream)
    }

    #[cfg(test)]
    pub(crate) fn heartbeat(&mut self, every: Duration, fail: Duration) {
        (self.ping_every, self.pong_time) = (every, fail);
    }

    pub fn open_peer(&mut self, actor: Service) -> io::Result<PeerHandle> {
        self.insert_peer(Some(actor))
    }

    /// A peer without an actor: the worker takes only a read of the tables from it.
    pub(crate) fn open_own_peer(&mut self) -> io::Result<PeerHandle> {
        self.insert_peer(None)
    }

    fn insert_peer(&mut self, actor: Option<Service>) -> io::Result<PeerHandle> {
        let clients = self.peers.values().filter(|actor| actor.is_some()).count();
        if self.failed || actor.is_some() && clients >= PEERS {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let peer = PeerHandle(self.epoch, next(&mut self.generation)?);
        self.peers.insert(peer, actor);
        Ok(peer)
    }

    pub fn capacity(&self) -> bool {
        !self.failed && self.held < self.limit
    }

    #[cfg(test)]
    pub(in crate::storage) fn parked(&self, receipt: Receipt) -> bool {
        self.jobs
            .get(&receipt)
            .is_some_and(|job| matches!(job.state, State::Parked))
    }

    /// A held tool completion does not make `deadline` now.
    pub(crate) fn hold_tools(&mut self, hold: bool) {
        self.tools_held = hold;
    }

    /// Whether the control socket waits for a reply, which also needs the heartbeat.
    pub(crate) fn watch_catalog(&mut self, outstanding: bool) {
        self.catalog = outstanding;
    }

    pub fn submit(&mut self, peer: PeerHandle, op: Operation) -> io::Result<Receipt> {
        let actor = self
            .peers
            .get(&peer)
            .cloned()
            .flatten()
            .ok_or_else(invalid)?;
        op.validate().map_err(|_| invalid())?;
        let expected = Expected::of(&op).ok_or_else(invalid)?;
        self.stage(JobKind::Data(peer, expected), |sequence| Request::Prepare {
            sequence,
            peer: peer.1,
            actor,
            op,
        })
    }

    pub(crate) fn submit_tool(&mut self, peer: PeerHandle, op: ToolOp) -> io::Result<Receipt> {
        let actor = self.peers.get(&peer).ok_or_else(invalid)?.clone();
        let expected = match &op {
            ToolOp::Register { .. } => ToolExpected::Register,
            ToolOp::Search { .. } => ToolExpected::Search,
            ToolOp::Describe { name } => ToolExpected::Describe(name.clone()),
            ToolOp::Tables { .. } => ToolExpected::Tables,
            ToolOp::DescribeTable { name } => ToolExpected::DescribeTable(name.clone()),
        };
        self.stage(JobKind::Tool(peer, expected), |sequence| {
            Request::PrepareTool {
                sequence,
                peer: peer.1,
                actor,
                op,
            }
        })
    }

    pub(crate) fn submit_tx(&mut self, key: NonZeroU64, op: TxOp) -> io::Result<Receipt> {
        let (expected, op) = match op {
            TxOp::Begin { read_only } => (TxExpected::Begin, TxOp::Begin { read_only }),
            TxOp::Execute { actor, command } => {
                let rows = matches!(command, Command::Rows(_));
                let command = checked_command(command).map_err(|_| invalid())?;
                (
                    TxExpected::Execute { rows },
                    TxOp::Execute { actor, command },
                )
            }
            TxOp::Commit => (TxExpected::Commit, TxOp::Commit),
            TxOp::Rollback => (TxExpected::Rollback, TxOp::Rollback),
        };
        self.stage(JobKind::Tx(key, expected), |sequence| Request::PrepareTx {
            sequence,
            key,
            op,
        })
    }

    fn stage(
        &mut self,
        expected: JobKind,
        request: impl FnOnce(NonZeroU64) -> Request,
    ) -> io::Result<Receipt> {
        // The limit must not stop the holder of the write lock, for which the others wait. The
        // caller admits no statement of a read transaction above the limit.
        let holder = matches!(
            expected,
            JobKind::Tx(
                _,
                TxExpected::Execute { .. } | TxExpected::Commit | TxExpected::Rollback
            )
        );
        if self.failed || !holder && !self.capacity() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let receipt = Receipt(self.epoch, next(&mut self.sequence)?);
        let output = Output::record(&request(receipt.1))?;
        let bytes = output.len();
        self.held = self.held.saturating_add(bytes);
        self.prepares.push_back(receipt);
        self.jobs.insert(
            receipt,
            Job {
                receipt,
                expected,
                bytes,
                cancelled: false,
                state: State::Queued(output),
            },
        );
        Ok(receipt)
    }

    pub fn cancel(&mut self, receipt: Receipt) -> io::Result<()> {
        let Some(job) = self.jobs.get_mut(&receipt) else {
            return Ok(());
        };
        if std::mem::replace(&mut job.cancelled, true) {
            return Ok(());
        }
        match &job.state {
            State::Queued(_) => self.drop_queued(receipt),
            State::Prepared => self.discard(receipt),
            State::Sent | State::Parked
                if !matches!(
                    job.expected,
                    JobKind::Tx(_, TxExpected::Commit | TxExpected::Rollback)
                ) =>
            {
                self.control
                    .push_back(Request::Cancel { target: receipt.1 })
            }
            State::Writing | State::Discarded | State::Sent | State::Parked => (),
        }
        Ok(())
    }

    pub(crate) fn take_write(&mut self) -> Option<SourceWrite> {
        self.write.take()
    }

    /// Answers a write. A job which ended takes no answer.
    pub(crate) fn settle(&mut self, receipt: Receipt, refused: Option<Refused>) {
        if self.jobs.contains_key(&receipt) {
            self.control.push_back(Request::Settle {
                sequence: receipt.1,
                refused,
            });
        }
    }

    pub(crate) fn take_call(&mut self) -> Option<FunctionCall> {
        self.calls.pop_front()
    }

    pub(crate) fn take_stopped(&mut self) -> Option<Receipt> {
        self.stopped.pop_front()
    }

    /// Answers a call. A job which ended takes no answer.
    pub(crate) fn called(&mut self, receipt: Receipt, answer: Result<FunctionRows, Refused>) {
        if receipt.of_watch() || self.jobs.contains_key(&receipt) {
            self.control.push_back(Request::Called {
                sequence: receipt.1,
                answer,
            });
        }
    }

    pub fn retire_peer(&mut self, peer: PeerHandle) -> io::Result<()> {
        if self.peers.remove(&peer).is_none() {
            return Ok(());
        }
        let jobs: Vec<_> = self
            .jobs
            .values()
            .filter(|job| job.peer() == Some(peer))
            .map(|job| job.receipt)
            .collect();
        for receipt in jobs {
            let Some(job) = self.jobs.get_mut(&receipt) else {
                continue;
            };
            job.cancelled = true;
            match job.state {
                State::Queued(_) => self.drop_queued(receipt),
                State::Prepared => {
                    job.state = State::Discarded;
                    self.prepared.remove(&receipt);
                }
                _ => (),
            }
        }
        self.control.push_back(Request::Retire { peer: peer.1 });
        Ok(())
    }

    /// Ends a job of which no byte is sent.
    fn drop_queued(&mut self, receipt: Receipt) {
        let Some(job) = self.jobs.remove(&receipt) else {
            return;
        };
        self.held = self.held.saturating_sub(job.bytes);
        self.prepares.retain(|queued| *queued != receipt);
        self.completions
            .push_back(job.error(Failure::Cancelled, None));
    }

    fn discard(&mut self, receipt: Receipt) {
        if let Some(job) = self.jobs.get_mut(&receipt) {
            job.state = State::Discarded;
            self.prepared.remove(&receipt);
            self.control
                .push_back(Request::Cancel { target: receipt.1 });
        }
    }

    pub fn interest(&self) -> Interest {
        if self.failed {
            return Interest::of(false, false);
        }
        let write = self.writing.is_some()
            || !self.control.is_empty()
            || !self.prepares.is_empty()
            || self.go_blocked;
        Interest::of(true, write)
    }

    pub fn deadline(&self) -> Option<Instant> {
        let heartbeat = self
            .ping
            .as_ref()
            .map(|ping| ping.fail.map_or(ping.send, |fail| ping.send.min(fail)));
        let outstanding = self.ping.is_some() != self.outstanding();
        [
            heartbeat,
            self.writing.as_ref().map(|record| record.end),
            self.input.deadline(),
            (self.input.buffered()
                || self
                    .completions
                    .iter()
                    .any(|done| !(self.tools_held && matches!(done, Finished::Tool(_))))
                || !self.dispatched.is_empty()
                || self.write.is_some()
                || !self.calls.is_empty()
                || !self.stopped.is_empty()
                || outstanding)
                .then(Instant::now),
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
        self.completions
            .iter()
            .any(|finished| matches!(finished, Finished::Tool(_)))
            || self.failed && self.jobs.values().any(|job| job.kind() == Kind::Tool)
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
        // A transaction reports its dispatch before its completion.
        if kind == Kind::Tx && !self.dispatched.is_empty() {
            return None;
        }
        if let Some(index) = self.completions.iter().position(|finished| {
            kind == match finished {
                Finished::Data(_) => Kind::Data,
                Finished::Tool(_) => Kind::Tool,
                Finished::Tx(_) => Kind::Tx,
            }
        }) {
            return self.completions.remove(index);
        }
        if !self.failed {
            return None;
        }
        let receipt = self
            .jobs
            .values()
            .find(|job| job.kind() == kind)
            .map(|job| job.receipt)?;
        let job = self.jobs.remove(&receipt)?;
        Some(job.error(job.lost(), None))
    }

    pub(crate) fn take_dispatched(&mut self) -> Option<Receipt> {
        self.dispatched.pop_front()
    }

    pub(crate) fn fail(&mut self) {
        self.failed = true;
    }

    pub(crate) fn receive_available(&mut self) -> io::Result<bool> {
        if self.failed {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let pending = self.input.pending_bytes();
        let mut received = false;
        for _ in 0..RECORDS {
            let Some(reply) = self.input.record(&self.stream, FRAME_TIME)? else {
                break;
            };
            self.receive(reply)?;
            received = true;
        }
        Ok(received || self.input.pending_bytes() != pending)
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

    fn outstanding(&self) -> bool {
        self.catalog || !self.jobs.is_empty()
    }

    fn advance(
        &mut self,
        now: Instant,
        verify: &mut impl FnMut(Receipt) -> io::Result<Dispatch>,
    ) -> io::Result<()> {
        if self.failed {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        self.receive_available()?;
        self.heartbeat_due(now)?;
        self.write(now, verify)
    }

    fn heartbeat_due(&mut self, now: Instant) -> io::Result<()> {
        if !self.outstanding() {
            self.ping = None;
            return Ok(());
        }
        let after = |time: Duration| now.checked_add(time).ok_or_else(invalid);
        let Some(ping) = &mut self.ping else {
            self.ping = Some(Heartbeat {
                send: after(self.ping_every)?,
                fail: None,
            });
            return Ok(());
        };
        if ping.fail.is_some_and(|fail| fail <= now) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        if ping.send <= now {
            ping.send = after(self.ping_every)?;
            if ping.fail.is_none() {
                ping.fail = Some(after(self.pong_time)?);
            }
            self.control.push_back(Request::Ping {
                sequence: next(&mut self.pings)?,
            });
        }
        Ok(())
    }

    /// Writes until the socket takes no more. A `cancel`, `retire` or `ping` goes first, then
    /// each `go`, then the prepare records.
    fn write(
        &mut self,
        now: Instant,
        verify: &mut impl FnMut(Receipt) -> io::Result<Dispatch>,
    ) -> io::Result<()> {
        loop {
            if let Some(record) = &mut self.writing {
                if !record.output.write(&self.stream)? {
                    if record.end <= now {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                    return Ok(());
                }
                let prepare = record.prepare;
                self.writing = None;
                if let Some(receipt) = prepare {
                    self.written(receipt);
                }
                continue;
            }
            if let Some(request) = self.control.pop_front() {
                self.writing = Some(Record {
                    output: Output::record(&request)?,
                    end: super::super::until(FRAME_TIME)?,
                    prepare: None,
                });
            } else if !self.go(verify)? {
                let Some(receipt) = self.prepares.pop_front() else {
                    return Ok(());
                };
                let job = self.jobs.get_mut(&receipt).ok_or_else(invalid)?;
                let State::Queued(output) = std::mem::replace(&mut job.state, State::Writing)
                else {
                    return Err(invalid());
                };
                self.writing = Some(Record {
                    output,
                    end: super::super::until(FRAME_TIME)?,
                    prepare: Some(receipt),
                });
            } else if self.go_blocked {
                return Ok(());
            }
        }
    }

    fn written(&mut self, receipt: Receipt) {
        // A reply for an unfinished record is refused, so the job is still there.
        if let Some(job) = self.jobs.get_mut(&receipt) {
            job.state = State::Prepared;
            self.prepared.insert(receipt);
            if job.cancelled {
                if job
                    .peer()
                    .is_some_and(|peer| !self.peers.contains_key(&peer))
                {
                    // The `retire` record ends it.
                    job.state = State::Discarded;
                    self.prepared.remove(&receipt);
                } else {
                    self.discard(receipt);
                }
            }
        }
    }

    /// Verifies the first prepared job that can start and sends its `go`. Returns `false` if no
    /// job was verified, and sets `go_blocked` if the socket takes no byte.
    fn go(&mut self, verify: &mut impl FnMut(Receipt) -> io::Result<Dispatch>) -> io::Result<bool> {
        self.go_blocked = false;
        // A job that waits for the lease holds back the later jobs of its peer.
        let mut waiting = BTreeSet::new();
        let prepared: Vec<_> = self.prepared.iter().copied().collect();
        for receipt in prepared {
            let job = self.jobs.get(&receipt).ok_or_else(invalid)?;
            let lane = job.lane();
            if waiting.contains(&lane) {
                continue;
            }
            let decision = verify(receipt)?;
            match decision {
                Dispatch::Pending => {
                    waiting.insert(lane);
                    continue;
                }
                Dispatch::Live => (),
                _ => {
                    if let Some(job) = self.jobs.get_mut(&receipt) {
                        job.cancelled = true;
                    }
                    self.discard(receipt);
                    return Ok(true);
                }
            }
            let mut output = Output::record(&Request::Go {
                sequence: receipt.1,
            })?;
            let done = output.write(&self.stream)?;
            if !output.started() {
                self.go_blocked = true;
                return Ok(true);
            }
            let job = self.jobs.get_mut(&receipt).ok_or_else(invalid)?;
            job.state = State::Sent;
            if job.is_tx() {
                self.dispatched.push_back(receipt);
            }
            self.prepared.remove(&receipt);
            if !done {
                self.writing = Some(Record {
                    output,
                    end: super::super::until(FRAME_TIME)?,
                    prepare: None,
                });
            }
            return Ok(true);
        }
        Ok(false)
    }

    /// The job of a record which asks a service: a sent statement, or also a commit.
    fn asking(&self, receipt: Receipt, commit: bool) -> io::Result<&Job> {
        let job = self.jobs.get(&receipt).ok_or_else(invalid)?;
        let asks = match job.expected {
            JobKind::Data(_, ref expected) => {
                matches!(expected, Expected::Execute | Expected::Batch(_))
            }
            JobKind::Tx(_, TxExpected::Commit) => commit,
            _ => false,
        };
        if !matches!(job.state, State::Sent) || !asks {
            return Err(invalid());
        }
        Ok(job)
    }

    fn receive(&mut self, reply: Reply) -> io::Result<()> {
        if let Reply::Write {
            sequence,
            owner,
            change,
        } = reply
        {
            let receipt = Receipt(self.epoch, sequence);
            self.asking(receipt, true)?;
            let write = SourceWrite {
                receipt,
                owner,
                change,
            };
            if self.write.replace(write).is_some() {
                return Err(invalid());
            }
            return Ok(());
        }
        if let Reply::StopCall { sequence } = reply {
            let receipt = Receipt(self.epoch, sequence);
            if !receipt.of_watch() {
                return Err(invalid());
            }
            self.stopped.push_back(receipt);
            return Ok(());
        }
        if let Reply::Call {
            sequence,
            caller,
            owner,
            function,
            args,
        } = reply
        {
            let receipt = Receipt(self.epoch, sequence);
            if !receipt.of_watch() {
                self.asking(receipt, false)?;
            }
            self.calls.push_back(FunctionCall {
                receipt,
                caller,
                owner,
                function,
                args,
            });
            return Ok(());
        }
        let sequence = match &reply {
            Reply::Write { .. } | Reply::Call { .. } | Reply::StopCall { .. } => {
                return Err(invalid());
            }
            Reply::Pong { sequence } => {
                if sequence.get() > self.pings {
                    return Err(invalid());
                }
                if let Some(ping) = &mut self.ping {
                    ping.fail = None;
                }
                return Ok(());
            }
            Reply::Parked { sequence } => {
                let receipt = Receipt(self.epoch, *sequence);
                let job = self.jobs.get_mut(&receipt).ok_or_else(invalid)?;
                if !matches!(job.state, State::Sent) || !job.can_park() {
                    return Err(invalid());
                }
                job.state = State::Parked;
                self.held = self.held.saturating_sub(std::mem::take(&mut job.bytes));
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
        let job = self.jobs.get(&receipt).ok_or_else(invalid)?;
        let sent = matches!(job.state, State::Sent | State::Parked);
        let completion = match (reply, &job.expected) {
            (Reply::Result { outcome, .. }, JobKind::Data(_, expected))
                if sent && expected.matches(&outcome) =>
            {
                Finished::Data(Completion {
                    receipt,
                    result: Ok(outcome),
                    message: None,
                })
            }
            (Reply::TxResult { outcome, .. }, JobKind::Tx(_, expected))
                if sent && expected.matches(&outcome) =>
            {
                Finished::Tx(Completion {
                    receipt,
                    result: Ok(outcome),
                    message: None,
                })
            }
            (Reply::ToolResult { outcome, .. }, JobKind::Tool(_, expected))
                if sent && expected.matches(&outcome) =>
            {
                Finished::Tool(Completion {
                    receipt,
                    result: Ok(outcome),
                    message: None,
                })
            }
            (
                Reply::Error {
                    kind: Failure::Cancelled,
                    ..
                },
                JobKind::Tx(_, TxExpected::Commit | TxExpected::Rollback),
            ) if sent => return Err(invalid()),
            (Reply::Error { kind, message, .. }, _) if sent => job.error(kind, message),
            (
                Reply::Error {
                    kind: kind @ Failure::Cancelled,
                    ..
                },
                _,
            ) if matches!(job.state, State::Discarded) => job.error(kind, None),
            _ => return Err(invalid()),
        };
        if let Some(job) = self.jobs.remove(&receipt) {
            self.held = self.held.saturating_sub(job.bytes);
        }
        // A job which ended takes no answer.
        self.write.take_if(|write| write.receipt == receipt);
        self.calls.retain(|call| call.receipt != receipt);
        self.completions.push_back(completion);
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
            JobKind::Tx(..) => Kind::Tx,
        }
    }

    fn peer(&self) -> Option<PeerHandle> {
        match self.expected {
            JobKind::Data(peer, _) | JobKind::Tool(peer, _) => Some(peer),
            JobKind::Tx(..) => None,
        }
    }

    /// The peer or the transaction: its jobs get their `go` in order.
    fn lane(&self) -> (Option<PeerHandle>, Option<NonZeroU64>) {
        match self.expected {
            JobKind::Tx(key, _) => (None, Some(key)),
            _ => (self.peer(), None),
        }
    }

    /// A `Watch` or a `Next` waits for its result without a place on the link.
    fn can_park(&self) -> bool {
        matches!(
            self.expected,
            JobKind::Data(_, Expected::Next { .. } | Expected::Watch)
        )
    }

    fn lost(&self) -> Failure {
        if matches!(self.state, State::Sent | State::Parked) {
            Failure::UnknownOutcome
        } else {
            Failure::Cancelled
        }
    }

    fn error(&self, error: Failure, message: Option<Message>) -> Finished {
        let receipt = self.receipt;
        match self.kind() {
            Kind::Data => Finished::Data(Completion {
                receipt,
                result: Err(error),
                message,
            }),
            Kind::Tool => Finished::Tool(Completion {
                receipt,
                result: Err(error),
                message,
            }),
            Kind::Tx => Finished::Tx(Completion {
                receipt,
                result: Err(error),
                message,
            }),
        }
    }
}

#[derive(Debug)]
enum ToolExpected {
    Register,
    Search,
    Describe(ko_wire::protocol::tools::ToolName),
    Tables,
    DescribeTable(ko_wire::protocol::tools::tables::TableName),
}

impl ToolExpected {
    fn matches(&self, result: &ToolResult) -> bool {
        match (self, result) {
            (Self::Register, ToolResult::Registered {})
            | (Self::Search, ToolResult::Found { .. })
            | (Self::Tables, ToolResult::Tables { .. }) => true,
            (Self::DescribeTable(name), ToolResult::Table { table }) => {
                crate::TableName::from(name.as_ref().as_str()).is(table.name.as_ref())
            }
            (Self::Describe(name), ToolResult::Described { contract }) => name == &contract.name,
            _ => false,
        }
    }
}

#[derive(Debug)]
enum TxExpected {
    Begin,
    Execute { rows: bool },
    Commit,
    Rollback,
}

impl TxExpected {
    fn matches(&self, result: &TxResult) -> bool {
        matches!(
            (self, result),
            (Self::Begin, TxResult::Begun)
                | (
                    Self::Execute { rows: false },
                    TxResult::Executed {
                        outcome: Outcome::Executed { .. }
                    }
                )
                | (
                    Self::Execute { rows: true },
                    TxResult::Executed {
                        outcome: Outcome::Rows {}
                    }
                )
                | (Self::Commit, TxResult::Committed)
                | (Self::Rollback, TxResult::RolledBack)
        )
    }
}

#[derive(Debug)]
enum Expected {
    Define,
    Changed,
    Rows,
    Migrate,
    Execute,
    Batch(usize),
    Watch,
    Next {
        watch: Watch,
        after: Option<Version>,
    },
    Unwatch(Watch),
}

impl Expected {
    /// `None` for a read of tables: it goes with `submit_tool`.
    fn of(op: &Operation) -> Option<Self> {
        Some(match op {
            Operation::Define { .. } | Operation::Functions { .. } => Self::Define,
            Operation::Rows { .. } => Self::Rows,
            Operation::Migrate { .. } => Self::Migrate,
            Operation::Execute { .. } => Self::Execute,
            Operation::ExecuteBatch { statements } => Self::Batch(statements.len()),
            Operation::Watch { .. } => Self::Watch,
            Operation::Next { watch, after } => Self::Next {
                watch: *watch,
                after: *after,
            },
            Operation::Unwatch { watch } => Self::Unwatch(*watch),
            Operation::Changed { .. } => Self::Changed,
            Operation::Tables { .. } | Operation::DescribeTable { .. } => return None,
        })
    }

    fn matches(&self, outcome: &Outcome) -> bool {
        match (self, outcome) {
            (Self::Define, Outcome::Defined {})
            | (Self::Changed, Outcome::Changed {})
            | (Self::Rows, Outcome::Rows {})
            | (Self::Migrate, Outcome::Migrated { .. })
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
