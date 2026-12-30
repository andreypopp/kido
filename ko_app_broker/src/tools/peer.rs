use std::collections::VecDeque;
use std::io::{self, Write};
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use ko_sys::event::{Interest, Token};
use ko_wire::ids::PaneId;
use ko_wire::protocol::tools::{
    ClientHello, ErrorKind, FrameLimit, Reply, Request, RequestId, ServerHello, Service,
    ServiceRowFields,
};

use super::{Call, Proof, Ticket, message};
use crate::lease::{Lease, Membership};

pub(super) const PRE_AUTH_BYTES: usize = FrameLimit::PreAuth.bytes();
pub(super) const FRAME_BYTES: usize = FrameLimit::Established.bytes();
pub(super) const IO_BYTES: usize = 64 * 1024;
pub(super) const ACTIVE: usize = 32;
const CONTROL_BYTES: usize = 8 * 1024;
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
    stalled: Option<Instant>,
    pending: VecDeque<Pending>,
    output: VecDeque<Output>,
}

impl std::fmt::Debug for Peer {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Peer")
            .field("token", &self.token)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
struct Output {
    bytes: Vec<u8>,
    written: usize,
    kind: OutputKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutputKind {
    Serial,
    Ordinary,
    Cancelled,
    Ack,
}

impl OutputKind {
    fn reserved(self) -> bool {
        matches!(self, Self::Cancelled | Self::Ack)
    }
}

#[derive(Debug)]
struct Pending {
    id: RequestId,
    op: LiveOp,
    deadline: Option<Instant>,
}

#[derive(Debug, Clone, Copy)]
pub(super) enum LiveOp {
    Ready,
    List,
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
            stalled: None,
            pending: VecDeque::new(),
            output: VecDeque::new(),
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
            !matches!(self.phase, Phase::Closed | Phase::ClosingLive),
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
            self.stalled,
            self.pending.front().and_then(|job| job.deadline),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    pub(super) fn buffered(&self) -> bool {
        self.mux()
            && self
                .input
                .get(self.scanned..)
                .is_some_and(|tail| tail.contains(&b'\n'))
    }

    pub(super) fn dispatchable(&self) -> bool {
        self.mux()
            && !self.buffered()
            && self.output.iter().all(|out| out.kind.reserved())
            && !self.pending.is_empty()
    }

    pub(super) fn ordinary(&self) -> usize {
        self.pending.len().saturating_add(
            self.output
                .iter()
                .filter(|out| matches!(out.kind, OutputKind::Ordinary | OutputKind::Cancelled))
                .count(),
        )
    }

    pub(super) fn admit(&mut self, id: RequestId, op: LiveOp) -> io::Result<()> {
        if self.ordinary() >= ACTIVE {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        self.pending.push_back(Pending {
            id,
            op,
            deadline: Instant::now().checked_add(TIMEOUT),
        });
        Ok(())
    }

    pub(super) fn take_work(&mut self) -> Option<(RequestId, LiveOp)> {
        self.pending.pop_front().map(|job| (job.id, job.op))
    }

    pub(super) fn close_after_reply(&mut self) {
        self.pending.clear();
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
        if self.controls() >= ACTIVE {
            return Err(io::ErrorKind::WouldBlock.into());
        }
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
            self.pending.remove(index);
        }
        self.queue_control(&Reply::CancelAck { id }, OutputKind::Ack)
    }

    pub(super) fn controls(&self) -> usize {
        self.output
            .iter()
            .filter(|out| out.kind == OutputKind::Ack)
            .count()
    }

    pub(super) fn ordinary_budget(budget: usize) -> usize {
        budget.saturating_sub(CONTROL_BYTES).min(FRAME_BYTES)
    }

    fn limit(&self) -> FrameLimit {
        if self.serial() {
            FrameLimit::PreAuth
        } else {
            FrameLimit::Established
        }
    }

    pub(super) fn input_bytes(&self) -> usize {
        self.input.capacity()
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
        self.pending.clear();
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
    ) -> io::Result<Option<Request>> {
        let max = FRAME_BYTES.min(budget);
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
                return Ok(Some(request));
            }
            self.scanned = self.input.len();
            let remaining = self.input.len().saturating_sub(self.consumed);
            if remaining >= max {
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
        self.queue(
            frame.encode(self.limit()).map_err(io::Error::other)?,
            budget,
            kind,
        )
    }

    fn queue_control(&mut self, frame: &Reply, kind: OutputKind) -> io::Result<()> {
        let room = CONTROL_BYTES.saturating_sub(
            self.output
                .iter()
                .filter(|out| out.kind.reserved())
                .map(|out| out.bytes.capacity())
                .sum(),
        );
        self.queue(
            frame
                .encode(FrameLimit::Established)
                .map_err(io::Error::other)?,
            room,
            kind,
        )
    }

    fn queue(&mut self, mut bytes: Vec<u8>, budget: usize, kind: OutputKind) -> io::Result<()> {
        if bytes.len() > budget
            || (!kind.reserved() && self.output.iter().any(|out| !out.kind.reserved()))
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        bytes.shrink_to_fit();
        if bytes.capacity() > budget {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        if self.output.is_empty() {
            self.stalled = Instant::now().checked_add(TIMEOUT);
        }
        self.output.push_back(Output {
            bytes,
            written: 0,
            kind,
        });
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn fill_buffers(&mut self, bytes: usize) {
        self.input.reserve_exact(bytes);
        self.queue(vec![0; bytes], bytes, OutputKind::Ordinary)
            .unwrap();
    }

    pub(super) fn write(&mut self) -> io::Result<()> {
        let Some(output) = self.output.front_mut() else {
            return Ok(());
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
                return Ok(());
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
            self.stalled = if self.output.is_empty() {
                None
            } else {
                Instant::now().checked_add(TIMEOUT)
            };
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
