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

#[derive(Debug)]
pub(crate) struct Forward(Phase);

#[derive(Debug)]
enum Phase {
    Connecting {
        socket: TcpStream,
        token: Token,
        timer: Timer,
        address: SocketAddr,
    },
    Open {
        socket: TcpStream,
        token: Token,
        to_tcp: ToTcp,
        from_tcp: FromTcp,
    },
    Closed,
}

#[derive(Debug)]
enum ToTcp {
    Ready,
    Writing(Bytes),
    Ended,
}

#[derive(Debug, PartialEq, Eq)]
enum FromTcp {
    Reading,
    Ended,
}

impl Forward {
    pub(crate) fn new() -> Self {
        Self(Phase::Closed)
    }

    pub(crate) fn reads(&self) -> bool {
        matches!(
            self.0,
            Phase::Open {
                to_tcp: ToTcp::Ready | ToTcp::Ended,
                ..
            }
        )
    }

    pub(super) fn dispose(&mut self, poll: &mut Poll) {
        match &self.0 {
            Phase::Connecting { token, timer, .. } => {
                poll.unwatch(*token);
                poll.free(*timer);
            }
            Phase::Open { token, .. } => poll.unwatch(*token),
            Phase::Closed => {}
        }
        self.0 = Phase::Closed;
    }

    pub(super) fn token(&self) -> Option<Token> {
        match &self.0 {
            Phase::Connecting { token, .. } | Phase::Open { token, .. } => Some(*token),
            Phase::Closed => None,
        }
    }
}

fn connect(address: SocketAddr) -> Result<(TcpStream, SocketAddr), ForwardClose> {
    match ko_sys::sock::connect_tcp(address) {
        Ok(socket) => Ok((socket, address)),
        Err(error) => retry(address, error),
    }
}

fn retry(address: SocketAddr, error: io::Error) -> Result<(TcpStream, SocketAddr), ForwardClose> {
    if address.is_ipv4() && error.kind() == io::ErrorKind::ConnectionRefused {
        return connect(SocketAddr::from((Ipv6Addr::LOCALHOST, address.port())));
    }
    Err(match error.kind() {
        io::ErrorKind::ConnectionRefused => ForwardClose::Refused,
        io::ErrorKind::NetworkUnreachable | io::ErrorKind::HostUnreachable => {
            ForwardClose::Unreachable
        }
        io::ErrorKind::TimedOut => ForwardClose::Timeout,
        _ => ForwardClose::Io,
    })
}

impl State {
    pub(crate) fn start_forward(&mut self, poll: &mut Poll, index: usize, port: Port) {
        let count = self
            .conns
            .iter()
            .filter(|conn| conn.out.is_open() && matches!(conn.role(), Some(Role::Forward(forward)) if !matches!(forward.0, Phase::Closed)))
            .count();
        let Some((Role::Forward(forward), wire)) =
            self.conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        if count >= FORWARD_CAP {
            wire.ws.forward_close(wire.out, ForwardClose::Limit);
            return;
        }
        if !wire.out.is_open() {
            return;
        }
        let timer = poll.timer();
        if poll.start(timer, Duration::from_secs(5), None).is_err() {
            poll.free(timer);
            wire.ws.forward_close(wire.out, ForwardClose::Io);
            return;
        }
        match connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port.get()))) {
            Ok((socket, address)) => {
                let token = poll.watch(socket.as_fd(), Interest::Write);
                forward.0 = Phase::Connecting {
                    socket,
                    token,
                    timer,
                    address,
                };
            }
            Err(close) => {
                poll.free(timer);
                wire.ws.forward_close(wire.out, close);
            }
        }
    }

    pub(super) fn forward_due(&mut self, poll: &mut Poll, due: Timer) -> bool {
        for conn in &mut self.conns {
            if let Some((Role::Forward(forward), wire)) = conn.role_mut()
                && matches!(forward.0, Phase::Connecting { timer, .. } if timer == due)
            {
                forward.dispose(poll);
                wire.ws.forward_close(wire.out, ForwardClose::Timeout);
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
        let result = match &mut forward.0 {
            Phase::Connecting { .. } if ready.write => {
                let Phase::Connecting {
                    socket,
                    token,
                    timer,
                    address,
                } = std::mem::replace(&mut forward.0, Phase::Closed)
                else {
                    return;
                };
                match socket.take_error().unwrap_or_else(Some) {
                    None => {
                        poll.free(timer);
                        forward.0 = Phase::Open {
                            socket,
                            token,
                            to_tcp: ToTcp::Ready,
                            from_tcp: FromTcp::Reading,
                        };
                        wire.ws
                            .forward_send(wire.out, Bytes::from_static(&FORWARD_OPEN));
                        resume = wire.out.is_open();
                        Ok(())
                    }
                    Some(error) => match retry(address, error) {
                        Ok((socket, address)) => {
                            poll.retarget(token, socket.as_fd(), Interest::Write);
                            forward.0 = Phase::Connecting {
                                socket,
                                token,
                                timer,
                                address,
                            };
                            Ok(())
                        }
                        Err(close) => {
                            poll.unwatch(token);
                            poll.free(timer);
                            Err(close)
                        }
                    },
                }
            }
            Phase::Open {
                socket,
                to_tcp,
                from_tcp,
                ..
            } => (|| {
                if ready.write
                    && let ToTcp::Writing(bytes) = to_tcp
                {
                    match socket.write(bytes) {
                        Ok(0) => return Err(ForwardClose::Io),
                        Ok(count) if count == bytes.len() => {
                            *to_tcp = ToTcp::Ready;
                            resume = true;
                        }
                        Ok(count) => *bytes = bytes.slice(count..),
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                        Err(_) => return Err(ForwardClose::Io),
                    }
                }
                let len = forward_room(wire.out);
                if ready.read && *from_tcp == FromTcp::Reading && len != 0 {
                    let mut bytes = vec![0; len];
                    match socket.read(&mut bytes) {
                        Ok(count) => {
                            if count == 0 {
                                *from_tcp = FromTcp::Ended;
                            }
                            bytes.truncate(count);
                            wire.ws.forward_send(wire.out, bytes.into());
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                        Err(_) => return Err(ForwardClose::Io),
                    }
                }
                Ok(())
            })(),
            _ => Ok(()),
        };
        if let Err(close) = result {
            forward.dispose(poll);
            wire.ws.forward_close(wire.out, close);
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
        let Phase::Open { socket, to_tcp, .. } = &mut forward.0 else {
            return false;
        };
        let close = match wire.ws.message(wire.out, poll, token, reads) {
            Ok(None) => return false,
            Ok(Some(Message::Text(_))) => ForwardClose::Unsupported,
            Ok(Some(Message::Binary(_))) if matches!(to_tcp, ToTcp::Ended) => {
                ForwardClose::AfterEof
            }
            Ok(Some(Message::Binary(bytes))) if bytes.is_empty() => {
                if socket.shutdown(Shutdown::Write).is_ok() {
                    *to_tcp = ToTcp::Ended;
                    return true;
                }
                ForwardClose::Io
            }
            Ok(Some(Message::Binary(bytes))) => {
                *to_tcp = ToTcp::Writing(bytes);
                return false;
            }
            Ok(Some(Message::Close(_))) => {
                forward.dispose(poll);
                let cause = wire.out.cause().unwrap_or(Cause::PeerClosed);
                wire.ws.end_read(wire.out, cause);
                return false;
            }
            Err(cause) => {
                forward.dispose(poll);
                wire.ws.end_read(wire.out, cause);
                return false;
            }
            Ok(Some(_)) => return true,
        };
        forward.dispose(poll);
        wire.ws.forward_close(wire.out, close);
        false
    }

    pub(super) fn settle_forward(&mut self, poll: &mut Poll, index: usize) {
        let Some((Role::Forward(forward), wire)) =
            self.conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        if !wire.out.is_open() {
            forward.dispose(poll);
        } else if let Phase::Open {
            token,
            to_tcp,
            from_tcp,
            ..
        } = &mut forward.0
        {
            if matches!(to_tcp, ToTcp::Ended) && *from_tcp == FromTcp::Ended && !wire.out.waiting()
            {
                forward.dispose(poll);
                wire.ws.finish(wire.out);
            } else {
                poll.interest(
                    *token,
                    Interest::of(
                        *from_tcp == FromTcp::Reading && forward_room(wire.out) != 0,
                        matches!(to_tcp, ToTcp::Writing(_)),
                    ),
                );
            }
        }
    }
}
