use std::io::{self, Write};
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use ko_sys::event::{Interest, Token};
use ko_wire::ids::PaneId;
use ko_wire::protocol::tools::{
    ClientHello, FrameLimit, Reply, Request, RequestId, ServerHello, Service, ServiceRowFields,
};

use super::{Call, Proof, Ticket};
use crate::lease::{Lease, Membership};

pub(super) const PRE_AUTH_BYTES: usize = 65_536;
pub(super) const FRAME_BYTES: usize = 16 * 1024 * 1024;
const IO_BYTES: usize = 64 * 1024;

#[derive(Debug)]
pub(super) enum Phase {
    Hello,
    Proof(Work<Proof>),
    Fresh,
    Enrolled(Service),
    Catalog(Work<Call>),
    Live(ServiceRowFields),
    Closed,
    ClosingLive,
}

impl Phase {
    pub(super) fn established(&self) -> bool {
        matches!(self, Self::Live(_) | Self::ClosingLive)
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
    output: Option<Output>,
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
            output: None,
        }
    }

    fn eligible(&self, lease: &Lease) -> bool {
        (!matches!(self.phase, Phase::Closed | Phase::ClosingLive) || self.output.is_some())
            && self.access.is_none_or(|access| access.current(lease))
            && self
                .deadline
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
        Interest::of(true, self.output.is_some())
    }

    fn limit(&self) -> FrameLimit {
        if self.phase.established() {
            FrameLimit::Established
        } else {
            FrameLimit::PreAuth
        }
    }

    pub(super) fn input_bytes(&self) -> usize {
        self.input.capacity()
    }

    pub(super) fn output_bytes(&self) -> usize {
        self.output
            .as_ref()
            .map_or(0, |output| output.bytes.capacity())
    }

    pub(super) fn revoke(&mut self) {
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
        self.output = None;
        self.phase = Phase::Closed;
    }

    pub(super) fn read(&mut self, budget: usize) -> io::Result<Option<Input>> {
        let mut buf = [0; 4096];
        let max = match self.limit() {
            FrameLimit::PreAuth => PRE_AUTH_BYTES,
            FrameLimit::Established => FRAME_BYTES,
        }
        .min(budget);
        for _ in 0..16 {
            let count = match ko_sys::fd::read(self.stream.as_fd(), &mut buf) {
                Ok(0) => return Err(io::ErrorKind::BrokenPipe.into()),
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => return Err(error),
            };
            if self.output.is_some()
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
            if self.input.len().saturating_add(count) > max
                || end.is_some_and(|index| index.saturating_add(1) != count)
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if self.input.capacity() < self.input.len().saturating_add(count) {
                let size = self
                    .input
                    .capacity()
                    .saturating_mul(2)
                    .max(self.input.len().saturating_add(count))
                    .min(max);
                self.input
                    .reserve_exact(size.saturating_sub(self.input.len()));
            }
            self.input.extend_from_slice(data);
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

    pub(super) fn hello(&mut self, frame: &ServerHello, budget: usize) -> io::Result<()> {
        self.queue(frame.encode().map_err(io::Error::other)?, budget)
    }

    pub(super) fn reply(&mut self, frame: &Reply, budget: usize) -> io::Result<()> {
        self.queue(
            frame.encode(self.limit()).map_err(io::Error::other)?,
            budget,
        )
    }

    fn queue(&mut self, mut bytes: Vec<u8>, budget: usize) -> io::Result<()> {
        if bytes.len() > budget || self.output.is_some() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        bytes.shrink_to_fit();
        self.output = Some(Output { bytes, written: 0 });
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn fill_buffers(&mut self, bytes: usize) {
        self.input.reserve_exact(bytes);
        self.queue(vec![0; bytes], bytes).unwrap();
    }

    pub(super) fn write(&mut self) -> io::Result<()> {
        let Some(output) = &mut self.output else {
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
            self.output = None;
            self.deadline = match self.phase {
                Phase::Fresh | Phase::Enrolled(_) => {
                    Instant::now().checked_add(Duration::from_secs(10))
                }
                _ => None,
            };
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
