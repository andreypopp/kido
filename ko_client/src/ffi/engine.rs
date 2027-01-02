#![deny(unsafe_code)]

mod webview;

use std::io;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use ko_pane_wire::frame::Limits;
use ko_pane_wire::ring::Slice as Header;
use ko_sys::event::{Due, Events, Interest, Mode, Poll, Ready, Timer, Token};
use ko_wire::api::{Offset, Route};
use ko_wire::ids::ClientId;
use ko_wire::protocol::{
    self, ClientEvent, ClientRequest, Hello, ViewEvent as Wire, ViewRequest, json,
};
use ko_wire::ws::{Parsed, parse_record};
use tungstenite::Bytes;

use super::view::{Feed, Slice, View};
use super::{Code, Command, Lifecycle, Posted, Shared, ViewEvent, layout_of, locked, post, string};
use crate::connect;
use crate::endpoint::{Dial, Resolving};
use crate::links::{
    At, Carrier, Class, Due as LinkDue, End, Failed as JoinFailed, Hint, Limits as LinkLimits,
    Links, Lost, Opened, Probed, Rejoin as LinkRejoin, Step, Verdict,
};
use crate::model::{Applied, Greeting, JoinError, KeptSeen, Model, Rejoin};
use crate::wire::quic::Migration;
use crate::wire::quic::h3::{Connection as Quic, StreamFailure};
use crate::wire::{self, Connecting, Link, Next, READ_TIMEOUT, UpgradeStep, buffered, text};

pub(super) const PROBE: Duration = Duration::from_secs(3);
const KEEP_ALIVE: Duration = Duration::from_secs(15);
const QUIC_HANDSHAKE_LIMIT: Duration = Duration::from_secs(2);

#[derive(Debug)]
enum Transport {
    Direct,
    QuicDialing {
        owner: Quic,
        target: Arc<crate::endpoint::Remote>,
        addresses: Arc<[std::net::SocketAddr]>,
        remaining: std::collections::VecDeque<std::net::SocketAddr>,
        deadline: Instant,
        attempt_due: Instant,
    },
    Quic {
        owner: Quic,
    },
}
impl Transport {
    fn dispose(self, poll: &mut Poll, error: io::Error) {
        match self {
            Self::Direct => {}
            Self::QuicDialing { owner, .. } | Self::Quic { owner } => owner.detach(poll, error),
        }
    }
}
#[derive(Debug, Clone, Copy)]
enum QuicEvent {
    Ready(Ready),
    Due(Due),
    FinishTurn,
}

#[derive(Debug)]
struct Session {
    link: Link,
    token: Token,
    client: ClientId,
    limits: Limits,
}

#[derive(Debug)]
enum Connection {
    None,
    Resolving {
        resolver: Resolving,
        token: Token,
    },
    Upgrading {
        link: Connecting,
    },
    Greeting {
        link: Box<Link>,
        token: Token,
        greeting: Greeting,
    },
    Probing {
        exchange: crate::wire::exchange::Exchange,
        response: Option<ko_wire::http::Response>,
        failed: Failed,
    },
    Established(Session),
}

impl Connection {
    fn session(&self) -> Option<&Session> {
        match self {
            Self::Established(session) => Some(session),
            _ => None,
        }
    }

    fn session_mut(&mut self) -> Option<&mut Session> {
        match self {
            Self::Established(session) => Some(session),
            _ => None,
        }
    }

    fn token(&self) -> Option<Token> {
        match self {
            Self::None => None,
            Self::Resolving { token, .. } | Self::Greeting { token, .. } => Some(*token),
            Self::Upgrading { link } => Some(link.token()),
            Self::Probing { exchange, .. } => Some(exchange.token()),
            Self::Established(session) => Some(session.token),
        }
    }

    fn dispose(self, poll: &mut Poll) {
        if let Some(token) = self.token() {
            poll.unwatch(token);
        }
    }
}

#[derive(Debug)]
enum ViewLink {
    None,
    Connecting(Connecting),
    Open { link: Box<Link>, token: Token },
}

impl ViewLink {
    fn token(&self) -> Option<Token> {
        match self {
            Self::None => None,
            Self::Connecting(link) => Some(link.token()),
            Self::Open { token, .. } => Some(*token),
        }
    }
}

struct Open {
    view: Arc<View>,
    link: ViewLink,
    resync: bool,
}

struct Engine<'a> {
    shared: &'a Arc<Shared>,
    seen: Option<Arc<KeptSeen>>,
    poll: Poll,
    events: Events,
    wake: Token,
    deadline: Timer,
    armed_deadline: Option<Instant>,
    webview_deadline: Timer,
    webview_due: Option<Instant>,
    started: Instant,
    links: Links,
    connection: Connection,
    transport: Transport,
    dial: Timer,
    views: Vec<Open>,
    webview: Vec<webview::Open>,
}

type Failed = (Code, String);

pub(super) fn failure(error: &io::Error) -> Failed {
    let code = if let Some(failure) = error
        .get_ref()
        .and_then(|error| error.downcast_ref::<crate::endpoint::tls::Failure>())
    {
        match failure {
            crate::endpoint::tls::Failure::Tls(_) => Code::Tls,
            crate::endpoint::tls::Failure::Identity(_) => Code::Identity,
        }
    } else if connect::absent(error)
        || matches!(
            error.kind(),
            io::ErrorKind::TimedOut
                | io::ErrorKind::AddrNotAvailable
                | io::ErrorKind::NetworkUnreachable
                | io::ErrorKind::HostUnreachable
                | io::ErrorKind::NetworkDown
        )
    {
        Code::NoServer
    } else if error.kind() == io::ErrorKind::InvalidData {
        Code::Protocol
    } else if matches!(
        error.kind(),
        io::ErrorKind::BrokenPipe
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::NotConnected
            | io::ErrorKind::UnexpectedEof
    ) {
        Code::Closed
    } else {
        Code::Io
    };
    (code, error.to_string())
}

fn protocol_error(message: String) -> Failed {
    (Code::Protocol, message)
}

fn nanos(duration: Duration) -> u64 {
    u64::try_from(duration.as_nanos()).unwrap_or(u64::MAX)
}

fn at(started: Instant, instant: Instant) -> At {
    At::new(nanos(instant.saturating_duration_since(started)))
}

pub(super) fn run(shared: &Arc<Shared>, seen: Option<Arc<KeptSeen>>) {
    let started = Instant::now();
    let mut poll = Poll::new();
    let wake = poll.watch(shared.wake.fd(), Interest::Read);
    poll.watch(shared.cancel.fd(), Interest::Read);
    let mut engine = Engine {
        shared,
        seen,
        events: Events::default(),
        wake,
        deadline: poll.timer(),
        armed_deadline: None,
        webview_deadline: poll.timer(),
        webview_due: None,
        started,
        links: Links::new(
            at(started, Instant::now()),
            LinkLimits {
                join: nanos(READ_TIMEOUT),
                watchdog: nanos(shared.watchdog),
                probe: nanos(PROBE),
            },
        ),
        connection: Connection::None,
        transport: Transport::Direct,
        dial: poll.timer(),
        views: Vec::new(),
        webview: Vec::new(),
        poll,
    };
    engine.serve();
    shared.up.store(false, Ordering::SeqCst);
    engine.webview_shutdown();
    for open in &mut engine.views {
        open.unlink(&mut engine.poll);
    }
    std::mem::replace(&mut engine.connection, Connection::None).dispose(&mut engine.poll);
    std::mem::replace(&mut engine.transport, Transport::Direct)
        .dispose(&mut engine.poll, io::ErrorKind::Interrupted.into());
}

impl Engine<'_> {
    fn serve(&mut self) {
        self.connect();
        self.settle();
        while !self.shared.cancel.is_set() {
            if self.poll.turn(Mode::Wait, &mut self.events).is_err() {
                return;
            }
            for at in 0..self.events.ready().len() {
                if let Some(ready) = self.events.ready().get(at).copied() {
                    self.ready(self.poll.wants(ready));
                }
            }
            for at in 0..self.events.due().len() {
                let Some(due) = self.events.due().get(at).copied() else {
                    continue;
                };
                if !self.poll.current(due) {
                    continue;
                }
                if self.drive_quic(QuicEvent::Due(due)) {
                    continue;
                }
                if due.timer == self.deadline {
                    self.armed_deadline = None;
                    self.expire_links();
                } else if due.timer == self.webview_deadline {
                    self.webview_due = None;
                    self.webview_expired(Instant::now());
                }
            }
            self.drive_quic(QuicEvent::FinishTurn);
            self.settle();
        }
    }

    fn now(&self) -> At {
        at(self.started, Instant::now())
    }

    fn instant(&self, at: At) -> Instant {
        self.started + Duration::from_nanos(at.nanos())
    }

    fn settle(&mut self) {
        for id in self.links.pending(self.now()) {
            self.dial_view(id);
        }
        let next = self
            .links
            .deadline()
            .map(|at| self.instant(at))
            .into_iter()
            .chain(self.join_io_deadline())
            .chain(self.views.iter().filter_map(|open| match &open.link {
                ViewLink::Connecting(link) => Some(link.deadline()),
                _ => None,
            }))
            .min();
        if next != self.armed_deadline {
            self.armed_deadline = next;
            if let Some(next) = next {
                let _ = self.poll.start(
                    self.deadline,
                    next.saturating_duration_since(Instant::now()),
                    None,
                );
            } else {
                self.poll.stop(self.deadline);
            }
        }
        self.arm_webview_deadline();
    }

    fn expire_links(&mut self) {
        self.sync_pauses();
        self.expire_view_upgrades(self.links.deadline().map(|due| self.instant(due)));
        loop {
            let now = self.now();
            match self.links.due(now) {
                LinkDue::None => break,
                LinkDue::Dial => self.connect(),
                LinkDue::Probe => {
                    if let Connection::Probing {
                        exchange, failed, ..
                    } = std::mem::replace(&mut self.connection, Connection::None)
                    {
                        exchange.dispose(&mut self.poll);
                        self.finish_probe(failed, None);
                    }
                }
                LinkDue::Join => self.join_failed(failure(&io::ErrorKind::TimedOut.into())),
                LinkDue::Silent => self.lose(Code::Silent, "the server went silent"),
                LinkDue::View(id) => {
                    self.end_link(
                        id,
                        End::Fault(Code::Silent.class()),
                        Code::Silent,
                        "the pane view went silent",
                    );
                }
            }
            if self.shared.cancel.is_set() {
                return;
            }
        }
        if self
            .join_io_deadline()
            .is_some_and(|due| Instant::now() >= due)
            && let Some(token) = self.connection.token()
        {
            self.join_ready(buffered(token));
        }
        self.expire_view_upgrades(None);
    }

    fn expire_view_upgrades(&mut self, before: Option<Instant>) {
        let now = Instant::now();
        let mut index = 0;
        while let Some(open) = self.views.get(index) {
            let id = open.view.id;
            if let ViewLink::Connecting(link) = &open.link
                && link.deadline() <= now
                && before.is_none_or(|due| link.deadline() < due)
            {
                self.view_ready(
                    index,
                    Ready {
                        token: link.token(),
                        read: false,
                        write: false,
                    },
                );
                if !self.views.get(index).is_some_and(|open| open.view.id == id) {
                    continue;
                }
            }
            index += 1;
        }
    }

    fn join_io_deadline(&self) -> Option<Instant> {
        match &self.connection {
            Connection::Upgrading { link } => Some(link.deadline()),
            Connection::Probing { exchange, .. } => Some(exchange.deadline()),
            _ => None,
        }
    }

    fn connect(&mut self) {
        self.links.join(self.now());
        let started = Resolving::start(&self.shared.endpoint);
        let result = started.and_then(|resolver| match resolver.take()? {
            Some(endpoint) => self.dial(endpoint),
            None => {
                let descriptor = resolver
                    .fd()
                    .ok_or_else(|| io::Error::other("resolver wake missing"))?;
                let token = self.poll.watch(descriptor, Interest::Read);
                self.connection = Connection::Resolving { resolver, token };
                Ok(())
            }
        });
        if let Err(error) = result {
            self.join_failed(failure(&error));
        }
    }

    fn join_failed(&mut self, failed: Failed) {
        std::mem::replace(&mut self.connection, Connection::None).dispose(&mut self.poll);
        if self.shared.cancel.is_set() {
            return;
        }
        let (code, message) = &failed;
        match self.links.join_failed(self.now(), code.class()) {
            JoinFailed::Lost(lost) => self.perform(lost, *code, message),
            JoinFailed::Probe => {
                let endpoint = locked(&self.shared.resolved).clone();
                let deadline = self.links.deadline().map(|due| self.instant(due));
                let started = endpoint
                    .zip(deadline)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::NotConnected))
                    .and_then(|(endpoint, deadline)| {
                        let (_, target) = Route::Version {}.to_request();
                        let request = crate::wire::exchange::Request {
                            kind: crate::wire::exchange::RequestKind::Http {
                                method: protocol::Method::Get,
                                target,
                                headers: vec![("Connection".to_owned(), "close".to_owned())],
                                body: crate::wire::exchange::Body::Complete(b""),
                            },
                            destination: crate::wire::exchange::Destination::Server {
                                client: None,
                                caller: None,
                            },
                        };
                        crate::wire::exchange::Exchange::start(
                            &mut self.poll,
                            &endpoint,
                            request,
                            crate::wire::Limit::Deadline(deadline),
                        )
                    });
                match started {
                    Ok(exchange) => {
                        self.connection = Connection::Probing {
                            exchange,
                            response: None,
                            failed,
                        }
                    }
                    Err(_) => self.finish_probe(failed, None),
                }
            }
        }
    }

    fn finish_probe(&mut self, failed: Failed, mismatch: Option<(Code, protocol::Version)>) {
        match self
            .links
            .probed(self.now(), mismatch.is_some(), failed.0.class())
        {
            Probed::Mismatch { .. } => {
                self.poll.stop(self.dial);
                std::mem::replace(&mut self.transport, Transport::Direct).dispose(
                    &mut self.poll,
                    io::Error::new(io::ErrorKind::InvalidData, "server version mismatch"),
                );
                self.shared.up.store(false, Ordering::SeqCst);
                if let Some((code, server)) = mismatch {
                    post(self.shared, Posted::Mismatch(code, server));
                    self.close_views(code, "server version mismatch");
                }
            }
            Probed::Lost(lost) => self.perform(lost, failed.0, &failed.1),
        }
    }

    fn probe_ready(&mut self, ready: Ready) {
        let Connection::Probing {
            mut exchange,
            mut response,
            failed,
        } = std::mem::replace(&mut self.connection, Connection::None)
        else {
            return;
        };
        let result: io::Result<bool> = (|| {
            if exchange.expired(&mut self.poll, Instant::now())? {
                return Err(io::ErrorKind::TimedOut.into());
            }
            exchange.begin_turn();
            if ready.write {
                exchange.writable(&mut self.poll)?;
            }
            exchange.flush(&mut self.poll)?;
            while let Some(event) = exchange.next(&mut self.poll).map_err(io::Error::from)? {
                match event {
                    ko_wire::http::response::Event::Head(head) => response = Some(head),
                    ko_wire::http::response::Event::Body(bytes) => {
                        if let Some(response) = &mut response {
                            wire::append_reply(
                                &mut response.body,
                                &bytes,
                                ko_wire::http::MAX_BODY,
                            )?;
                        }
                    }
                    ko_wire::http::response::Event::End
                    | ko_wire::http::response::Event::Upgrade(_) => return Ok(true),
                }
            }
            exchange.interest(&mut self.poll, true);
            Ok(false)
        })();
        match result {
            Ok(false) => {
                self.connection = Connection::Probing {
                    exchange,
                    response,
                    failed,
                };
            }
            _ => {
                exchange.dispose(&mut self.poll);
                let mismatch = result
                    .ok()
                    .and(response.as_ref())
                    .and_then(|response| crate::api::version_response(response).ok())
                    .and_then(|(kind, version)| kind.map(|kind| (Code::of(&kind), version)));
                self.finish_probe(failed, mismatch);
            }
        }
    }

    fn join_limit(&self) -> io::Result<Instant> {
        self.links
            .join_due()
            .map(|due| self.instant(due))
            .ok_or_else(|| io::Error::other("no client join"))
    }

    fn dial(&mut self, dial: Dial) -> io::Result<()> {
        match dial {
            Dial::Unix(path) => self.upgrade(Arc::new(crate::endpoint::Resolved::Unix(path))),
            Dial::Remote { target, addresses } => {
                if target.choice() == crate::endpoint::Choice::Tcp {
                    self.upgrade(Arc::new(crate::endpoint::Resolved::Tls {
                        target: Arc::clone(&target.tcp),
                        addresses,
                    }))
                } else {
                    let remaining = addresses.iter().copied().collect();
                    self.start_quic(
                        target,
                        addresses,
                        remaining,
                        (Instant::now() + QUIC_HANDSHAKE_LIMIT).min(self.join_limit()?),
                    )
                }
            }
        }
    }

    fn start_quic(
        &mut self,
        target: Arc<crate::endpoint::Remote>,
        addresses: Arc<[std::net::SocketAddr]>,
        mut remaining: std::collections::VecDeque<std::net::SocketAddr>,
        deadline: Instant,
    ) -> io::Result<()> {
        while Instant::now() < deadline {
            let now = Instant::now();
            let share = deadline.saturating_duration_since(now)
                / u32::try_from(remaining.len()).unwrap_or(u32::MAX).max(1);
            let attempt_due = now + share;
            let Some(peer) = remaining.pop_front() else {
                break;
            };
            match Quic::start(&target, peer, &mut self.poll, KEEP_ALIVE) {
                Ok((owner, access)) => {
                    if let Err(error) = self.poll.start(
                        self.dial,
                        attempt_due.saturating_duration_since(Instant::now()),
                        None,
                    ) {
                        owner.detach(
                            &mut self.poll,
                            io::Error::new(error.kind(), error.to_string()),
                        );
                        return Err(error);
                    }
                    self.transport = Transport::QuicDialing {
                        owner,
                        target,
                        addresses,
                        remaining,
                        deadline,
                        attempt_due,
                    };
                    return self.upgrade(Arc::new(crate::endpoint::Resolved::Quic(access)));
                }
                Err(failed) => {
                    if crate::wire::stream::terminal(&failed) {
                        return Err(failed);
                    }
                }
            }
        }
        *locked(&self.shared.resolved) = None;
        target.choose(crate::endpoint::Choice::Tcp);
        self.upgrade(Arc::new(crate::endpoint::Resolved::Tls {
            target: Arc::clone(&target.tcp),
            addresses,
        }))
    }

    fn drive_quic(&mut self, event: QuicEvent) -> bool {
        let transport = std::mem::replace(&mut self.transport, Transport::Direct);
        let (mut owner, dial) = match transport {
            Transport::Direct => return false,
            Transport::Quic { owner } => (owner, None),
            Transport::QuicDialing {
                owner,
                target,
                addresses,
                remaining,
                deadline,
                attempt_due,
            } => (
                owner,
                Some((target, addresses, remaining, deadline, attempt_due)),
            ),
        };
        let result = match event {
            QuicEvent::Ready(ready) => owner.ready(&mut self.poll, ready),
            QuicEvent::Due(due) if due.timer == self.dial => Ok(true),
            QuicEvent::Due(due) => owner.due(&mut self.poll, due),
            QuicEvent::FinishTurn => owner.finish_turn(&mut self.poll),
        };
        let established = owner.established();
        if established && let Some((target, ..)) = &dial {
            target.choose(crate::endpoint::Choice::Quic);
            self.poll.stop(self.dial);
        }
        let result = result.and_then(|handled| {
            if !established
                && dial
                    .as_ref()
                    .is_some_and(|(_, _, _, _, attempt_due)| Instant::now() >= *attempt_due)
            {
                Err(io::ErrorKind::TimedOut.into())
            } else {
                Ok(handled)
            }
        });
        match result {
            Ok(handled) => {
                self.transport = match dial {
                    Some((target, addresses, remaining, deadline, attempt_due)) if !established => {
                        Transport::QuicDialing {
                            owner,
                            target,
                            addresses,
                            remaining,
                            deadline,
                            attempt_due,
                        }
                    }
                    _ => {
                        self.poll.stop(self.dial);
                        Transport::Quic { owner }
                    }
                };
                handled
            }
            Err(error) => {
                let failed = failure(&error);
                let idle = error
                    .get_ref()
                    .is_some_and(|error| error.is::<crate::wire::quic::IdleTimeout>());
                std::mem::replace(&mut self.connection, Connection::None).dispose(&mut self.poll);
                owner.detach(&mut self.poll, error);
                self.poll.stop(self.dial);
                *locked(&self.shared.resolved) = None;
                if idle {
                    self.rejoin();
                } else if let Some((target, addresses, remaining, deadline, _)) = dial
                    && !established
                    && !matches!(failed.0.class(), Class::Terminal)
                {
                    if let Err(error) = self.start_quic(target, addresses, remaining, deadline) {
                        self.join_failed(failure(&error));
                    }
                } else {
                    self.lose(failed.0, &failed.1);
                }
                true
            }
        }
    }

    fn upgrade(&mut self, endpoint: Arc<crate::endpoint::Resolved>) -> io::Result<()> {
        *locked(&self.shared.resolved) = Some(Arc::clone(&endpoint));
        let link = Connecting::start(
            &endpoint,
            None,
            &Route::Client {},
            Some(Arc::clone(&self.shared.cancel)),
            self.join_limit()?.saturating_duration_since(Instant::now()),
            &mut self.poll,
        )?;
        self.connection = Connection::Upgrading { link };
        Ok(())
    }

    fn hello(&self) -> Hello {
        let shared = self.shared;
        {
            let greeting = locked(&shared.hello);
            Hello {
                program: greeting.program,
                device: greeting.device.clone(),
                remote: greeting.remote,
                webview: greeting.webview,
                focused: greeting.focused,
                sizing: greeting.sizing.clone(),
                people: true,
                selection: locked(&shared.model)
                    .as_ref()
                    .map(super::Model::remembered_selection)
                    .or_else(|| greeting.selection.clone()),
            }
        }
    }

    fn join_ready(&mut self, mut ready: Ready) {
        if matches!(self.connection, Connection::Probing { .. }) {
            self.probe_ready(ready);
            return;
        }
        let token = ready.token;
        let result = self.advance_join(&mut ready);
        if let Err(error) = result {
            self.poll.unwatch(token);
            self.join_failed(error);
        }
    }

    fn advance_join(&mut self, ready: &mut Ready) -> Result<(), Failed> {
        let due = self.join_limit().map_err(|error| failure(&error))?;
        if Instant::now() >= due {
            return Err(failure(&io::ErrorKind::TimedOut.into()));
        }
        let state = std::mem::replace(&mut self.connection, Connection::None);
        match state {
            Connection::Resolving { resolver, token } => {
                match resolver.take().map_err(|error| failure(&error))? {
                    Some(endpoint) => {
                        self.poll.unwatch(token);
                        self.dial(endpoint).map_err(|error| failure(&error))?;
                    }
                    None => self.connection = Connection::Resolving { resolver, token },
                }
                Ok(())
            }
            Connection::Upgrading { link } => {
                match link.advance(&mut self.poll, ready).map_err(|error| {
                    let (code, message) = failure(&error);
                    (
                        if code == Code::Closed {
                            Code::NoServer
                        } else {
                            code
                        },
                        message,
                    )
                })? {
                    UpgradeStep::Pending(link) => {
                        self.connection = Connection::Upgrading { link };
                        Ok(())
                    }
                    UpgradeStep::Refused(response) => Err(if response.status == 502 {
                        (Code::NoServer, "proxy cannot reach server".to_owned())
                    } else {
                        protocol_error(format!("HTTP {} {}", response.status, response.reason))
                    }),
                    UpgradeStep::Open(mut link) => {
                        let token = ready.token;
                        link.send(json(&ClientRequest::Hello(self.hello())))
                            .and_then(|()| link.settle(&mut self.poll))
                            .map_err(|error| failure(&error))?;
                        self.connection = Connection::Greeting {
                            link,
                            token,
                            greeting: Greeting::Welcome,
                        };
                        self.advance_join(&mut buffered(token))
                    }
                }
            }
            Connection::Greeting {
                mut link,
                token,
                mut greeting,
            } => {
                link.begin_turn();
                if ready.write || (ready.read && !link.drained()) {
                    link.settle(&mut self.poll)
                        .map_err(|error| failure(&error))?;
                }
                loop {
                    match link
                        .next(&mut self.poll, Instant::now())
                        .map_err(|error| failure(&error))?
                    {
                        Next::Wait => {
                            self.connection = Connection::Greeting {
                                link,
                                token,
                                greeting,
                            };
                            return Ok(());
                        }
                        Next::Text(event) => {
                            let event = protocol::decode::<ClientEvent>(event.as_bytes())
                                .map_err(|error| protocol_error(text(error)))?;
                            if let Some((model, applied)) =
                                greeting.advance(event).map_err(|error| match error {
                                    JoinError::Refused(message) => (Code::Refused, message),
                                    JoinError::Protocol(message) => protocol_error(message),
                                    JoinError::Io(error) => failure(&error),
                                })?
                            {
                                self.joined(link, token, model, applied);
                                return Ok(());
                            }
                        }
                        _ => return Err(protocol_error("client event missing".to_owned())),
                    }
                    if Instant::now() >= due {
                        return Err(failure(&io::ErrorKind::TimedOut.into()));
                    }
                }
            }
            state => {
                self.connection = state;
                Ok(())
            }
        }
    }

    fn joined(&mut self, link: Box<Link>, token: Token, mut joined: Model, applied: Applied) {
        let shared = self.shared;
        let layout = Posted::Layout(layout_of(&joined));
        let mut installed = locked(&shared.model);
        let (rejoin, first) = match installed.as_mut() {
            Some(earlier) => (earlier.gate(joined), false),
            None => {
                if let Some(seen) = self.seen.take() {
                    joined.restore_seen(&seen);
                }
                (Rejoin::Fresh(joined), true)
            }
        };
        let (model, fresh) = match rejoin {
            Rejoin::Resume(model) => (model, false),
            Rejoin::Fresh(model) => (model, true),
        };
        let session = Session {
            link: *link,
            token,
            client: model.client,
            limits: model.limits,
        };
        *locked(&shared.client) = Some(model.client);
        let welcome = Posted::Welcome {
            client: string(&model.client.to_string()),
            instance: string(&model.instance.to_string()),
            fresh,
        };
        *installed = Some(model);
        drop(installed);
        self.links
            .greeted(at(self.started, session.link.received()));
        self.connection = Connection::Established(session);
        shared.up.store(true, Ordering::SeqCst);
        post(shared, welcome);
        post(shared, layout);
        if matches!(&applied, Applied::Selected(_, Some(_))) {
            self.announce(&applied);
        }
        if !first {
            let ids: Vec<_> = {
                let model = locked(&shared.model);
                self.views
                    .iter()
                    .filter(|open| {
                        fresh
                            || !model
                                .as_ref()
                                .is_some_and(|model| model.locate(open.view.pane).is_some())
                    })
                    .map(|open| open.view.id)
                    .collect()
            };
            let message = if fresh {
                "the server restarted"
            } else {
                "the pane is gone"
            };
            for id in ids {
                self.finish(id, Code::Closed, message);
            }
        }
        if let Err((code, message)) = self.client_ready(buffered(token)) {
            self.lose(code, &message);
        }
    }

    fn lose(&mut self, code: Code, message: &str) {
        let lost = self.links.lost(self.now(), code.class());
        self.perform(lost, code, message);
    }

    fn perform(&mut self, lost: Lost, code: Code, message: &str) {
        while !self.webview.is_empty() {
            self.end_webview(0, code, message);
        }
        if !matches!(lost, Lost::Outage { report: false, .. }) {
            post(self.shared, Posted::Failed(code, string(message)));
        }
        self.release(message);
        match lost {
            Lost::Stop { .. } => self.close_views(code, message),
            Lost::Outage { down, .. } => {
                let mut down = down.into_iter().peekable();
                for open in &mut self.views {
                    if down.peek() == Some(&open.view.id) {
                        down.next();
                        post_link(self.shared, &open.view, code, message);
                    }
                    open.unlink(&mut self.poll);
                }
            }
        }
    }

    fn release(&mut self, message: &str) {
        std::mem::replace(&mut self.connection, Connection::None).dispose(&mut self.poll);
        std::mem::replace(&mut self.transport, Transport::Direct).dispose(
            &mut self.poll,
            io::Error::new(io::ErrorKind::ConnectionReset, message.to_owned()),
        );
        self.poll.stop(self.dial);
        self.shared.up.store(false, Ordering::SeqCst);
        locked(&self.shared.commands).discard_sizes();
    }

    fn rejoin(&mut self) {
        if matches!(self.links.rejoin(self.now()), LinkRejoin::Ignore) {
            return;
        }
        const MOVED: &str = "the network path changed";
        while !self.webview.is_empty() {
            self.end_webview(0, Code::Closed, MOVED);
        }
        self.release(MOVED);
        for open in &mut self.views {
            open.unlink(&mut self.poll);
        }
        *locked(&self.shared.resolved) = None;
        self.connect();
    }

    fn sync_pauses(&mut self) {
        for open in &self.views {
            if open.view.paused() {
                self.links.paused(open.view.id);
            }
        }
    }

    fn ready(&mut self, ready: Ready) {
        if self.drive_quic(QuicEvent::Ready(ready)) {
            return;
        }
        if !(ready.read || ready.write) {
            return;
        }
        if ready.token == self.wake {
            self.shared.wake.drain();
            self.commands();
            self.resume();
        } else if self.connection.token() == Some(ready.token) {
            if !matches!(self.connection, Connection::Established(_)) {
                self.join_ready(ready);
                return;
            }
            if let Err((code, message)) = self.client_ready(ready) {
                self.lose(code, &message);
            }
        } else if let Some(at) = self
            .views
            .iter()
            .position(|open| open.link.token() == Some(ready.token))
        {
            self.view_ready(at, ready);
        } else if let Some(at) = self
            .webview
            .iter()
            .position(|open| open.token() == ready.token)
        {
            self.webview_ready(at, ready);
        }
    }

    fn client_ready(&mut self, ready: Ready) -> Result<(), Failed> {
        let Some(session) = self.connection.session_mut() else {
            return Ok(());
        };
        session.link.begin_turn();
        if ready.write || (ready.read && !session.link.drained()) {
            session
                .link
                .settle(&mut self.poll)
                .map_err(|error| failure(&error))?;
        }
        let now = Instant::now();
        loop {
            let Some(session) = self.connection.session_mut() else {
                return Ok(());
            };
            match session
                .link
                .next(&mut self.poll, now)
                .map_err(|error| failure(&error))?
            {
                Next::Wait => {
                    self.links.heard(at(self.started, session.link.received()));
                    return Ok(());
                }
                Next::Shutdown | Next::Closed | Next::Gone => {
                    return Err((Code::Closed, "server closed".to_owned()));
                }
                Next::Binary(_) => return Err(protocol_error("binary client message".to_owned())),
                Next::Text(event) => {
                    let event = protocol::decode::<ClientEvent>(event.as_bytes())
                        .map_err(|error| protocol_error(text(error)))?;
                    self.apply(event);
                }
            }
        }
    }

    fn apply(&mut self, event: ClientEvent) {
        let applied = match locked(&self.shared.model).as_mut() {
            Some(model) => model.apply(event),
            None => return,
        };
        self.announce(&applied);
    }

    fn announce(&self, applied: &Applied) {
        let shared = self.shared;
        let posted = match applied {
            Applied::Nothing => return,
            Applied::State if shared.model_pending.swap(true, Ordering::SeqCst) => return,
            Applied::State => Posted::Model,
            Applied::Layout => match locked(&shared.model).as_ref() {
                Some(model) => Posted::Layout(layout_of(model)),
                None => return,
            },
            Applied::Selected(request, error) => match locked(&shared.model).as_ref() {
                Some(model) => Posted::Selected(*request, model.selection, error.clone()),
                None => return,
            },
            Applied::Notice(notice) => Posted::Alert(notice.clone()),
        };
        post(shared, posted);
    }

    fn commands(&mut self) {
        let batch = locked(&self.shared.commands).take();
        for (command, charge) in batch {
            if let Some(charge) = charge {
                locked(&self.shared.commands).release(charge);
            }
            match command {
                Command::WebviewStart(task, request) => self.webview_start(task, request),
                Command::Lifecycle(Lifecycle::WebviewStop(task)) => {
                    if let Some(at) = self.webview_index(task.id) {
                        self.webview.remove(at).dispose(&mut self.poll);
                    }
                }
                Command::Lifecycle(Lifecycle::WebviewResume(task)) => {
                    if let Some(at) = self.webview_index(task.id) {
                        let token = self.webview[at].token();
                        self.webview_ready(at, buffered(token));
                    }
                }
                Command::WebviewWrite(task, write)
                | Command::Lifecycle(Lifecycle::WebviewWrite(task, write)) => {
                    self.webview_write(task.id, write)
                }
                Command::Request(request) => self.request(&request),
                Command::Size(sizing) => self.request(&ClientRequest::Size { sizing }),
                Command::Open(view) => match self.links.open(view.id) {
                    Opened::Kept => self.views.push(Open {
                        view,
                        link: ViewLink::None,
                        resync: false,
                    }),
                    ended @ (Opened::Stale | Opened::Stopped) => {
                        let message = if ended == Opened::Stopped {
                            "the client is stopped"
                        } else {
                            "view handle is stale"
                        };
                        post(
                            self.shared,
                            Posted::View(view, ViewEvent::Closed(Code::Closed, string(message))),
                        );
                    }
                },
                Command::Lifecycle(Lifecycle::Close(view)) => {
                    self.links.close(view.id);
                    if let Some(index) = self.views.iter().position(|open| open.view.id == view.id)
                    {
                        self.views.remove(index).unlink(&mut self.poll);
                    }
                }
                Command::Lifecycle(Lifecycle::Resync(view, options)) => {
                    if self.links.reads(view.id).is_some() {
                        self.send_view(view.id, &ViewRequest::Resync(options));
                    } else if let Some(open) =
                        self.views.iter_mut().find(|open| open.view.id == view.id)
                    {
                        open.resync = true;
                    }
                }
                Command::View(id, request) => self.send_view(id, &request),
                Command::Lifecycle(Lifecycle::PathChanged) => self.path_changed(),
            }
        }
    }

    fn path_changed(&mut self) {
        self.sync_pauses();
        let carrier = match &self.transport {
            Transport::Direct => Carrier::Stream {
                moved: self
                    .connection
                    .session()
                    .is_some_and(|session| session.link.route_moved()),
            },
            Transport::Quic { .. } | Transport::QuicDialing { .. } => Carrier::Quic,
        };
        match self.links.hint(self.now(), carrier) {
            Hint::Ignore => {}
            Hint::Rejoin => self.rejoin(),
            Hint::Migrate => {
                let (Transport::Quic { owner } | Transport::QuicDialing { owner, .. }) =
                    &mut self.transport
                else {
                    return;
                };
                match owner.path_changed(&mut self.poll) {
                    Ok(Migration::Moved) => {}
                    Ok(Migration::Rejoin) => self.rejoin(),
                    Err(error) => {
                        let (code, message) = failure(&error);
                        *locked(&self.shared.resolved) = None;
                        self.lose(code, &message);
                    }
                }
            }
            Hint::Probe { client, views } => {
                if client && let Some(session) = self.connection.session_mut() {
                    if let Err(error) = session.link.ping(&mut self.poll) {
                        let (code, message) = failure(&error);
                        self.lose(code, &message);
                        return;
                    }
                    self.links.heard(at(self.started, session.link.received()));
                }
                let failed: Vec<_> = views
                    .into_iter()
                    .filter_map(|id| {
                        let open = self.views.iter_mut().find(|open| open.view.id == id)?;
                        let ViewLink::Open { link, .. } = &mut open.link else {
                            return None;
                        };
                        match link.ping(&mut self.poll) {
                            Ok(()) => {
                                self.links
                                    .view_heard(id, at(self.started, link.received()), false);
                                None
                            }
                            Err(error) => Some((id, error)),
                        }
                    })
                    .collect();
                for (id, error) in failed {
                    let (code, message) = failure(&error);
                    self.end_link(id, End::Fault(Class::Other), code, &message);
                }
            }
        }
    }

    fn request(&mut self, request: &ClientRequest) {
        let Some(session) = self.connection.session_mut() else {
            return;
        };
        let sent = session
            .link
            .send(json(request))
            .and_then(|()| session.link.settle(&mut self.poll));
        if let Err(error) = sent {
            let (code, message) = failure(&error);
            self.lose(code, &message);
        } else {
            self.links.heard(at(self.started, session.link.received()));
        }
    }

    fn send_view(&mut self, id: u64, request: &ViewRequest) {
        let Some(open) = self.views.iter_mut().find(|open| open.view.id == id) else {
            return;
        };
        let ViewLink::Open { link, .. } = &mut open.link else {
            return;
        };
        let sent = link
            .send(json(request))
            .and_then(|()| link.settle(&mut self.poll));
        match sent {
            Err(error) => {
                let (code, message) = failure(&error);
                self.end_link(id, End::Fault(Class::Other), code, &message);
            }
            Ok(()) if self.links.reads(id) == Some(true) => {
                self.links
                    .view_heard(id, at(self.started, link.received()), false);
            }
            Ok(()) => link.interest(&mut self.poll, false),
        }
    }

    fn dial_view(&mut self, id: u64) {
        let Some(session) = self.connection.session() else {
            return;
        };
        let (client, shared) = (session.client, self.shared);
        let Some(open) = self.views.iter_mut().find(|open| open.view.id == id) else {
            return;
        };
        if open.view.resume_closed() {
            self.finish(id, Code::Closed, "view generation exhausted");
            return;
        }
        let options = *locked(&open.view.options);
        let route = Route::View {
            id: open.view.pane,
            history: options.history,
            images: options.images,
            offset: open.view.resume_offset().and_then(Offset::new),
        };
        let Some(endpoint) = locked(&shared.resolved).clone() else {
            self.lose(Code::Io, "the connected client has no endpoint");
            return;
        };
        self.links.dialing(id);
        let linked = Connecting::start(
            &endpoint,
            Some(client),
            &route,
            Some(Arc::clone(&shared.cancel)),
            READ_TIMEOUT,
            &mut self.poll,
        );
        match linked {
            Ok(link) => open.link = ViewLink::Connecting(link),
            Err(error) => self.upgrade_error(id, &error),
        }
    }

    fn upgrade_error(&mut self, id: u64, error: &io::Error) {
        let (code, message) = failure(error);
        let step = self
            .links
            .upgrade_failed(id, self.now(), verdict(error, code));
        self.step(id, step, code, &message);
    }

    fn end_link(&mut self, id: u64, end: End, code: Code, message: &str) {
        let step = self.links.view_ended(id, self.now(), end);
        self.step(id, step, code, message);
    }

    fn step(&mut self, id: u64, step: Step, code: Code, message: &str) {
        match step {
            Step::Ignore => {}
            Step::Retry | Step::Down => {
                if let Some(open) = self.views.iter_mut().find(|open| open.view.id == id) {
                    if step == Step::Down {
                        post_link(self.shared, &open.view, code, message);
                    }
                    open.unlink(&mut self.poll);
                }
            }
            Step::End => {
                if let Some(index) = self.views.iter().position(|open| open.view.id == id) {
                    let open = self.views.remove(index);
                    self.post_closed(open, code, message);
                }
            }
            Step::Client(lost) => self.perform(lost, code, message),
        }
    }

    fn close_views(&mut self, code: Code, message: &str) {
        for open in std::mem::take(&mut self.views) {
            self.post_closed(open, code, message);
        }
    }

    fn post_closed(&mut self, mut open: Open, code: Code, message: &str) {
        open.unlink(&mut self.poll);
        post(
            self.shared,
            Posted::View(open.view, ViewEvent::Closed(code, string(message))),
        );
    }

    fn finish(&mut self, id: u64, code: Code, message: &str) {
        if self.links.close(id) {
            self.step(id, Step::End, code, message);
        }
    }

    fn resume(&mut self) {
        let ids: Vec<u64> = self
            .views
            .iter()
            .filter(|open| !open.view.paused() && self.links.reads(open.view.id) == Some(false))
            .map(|open| open.view.id)
            .collect();
        for id in ids {
            let Some(index) = self.views.iter().position(|open| open.view.id == id) else {
                continue;
            };
            let Some(Open {
                link: ViewLink::Open { link, token },
                ..
            }) = self.views.get_mut(index)
            else {
                continue;
            };
            self.links.resumed(id, at(self.started, Instant::now()));
            let token = *token;
            match link.settle(&mut self.poll) {
                Ok(()) => self.view_ready(index, buffered(token)),
                Err(error) => {
                    let (code, message) = failure(&error);
                    self.end_link(id, End::Fault(Class::Other), code, &message);
                }
            }
        }
    }

    fn view_ready(&mut self, index: usize, mut ready: Ready) {
        let continuation = self
            .connection
            .session()
            .map_or(0, |session| session.limits.continuation_max_bytes);
        let Some(open) = self.views.get_mut(index) else {
            return;
        };
        let id = open.view.id;
        if matches!(open.link, ViewLink::Connecting(_)) {
            let ViewLink::Connecting(link) = std::mem::replace(&mut open.link, ViewLink::None)
            else {
                return;
            };
            let token = link.token();
            match link.advance(&mut self.poll, &mut ready) {
                Ok(UpgradeStep::Pending(link)) => {
                    open.link = ViewLink::Connecting(link);
                    return;
                }
                Ok(UpgradeStep::Open(link)) => {
                    self.links.upgraded(id, at(self.started, link.received()));
                    open.link = ViewLink::Open { link, token };
                    open.view.up.store(true, Ordering::SeqCst);
                    post_link(self.shared, &open.view, Code::Ok, "view link up");
                    ready = buffered(token);
                }
                Ok(UpgradeStep::Refused(response)) => {
                    self.poll.unwatch(token);
                    let (code, message, verdict) = match response.status {
                        404 | 410 => (Code::Closed, "the pane is gone".to_owned(), Verdict::Gone),
                        _ => {
                            let (code, message) = failure(&ko_wire::ws::refused(&response));
                            let verdict = if code == Code::NoServer {
                                Verdict::Fault(code.class())
                            } else {
                                Verdict::Refused
                            };
                            (code, message, verdict)
                        }
                    };
                    let step = self.links.upgrade_failed(id, self.now(), verdict);
                    self.step(id, step, code, &message);
                    return;
                }
                Err(error) => {
                    self.poll.unwatch(token);
                    self.upgrade_error(id, &error);
                    return;
                }
            }
        }
        let ViewLink::Open { link, .. } = &mut open.link else {
            return;
        };
        #[derive(Debug)]
        enum ReadEnd {
            Gone,
            Outage(Failed),
        }

        let mut outcome = Ok(());
        link.begin_turn();
        if std::mem::take(&mut open.resync) {
            let options = *locked(&open.view.options);
            outcome = link
                .send(json(&ViewRequest::Resync(options)))
                .map_err(|error| ReadEnd::Outage(failure(&error)));
            ready.write = true;
        }
        if outcome.is_ok() && (ready.write || (ready.read && !link.drained())) {
            outcome = link
                .settle(&mut self.poll)
                .map_err(|error| ReadEnd::Outage(failure(&error)));
        }
        let mut fed_any = false;
        if outcome.is_ok() && (ready.read || ready.write) {
            let now = Instant::now();
            loop {
                if open.view.paused() {
                    self.links.paused(id);
                    link.interest(&mut self.poll, false);
                    break;
                }
                let fed = match link.next(&mut self.poll, now) {
                    Ok(Next::Wait) => break,
                    Ok(Next::Gone) => {
                        outcome = Err(ReadEnd::Gone);
                        break;
                    }
                    Ok(Next::Shutdown | Next::Closed) => {
                        let message = link.close_frame().map_or_else(
                            || "pane view closed".to_owned(),
                            |(code, reason)| format!("close {}: {reason}", u16::from(*code)),
                        );
                        outcome = Err(ReadEnd::Outage((Code::Closed, message)));
                        break;
                    }
                    Ok(Next::Text(event)) => feed_text(&open.view, &event),
                    Ok(Next::Binary(record)) => feed_record(&open.view, continuation, &record),
                    Err(error) => {
                        outcome = Err(ReadEnd::Outage(failure(&error)));
                        break;
                    }
                };
                if let Err(message) = fed {
                    outcome = Err(ReadEnd::Outage(protocol_error(message.to_owned())));
                    break;
                }
                fed_any = true;
            }
        }
        if fed_any || outcome.is_ok() {
            self.links
                .view_heard(id, at(self.started, link.received()), fed_any);
        }
        match outcome {
            Err(ReadEnd::Gone) => {
                self.end_link(id, End::Gone, Code::Closed, "pane view closed");
            }
            Err(ReadEnd::Outage((code, message))) => {
                self.end_link(id, End::Fault(code.class()), code, &message);
            }
            Ok(()) => {
                if open.view.paused() {
                    self.links.paused(id);
                }
            }
        }
    }
}

// Whether the expiry pass of an engine ends a view that was silent for longer than the watchdog.
#[cfg(all(test, not(target_os = "ios")))]
pub(super) fn goes_silent(shared: &Arc<Shared>, view: &Arc<View>) -> bool {
    let mut poll = Poll::new();
    let mut links = Links::new(
        At::new(0),
        LinkLimits {
            join: u64::MAX,
            watchdog: 0,
            probe: u64::MAX,
        },
    );
    links.greeted(At::new(u64::MAX));
    links.open(view.id);
    links.dialing(view.id);
    links.upgraded(view.id, At::new(0));
    let mut engine = Engine {
        shared,
        seen: None,
        events: Events::default(),
        wake: poll.watch(shared.wake.fd(), Interest::Read),
        deadline: poll.timer(),
        armed_deadline: None,
        webview_deadline: poll.timer(),
        webview_due: None,
        started: Instant::now(),
        links,
        connection: Connection::None,
        transport: Transport::Direct,
        dial: poll.timer(),
        views: vec![Open {
            view: Arc::clone(view),
            link: ViewLink::None,
            resync: false,
        }],
        webview: Vec::new(),
        poll,
    };
    engine.expire_links();
    engine.links.reads(view.id).is_none()
}

fn post_link(shared: &Arc<Shared>, view: &Arc<View>, code: Code, message: &str) {
    post(
        shared,
        Posted::View(Arc::clone(view), ViewEvent::Link(code, string(message))),
    );
}

fn verdict(error: &io::Error, code: Code) -> Verdict {
    match error
        .get_ref()
        .and_then(|error| error.downcast_ref::<StreamFailure>())
    {
        Some(StreamFailure::Admission) => Verdict::Admission,
        Some(StreamFailure::Reset { .. } | StreamFailure::Protocol(_) | StreamFailure::Io(_)) => {
            Verdict::Stream
        }
        None => Verdict::Fault(code.class()),
    }
}

impl Open {
    fn unlink(&mut self, poll: &mut Poll) {
        if let Some(token) = self.link.token() {
            poll.unwatch(token);
        }
        self.link = ViewLink::None;
        self.view.up.store(false, Ordering::SeqCst);
        self.view.abandon();
    }
}

fn feed_text(view: &Arc<View>, event: &str) -> Result<(), &'static str> {
    match protocol::decode(event.as_bytes()) {
        Ok(Wire::Marked(marked)) => view.feed(Feed::Marker {
            offset: marked.offset,
            marker: marked.marker,
        }),
        Ok(Wire::Skipped(_)) => view.skipped(),
        Ok(Wire::Pasted(_)) | Err(_) => Ok(()),
    }
}

fn feed_record(view: &Arc<View>, continuation: usize, record: &Bytes) -> Result<(), &'static str> {
    match parse_record(record).map_err(|_| "invalid record")? {
        Parsed::Output { offset, data } => view.feed(Feed::Bytes {
            offset,
            data: record.slice_ref(data),
        })?,
        Parsed::Snapshot { offset, slice } => {
            let data = Bytes::from(slice);
            let (header, body) = Header::decode(&data).ok_or("short snapshot slice")?;
            view.slice(
                &Slice {
                    first: header.first,
                    last: header.last,
                    history: !header.screen,
                    offset,
                    continuation,
                },
                data.slice_ref(body),
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unavailable_networks_are_no_server() {
        for kind in [
            io::ErrorKind::NetworkUnreachable,
            io::ErrorKind::HostUnreachable,
            io::ErrorKind::NetworkDown,
            io::ErrorKind::AddrNotAvailable,
            io::ErrorKind::ConnectionRefused,
            io::ErrorKind::TimedOut,
        ] {
            assert_eq!(failure(&kind.into()).0, Code::NoServer);
        }
    }
}
