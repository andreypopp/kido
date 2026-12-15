use ko_wire::protocol::ForwardClose;
use vstd::prelude::*;

verus! {

#[verifier::external_type_specification]
#[allow(dead_code, unreachable_pub)]
pub struct ExForwardClose(ForwardClose);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Attempt { V4, V6 }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ConnectError { Refused, Unreachable, Timeout, Io }

pub(super) fn admit(count: usize, cap: usize) -> (result: Result<Attempt, ForwardClose>)
    ensures result == if count < cap { Ok(Attempt::V4) } else { Err(ForwardClose::Limit) },
{
    if count < cap { Ok(Attempt::V4) } else { Err(ForwardClose::Limit) }
}

impl Attempt {
    pub(super) fn failed(self, error: ConnectError) -> (result: Result<Attempt, ForwardClose>)
        ensures result == match (self, error) {
            (Attempt::V4, ConnectError::Refused) => Ok(Attempt::V6),
            (_, ConnectError::Refused) => Err(ForwardClose::Refused),
            (_, ConnectError::Unreachable) => Err(ForwardClose::Unreachable),
            (_, ConnectError::Timeout) => Err(ForwardClose::Timeout),
            (_, ConnectError::Io) => Err(ForwardClose::Io),
        },
    {
        match (self, error) {
            (Self::V4, ConnectError::Refused) => Ok(Self::V6),
            (_, ConnectError::Refused) => Err(ForwardClose::Refused),
            (_, ConnectError::Unreachable) => Err(ForwardClose::Unreachable),
            (_, ConnectError::Timeout) => Err(ForwardClose::Timeout),
            (_, ConnectError::Io) => Err(ForwardClose::Io),
        }
    }
}

#[derive(Debug)]
pub(super) enum Frame<B> { Text, Binary(B, usize), Close }

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Input<S> { Ignore, Pause, Shutdown, EndRead(S), Close(ForwardClose) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Written { Ignore, Resume, Close(ForwardClose) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Received { Ignore, Send(usize), Eof, Close(ForwardClose) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Settle { None, Dispose, Finish, Interest { read: bool, write: bool } }

#[derive(Debug)]
pub(super) enum ToTcp<B> { Ready, Writing(B), Ended }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FromTcp { Reading, Ended }

#[derive(Debug)]
pub(super) enum Phase<S, T, B> {
    Closed,
    Connecting { socket: S, deadline: T, attempt: Attempt },
    Open { socket: S, to_tcp: ToTcp<B>, from_tcp: FromTcp },
}

pub(super) type Resources<S, T> = (S, Option<T>);

#[derive(Debug)]
pub(super) struct Machine<S, T, B>(Phase<S, T, B>);

impl<S, T, B> Machine<S, T, B> {
    pub(super) closed spec fn phase(&self) -> Phase<S, T, B> { self.0 }
    pub(super) closed spec fn live_spec(&self) -> bool { !(self.phase() is Closed) }
    pub(super) closed spec fn attempt_spec(&self) -> Option<Attempt> {
        match self.phase() { Phase::Connecting { attempt, .. } => Some(attempt), _ => None }
    }
    pub(super) closed spec fn to_tcp(&self) -> Option<ToTcp<B>> {
        match self.phase() { Phase::Open { to_tcp, .. } => Some(to_tcp), _ => None }
    }
    pub(super) closed spec fn from_tcp(&self) -> Option<FromTcp> {
        match self.phase() { Phase::Open { from_tcp, .. } => Some(from_tcp), _ => None }
    }
    pub(super) closed spec fn reads_spec(&self) -> bool {
        self.phase() is Open && !(self.to_tcp()->0 is Writing)
    }
    pub(super) closed spec fn read_size_spec(&self, room: usize) -> usize {
        if self.phase() is Open && self.from_tcp()->0 is Reading { room } else { 0 }
    }
    pub(super) closed spec fn drained(&self) -> bool {
        self.phase() is Open && self.to_tcp()->0 is Ended && self.from_tcp()->0 is Ended
    }
    pub(super) closed spec fn resources(&self) -> Option<Resources<S, T>> {
        match self.phase() {
            Phase::Closed => None,
            Phase::Connecting { socket, deadline, .. } => Some((socket, Some(deadline))),
            Phase::Open { socket, .. } => Some((socket, None)),
        }
    }

    pub(super) fn new() -> (machine: Self)
        ensures machine.phase() is Closed,
    {
        Self(Phase::Closed)
    }

    pub(super) fn live(&self) -> (live: bool)
        ensures live == self.live_spec(),
    {
        !matches!(self.0, Phase::Closed)
    }

    pub(super) fn reads(&self) -> (reads: bool)
        ensures reads == self.reads_spec(),
    {
        matches!(self.0, Phase::Open { to_tcp: ToTcp::Ready | ToTcp::Ended, .. })
    }

    pub(super) fn socket(&self) -> (socket: Option<&S>)
        ensures match self.resources() {
            Some((value, _)) => socket is Some && *socket->0 == value,
            None => socket is None,
        },
    {
        match &self.0 {
            Phase::Connecting { socket, .. } | Phase::Open { socket, .. } => Some(socket),
            Phase::Closed => None,
        }
    }

    pub(super) fn connecting(&self) -> (info: Option<(Attempt, &T)>)
        ensures match self.phase() {
            Phase::Connecting { deadline, .. } =>
                info is Some && Some((info->0).0) == self.attempt_spec() && *(info->0).1 == deadline,
            _ => info is None,
        },
    {
        match &self.0 { Phase::Connecting { attempt, deadline, .. } => Some((*attempt, deadline)), _ => None }
    }

    pub(super) fn pending(&self) -> (pending: Option<&B>)
        ensures match self.to_tcp() {
            Some(ToTcp::Writing(bytes)) => pending is Some && *pending->0 == bytes,
            _ => pending is None,
        },
    {
        match &self.0 { Phase::Open { to_tcp: ToTcp::Writing(bytes), .. } => Some(bytes), _ => None }
    }

    pub(super) fn start(&mut self, socket: S, deadline: T, attempt: Attempt)
        ensures final(self).phase() == if old(self).phase() is Closed {
            Phase::Connecting { socket, deadline, attempt }
        } else { old(self).phase() },
    {
        if matches!(self.0, Phase::Closed) {
            self.0 = Phase::Connecting { socket, deadline, attempt };
        }
    }

    pub(super) fn retry(&mut self, error: ConnectError, replacement: S)
        ensures final(self).phase() == match old(self).phase() {
            Phase::Connecting { deadline, attempt: Attempt::V4, .. } if error is Refused =>
                Phase::Connecting { socket: replacement, deadline, attempt: Attempt::V6 },
            _ => old(self).phase(),
        },
    {
        let Phase::Connecting { socket: current, attempt: active, .. } = &mut self.0 else { return; };
        let Ok(next) = active.failed(error) else { return; };
        *current = replacement;
        *active = next;
    }

    pub(super) fn connected(&mut self) -> (action: Option<T>)
        ensures (action, final(self).phase()) == match old(self).phase() {
            Phase::Connecting { socket, deadline, .. } => (Some(deadline),
                Phase::Open { socket, to_tcp: ToTcp::Ready, from_tcp: FromTcp::Reading }),
            _ => (None, old(self).phase()),
        },
    {
        if !matches!(self.0, Phase::Connecting { .. }) { return None; }
        let mut phase = Phase::Closed;
        core::mem::swap(&mut self.0, &mut phase);
        if let Phase::Connecting { socket, deadline, .. } = phase {
            self.0 = Phase::Open { socket, to_tcp: ToTcp::Ready, from_tcp: FromTcp::Reading };
            Some(deadline)
        } else { None }
    }

    pub(super) fn dispose(&mut self) -> (resources: Option<Resources<S, T>>)
        ensures resources == old(self).resources(), final(self).phase() is Closed,
    {
        let mut phase = Phase::Closed;
        core::mem::swap(&mut self.0, &mut phase);
        match phase {
            Phase::Closed => None,
            Phase::Connecting { socket, deadline, .. } => Some((socket, Some(deadline))),
            Phase::Open { socket, .. } => Some((socket, None)),
        }
    }

    pub(super) fn due(&mut self) -> (action: Option<(Resources<S, T>, ForwardClose)>)
        ensures (action, final(self).phase()) == if old(self).phase() is Connecting {
            (Some((old(self).resources()->0, ForwardClose::Timeout)), Phase::Closed)
        } else { (None, old(self).phase()) },
    {
        if !matches!(self.0, Phase::Connecting { .. }) { return None; }
        Some((self.dispose()?, ForwardClose::Timeout))
    }

    pub(super) fn frame(&mut self, frame: Frame<B>) -> (action: Input<S>)
        ensures (action, final(self).phase()) == match (old(self).phase(), frame) {
            (Phase::Open { to_tcp: ToTcp::Ready | ToTcp::Ended, .. }, Frame::Text) =>
                (Input::Close(ForwardClose::Unsupported), old(self).phase()),
            (Phase::Open { socket, to_tcp: ToTcp::Ready | ToTcp::Ended, .. }, Frame::Close) =>
                (Input::EndRead(socket), Phase::Closed),
            (Phase::Open { to_tcp: ToTcp::Ended, .. }, Frame::Binary(..)) =>
                (Input::Close(ForwardClose::AfterEof), old(self).phase()),
            (Phase::Open { socket, to_tcp: ToTcp::Ready, from_tcp }, Frame::Binary(bytes, len)) =>
                if len == 0 { (Input::Shutdown, Phase::Open { socket, to_tcp: ToTcp::Ended, from_tcp }) }
                else { (Input::Pause, Phase::Open { socket, to_tcp: ToTcp::Writing(bytes), from_tcp }) },
            _ => (Input::Ignore, old(self).phase()),
        },
    {
        if matches!(frame, Frame::Close) && self.reads() {
            return match self.dispose() { Some((socket, _)) => Input::EndRead(socket), None => Input::Ignore };
        }
        if let Phase::Open { to_tcp, .. } = &mut self.0 {
            match (&*to_tcp, frame) {
                (ToTcp::Writing(_), _) => Input::Ignore,
                (_, Frame::Text) => Input::Close(ForwardClose::Unsupported),
                (_, Frame::Close) => Input::Ignore,
                (ToTcp::Ended, Frame::Binary(..)) => Input::Close(ForwardClose::AfterEof),
                (ToTcp::Ready, Frame::Binary(bytes, len)) => {
                    if len == 0 {
                        *to_tcp = ToTcp::Ended;
                        Input::Shutdown
                    } else {
                        *to_tcp = ToTcp::Writing(bytes);
                        Input::Pause
                    }
                }
            }
        } else { Input::Ignore }
    }

    pub(super) fn shutdown(&mut self, success: bool) -> (action: Option<(Resources<S, T>, ForwardClose)>)
        ensures (action, final(self).phase()) == if !success && old(self).phase() is Open && old(self).to_tcp()->0 is Ended {
            (Some((old(self).resources()->0, ForwardClose::Io)), Phase::Closed)
        } else { (None, old(self).phase()) },
    {
        if success || !matches!(self.0, Phase::Open { to_tcp: ToTcp::Ended, .. }) { return None; }
        Some((self.dispose()?, ForwardClose::Io))
    }

    pub(super) fn written(&mut self, result: Result<(usize, B), ()>, len: usize) -> (action: Written)
        ensures (action, final(self).phase()) == match old(self).phase() {
            Phase::Open { socket, to_tcp: ToTcp::Writing(_), from_tcp } => match result {
                Ok((n, _)) if 0 < n && n == len =>
                    (Written::Resume, Phase::Open { socket, to_tcp: ToTcp::Ready, from_tcp }),
                Ok((n, suffix)) if 0 < n && n < len =>
                    (Written::Ignore, Phase::Open { socket, to_tcp: ToTcp::Writing(suffix), from_tcp }),
                _ => (Written::Close(ForwardClose::Io), old(self).phase()),
            },
            _ => (Written::Ignore, old(self).phase()),
        },
    {
        let Phase::Open { to_tcp: outbound, .. } = &mut self.0 else { return Written::Ignore; };
        if !matches!(outbound, ToTcp::Writing(_)) { return Written::Ignore; }
        match result {
            Ok((n, _)) if 0 < n && n == len => { *outbound = ToTcp::Ready; Written::Resume }
            Ok((n, suffix)) if 0 < n && n < len => {
                *outbound = ToTcp::Writing(suffix);
                Written::Ignore
            }
            _ => Written::Close(ForwardClose::Io),
        }
    }

    pub(super) fn read_size(&self, room: usize) -> (size: usize)
        ensures size == self.read_size_spec(room),
    {
        if matches!(self.0, Phase::Open { from_tcp: FromTcp::Reading, .. }) { room } else { 0 }
    }

    pub(super) fn received(&mut self, count: Result<usize, ()>, room: usize) -> (action: Received)
        ensures (action, final(self).phase()) == match old(self).phase() {
            Phase::Open { socket, to_tcp, from_tcp: FromTcp::Reading } if room > 0 => match count {
                Ok(0) => (Received::Eof, Phase::Open { socket, to_tcp, from_tcp: FromTcp::Ended }),
                Ok(n) if 0 < n && n <= room => (Received::Send(n), old(self).phase()),
                _ => (Received::Close(ForwardClose::Io), old(self).phase()),
            },
            _ => (Received::Ignore, old(self).phase()),
        },
    {
        let Phase::Open { from_tcp: inbound, .. } = &mut self.0 else { return Received::Ignore; };
        if room == 0 || !matches!(inbound, FromTcp::Reading) { return Received::Ignore; }
        match count {
            Ok(0) => { *inbound = FromTcp::Ended; Received::Eof }
            Ok(n) if n <= room => Received::Send(n),
            _ => Received::Close(ForwardClose::Io),
        }
    }

    pub(super) fn settle(&self, open: bool, waiting: bool, room: usize) -> (action: Settle)
        ensures action == if !open { Settle::Dispose }
            else if self.drained() && !waiting { Settle::Finish }
            else { match self.phase() {
                Phase::Closed => Settle::None,
                Phase::Connecting { .. } => Settle::Interest { read: false, write: true },
                Phase::Open { to_tcp, .. } => Settle::Interest { read: self.read_size_spec(room) > 0, write: to_tcp is Writing },
            } },
    {
        if !open { return Settle::Dispose; }
        match &self.0 {
            Phase::Closed => Settle::None,
            Phase::Connecting { .. } => Settle::Interest { read: false, write: true },
            Phase::Open { to_tcp: ToTcp::Ended, from_tcp: FromTcp::Ended, .. } if !waiting => Settle::Finish,
            Phase::Open { to_tcp, .. } => Settle::Interest { read: self.read_size(room) > 0, write: matches!(to_tcp, ToTcp::Writing(_)) },
        }
    }
}

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_only_on_v4_refusal_and_keep_deadline() {
        let mut machine = Machine::<_, _, ()>::new();
        let attempt = admit(63, 64).unwrap();
        assert_eq!(admit(64, 64), Err(ForwardClose::Limit));
        assert_eq!(
            attempt.failed(ConnectError::Unreachable),
            Err(ForwardClose::Unreachable)
        );
        assert_eq!(
            attempt.failed(ConnectError::Timeout),
            Err(ForwardClose::Timeout)
        );
        assert_eq!(attempt.failed(ConnectError::Io), Err(ForwardClose::Io));
        machine.start(1, 7, attempt);
        assert_eq!(attempt.failed(ConnectError::Refused), Ok(Attempt::V6));
        machine.retry(ConnectError::Unreachable, 2);
        assert_eq!(machine.socket(), Some(&1));
        machine.retry(ConnectError::Refused, 2);
        assert_eq!(
            machine
                .connecting()
                .unwrap()
                .0
                .failed(ConnectError::Refused),
            Err(ForwardClose::Refused)
        );
        assert_eq!(machine.connected(), Some(7));
        assert_eq!(machine.socket(), Some(&2));
    }

    #[test]
    fn timeout_releases_resources_once() {
        let mut machine = Machine::<_, _, ()>::new();
        machine.start(1, 7, Attempt::V4);
        assert_eq!(machine.due(), Some(((1, Some(7)), ForwardClose::Timeout)));
        assert_eq!(machine.due(), None);
        assert_eq!(machine.dispose(), None);
        assert_eq!(machine.connected(), None);
    }

    #[test]
    fn partial_write_keeps_websocket_reads_paused() {
        let mut machine = Machine::new();
        machine.start((), (), Attempt::V4);
        assert_eq!(machine.connected(), Some(()));
        assert_eq!(machine.frame(Frame::Binary(&b"abc"[..], 3)), Input::Pause);
        assert_eq!(machine.written(Ok((1, &b"bc"[..])), 3), Written::Ignore);
        assert_eq!(
            (machine.pending(), machine.reads()),
            (Some(&&b"bc"[..]), false)
        );
        assert_eq!(machine.written(Ok((2, &b""[..])), 2), Written::Resume);
        assert_eq!((machine.pending(), machine.reads()), (None, true));
    }

    #[test]
    fn zero_room_does_not_consume_eof_and_finish_waits_for_output() {
        let mut machine = Machine::new();
        machine.start((), (), Attempt::V4);
        assert_eq!(machine.connected(), Some(()));
        assert_eq!(machine.read_size(0), 0);
        assert_eq!(machine.received(Ok(0), 0), Received::Ignore);
        assert_eq!(machine.read_size(7), 7);
        assert_eq!(machine.received(Ok(0), 7), Received::Eof);
        assert_eq!(machine.received(Ok(0), 7), Received::Ignore);
        assert_eq!(machine.frame(Frame::Binary((), 0)), Input::Shutdown);
        assert_eq!(
            machine.frame(Frame::Binary((), 0)),
            Input::Close(ForwardClose::AfterEof)
        );
        assert_eq!(
            machine.settle(true, true, 7),
            Settle::Interest {
                read: false,
                write: false
            }
        );
        assert_eq!(machine.settle(true, false, 7), Settle::Finish);
    }
}
