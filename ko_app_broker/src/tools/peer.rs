use super::data::DataReply;
use std::collections::{BTreeSet, VecDeque};
use std::io::{self, Write};
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use ko_sys::event::{Interest, Token};
use ko_wire::ids::PaneId;
use ko_wire::protocol::tools::{
    ClientHello, ErrorKind, FrameLimit, Message, Reply, Request, RequestId, ServerHello, Service,
    ServiceRowFields, data, data::Operation, invoke, transaction,
};

use super::{Call, DataCall, PeerKey, Proof, Ticket, data::DataOp, message};
use crate::invocations::RegistrationBatch;
use crate::lease::{Lease, Membership};
use crate::storage::data::TABLES_TOO_LARGE;
use crate::storage::data::ToolResult;

pub(super) const PRE_AUTH_BYTES: usize = FrameLimit::PreAuth.bytes();
pub(super) const FRAME_BYTES: usize = FrameLimit::Established.bytes();
pub(super) const IO_BYTES: usize = 64 * 1024;
/// The open requests of one connection. It only stops a faulty client: the SDK sends fewer.
pub(super) const ACTIVE: usize = 16_384;
use super::transaction::Request as TxRequest;

const CONTROL_BYTES: usize = 8 * 1024;
/// The room for the replies which one frame can cause. A frame waits in the socket without it.
const CONTROL_ROOM: usize = 1024;
const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub(super) enum Phase {
    Hello,
    Proof(Work<Proof>),
    Fresh,
    Enrolled(Service),
    Catalog(Work<Call>),
    Authenticating(ServiceRowFields),
    Live(ServiceRowFields),
    Closed,
    ClosingLive,
}

impl Phase {
    pub(super) fn established(&self) -> bool {
        matches!(
            self,
            Self::Authenticating(_) | Self::Live(_) | Self::ClosingLive
        )
    }
}

#[derive(Debug)]
pub(super) enum Work<T> {
    Queued(T),
    Running(Ticket),
}

#[derive(Debug)]
pub(super) enum Input {
    Hello(ClientHello),
    Request(Request),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Access {
    Pane(PaneId, Membership),
    Host(Membership),
}

impl Access {
    fn current(self, lease: &Lease) -> bool {
        let (pane, membership) = match self {
            Self::Pane(pane, membership) => (pane, membership),
            Self::Host(membership) => (lease.owner(), membership),
        };
        lease.membership(pane) == Some(membership)
    }
}

pub(super) struct Peer {
    pub(super) stream: UnixStream,
    pub(super) token: Token,
    pub(super) phase: Phase,
    pub(super) access: Option<Access>,
    pub(super) deadline: Option<Instant>,
    pub(super) last: Option<RequestId>,
    pub(super) connection: Option<ko_wire::protocol::tools::ConnectionId>,
    input: Vec<u8>,
    consumed: usize,
    scanned: usize,
    partial: Option<Instant>,
    pending: VecDeque<Pending>,
    /// The bytes of the frames in `pending`.
    pending_bytes: usize,
    output: VecDeque<Output>,
    data: Option<DataPeer>,
    pub(super) key: Option<PeerKey>,
}

impl std::fmt::Debug for Peer {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Peer")
            .field("token", &self.token)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
struct DataPeer {
    taken: Vec<Taken>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cancel {
    None,
    Requested,
    Reported,
}

#[derive(Debug)]
struct Taken {
    ticket: Ticket,
    id: RequestId,
    cancel: Cancel,
    kind: TakenKind,
}

#[derive(Debug)]
enum TakenKind {
    Data { watch: bool },
    Tool(Option<RegistrationBatch<PeerKey>>),
}

#[derive(Debug)]
struct Output {
    bytes: Vec<u8>,
    written: usize,
    deadline: Option<Instant>,
    kind: OutputKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutputKind {
    Serial,
    Ordinary,
    Data,
    Cancelled,
    Ack,
    Invocation(Credit),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Credit {
    Call,
    Invoke,
    Interrupt,
    Return,
    RefusedReturn,
    /// The `Write` and `Fetch` events of the broker and the replies to their `return`: places of
    /// their own, as calls which wait for the database or for rows hold places of their callers.
    Broker,
}

impl LiveOp {
    fn bytes(&self) -> usize {
        match self {
            Self::Data { bytes, .. }
            | Self::Invoke { bytes, .. }
            | Self::Transaction { bytes, .. } => *bytes,
            Self::Ready | Self::List => 0,
        }
    }
}

impl OutputKind {
    fn reserved(self) -> bool {
        matches!(self, Self::Cancelled | Self::Ack | Self::Invocation(_))
    }
}

#[derive(Debug)]
struct Pending {
    id: RequestId,
    op: LiveOp,
}

#[derive(Debug)]
pub(super) enum LiveOp {
    Ready,
    List,
    Data {
        op: Box<DataOp>,
        bytes: usize,
    },
    Invoke {
        op: Box<invoke::Operation>,
        tx: Option<transaction::Handle>,
        bytes: usize,
    },
    Transaction {
        op: super::transaction::Request,
        bytes: usize,
    },
}

impl Peer {
    pub(super) fn new(stream: UnixStream, token: Token) -> Self {
        Self {
            stream,
            token,
            phase: Phase::Hello,
            access: None,
            deadline: Instant::now().checked_add(Duration::from_secs(5)),
            last: None,
            connection: None,
            input: Vec::new(),
            consumed: 0,
            scanned: 0,
            partial: None,
            pending: VecDeque::new(),
            pending_bytes: 0,
            output: VecDeque::new(),
            data: None,
            key: None,
        }
    }

    fn eligible(&self, lease: &Lease) -> bool {
        (!matches!(self.phase, Phase::Closed | Phase::ClosingLive) || !self.output.is_empty())
            && self.access.is_none_or(|access| access.current(lease))
            && self
                .next_deadline()
                .is_none_or(|deadline| Instant::now() < deadline)
    }

    pub(super) fn current(&self, lease: &Lease) -> bool {
        self.eligible(lease) && !ko_sys::sock::peer_closed(self.stream.as_fd())
    }

    pub(super) fn quiet(&mut self, lease: &Lease) -> bool {
        if self.eligible(lease)
            && matches!(ko_sys::fd::read(self.stream.as_fd(), &mut [0]), Err(error) if error.kind() == io::ErrorKind::WouldBlock)
        {
            return true;
        }
        self.revoke();
        false
    }

    pub(super) fn interest(&self) -> Interest {
        Interest::of(
            !matches!(self.phase, Phase::Closed | Phase::ClosingLive) && self.reading(),
            !self.output.is_empty(),
        )
    }

    pub(super) fn mux(&self) -> bool {
        matches!(self.phase, Phase::Live(_))
    }

    pub(super) fn serial(&self) -> bool {
        !self.phase.established() || matches!(self.phase, Phase::Authenticating(_))
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        [
            self.deadline,
            self.partial,
            self.output.front().and_then(|out| out.deadline),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    pub(super) fn buffered(&self) -> bool {
        self.mux()
            && self.reading()
            && self
                .input
                .get(self.scanned..)
                .is_some_and(|tail| tail.contains(&b'\n'))
    }

    pub(super) fn dispatchable(&self) -> bool {
        self.next().is_some_and(|op| match op {
            LiveOp::Data { .. } => false,
            LiveOp::Transaction { op, .. } => matches!(
                op,
                TxRequest::Control(transaction::Operation::Rollback { .. })
            ),
            _ => true,
        })
    }

    pub(super) fn data_ready(&self) -> bool {
        matches!(self.next(), Some(LiveOp::Data { .. }))
    }

    pub(super) fn rollback_ready(&self) -> bool {
        matches!(
            self.next(),
            Some(LiveOp::Transaction {
                op: TxRequest::Control(transaction::Operation::Rollback { .. }),
                ..
            })
        )
    }

    pub(super) fn transaction_ready(&self) -> bool {
        matches!(self.next(), Some(LiveOp::Transaction { op, .. })
            if !matches!(op, TxRequest::Control(transaction::Operation::Rollback { .. })))
    }

    fn next(&self) -> Option<&LiveOp> {
        self.pending.get(self.next_index()?).map(|job| &job.op)
    }

    /// The request which runs next. A registration which waits for the write lock holds back
    /// all but the requests of open transactions, which can hold that lock.
    fn next_index(&self) -> Option<usize> {
        if !self.idle() {
            return None;
        }
        let registering = self.data.as_ref().is_some_and(|data| {
            data.taken
                .iter()
                .any(|job| matches!(job.kind, TakenKind::Tool(Some(_))))
        });
        if registering {
            self.passing(|_| true)
        } else {
            (!self.pending.is_empty()).then_some(0)
        }
    }

    /// The first queued request of an open transaction which `admits` takes and which has no
    /// earlier request of its transaction before it.
    pub(super) fn passing(&self, admits: impl Fn(&LiveOp) -> bool) -> Option<usize> {
        let mut held = BTreeSet::new();
        for (index, job) in self.pending.iter().enumerate() {
            let tx = match &job.op {
                LiveOp::Transaction { op, .. } => match op {
                    TxRequest::Control(
                        transaction::Operation::Commit { tx }
                        | transaction::Operation::Rollback { tx },
                    )
                    | TxRequest::Execute { tx, .. } => tx,
                    TxRequest::Control(transaction::Operation::Begin { .. }) => continue,
                },
                LiveOp::Invoke { tx: Some(tx), .. } => tx,
                _ => continue,
            };
            if !held.contains(tx.as_ref()) {
                if admits(&job.op) {
                    return Some(index);
                }
                held.insert(tx.as_ref());
            }
        }
        None
    }

    /// Whether the peer can give work now.
    pub(super) fn idle(&self) -> bool {
        self.mux() && !self.buffered() && self.output.iter().all(|out| out.kind.reserved())
    }

    pub(super) fn take_at(&mut self, index: usize) -> Option<(RequestId, LiveOp)> {
        self.remove_pending(index).map(|job| (job.id, job.op))
    }

    fn remove_pending(&mut self, index: usize) -> Option<Pending> {
        let job = self.pending.remove(index)?;
        self.pending_bytes = self.pending_bytes.saturating_sub(job.op.bytes());
        Some(job)
    }

    fn clear_pending(&mut self) {
        self.pending.clear();
        self.pending_bytes = 0;
    }

    pub(super) fn queued(&self, id: &RequestId) -> Option<&LiveOp> {
        self.pending
            .iter()
            .find(|job| &job.id == id)
            .map(|job| &job.op)
    }

    pub(super) fn ordinary(&self) -> usize {
        self.pending
            .len()
            .saturating_add(self.data.as_ref().map_or(0, |data| data.taken.len()))
            .saturating_add(
                self.output
                    .iter()
                    .filter(|out| {
                        matches!(
                            out.kind,
                            OutputKind::Ordinary
                                | OutputKind::Data
                                | OutputKind::Cancelled
                                | OutputKind::Invocation(Credit::Call)
                        )
                    })
                    .count(),
            )
    }

    pub(super) fn admit(&mut self, id: RequestId, op: LiveOp) -> io::Result<()> {
        if self.ordinary() >= ACTIVE {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        if matches!(
            op,
            LiveOp::Data { .. } | LiveOp::Invoke { .. } | LiveOp::Transaction { .. }
        ) && self.consumed > 0
        {
            self.input = self
                .input
                .get(self.consumed..)
                .ok_or(io::ErrorKind::InvalidData)?
                .to_vec();
            self.scanned = self.scanned.saturating_sub(self.consumed);
            self.consumed = 0;
        }
        // A request waits for as long as its work takes, also for the write lock.
        self.pending_bytes = self.pending_bytes.saturating_add(op.bytes());
        self.pending.push_back(Pending { id, op });
        Ok(())
    }

    pub(super) fn take_work(&mut self) -> Option<(RequestId, LiveOp)> {
        let index = self.next_index()?;
        self.take_at(index)
    }

    pub(super) fn take_data(&mut self, ticket: Ticket) -> Option<DataCall> {
        let key = self.key?;
        let Phase::Live(row) = &self.phase else {
            return None;
        };
        let actor = Service {
            id: row.id.clone(),
            name: row.name.clone(),
        };
        let Pending {
            op: LiveOp::Data { .. },
            ..
        } = self.pending.front()?
        else {
            return None;
        };
        let Pending {
            id,
            op: LiveOp::Data { op, .. },
            ..
        } = self.remove_pending(0)?
        else {
            return None;
        };
        let data = self
            .data
            .get_or_insert_with(|| DataPeer { taken: Vec::new() });
        data.taken.push(Taken {
            ticket,
            id,
            cancel: Cancel::None,
            kind: match op.as_ref() {
                DataOp::Data(op) => TakenKind::Data {
                    watch: matches!(op, Operation::Watch { .. }),
                },
                DataOp::Tool(_) => TakenKind::Tool(None),
            },
        });
        Some(DataCall {
            ticket,
            peer: key,
            actor,
            op: *op,
        })
    }

    pub(super) fn data_key(&self) -> Option<PeerKey> {
        self.data.as_ref()?;
        self.key
    }

    pub(super) fn retire_data(&mut self) -> Option<PeerKey> {
        self.data.take()?;
        self.key
    }

    pub(super) fn data_current(&self, ticket: Ticket) -> bool {
        self.mux()
            && self.data.as_ref().is_some_and(|data| {
                data.taken
                    .iter()
                    .any(|job| job.ticket == ticket && job.cancel == Cancel::None)
            })
    }

    pub(super) fn has_data(&self, ticket: Ticket) -> bool {
        self.mux()
            && self
                .data
                .as_ref()
                .is_some_and(|data| data.taken.iter().any(|job| job.ticket == ticket))
    }

    pub(super) fn take_data_cancel(&mut self) -> Option<Ticket> {
        let job = self
            .data
            .as_mut()?
            .taken
            .iter_mut()
            .find(|job| job.cancel == Cancel::Requested)?;
        job.cancel = Cancel::Reported;
        Some(job.ticket)
    }

    pub(super) fn hold_registration(
        &mut self,
        ticket: Ticket,
        batch: RegistrationBatch<PeerKey>,
    ) -> io::Result<()> {
        let job = self
            .data
            .as_mut()
            .and_then(|data| data.taken.iter_mut().find(|job| job.ticket == ticket))
            .ok_or(io::ErrorKind::InvalidData)?;
        if !matches!(job.kind, TakenKind::Tool(None)) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        job.kind = TakenKind::Tool(Some(batch));
        Ok(())
    }

    fn take_completed(&mut self, ticket: Ticket) -> io::Result<Taken> {
        let taken = &mut self.data.as_mut().ok_or(io::ErrorKind::InvalidData)?.taken;
        let index = taken
            .iter()
            .position(|job| job.ticket == ticket)
            .ok_or(io::ErrorKind::InvalidData)?;
        Ok(taken.swap_remove(index))
    }

    pub(super) fn complete_tool(
        &mut self,
        ticket: Ticket,
        result: Result<ToolResult, (ErrorKind, Option<Message>)>,
        room: usize,
    ) -> io::Result<Option<RegistrationBatch<PeerKey>>> {
        let job = self.take_completed(ticket)?;
        let TakenKind::Tool(reservation) = job.kind else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        let mut batch = None;
        let listed = matches!(result, Ok(ToolResult::Tables { .. }));
        let invoked = |outcome| Reply::Invoke {
            id: job.id.clone(),
            outcome,
        };
        let data = |outcome| Reply::Data {
            id: job.id.clone(),
            outcome,
        };
        let outcome = match result {
            Ok(ToolResult::Registered {}) if job.cancel != Cancel::None => {
                Err((ErrorKind::Cancelled, None))
            }
            Ok(ToolResult::Registered {}) => {
                batch = Some(reservation.ok_or(io::ErrorKind::InvalidData)?);
                Ok(invoked(invoke::Outcome::Registered {}))
            }
            Ok(ToolResult::Found { tools }) => Ok(invoked(invoke::Outcome::Found { tools })),
            Ok(ToolResult::Described { contract }) => {
                Ok(invoked(invoke::Outcome::Described { contract }))
            }
            Ok(ToolResult::Tables { tables }) => Ok(data(data::Outcome::Tables { tables })),
            Ok(ToolResult::Table { table }) => Ok(data(data::Outcome::Table {
                table: Box::new(table),
            })),
            Err(refused) => Err(refused),
        };
        let reply = match outcome {
            Ok(reply) => reply,
            Err((kind, text)) => Reply::Error {
                id: job.id.clone(),
                kind,
                message: match text {
                    Some(text) => text,
                    None => message(kind)?,
                },
            },
        };
        match self.data_reply(&reply, room) {
            Err(error) if batch.is_none() && error.kind() == io::ErrorKind::WouldBlock => {
                let kind = ErrorKind::Busy;
                self.data_reply(
                    &Reply::Error {
                        id: job.id,
                        kind,
                        message: if listed {
                            Message::try_from(TABLES_TOO_LARGE.to_owned())
                                .map_err(io::Error::other)?
                        } else {
                            message(kind)?
                        },
                    },
                    room,
                )?;
            }
            result => result?,
        }
        Ok(batch)
    }

    pub(super) fn complete_data(
        &mut self,
        ticket: Ticket,
        result: DataReply,
        room: usize,
    ) -> io::Result<bool> {
        let job = self.take_completed(ticket)?;
        let TakenKind::Data { watch } = job.kind else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        let reclaim = watch && job.cancel != Cancel::None && result.is_ok();
        let result = if reclaim {
            Err((ErrorKind::Cancelled, None))
        } else {
            result
        };
        let reply = match result {
            Ok(outcome) => Reply::Data {
                id: job.id,
                outcome,
            },
            Err((kind, text)) => Reply::Error {
                id: job.id,
                kind,
                message: match text {
                    Some(text) => text,
                    None => message(kind)?,
                },
            },
        };
        self.data_reply(&reply, room)?;
        Ok(!reclaim)
    }

    pub(super) fn close_after_reply(&mut self) {
        self.clear_pending();
        self.phase = if self.phase.established() {
            Phase::ClosingLive
        } else {
            Phase::Closed
        };
    }

    #[cfg(test)]
    pub(super) fn next_work(&self) -> Option<&RequestId> {
        self.pending.front().map(|job| &job.id)
    }

    pub(super) fn cancel(&mut self, id: RequestId, target: RequestId) -> io::Result<()> {
        if let Some(index) = self.pending.iter().position(|job| job.id == target) {
            let kind = ErrorKind::Cancelled;
            self.queue_control(
                &Reply::Error {
                    id: target,
                    kind,
                    message: message(kind)?,
                },
                OutputKind::Cancelled,
            )?;
            self.remove_pending(index);
        } else if let Some(job) = self
            .data
            .as_mut()
            .and_then(|data| data.taken.iter_mut().find(|job| job.id == target))
            && job.cancel == Cancel::None
        {
            job.cancel = Cancel::Requested;
        }
        self.queue_control(&Reply::CancelAck { id }, OutputKind::Ack)
    }

    #[cfg(test)]
    pub(super) fn controls(&self) -> usize {
        self.output
            .iter()
            .filter(|out| out.kind == OutputKind::Ack)
            .count()
    }

    pub(super) fn ordinary_budget(&self, remaining: usize) -> usize {
        remaining
            .saturating_sub(self.output_charge())
            .min(FRAME_BYTES)
    }

    pub(super) fn queued_input_fits(&self, budget: usize) -> bool {
        self.input_bytes() <= budget && self.pending_bytes <= budget.saturating_sub(CONTROL_BYTES)
    }

    fn limit(&self) -> FrameLimit {
        if self.serial() {
            FrameLimit::PreAuth
        } else {
            FrameLimit::Established
        }
    }

    pub(super) fn input_bytes(&self) -> usize {
        self.input.capacity().saturating_add(self.pending_bytes)
    }

    pub(super) fn output_charge(&self) -> usize {
        self.output
            .iter()
            .filter(|out| !out.kind.reserved())
            .map(|out| out.bytes.capacity())
            .sum::<usize>()
            .saturating_add(CONTROL_BYTES)
    }

    pub(super) fn revoke(&mut self) {
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
        self.output.clear();
        self.clear_pending();
        self.input = Vec::new();
        self.phase = Phase::Closed;
    }

    pub(super) fn read(&mut self, budget: usize) -> io::Result<Option<Input>> {
        let mut buf = [0; 4096];
        let max = PRE_AUTH_BYTES.min(budget);
        for _ in 0..16 {
            let count = match ko_sys::fd::read(self.stream.as_fd(), &mut buf) {
                Ok(0) => return Err(io::ErrorKind::BrokenPipe.into()),
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => return Err(error),
            };
            if !self.output.is_empty()
                || matches!(
                    self.phase,
                    Phase::Proof(_) | Phase::Catalog(_) | Phase::Closed | Phase::ClosingLive
                )
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if self.deadline.is_none() {
                self.deadline = Instant::now().checked_add(Duration::from_secs(10));
            }
            let data = buf.get(..count).ok_or(io::ErrorKind::InvalidData)?;
            let end = data.iter().position(|&byte| byte == b'\n');
            if end.is_some_and(|index| index.saturating_add(1) != count) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.append(data, max)?;
            if end.is_some() {
                match ko_sys::fd::read(self.stream.as_fd(), &mut [0]) {
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                    _ => return Err(io::ErrorKind::InvalidData.into()),
                }
                let frame = std::mem::take(&mut self.input);
                return match self.phase {
                    Phase::Hello => ClientHello::decode(&frame).map(Input::Hello),
                    _ => Request::decode(&frame, self.limit()).map(Input::Request),
                }
                .map(Some)
                .map_err(|_| io::ErrorKind::InvalidData.into());
            }
            if self.input.len() == max {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
        Ok(None)
    }

    pub(super) fn read_live(
        &mut self,
        budget: usize,
        allowance: &mut usize,
    ) -> io::Result<Option<(Request, usize)>> {
        if !self.reading() {
            return Ok(None);
        }
        let max = FRAME_BYTES.min(budget.saturating_sub(self.pending_bytes));
        loop {
            let tail = self
                .input
                .get(self.scanned..)
                .ok_or(io::ErrorKind::InvalidData)?;
            if let Some(index) = tail.iter().position(|&byte| byte == b'\n') {
                let end = self.scanned.saturating_add(index).saturating_add(1);
                let line = self
                    .input
                    .get(self.consumed..end)
                    .ok_or(io::ErrorKind::InvalidData)?;
                let bytes = line.len();
                if bytes > max {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                let request = Request::decode(line, FrameLimit::Established)
                    .map_err(|_| io::ErrorKind::InvalidData)?;
                self.consumed = end;
                self.scanned = end;
                if end == self.input.len() {
                    self.input = Vec::new();
                    self.consumed = 0;
                    self.scanned = 0;
                    self.partial = None;
                } else {
                    self.partial = Instant::now().checked_add(TIMEOUT);
                }
                return Ok(Some((request, bytes)));
            }
            self.scanned = self.input.len();
            let remaining = self.input.len().saturating_sub(self.consumed);
            if remaining > 0 && remaining >= max {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let mut chunk = [0; 4096];
            let size = chunk
                .len()
                .min(*allowance)
                .min(max.saturating_sub(remaining));
            if size == 0 {
                return Ok(None);
            }
            let chunk = chunk.get_mut(..size).ok_or(io::ErrorKind::InvalidData)?;
            let count = match ko_sys::fd::read(self.stream.as_fd(), chunk) {
                Ok(0) => return Err(io::ErrorKind::BrokenPipe.into()),
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(None),
                Err(error) => return Err(error),
            };
            *allowance = allowance.saturating_sub(count);
            if remaining == 0 {
                self.partial = Instant::now().checked_add(TIMEOUT);
            }
            if self.consumed > 0 {
                self.input.copy_within(self.consumed.., 0);
                self.input.truncate(remaining);
                self.consumed = 0;
                self.scanned = remaining;
            }
            self.append(chunk.get(..count).ok_or(io::ErrorKind::InvalidData)?, max)?;
        }
    }

    fn append(&mut self, bytes: &[u8], max: usize) -> io::Result<()> {
        let len = self.input.len().saturating_add(bytes.len());
        if len > max {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if self.input.capacity() < len {
            let size = self.input.capacity().saturating_mul(2).max(len).min(max);
            self.input
                .reserve_exact(size.saturating_sub(self.input.len()));
        }
        self.input.extend_from_slice(bytes);
        Ok(())
    }

    pub(super) fn hello(&mut self, frame: &ServerHello, budget: usize) -> io::Result<()> {
        self.queue(
            frame.encode().map_err(io::Error::other)?,
            budget,
            OutputKind::Serial,
        )
    }

    pub(super) fn reply(&mut self, frame: &Reply, budget: usize) -> io::Result<()> {
        let kind = if self.serial() {
            OutputKind::Serial
        } else {
            OutputKind::Ordinary
        };
        self.queue_reply(frame, budget, kind)
    }

    pub(super) fn data_reply(&mut self, frame: &Reply, budget: usize) -> io::Result<()> {
        self.queue_reply(frame, budget, OutputKind::Data)
    }

    fn queue_reply(&mut self, frame: &Reply, budget: usize, kind: OutputKind) -> io::Result<()> {
        self.queue(
            frame.encode(self.limit()).map_err(io::Error::other)?,
            budget,
            kind,
        )
    }

    pub(super) fn credit(&self, credit: Credit) -> (usize, usize) {
        self.output
            .iter()
            .filter(|out| out.kind == OutputKind::Invocation(credit))
            .fold((0usize, 0usize), |(count, bytes), out| {
                (
                    count.saturating_add(1),
                    bytes.saturating_add(out.bytes.capacity()),
                )
            })
    }

    pub(super) fn invocation_reply(
        &mut self,
        frame: &Reply,
        budget: usize,
        credit: Credit,
    ) -> io::Result<()> {
        self.queue_reply(frame, budget, OutputKind::Invocation(credit))
    }

    fn control_room(&self) -> usize {
        CONTROL_BYTES.saturating_sub(
            self.output
                .iter()
                .filter(|out| matches!(out.kind, OutputKind::Ack | OutputKind::Cancelled))
                .map(|out| out.bytes.capacity())
                .sum(),
        )
    }

    fn reading(&self) -> bool {
        self.control_room() >= CONTROL_ROOM
    }

    fn queue_control(&mut self, frame: &Reply, kind: OutputKind) -> io::Result<()> {
        self.queue_reply(frame, self.control_room(), kind)
    }

    fn queue(&mut self, mut bytes: Vec<u8>, budget: usize, kind: OutputKind) -> io::Result<()> {
        if bytes.len() > budget
            || (matches!(kind, OutputKind::Ordinary | OutputKind::Serial)
                && self.output.iter().any(|out| !out.kind.reserved()))
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        bytes.shrink_to_fit();
        if bytes.capacity() > budget {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        self.output.push_back(Output {
            bytes,
            written: 0,
            deadline: Instant::now().checked_add(TIMEOUT),
            kind,
        });
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn expire_output(&mut self) {
        self.output.front_mut().unwrap().deadline = Some(Instant::now());
    }

    #[cfg(test)]
    pub(super) fn fill_input(&mut self, bytes: usize) {
        self.input.reserve_exact(bytes);
    }

    #[cfg(test)]
    pub(super) fn fill_buffers(&mut self, bytes: usize) {
        self.fill_input(bytes);
        self.queue(vec![0; bytes], bytes, OutputKind::Ordinary)
            .unwrap();
    }

    pub(super) fn write(&mut self) -> io::Result<bool> {
        let Some(output) = self.output.front_mut() else {
            return Ok(false);
        };
        let end = output
            .written
            .saturating_add(IO_BYTES)
            .min(output.bytes.len());
        let bytes = output
            .bytes
            .get(output.written..end)
            .ok_or(io::ErrorKind::InvalidData)?;
        match self.stream.write(bytes) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(count) => output.written = output.written.saturating_add(count),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                return Ok(false);
            }
            Err(error) => return Err(error),
        }
        if output.written == output.bytes.len() {
            if output.kind == OutputKind::Serial {
                self.deadline = match self.phase {
                    Phase::Fresh | Phase::Enrolled(_) => Instant::now().checked_add(TIMEOUT),
                    _ => None,
                };
            }
            self.output.pop_front();
            if matches!(self.phase, Phase::Authenticating(_))
                && let Phase::Authenticating(row) =
                    std::mem::replace(&mut self.phase, Phase::Closed)
            {
                self.phase = Phase::Live(row);
            }
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests;
