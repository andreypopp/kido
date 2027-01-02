use super::*;
use crate::page_view::{
    Inspect, MAX_PICTURES, NoChoice, PictureStage, SessionStage, Side, Stage, choose,
};
use crate::runtime::RuntimeKey;
use crate::ws::Ws;
use ko_wire::http::{self, Status};
use ko_wire::protocol::page_view::{
    AskId, AskKind, InspectAnswer, InspectClose, InspectEvent, InspectReady, PageViewListing,
    PictureView,
};
use ko_wire::protocol::{Error, ErrorKind};
use tungstenite::Message;

fn refused(message: impl Into<String>) -> Error {
    Error::new(ErrorKind::Refused, message)
}

impl State {
    fn page_views(&self, pane: &Pane) -> Vec<PageViewListing> {
        if !pane.has_page() {
            return Vec::new();
        }
        let id = pane.id();
        let viewers = self.viewers(id);
        self.conns
            .iter()
            .filter_map(client_of)
            .filter_map(|client| {
                let active = client.active.as_ref()?;
                if active.webview == WebviewSupport::None {
                    return None;
                }
                let viewer = viewers
                    .iter()
                    .map(|(viewer, _)| viewer)
                    .find(|viewer| viewer.client == client.id);
                Some(PageViewListing {
                    pane: id,
                    client: client.id,
                    program: active.program,
                    device: active.device.clone(),
                    remote: active.remote,
                    inspect: active.webview == WebviewSupport::Inspect,
                    shown: viewer.is_some(),
                    focused: viewer.is_some_and(|viewer| viewer.focused && viewer.on_pane),
                    last_active: active.last_active.nanos(),
                    view: active.views.get(&id).cloned(),
                    session: self
                        .inspects
                        .iter()
                        .filter(|inspect| inspect.is_of(id, client.id))
                        .find_map(Inspect::session),
                })
            })
            .collect()
    }

    pub(crate) fn list_page_views(
        &self,
        origin: &Origin,
        pane: Option<PaneId>,
    ) -> Result<Vec<PageViewListing>, Error> {
        let panes: Vec<&Pane> = match (pane, origin) {
            (Some(id), _) => vec![self.pane(id)?],
            (None, Origin::Host | Origin::Proxy | Origin::Account(_)) => {
                self.panes.iter().collect()
            }
            (None, Origin::Runtime(own)) => self.panes.in_runtime(own).collect(),
        };
        Ok(panes
            .into_iter()
            .flat_map(|pane| self.page_views(pane))
            .collect())
    }

    fn choose_page_view(
        &self,
        pane: PaneId,
        named: Option<ClientId>,
        kind: AskKind,
    ) -> Result<PageViewListing, Error> {
        let found = self.pane(pane)?;
        if !found.has_page() {
            return Err(refused(format!("{pane} has no page")));
        }
        let views = self.page_views(found);
        let view = match named {
            Some(client) if !self.registered(client) => {
                return Err(Error::new(ErrorKind::Gone, format!("{client} is gone")));
            }
            Some(client) => views
                .iter()
                .find(|view| view.client == client && view.inspect)
                .ok_or_else(|| refused(format!("{client} cannot inspect pages")))?,
            None => choose(&views, kind).map_err(|none| match none {
                NoChoice::Nobody => {
                    let attached: Vec<String> = self
                        .conns
                        .iter()
                        .filter_map(client_of)
                        .filter_map(|client| {
                            let program = client.active.as_ref()?.program;
                            Some(format!("{} {}", client.id, program.name()))
                        })
                        .collect();
                    Error::new(
                        ErrorKind::Unavailable,
                        format!(
                            "no attached client can show a page (attached: {})",
                            if attached.is_empty() {
                                "none".to_owned()
                            } else {
                                attached.join(", ")
                            }
                        ),
                    )
                }
                NoChoice::Several => {
                    let loaded: Vec<String> = views
                        .iter()
                        .filter(|view| view.inspect && view.view.is_some())
                        .map(|view| {
                            let place = if view.shown { "shown" } else { "hidden" };
                            format!("{} ({}, {place})", view.client, view.device)
                        })
                        .collect();
                    refused(format!(
                        "{pane} has {} loaded page views; name one: {}",
                        loaded.len(),
                        loaded.join(", ")
                    ))
                }
            })?,
        };
        let client = view.client;
        match kind {
            AskKind::Picture => {
                let pictures = self
                    .inspects
                    .iter()
                    .filter(|inspect| {
                        inspect.is_of(pane, client) && matches!(inspect.stage, Stage::Picture(_))
                    })
                    .count();
                if pictures >= MAX_PICTURES {
                    return Err(Error::new(
                        ErrorKind::Unavailable,
                        format!("{client}'s view of {pane} has {MAX_PICTURES} pictures in flight"),
                    ));
                }
            }
            AskKind::Look | AskKind::Debug => {
                if let Some(session) = &view.session {
                    let holder = session
                        .caller
                        .map_or_else(|| "a caller outside a pane".to_owned(), |id| id.to_string());
                    return Err(Error::new(
                        ErrorKind::Inspected,
                        format!("{client}'s view of {pane} is inspected by {holder}"),
                    ));
                }
            }
        }
        Ok(view.clone())
    }

    pub(crate) fn ask_page_view(
        &mut self,
        poll: &mut Poll,
        index: usize,
        (pane, named, caller): (PaneId, Option<ClientId>, Option<PaneId>),
        start: impl FnOnce(Timer) -> Stage,
    ) -> Result<(), Error> {
        let timer = poll.timer();
        let stage = start(timer);
        let kind = stage.kind();
        let view = match self.choose_page_view(pane, named, kind) {
            Ok(view) => view,
            Err(error) => {
                poll.free(timer);
                return Err(error);
            }
        };
        let _ = poll.start(timer, self.config.page_ask_wait, None);
        let ask = self.inspects.mint();
        let conn = &mut self.conns[index];
        conn.phase = Phase::Handling(crate::conn::Handling::Wait);
        let conn = conn.token;
        if let Some(index) = self
            .conns
            .iter()
            .position(|conn| client_of(conn).is_some_and(|found| found.id == view.client))
        {
            self.tell(
                index,
                protocol::json(&ClientEvent::PageAsk {
                    pane,
                    ask,
                    kind,
                    caller,
                }),
            );
        }
        self.inspects.push(Inspect {
            ask,
            view,
            caller,
            conn,
            stage,
        });
        Ok(())
    }

    pub(crate) fn answer_page_ask(
        &mut self,
        poll: &mut Poll,
        index: usize,
        (pane, ask): (PaneId, AskId),
        who: (Option<PaneId>, Option<ClientId>),
        response: Vec<u8>,
    ) -> Result<(), Error> {
        let foreign = "an ask is answered by its client";
        let (None, Some(client)) = who else {
            return Err(refused(foreign));
        };
        let answer = self.conns[index].token;
        let inspect = self
            .inspects
            .find_mut(ask)
            .filter(|inspect| inspect.view.pane == pane)
            .ok_or_else(|| Error::new(ErrorKind::Gone, "no such ask"))?;
        if inspect.view.client != client {
            return Err(refused(foreign));
        }
        let gone = || Error::new(ErrorKind::Gone, "no such ask");
        let caller = match &mut inspect.stage {
            Stage::Picture(stage) => {
                let PictureStage::Asked { timer } = *stage else {
                    return Err(gone());
                };
                let _ = poll.start(timer, self.config.page_ask_wait, None);
                *stage = PictureStage::Joined { timer, answer };
                None
            }
            Stage::Session { stage, .. } => {
                let SessionStage::Asked { timer, .. } = *stage else {
                    return Err(gone());
                };
                let _ = poll.start(timer, self.config.page_ask_wait, None);
                let asked = std::mem::replace(stage, SessionStage::Joined { timer, answer });
                let view = PageViewListing {
                    session: inspect.session(),
                    ..inspect.view.clone()
                };
                match asked {
                    SessionStage::Asked { response, .. } => Some((inspect.conn, response, view)),
                    SessionStage::Joined { .. } | SessionStage::Open { .. } => None,
                }
            }
        };
        self.inspect_upgrade(poll, index, response, (ask, Side::Answer));
        if let Some((conn, response, view)) = caller
            && let Some(at) = self.index(conn)
        {
            self.inspect_upgrade(poll, at, response, (ask, Side::Caller));
            if let Some((_, wire)) = self.conns[at].role_mut() {
                wire.ws
                    .send(wire.out, protocol::json(&InspectEvent::View(view)));
            }
            self.read_ws(poll, at);
        }
        if let Some(index) = self.index(answer) {
            self.read_ws(poll, index);
        }
        Ok(())
    }

    fn inspect_upgrade(
        &mut self,
        poll: &mut Poll,
        index: usize,
        response: Vec<u8>,
        (ask, side): (AskId, Side),
    ) {
        let ws = Ws::flow(self.conns[index].rest());
        router::upgrade(self, poll, index, response, Role::Inspect { ask, side }, ws);
    }

    pub(super) fn inspect_message(
        &mut self,
        poll: &mut Poll,
        index: usize,
        (ask, side): (AskId, Side),
        reads: &mut Reads,
    ) -> bool {
        let token = self.conns[index].token;
        let Some((_, wire)) = self.conns[index].role_mut() else {
            return false;
        };
        let close = match wire.ws.message(wire.out, poll, token, reads) {
            Ok(None) => return false,
            Ok(Some(Message::Text(text))) if side == Side::Answer => {
                let started =
                    protocol::decode(text.as_bytes()).is_ok_and(|InspectAnswer::Ready(ready)| {
                        self.inspect_started(poll, ask, ready)
                    });
                if started {
                    return true;
                }
                InspectClose::Protocol
            }
            Ok(Some(Message::Binary(piece))) => {
                if self.inspect_piece(poll, (ask, side), &piece) {
                    return true;
                }
                InspectClose::Protocol
            }
            Ok(Some(Message::Close(frame))) => {
                wire.ws.end_read(wire.out, Cause::PeerClosed);
                match (side, frame) {
                    (Side::Caller, _) => InspectClose::CallerGone,
                    (Side::Answer, Some(frame)) => {
                        protocol::CloseCode::try_from(u16::from(frame.code))
                            .ok()
                            .and_then(|code| InspectClose::from_frame(code, &frame.reason))
                            .unwrap_or(InspectClose::Released)
                    }
                    (Side::Answer, None) => InspectClose::Released,
                }
            }
            Ok(Some(_)) => InspectClose::Protocol,
            Err(cause) => {
                wire.ws.end_read(wire.out, cause);
                match side {
                    Side::Caller => InspectClose::CallerGone,
                    Side::Answer => InspectClose::ClientLeft,
                }
            }
        };
        self.inspect_end(poll, close, |inspect| inspect.ask == ask);
        false
    }

    fn inspect_started(&mut self, poll: &mut Poll, ask: AskId, ready: InspectReady) -> bool {
        let Some(inspect) = self.inspects.find_mut(ask) else {
            return false;
        };
        let (conn, pane, client) = (inspect.conn, inspect.view.pane, inspect.view.client);
        let (timer, answer) = match &mut inspect.stage {
            Stage::Picture(PictureStage::Joined { timer, answer }) => (*timer, *answer),
            Stage::Session { stage, .. } => {
                let SessionStage::Joined { timer, answer } = *stage else {
                    return false;
                };
                poll.free(timer);
                *stage = SessionStage::Open { answer };
                if let Some((_, wire)) = find(&mut self.conns, conn).and_then(Conn::role_mut) {
                    let event = protocol::json(&InspectEvent::Ready(ready));
                    wire.ws.send(wire.out, event);
                }
                return true;
            }
            Stage::Picture(_) => return false,
        };
        if let Some(message) = ready.view.document.broken(pane) {
            self.inspects.take_where(poll, |inspect| inspect.ask == ask);
            router::finish(self, poll, conn, |conn| {
                router::error(conn, ErrorKind::Refused, message);
            });
            self.inspect_finish(answer);
            return true;
        }
        let shown = self
            .viewers(pane)
            .iter()
            .any(|(viewer, _)| viewer.client == client);
        let view = PictureView {
            client,
            shown,
            width: ready.view.width,
            height: ready.view.height,
            dark: ready.view.dark,
        }
        .headers();
        let headers: Vec<(&str, &str)> = [
            ("content-type", "image/png"),
            ("transfer-encoding", "chunked"),
        ]
        .into_iter()
        .chain(view.iter().map(|(name, value)| (*name, value.as_str())))
        .collect();
        let head = http::response(Status::Ok, &headers, b"", http::Policy::Control);
        let _ = poll.start(timer, self.config.page_ask_wait, None);
        if let Some(inspect) = self.inspects.find_mut(ask) {
            inspect.stage = Stage::Picture(PictureStage::Ready {
                timer,
                answer,
                head,
            });
        }
        true
    }

    fn inspect_piece(
        &mut self,
        poll: &mut Poll,
        (ask, side): (AskId, Side),
        piece: &tungstenite::Bytes,
    ) -> bool {
        let Ok((kind, data)) = binary::decode(piece) else {
            return false;
        };
        let Some(inspect) = self.inspects.find_mut(ask) else {
            return false;
        };
        let conn = inspect.conn;
        match (&mut inspect.stage, side, kind) {
            (
                &mut Stage::Session {
                    stage: SessionStage::Open { answer },
                    ..
                },
                _,
                binary::Kind::Inspect { .. },
            ) => {
                let to = match side {
                    Side::Caller => answer,
                    Side::Answer => conn,
                };
                if let Some((_, wire)) = find(&mut self.conns, to).and_then(Conn::role_mut) {
                    wire.ws.binary_send(wire.out, piece.clone());
                }
                true
            }
            (Stage::Picture(stage), Side::Answer, binary::Kind::Picture { more }) => {
                let (timer, answer, head) = match stage {
                    PictureStage::Ready {
                        timer,
                        answer,
                        head,
                    } => (*timer, *answer, Some(std::mem::take(head))),
                    PictureStage::Sending { timer, answer, .. } => (*timer, *answer, None),
                    PictureStage::Asked { .. } | PictureStage::Joined { .. } => return false,
                };
                let mut accepted = 0;
                if let Some(conn) = find(&mut self.conns, conn) {
                    if let Some(head) = head {
                        conn.out.send_reply(head);
                    }
                    conn.out.send_chunk(data, more);
                    accepted = conn.out.accepted();
                }
                *stage = PictureStage::Sending {
                    timer,
                    answer,
                    accepted,
                };
                if !data.is_empty() {
                    let _ = poll.start(timer, self.config.page_ask_wait, None);
                }
                if !more {
                    self.inspects.take_where(poll, |inspect| inspect.ask == ask);
                    router::finish(self, poll, conn, |_| {});
                    self.inspect_finish(answer);
                }
                true
            }
            _ => false,
        }
    }

    fn inspect_finish(&mut self, answer: Token) {
        if let Some((_, wire)) = find(&mut self.conns, answer).and_then(Conn::role_mut) {
            wire.ws.finish(wire.out);
        }
    }

    fn inspect_end(
        &mut self,
        poll: &mut Poll,
        close: InspectClose,
        matching: impl Fn(&Inspect) -> bool,
    ) {
        while let Some(inspect) = self.inspects.take_where(poll, &matching) {
            for token in [Some(inspect.conn), inspect.stage.answer()]
                .into_iter()
                .flatten()
            {
                if let Some((Role::Inspect { .. }, wire)) =
                    find(&mut self.conns, token).and_then(Conn::role_mut)
                {
                    wire.ws.close_for(wire.out, close.frame());
                }
            }
            let waits = match &inspect.stage {
                Stage::Picture(PictureStage::Sending { .. }) => {
                    if let Some(conn) = find(&mut self.conns, inspect.conn) {
                        conn.out.shut();
                    }
                    false
                }
                Stage::Picture(
                    PictureStage::Asked { .. }
                    | PictureStage::Joined { .. }
                    | PictureStage::Ready { .. },
                )
                | Stage::Session {
                    stage: SessionStage::Asked { .. },
                    ..
                } => true,
                Stage::Session {
                    stage: SessionStage::Joined { .. } | SessionStage::Open { .. },
                    ..
                } => false,
            };
            if waits {
                let PageViewListing { pane, client, .. } = inspect.view;
                let (kind, message) = match close {
                    InspectClose::PaneGone => (ErrorKind::Gone, format!("{pane} is gone")),
                    InspectClose::ClientLeft => (ErrorKind::Gone, format!("{client} is gone")),
                    InspectClose::CallerGone => {
                        (ErrorKind::Gone, "the caller's pane is gone".to_owned())
                    }
                    InspectClose::Timeout => {
                        (ErrorKind::Unavailable, format!("{client} did not answer"))
                    }
                    InspectClose::Released | InspectClose::Resumed | InspectClose::Paused => (
                        ErrorKind::Unavailable,
                        format!("{client} released {pane}'s page"),
                    ),
                    InspectClose::ProcessEnded => (
                        ErrorKind::Unavailable,
                        format!("the process of {pane}'s page ended"),
                    ),
                    InspectClose::TooLarge | InspectClose::Protocol => (
                        ErrorKind::Unavailable,
                        format!("{client} broke the protocol"),
                    ),
                };
                router::finish(self, poll, inspect.conn, |conn| {
                    router::error(conn, kind, message);
                });
            }
        }
    }

    pub(super) fn inspect_due(&mut self, poll: &mut Poll, timer: Timer) -> bool {
        let Some(inspect) = self.inspects.of_timer(timer) else {
            return false;
        };
        if let Stage::Picture(PictureStage::Sending { accepted, .. }) = &mut inspect.stage
            && let Some(conn) = find(&mut self.conns, inspect.conn)
            && conn.out.accepted() != *accepted
        {
            *accepted = conn.out.accepted();
            let _ = poll.start(timer, self.config.page_ask_wait, None);
            return true;
        }
        let ask = inspect.ask;
        self.inspect_end(poll, InspectClose::Timeout, |inspect| inspect.ask == ask);
        true
    }

    pub(super) fn inspect_ready(&mut self, poll: &mut Poll, index: usize) {
        let Some(token) = self.token(index) else {
            return;
        };
        let tokens: Vec<Token> = self
            .inspects
            .iter()
            .filter(|inspect| inspect.conn == token || inspect.stage.answer() == Some(token))
            .flat_map(|inspect| [Some(inspect.conn), inspect.stage.answer()])
            .flatten()
            .collect();
        for token in tokens {
            if let Some(index) = self.index(token) {
                self.read_ws(poll, index);
            }
        }
    }

    pub(super) fn inspect_conn_closed(&mut self, poll: &mut Poll, token: Token) {
        self.inspect_end(poll, InspectClose::CallerGone, |inspect| {
            inspect.conn == token
        });
        self.inspect_end(poll, InspectClose::ClientLeft, |inspect| {
            inspect.stage.answer() == Some(token)
        });
    }

    pub(super) fn inspect_client_left(&mut self, poll: &mut Poll, client: ClientId) {
        self.inspect_end(poll, InspectClose::ClientLeft, |inspect| {
            inspect.view.client == client
        });
    }

    pub(super) fn inspect_pane_removed(&mut self, poll: &mut Poll, id: PaneId) {
        self.inspect_end(poll, InspectClose::PaneGone, |inspect| {
            inspect.view.pane == id
        });
        self.inspect_end(poll, InspectClose::CallerGone, |inspect| {
            inspect.caller == Some(id)
        });
        for conn in &mut self.conns {
            if let Some((Role::Client(client), _)) = conn.role_mut()
                && let Some(active) = &mut client.active
            {
                active.views.remove(&id);
            }
        }
    }

    pub(super) fn inspect_visit_ended(&mut self, poll: &mut Poll, id: PaneId, key: &RuntimeKey) {
        let inside: Vec<Token> = self
            .conns
            .iter()
            .filter(|conn| matches!(&conn.origin, Origin::Runtime(own) if own == key))
            .map(|conn| conn.token)
            .collect();
        self.inspect_end(poll, InspectClose::PaneGone, |inspect| {
            inspect.view.pane == id && inside.contains(&inspect.conn)
        });
    }

    pub(super) fn client_used(&mut self, poll: &mut Poll, client: Option<ClientId>) {
        let Some(client) = client else {
            return;
        };
        let newest = self
            .conns
            .iter()
            .filter_map(client_of)
            .filter_map(|found| Some((found.active.as_ref()?.last_active, found.id)))
            .max()
            .map(|(_, id)| id);
        for conn in &mut self.conns {
            if let Some((Role::Client(found), _)) = conn.role_mut()
                && found.id == client
                && let Some(active) = &mut found.active
            {
                active.last_active = ko_sys::clock::Mono::now();
                if newest != Some(client) {
                    self.people_soon(poll);
                }
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fuzz::Rig;
    use crate::server::{Verified, tests::scratch};
    use crate::webview::{Phase as Answered, Wait};
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;

    #[test]
    fn a_paused_inspect_owes_no_pong_and_a_paused_serve_stream_does() {
        let exe =
            PathBuf::from(std::env::var_os("KO_PANE_EXE").expect("KO_PANE_EXE names ko-pane"));
        let mut rig = Rig::new(scratch("paused-pongs"), exe, "exec cat");
        let add = |rig: &mut Rig, role| {
            let (ours, peer) = UnixStream::pair().unwrap();
            let mut conn = Conn::new(
                Verified::admit(ours).unwrap().with_send_buffer(4096),
                &mut rig.poll,
                1024,
            );
            conn.phase = Phase::Ws(Box::new(crate::link::Link {
                ws: Ws::flow(Vec::new()),
                role,
            }));
            let token = conn.token;
            rig.state.conns.push(conn);
            (token, peer)
        };
        let (inspect, _inspect_peer) = add(
            &mut rig,
            Role::Inspect {
                ask: AskId::new(1),
                side: Side::Caller,
            },
        );
        let pane = rig.pane;
        let (serve, _serve_peer) = add(&mut rig, Role::WebviewServe(pane));
        let (reader, _reader_peer) = add(&mut rig, Role::Messages(pane));
        rig.state.open_webview(pane, serve);
        let out = &mut find(&mut rig.state.conns, reader).unwrap().out;
        for _ in 0..10000 {
            if out.backed_up() {
                break;
            }
            out.send(vec![b'x'; 32]);
        }
        let serving = &mut rig
            .state
            .panes
            .find_mut(pane)
            .unwrap()
            .webview_mut()
            .serving;
        serving.as_mut().unwrap().waits.insert(
            1,
            Wait {
                conn: reader,
                phase: Answered::Head,
            },
        );
        for (token, pongs) in [(inspect, false), (serve, true)] {
            let index = rig.state.index(token).unwrap();
            assert_eq!(
                (rig.state.reads_paused(index), rig.state.reads_pongs(index)),
                (true, pongs)
            );
        }
    }
}
