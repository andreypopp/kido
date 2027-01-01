use std::collections::BTreeMap;
use std::io;

use ko_wire::ids::{Instance, PaneId, SessionId};
use ko_wire::protocol::{CellPixels, Cells, ClientEvent, LayoutPanes, Surface};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Place {
    Free,
    Webview,
    Page,
}

impl From<&Surface> for Place {
    fn from(surface: &Surface) -> Self {
        match surface {
            Surface::Terminal { webview: None } => Self::Free,
            Surface::Terminal { webview: Some(_) } => Self::Webview,
            Surface::Page { .. } => Self::Page,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Membership(u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Pane {
    membership: Option<Membership>,
    session: SessionId,
    place: Place,
    live: bool,
    host: bool,
}

impl Pane {
    fn update(&mut self, session: SessionId, sequence: &mut u64) -> io::Result<()> {
        if self.session != session || !self.host || !self.live {
            self.membership = None;
        } else if self.membership.is_none() {
            *sequence = sequence.checked_add(1).ok_or(io::ErrorKind::InvalidData)?;
            self.membership = Some(Membership(*sequence));
        }
        Ok(())
    }
}

/// The size of a window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Room {
    pub(crate) cols: Cells,
    pub(crate) rows: Cells,
    pub(crate) cell_px: Option<CellPixels>,
}

#[derive(Debug)]
pub struct Lease {
    instance: Instance,
    session: SessionId,
    owner: PaneId,
    /// The window in which the owner is tiled.
    room: Option<Room>,
    panes: BTreeMap<PaneId, Pane>,
    sequence: u64,
    /// Pane ids are never used again, so an absent pane up to this one is gone.
    highest: PaneId,
}

impl Lease {
    pub fn instance(&self) -> &Instance {
        &self.instance
    }
    pub fn session(&self) -> SessionId {
        self.session
    }
    pub fn owner(&self) -> PaneId {
        self.owner
    }

    pub(crate) fn room(&self) -> Option<Room> {
        self.room
    }

    pub fn membership(&self, id: PaneId) -> Option<Membership> {
        self.panes.get(&id)?.membership
    }

    /// Whether the observer saw the pane and it is there no more.
    pub(crate) fn gone(&self, id: PaneId) -> bool {
        match self.panes.get(&id) {
            Some(pane) => !pane.live,
            None => id <= self.highest,
        }
    }

    fn layout(&mut self, update: LayoutPanes) -> io::Result<()> {
        let mut rows = BTreeMap::new();
        for listing in update.panes {
            let row = listing.row;
            if rows.insert(row.id, row).is_some() {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
        let mut panes = BTreeMap::new();
        self.room = None;
        for session in update.snapshot.layout.open_sessions() {
            for window in &session.windows {
                if window.panes().contains(&self.owner) {
                    self.room = Some(Room {
                        cols: window.cols,
                        rows: window.rows,
                        cell_px: window.cell_px,
                    });
                }
            }
            let tiled = session.windows.iter().flat_map(|window| window.panes());
            let floats = session.floats.iter().map(|float| float.pane);
            for id in tiled.chain(floats) {
                let previous = self.panes.remove(&id);
                let mut pane = match rows.remove(&id) {
                    Some(row) => Pane {
                        membership: previous.and_then(|p| p.membership),
                        session: session.id,
                        place: (&row.surface).into(),
                        live: row.dead.is_none(),
                        host: row.runtime.is_none(),
                    },
                    None => Pane {
                        session: session.id,
                        ..previous.ok_or(io::ErrorKind::InvalidData)?
                    },
                };
                pane.update(self.session, &mut self.sequence)?;
                if panes.insert(id, pane).is_some() {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                self.highest = self.highest.max(id);
            }
        }
        if !rows.is_empty() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.panes = panes;
        Ok(())
    }
}

#[derive(Debug)]
pub(crate) enum Stream {
    Starting(PaneId),
    Welcomed(PaneId, Instance),
    Live(Lease),
    Lost,
}

impl Stream {
    pub(crate) fn apply(&mut self, event: ClientEvent, admitted: bool) -> io::Result<()> {
        let lease = match (std::mem::replace(self, Self::Lost), event) {
            (Self::Starting(owner), ClientEvent::Welcome(welcome)) => {
                *self = Self::Welcomed(owner, welcome.instance);
                return Ok(());
            }
            // The answer of a ko before 0.7.11 to the `webview` of the broker's hello.
            (Self::Starting(_), ClientEvent::Refused { message })
                if message.contains("expected a boolean") =>
            {
                return Err(io::Error::other(
                    "the running ko server is older than ko 0.7.11; restart it",
                ));
            }
            (Self::Welcomed(owner, instance), ClientEvent::Layout(update)) => {
                let (session, _) = update
                    .snapshot
                    .layout
                    .locate(owner)
                    .ok_or(io::ErrorKind::NotFound)?;
                let mut lease = Lease {
                    instance,
                    session: session.id,
                    owner,
                    room: None,
                    panes: BTreeMap::new(),
                    sequence: 0,
                    highest: owner,
                };
                lease.layout(update)?;
                lease
            }
            (Self::Live(mut lease), event) => {
                match event {
                    ClientEvent::Welcome(_)
                    | ClientEvent::Refused { .. }
                    | ClientEvent::Selected { error: Some(_), .. } => {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    ClientEvent::Layout(update) => lease.layout(update)?,
                    ClientEvent::Dead(ko_wire::protocol::PaneDead { pane, .. })
                    | ClientEvent::Failed { pane, .. } => {
                        if let Some(p) = lease.panes.get_mut(&pane) {
                            p.live = false;
                            p.update(lease.session, &mut lease.sequence)?;
                        }
                    }
                    ClientEvent::PaneRuntime { pane, runtime } => {
                        if let Some(p) = lease.panes.get_mut(&pane) {
                            p.host = runtime.is_none();
                            p.update(lease.session, &mut lease.sequence)?;
                        }
                    }
                    ClientEvent::Surface { pane, surface } => {
                        if let Some(p) = lease.panes.get_mut(&pane) {
                            p.place = (&surface).into();
                        }
                    }
                    _ => {}
                }
                lease
            }
            _ => return Err(io::ErrorKind::InvalidData.into()),
        };
        if lease.membership(lease.owner).is_none()
            || !lease
                .panes
                .get(&lease.owner)
                .is_some_and(|p| p.place == Place::Free || admitted && p.place == Place::Webview)
        {
            return Err(io::Error::other(
                "the owner is not a live host terminal in this session",
            ));
        }
        *self = Self::Live(lease);
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ko_wire::protocol;

    pub(crate) const WELCOME: &str = r#"{"type":"welcome","id_space":"0123456789abcdef0123456789abcdef","client":"client_2","limits":{"terminal":{"scrollback":{"type":"disabled"},"apc_max_bytes":1,"kitty_images_max_bytes":1,"continuation_max_bytes":1},"media":[]},"instance":"0123456789abcdef0123456789abcdef","now":1,"runtimes":[]}"#;
    pub(crate) const LAYOUT: &str = r#"{"type":"layout","revision":1,"layout":{"sessions":[{"state":"open","id":"session_1","name":"s","vars":{},"windows":[{"id":"window_1","name":"w","vars":{},"cols":80,"rows":24,"focus":"pane_2","tree":{"pane":"pane_2","cols":80,"rows":24}}],"floats":[{"pane":"pane_1","x":6,"y":4,"cols":28,"rows":8,"z":0,"border":false,"title":""}]}]},"panes":[{"surface":{"type":"terminal"},"id":"pane_1","started":0,"command":[],"cwd":"/restored","title":"","dead":null},{"surface":{"type":"page","serving":false,"page":{"path":"/"}},"id":"pane_2","started":0,"command":[],"cwd":"/restored","title":"","dead":null}]}"#;

    fn event(json: &str) -> ClientEvent {
        protocol::decode(json.as_bytes()).unwrap()
    }

    fn start(owner: u64) -> Stream {
        let mut stream = Stream::Starting(PaneId::new(owner));
        stream.apply(event(WELCOME), false).unwrap();
        stream
    }

    #[test]
    fn no_restored_page_or_fallback_on_missing_owner_or_busy_terminal() {
        for owner in [2, 3] {
            assert!(start(owner).apply(event(LAYOUT), false).is_err());
        }
        for extra in [
            r#", "runtime":"box""#,
            r#", "dead":{"at":1,"cause":{"type":"exited","code":0}}"#,
        ] {
            let layout = LAYOUT.replacen(r#","dead":null"#, extra, 1);
            assert!(start(1).apply(event(&layout), false).is_err());
        }
        for webview in [
            r#"{"serving":true}"#,
            r#"{"serving":false,"page":{"path":"/"}}"#,
        ] {
            let surface = format!(r#"{{"type":"terminal","webview":{webview}}}"#);
            let busy = LAYOUT.replace(r#"{"type":"terminal"}"#, &surface);
            assert!(start(1).apply(event(&busy), false).is_err());
            let mut stream = start(1);
            stream.apply(event(LAYOUT), false).unwrap();
            stream
                .apply(
                    event(&format!(
                        r#"{{"type":"surface","pane":"pane_1","surface":{surface}}}"#
                    )),
                    true,
                )
                .unwrap();
        }
    }

    #[test]
    fn deltas_keep_float_owner_and_page_peer_until_their_status_or_session_changes() {
        let mut stream = start(1);
        stream.apply(event(LAYOUT), false).unwrap();
        let peer = PaneId::new(2);
        let check = |stream: &Stream, expected| {
            let Stream::Live(lease) = stream else {
                unreachable!()
            };
            assert_eq!(lease.membership(peer).is_some(), expected);
        };
        let ClientEvent::Layout(mut delta) = event(LAYOUT) else {
            unreachable!()
        };
        delta.panes.clear();
        stream
            .apply(ClientEvent::Layout(delta.clone()), false)
            .unwrap();
        check(&stream, true);
        for (msg, expected) in [
            (
                r#"{"type":"pane_runtime","pane":"pane_2","runtime":"box"}"#,
                false,
            ),
            (r#"{"type":"pane_runtime","pane":"pane_2"}"#, true),
            (
                r#"{"type":"dead","pane":"pane_2","dead":{"at":2,"cause":{"type":"exited","code":0}}}"#,
                false,
            ),
        ] {
            stream.apply(event(msg), false).unwrap();
            check(&stream, expected);
        }
        let mut moved = start(1);
        moved.apply(event(LAYOUT), false).unwrap();
        let Some(protocol::Session::Open(session)) = delta.snapshot.layout.sessions.first_mut()
        else {
            unreachable!()
        };
        let mut other = session.clone();
        other.id = SessionId::new(2);
        other.floats.clear();
        session.windows.clear();
        delta
            .snapshot
            .layout
            .sessions
            .push(protocol::Session::Open(other));
        moved
            .apply(ClientEvent::Layout(delta.clone()), false)
            .unwrap();
        check(&moved, false);
        delta.snapshot.layout.sessions.pop();
        moved.apply(ClientEvent::Layout(delta), false).unwrap();
        check(&moved, false);
        assert!(
            moved
                .apply(event(&LAYOUT.replace("session_1", "session_3")), false)
                .is_err()
        );
        assert!(matches!(moved, Stream::Lost));
    }

    #[test]
    fn a_pane_is_gone_only_after_the_observer_saw_it_go() {
        let mut stream = start(1);
        stream.apply(event(LAYOUT), false).unwrap();
        let gone = |stream: &Stream, id| {
            let Stream::Live(lease) = stream else {
                unreachable!()
            };
            lease.gone(PaneId::new(id))
        };
        assert_eq!((gone(&stream, 2), gone(&stream, 3)), (false, false));
        stream.apply(event(r#"{"type":"dead","pane":"pane_2","dead":{"at":2,"cause":{"type":"exited","code":0}}}"#), false).unwrap();
        assert!(gone(&stream, 2));
    }

    #[test]
    fn failed_peer_loses_access_before_the_removal_layout() {
        let mut stream = start(1);
        stream.apply(event(LAYOUT), false).unwrap();
        stream.apply(event(r#"{"type":"failed","pane":"pane_2","exit":{"type":"exited","code":1},"output":"","cut":false}"#), true).unwrap();
        let Stream::Live(lease) = stream else {
            unreachable!()
        };
        assert_eq!(lease.membership(PaneId::new(2)), None);
    }

    #[test]
    fn invalid_order_missing_rows_and_owner_loss_are_terminal() {
        assert!(
            Stream::Starting(PaneId::new(1))
                .apply(event(LAYOUT), false)
                .is_err()
        );
        let ClientEvent::Layout(mut layout) = event(LAYOUT) else {
            unreachable!()
        };
        layout.panes.pop();
        assert!(start(1).apply(ClientEvent::Layout(layout), false).is_err());
        for msg in [
            WELCOME,
            r#"{"type":"pane_runtime","pane":"pane_1","runtime":"box"}"#,
            r#"{"type":"dead","pane":"pane_1","dead":{"at":1,"cause":{"type":"exited","code":1}}}"#,
            r#"{"type":"surface","pane":"pane_1","surface":{"type":"page","serving":false,"page":{"path":"/"}}}"#,
            r#"{"type":"layout","revision":2,"layout":{"sessions":[]},"panes":[]}"#,
        ] {
            let mut stream = start(1);
            stream.apply(event(LAYOUT), false).unwrap();
            assert!(stream.apply(event(msg), true).is_err());
            assert!(matches!(stream, Stream::Lost));
        }
    }
}
