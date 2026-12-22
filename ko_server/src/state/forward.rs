use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpStream};
use std::os::fd::AsFd;
use std::time::Duration;

use ko_sys::event::{Interest, Poll, Reads, Ready, Timer, Token};
use ko_wire::api::Port;
use ko_wire::protocol::{FORWARD_CAP, FORWARD_OPEN, ForwardClose};
use tungstenite::{Bytes, Message};

use super::State;
use crate::conn::Conn;
use crate::diagnostics::Cause;
use crate::link::Role;
use crate::ws::forward_room;

mod machine;

use machine::{Attempt, ConnectError, Frame, Input, Machine, Received, Resources, Settle, Written};

type Socket = (TcpStream, Token);
type Deadline = (Timer, Port);

#[derive(Debug)]
pub(crate) struct Forward(Machine<Socket, Deadline, Bytes>);

impl Forward {
    pub(crate) fn new() -> Self {
        Self(Machine::new())
    }

    pub(crate) fn reads(&self) -> bool {
        self.0.reads()
    }

    pub(super) fn dispose(&mut self, poll: &mut Poll) {
        if let Some(resources) = self.0.dispose() {
            release(poll, resources);
        }
    }

    pub(super) fn token(&self) -> Option<Token> {
        self.0.socket().map(|(_, token)| *token)
    }
}

fn release(poll: &mut Poll, ((_socket, token), deadline): Resources<Socket, Deadline>) {
    poll.unwatch(token);
    if let Some((timer, _)) = deadline {
        poll.free(timer);
    }
}

impl From<io::Error> for ConnectError {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::ConnectionRefused => Self::Refused,
            io::ErrorKind::NetworkUnreachable | io::ErrorKind::HostUnreachable => Self::Unreachable,
            io::ErrorKind::TimedOut => Self::Timeout,
            _ => Self::Io,
        }
    }
}

fn connect(mut attempt: Attempt, port: Port) -> Result<(TcpStream, Attempt), ForwardClose> {
    loop {
        let address = match attempt {
            Attempt::V4 => SocketAddr::from((Ipv4Addr::LOCALHOST, port.get())),
            Attempt::V6 => SocketAddr::from((Ipv6Addr::LOCALHOST, port.get())),
        };
        match ko_sys::sock::connect_tcp(address) {
            Ok(socket) => return Ok((socket, attempt)),
            Err(error) => attempt = attempt.failed(error.into())?,
        }
    }
}

impl State {
    pub(crate) fn start_forward(&mut self, poll: &mut Poll, index: usize, port: Port) {
        let count = self
            .conns
            .iter()
            .filter(|conn| {
                conn.out.is_open()
                    && matches!(conn.role(), Some(Role::Forward(forward)) if forward.0.live())
            })
            .count();
        let Some((Role::Forward(forward), wire)) =
            self.conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        let attempt = match machine::admit(count, FORWARD_CAP) {
            Ok(attempt) => attempt,
            Err(close) => {
                wire.ws.close_for(wire.out, close.frame());
                return;
            }
        };
        if !wire.out.is_open() || forward.0.live() {
            return;
        }
        let timer = poll.timer();
        if poll.start(timer, Duration::from_secs(5), None).is_err() {
            poll.free(timer);
            wire.ws.close_for(wire.out, ForwardClose::Io.frame());
            return;
        }
        match connect(attempt, port) {
            Ok((socket, attempt)) => {
                let token = poll.watch(socket.as_fd(), Interest::Write);
                forward.0.start((socket, token), (timer, port), attempt);
            }
            Err(close) => {
                poll.free(timer);
                wire.ws.close_for(wire.out, close.frame());
            }
        }
    }

    pub(super) fn forward_due(&mut self, poll: &mut Poll, due: Timer) -> bool {
        for conn in &mut self.conns {
            if let Some((Role::Forward(forward), wire)) = conn.role_mut()
                && forward
                    .0
                    .connecting()
                    .is_some_and(|(_, (timer, _))| *timer == due)
                && let Some((resources, close)) = forward.0.due()
            {
                release(poll, resources);
                wire.ws.close_for(wire.out, close.frame());
                return true;
            }
        }
        false
    }

    pub(super) fn forward_ready(&mut self, poll: &mut Poll, ready: Ready, index: usize) {
        let ready = poll.wants(ready);
        let Some((Role::Forward(forward), wire)) =
            self.conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        if !wire.out.is_open() {
            forward.dispose(poll);
            return;
        }
        let mut resume = false;
        let result = (|| {
            let Some((mut socket, token)) =
                forward.0.socket().map(|(socket, token)| (socket, *token))
            else {
                return Ok(());
            };
            if let Some((attempt, &(_, port))) = forward.0.connecting() {
                if ready.write {
                    if let Some(error) = socket.take_error().unwrap_or_else(Some) {
                        let error = error.into();
                        let (socket, _) = connect(attempt.failed(error)?, port)?;
                        poll.retarget(token, socket.as_fd(), Interest::Write);
                        forward.0.retry(error, (socket, token));
                    } else if let Some((timer, _)) = forward.0.connected() {
                        poll.free(timer);
                        wire.ws
                            .binary_send(wire.out, Bytes::from_static(&FORWARD_OPEN));
                        resume = true;
                    }
                }
                return Ok(());
            }
            if ready.write
                && let Some(bytes) = forward.0.pending()
            {
                let len = bytes.len();
                let written = match socket.write(bytes) {
                    Ok(count) => Some(Ok((count, bytes.slice(count.min(len)..)))),
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => None,
                    Err(_) => Some(Err(())),
                };
                if let Some(written) = written {
                    match forward.0.written(written, len) {
                        Written::Close(close) => return Err(close),
                        Written::Resume => resume = true,
                        Written::Ignore => {}
                    }
                }
            }
            let room = forward.0.read_size(forward_room(wire.out));
            if ready.read
                && room != 0
                && let Some((socket, _)) = forward.0.socket()
            {
                let mut socket = socket;
                let mut bytes = vec![0; room];
                let count = match socket.read(&mut bytes) {
                    Ok(count) => Ok(count),
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                    Err(_) => Err(()),
                };
                match forward.0.received(count, room) {
                    Received::Close(close) => return Err(close),
                    Received::Send(count) => {
                        bytes.truncate(count);
                        wire.ws.binary_send(wire.out, bytes.into());
                    }
                    Received::Eof => wire.ws.binary_send(wire.out, Bytes::new()),
                    Received::Ignore => {}
                }
            }
            Ok(())
        })();
        if let Err(close) = result {
            forward.dispose(poll);
            wire.ws.close_for(wire.out, close.frame());
        } else if !wire.out.is_open() {
            forward.dispose(poll);
        } else if resume {
            self.read_ws(poll, index);
        }
    }

    pub(super) fn forward_message(
        &mut self,
        poll: &mut Poll,
        index: usize,
        reads: &mut Reads,
    ) -> bool {
        let Some(conn) = self.conns.get_mut(index) else {
            return false;
        };
        let token = conn.token;
        let Some((Role::Forward(forward), wire)) = conn.role_mut() else {
            return false;
        };
        if !forward.reads() {
            return false;
        }
        let frame = match wire.ws.message(wire.out, poll, token, reads) {
            Ok(None) => return false,
            Ok(Some(Message::Text(_))) => Frame::Text,
            Ok(Some(Message::Binary(bytes))) => {
                let len = bytes.len();
                Frame::Binary(bytes, len)
            }
            Ok(Some(Message::Close(_))) => Frame::Close,
            Err(cause) => {
                forward.dispose(poll);
                wire.ws.end_read(wire.out, cause);
                return false;
            }
            Ok(Some(_)) => return true,
        };
        let close = match forward.0.frame(frame) {
            Input::Ignore | Input::Pause => return false,
            Input::Shutdown => {
                let success = forward
                    .0
                    .socket()
                    .is_some_and(|(socket, _)| socket.shutdown(Shutdown::Write).is_ok());
                if let Some((resources, close)) = forward.0.shutdown(success) {
                    release(poll, resources);
                    wire.ws.close_for(wire.out, close.frame());
                    return false;
                }
                return true;
            }
            Input::EndRead(socket) => {
                release(poll, (socket, None));
                let cause = wire.out.cause().unwrap_or(Cause::PeerClosed);
                wire.ws.end_read(wire.out, cause);
                return false;
            }
            Input::Close(close) => close,
        };
        forward.dispose(poll);
        wire.ws.close_for(wire.out, close.frame());
        false
    }

    pub(super) fn settle_forward(&mut self, poll: &mut Poll, index: usize) {
        let Some((Role::Forward(forward), wire)) =
            self.conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        match forward.0.settle(
            wire.out.is_open(),
            wire.out.waiting(),
            forward_room(wire.out),
        ) {
            Settle::None => {}
            Settle::Dispose => forward.dispose(poll),
            Settle::Finish => {
                forward.dispose(poll);
                wire.ws.finish(wire.out);
            }
            Settle::Interest { read, write } => {
                if let Some(token) = forward.token() {
                    poll.interest(token, Interest::of(read, write));
                }
            }
        }
    }
}
