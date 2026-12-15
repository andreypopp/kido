use super::*;
use crate::ffi::webview::{ForwardEnd, Request, Task, TaskKind, WebviewEvent, Write, post_webview};
use crate::webview::{Event, Kind, Upstream};
use ko_wire::protocol::{CloseCode, ForwardClose};

#[derive(Debug)]
pub(super) struct Open {
    pub(super) task: Arc<Task>,
    upstream: Upstream,
    receive: Receive,
}

#[derive(Debug)]
enum Receive {
    Webview,
    Forward {
        inbound: Inbound,
        shutdown: Option<u64>,
    },
    ForwardClosing,
}

#[derive(Debug)]
enum Inbound {
    Marker,
    Data,
    Eof,
}

pub(super) fn failed(shared: &Arc<Shared>, task: &Arc<Task>, code: Code, message: &str) {
    post_webview(
        shared,
        task,
        if task.socket() {
            closed(task, code, CloseCode::INTERNAL, message, false)
        } else {
            task.ended();
            WebviewEvent::End(code, string(message))
        },
    );
}

fn closed(
    task: &Task,
    result: Code,
    code: CloseCode,
    reason: &str,
    local_end: bool,
) -> WebviewEvent {
    let aborted = task.ended();
    if !task.forward() {
        return WebviewEvent::Close {
            result,
            code,
            reason: string(reason),
        };
    }
    let (result, end) = match result {
        _ if aborted => (Code::Ok, ForwardEnd::Closed),
        Code::Protocol => (Code::Ok, ForwardEnd::Protocol),
        Code::Ok if code == CloseCode::NORMAL && local_end => (Code::Ok, ForwardEnd::Closed),
        Code::Ok if code == CloseCode::AWAY => (Code::Closed, ForwardEnd::Io),
        Code::Ok => (
            Code::Ok,
            match ForwardClose::from_frame(code, reason) {
                Some(ForwardClose::Refused) => ForwardEnd::Refused,
                Some(ForwardClose::Unreachable) => ForwardEnd::Unreachable,
                Some(ForwardClose::Timeout) => ForwardEnd::Timeout,
                Some(ForwardClose::Io) => ForwardEnd::Io,
                Some(ForwardClose::Limit) => ForwardEnd::Limit,
                Some(ForwardClose::Unsupported | ForwardClose::AfterEof) | None => {
                    ForwardEnd::Protocol
                }
            },
        ),
        _ => (result, ForwardEnd::Io),
    };
    WebviewEvent::ForwardClose(result, end)
}

impl Engine<'_> {
    pub(super) fn arm_webview_deadline(&mut self) {
        let deadline = self
            .webview
            .iter()
            .filter_map(|open| open.upstream.deadline())
            .min();
        if deadline == self.webview_due {
            return;
        }
        self.webview_due = deadline;
        if let Some(deadline) = deadline {
            let _ = self.poll.start(
                self.webview_deadline,
                deadline.saturating_duration_since(Instant::now()),
                None,
            );
        } else {
            self.poll.stop(self.webview_deadline);
        }
    }

    pub(super) fn webview_expired(&mut self, now: Instant) {
        let mut at = 0;
        while at < self.webview.len() {
            match self.webview[at].upstream.expired(&mut self.poll, now) {
                Ok(true) => self.end_webview(at, Code::Io, "webview request timed out"),
                Ok(false) => at += 1,
                Err(error) => {
                    let (code, message) = failure(&error);
                    self.end_webview(at, code, &message);
                }
            }
        }
    }
    pub(super) fn webview_index(&self, id: u64) -> Option<usize> {
        self.webview.iter().position(|open| open.task.id == id)
    }
    pub(super) fn webview_start(&mut self, task: Arc<Task>, request: Request) {
        if task.cancelled() || self.shared.cancel.is_set() {
            task.finish();
            return;
        }
        if task.aborting() {
            failed(self.shared, &task, Code::Closed, "");
            task.finish();
            return;
        }
        let Some(client) = self.connection.session().map(|session| session.client) else {
            failed(self.shared, &task, Code::Closed, "client link is closed");
            task.finish();
            return;
        };
        let (_, target) = request.route.to_request();
        let setup = match task.kind() {
            TaskKind::Fetch => Some((
                Kind::Http(request.route.method()),
                Some(client),
                Receive::Webview,
            )),
            TaskKind::Socket => request
                .route
                .upgrade()
                .map(|limit| (Kind::Upgrade(limit), Some(client), Receive::Webview)),
            TaskKind::Forward => request.route.upgrade().map(|limit| {
                (
                    Kind::Upgrade(limit),
                    None,
                    Receive::Forward {
                        inbound: Inbound::Marker,
                        shutdown: None,
                    },
                )
            }),
        };
        let Some((kind, client, receive)) = setup else {
            failed(
                self.shared,
                &task,
                Code::Protocol,
                "missing WebSocket route",
            );
            task.finish();
            return;
        };
        let Some(endpoint) = locked(&self.shared.resolved).clone() else {
            failed(self.shared, &task, Code::NoServer, "no resolved server");
            task.finish();
            return;
        };
        match Upstream::open(
            &mut self.poll,
            &endpoint,
            kind,
            &target,
            &request.headers,
            crate::wire::exchange::Destination::Server {
                client,
                caller: None,
            },
            &request.body,
        ) {
            Ok(upstream) => {
                self.webview.push(Open {
                    task,
                    upstream,
                    receive,
                });
            }
            Err(error) => {
                let (code, message) = failure(&error);
                failed(self.shared, &task, code, &message);
                task.finish();
            }
        }
    }
    pub(super) fn webview_shutdown(&mut self) {
        for open in std::mem::take(&mut self.webview) {
            open.dispose(&mut self.poll);
        }
        let batch = std::mem::take(&mut *locked(&self.shared.commands));
        for command in batch {
            if let Command::WebviewStart(task, _) = command {
                task.finish();
            }
        }
    }
    pub(super) fn end_webview(&mut self, at: usize, code: Code, message: &str) {
        let open = self.webview.remove(at);
        if !open.upstream.reported() {
            failed(self.shared, &open.task, code, message);
        }
        open.dispose(&mut self.poll);
    }
    pub(super) fn webview_ready(&mut self, at: usize, ready: Ready) {
        if self.webview[at].task.aborting() {
            self.end_webview(at, Code::Closed, "");
            return;
        }
        match self.webview[at].ready(self.shared, &mut self.poll, ready) {
            Ok(true) => self.webview.remove(at).dispose(&mut self.poll),
            Ok(false) => {}
            Err((code, message)) => self.end_webview(at, code, &message),
        }
    }
    pub(super) fn webview_write(&mut self, id: u64, write: Write) {
        let Some(at) = self.webview_index(id) else {
            return;
        };
        if self.webview[at].task.aborting() {
            self.end_webview(at, Code::Closed, "");
            return;
        }
        match self.webview[at].write(write) {
            Ok(()) => {
                let token = self.webview[at].token();
                self.webview_ready(at, buffered(token));
            }
            Err(error) => {
                let (code, message) = failure(&error);
                self.end_webview(at, code, &message);
            }
        }
    }
}
impl Open {
    pub(super) fn token(&self) -> Token {
        self.upstream.token()
    }

    pub(super) fn dispose(self, poll: &mut Poll) {
        self.upstream.dispose(poll);
        self.task.finish();
    }
    fn write(&mut self, write: Write) -> io::Result<()> {
        match write {
            Write::Send { serial, message } => {
                let eof =
                    matches!(&message, tungstenite::Message::Binary(bytes) if bytes.is_empty());
                let range = self.upstream.send(message)?;
                if eof && let Receive::Forward { shutdown, .. } = &mut self.receive {
                    *shutdown = range.as_ref().map(|range| range.end);
                }
                self.task.writing(serial, range);
            }
            Write::Close { code, reason } => {
                self.upstream.close(code, reason)?;
                if self.task.forward() {
                    self.receive = Receive::ForwardClosing;
                }
            }
        }
        Ok(())
    }
    fn progress(&self, shared: &Arc<Shared>) {
        let count = self.task.progress(self.upstream.written());
        if count != 0 {
            post_webview(shared, &self.task, WebviewEvent::ForwardDrained(count));
        }
    }

    fn reads(&self) -> bool {
        matches!(self.receive, Receive::ForwardClosing) || !self.task.backed_up()
    }

    fn ready(
        &mut self,
        shared: &Arc<Shared>,
        poll: &mut Poll,
        ready: Ready,
    ) -> Result<bool, Failed> {
        if self.task.cancelled() {
            return Ok(true);
        }
        let token = self.upstream.token();
        self.upstream.begin_turn();
        if ready.write {
            self.upstream
                .writable(poll)
                .map_err(|error| failure(&error))?;
        }
        if ready.write || (ready.read && !self.upstream.drained()) {
            self.upstream.flush(poll).map_err(|error| failure(&error))?;
            self.progress(shared);
        }
        if token != self.upstream.token() {
            return Ok(false);
        }
        if self.upstream.reported() && self.upstream.drained() {
            return Ok(true);
        }
        if ready.read || ready.write {
            while self.reads() {
                let event = self
                    .upstream
                    .next(poll)
                    .map_err(|error| failure(&error.into()))?;
                self.progress(shared);
                let Some(event) = event else {
                    break;
                };
                let event = match event {
                    Event::Response(head) => {
                        if self.task.socket() {
                            return Err(failure(&ko_wire::ws::refused(&head)));
                        }
                        WebviewEvent::Response {
                            status: head.status,
                            headers: head.headers,
                        }
                    }
                    Event::Upgraded(_) if self.task.forward() => continue,
                    Event::Upgraded(head) => {
                        if !self.task.opened() {
                            return Ok(true);
                        }
                        WebviewEvent::Response {
                            status: head.status,
                            headers: head.headers,
                        }
                    }
                    Event::Body(bytes) => WebviewEvent::Body(bytes),
                    Event::End => {
                        post_webview(shared, &self.task, WebviewEvent::End(Code::Ok, string("")));
                        return Ok(true);
                    }
                    Event::Message { data, binary } => match &mut self.receive {
                        Receive::Webview => WebviewEvent::Message { data, binary },
                        Receive::ForwardClosing => continue,
                        _ if binary != protocol::webview::FrameKind::Binary => {
                            return Err((Code::Protocol, "text on a forward".to_owned()));
                        }
                        Receive::Forward {
                            inbound: inbound @ Inbound::Marker,
                            ..
                        } if data.as_ref() == protocol::FORWARD_OPEN => {
                            if !self.task.opened() {
                                return Ok(self.task.cancelled());
                            }
                            *inbound = Inbound::Data;
                            WebviewEvent::ForwardOpen
                        }
                        Receive::Forward {
                            inbound: Inbound::Marker,
                            ..
                        } => {
                            return Err((Code::Protocol, "forward open marker missing".to_owned()));
                        }
                        Receive::Forward {
                            inbound: inbound @ Inbound::Data,
                            ..
                        } if data.is_empty() => {
                            *inbound = Inbound::Eof;
                            WebviewEvent::ForwardEof
                        }
                        Receive::Forward {
                            inbound: Inbound::Data,
                            ..
                        } => WebviewEvent::Message { data, binary },
                        Receive::Forward {
                            inbound: Inbound::Eof,
                            ..
                        } => {
                            return Err((Code::Protocol, "message after forward EOF".to_owned()));
                        }
                    },
                    Event::Closed {
                        code,
                        reason,
                        result,
                    } => {
                        let result = result.map_or_else(
                            |error| {
                                if code == CloseCode::SIZE {
                                    Code::Protocol
                                } else {
                                    failure(&error).0
                                }
                            },
                            |()| Code::Ok,
                        );
                        let local_end = match self.receive {
                            Receive::ForwardClosing => true,
                            Receive::Forward {
                                inbound: Inbound::Eof,
                                shutdown: Some(end),
                            } => self.upstream.written() >= end,
                            _ => false,
                        };
                        closed(&self.task, result, code, reason.as_str(), local_end)
                    }
                };
                post_webview(shared, &self.task, event);
                if self.upstream.reported() {
                    break;
                }
            }
        }
        self.upstream.flush(poll).map_err(|error| failure(&error))?;
        self.progress(shared);
        self.upstream.interest(poll, self.reads());
        Ok(self.upstream.reported() && self.upstream.drained())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::AsFd;
    use std::os::unix::net::UnixStream;
    use tungstenite::Message;

    #[test]
    fn a_partial_frame_write_reduces_buffered_payload_bytes() {
        let (ours, _peer) = UnixStream::pair().unwrap();
        ko_sys::sock::set_send_buffer(ours.as_fd(), 4096).unwrap();
        let mut poll = Poll::new();
        let link = Link::of(ours, Vec::new(), protocol::Upgrade::Page);
        let upstream = Upstream::socket(&mut poll, link).unwrap();
        let bytes = protocol::EXEC_CHUNK;
        let (task, serial) = crate::ffi::webview::tests::socket_task(bytes);
        let mut open = Open {
            task: Arc::clone(&task),
            upstream,
            receive: Receive::Webview,
        };
        open.write(Write::Send {
            serial,
            message: Message::binary(vec![1; bytes]),
        })
        .unwrap();
        open.upstream.flush(&mut poll).unwrap();
        let written = usize::try_from(open.upstream.written()).unwrap();
        assert!(written > 14 && written < bytes);
        task.progress(open.upstream.written());
        assert_eq!(task.buffered(), bytes - (written - 14));
        open.dispose(&mut poll);
    }
}
