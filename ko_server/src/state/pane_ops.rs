use ko_sys::pid::Pid;

use super::runtime_ops::resolve_runtime;
use super::*;
use crate::authority::{self, Edge, acts_as};
use crate::pane_proc::Place;
use crate::panes::{self, Standing};
use crate::runtime::pane::{Dir, host_cwd};
use crate::server::Origin;
use ko_wire::api::{WaitMs, routes};
use ko_wire::protocol::{
    CreatePane, Cwd, DraftLayout, DraftSession, DraftWindow, Empty, Error, ErrorKind, NewWindow,
    PanePatch, Placement, Relation, SessionRef,
};

#[derive(Debug)]
struct Stop {
    conn: Token,
    pane: PaneId,
}

#[derive(Debug, Default)]
pub(super) struct Stops {
    waits: Vec<Stop>,
}

impl State {
    pub(crate) fn patch_pane(
        &mut self,
        caller: Option<PaneId>,
        id: PaneId,
        patch: PanePatch,
    ) -> Result<(), Error> {
        acts_as(caller, id, "change only itself")?;
        let pane = self.live(id)?;
        if patch.close.is_some() && pane.terminal().is_none() {
            return Err(Error::new(
                ErrorKind::Refused,
                "page panes have no close choice",
            ));
        }
        if let Some(close) = patch.close
            && pane.close() != close
        {
            if let Some(pane) = self.panes.find_mut(id) {
                pane.set_close(close);
            }
            let announced = layout_panes(&self.document, &self.panes, |pane| pane == id);
            self.broadcast(&ClientEvent::Layout(announced));
        }
        Ok(())
    }

    pub(super) fn edges(&self) -> BTreeMap<u64, Edge> {
        let layout = self.document.layout();
        self.panes
            .iter()
            .filter_map(|pane| {
                let (session, _) = layout.locate(pane.id())?;
                Some((
                    pane.id().number(),
                    Edge {
                        parent: pane.parent().map(PaneId::number),
                        session: session.id.number(),
                    },
                ))
            })
            .collect()
    }

    pub(super) fn may_reach(
        &self,
        caller: Option<PaneId>,
        target: PaneId,
    ) -> Result<Option<Relation>, Error> {
        let edges = if caller.is_some() {
            self.edges()
        } else {
            BTreeMap::new()
        };
        authority::may_reach(&edges, caller.map(PaneId::number), target.number()).map_err(
            |caller| {
                Error::new(
                    ErrorKind::Refused,
                    format!(
                        "{target} is not a child, sibling or ancestor of {}",
                        PaneId::new(caller)
                    ),
                )
            },
        )
    }

    pub(super) fn admit_parent(&self, caller: Option<PaneId>, parent: PaneId) -> Result<(), Error> {
        match panes::standing(&self.seen(), parent.number()) {
            Standing::Live => acts_as(caller, parent, "name only itself as a parent"),
            Standing::Gone => Err(Error::new(
                ErrorKind::Missing,
                format!("no pane {parent} to be the parent"),
            )),
            Standing::Dead => Err(Error::new(
                ErrorKind::Gone,
                format!("the parent {parent} is dead"),
            )),
        }
    }

    pub(super) fn admit_cwd(
        &self,
        caller: Option<PaneId>,
        origin: &Origin,
        cwd: Option<&Cwd>,
    ) -> Result<(), Error> {
        let Some(Cwd::Pane { pane }) = cwd else {
            return Ok(());
        };
        if self.panes.find(*pane).is_none() {
            return Err(Error::new(
                ErrorKind::Missing,
                format!("no pane {pane} to start in"),
            ));
        }
        match (origin, caller) {
            (Origin::Host | Origin::Proxy, _) => Ok(()),
            (Origin::Runtime(runtime), Some(caller)) => self.shown_to(runtime, caller, *pane),
            (Origin::Runtime(_), None) => Err(Error::new(
                ErrorKind::Refused,
                "a runtime connection must act as one of its panes",
            )),
        }
    }

    pub(super) fn start_dir(
        &mut self,
        target: Option<&crate::runtime::RuntimeKey>,
        request: &CreatePane,
        caller: Option<PaneId>,
        read: &Read,
    ) -> Dir {
        match &request.cwd {
            None => Dir::Default,
            Some(Cwd::Path(path)) => {
                let path = std::path::PathBuf::from(path.as_str());
                let inside = target
                    .as_ref()
                    .zip(caller)
                    .is_some_and(|(name, caller)| self.panes.is_in(caller, name));
                if inside {
                    Dir::Runtime(path)
                } else {
                    Dir::Host(path)
                }
            }
            Some(Cwd::Pane { pane }) => {
                let Some(source) = self.panes.find(*pane) else {
                    return Dir::Default;
                };
                let own = source.runtime().cloned();
                let place = match &own {
                    None => Place::Host(&self.config.hostname),
                    Some(_) => Place::Runtime,
                };
                let foreground = source
                    .telemetry()
                    .foreground
                    .as_ref()
                    .and_then(|foreground| Pid::new(i64::from(foreground.pid)));
                let inside = own.is_some() && own.as_ref() == target;
                let path = source.directory(place, foreground, |path| {
                    if inside {
                        return Some(path);
                    }
                    let path = match &own {
                        None => path,
                        Some(own) => self
                            .runtimes
                            .settings_in(own, read.get())
                            .ok()
                            .and_then(|runtime| host_cwd(&runtime.paths(), &path))?,
                    };
                    path.is_dir().then_some(path)
                });
                match path {
                    Some(path) if inside => Dir::Runtime(path),
                    Some(path) => Dir::Host(path),
                    None => Dir::Default,
                }
            }
        }
    }

    pub(crate) fn new_pane(
        &mut self,
        poll: &mut Poll,
        caller: Option<PaneId>,
        origin: &Origin,
        request: NewWindow,
    ) -> Result<Placement, Error> {
        let NewWindow {
            session,
            name,
            mut pane,
        } = request;
        let read = Read::new(&self.config.file);
        pane.runtime = resolve_runtime(origin, pane.runtime)?;
        self.admit_cwd(caller, origin, pane.cwd.as_ref())?;
        if let Some(parent) = pane.parent {
            self.admit_parent(caller, parent)?;
        }
        let layout = self.document.layout();
        let session_of = |pane: Option<PaneId>| pane.and_then(|pane| self.session_of(pane));
        let chosen = match &session {
            Some(SessionRef::Id(id)) => Some(
                layout
                    .session(*id)
                    .ok_or_else(|| Error::new(ErrorKind::Missing, format!("no session {id}")))?
                    .id(),
            ),
            Some(SessionRef::Name(name)) => Some(
                layout
                    .sessions
                    .iter()
                    .find(|session| session.name() == name)
                    .ok_or_else(|| Error::new(ErrorKind::Missing, "no such session"))?
                    .id(),
            ),
            None => session_of(pane.parent).or_else(|| session_of(caller)),
        };
        if let Some(id) = chosen
            && layout
                .session(id)
                .is_some_and(|session| session.open().is_none())
        {
            return Err(Error::new(ErrorKind::Refused, format!("{id} is closed")));
        }
        let mut draft = DraftLayout::from(layout);
        match chosen {
            Some(id) => {
                let anchor = [pane.parent, caller]
                    .into_iter()
                    .flatten()
                    .find_map(|anchor| {
                        let (in_session, spot) = layout.locate(anchor)?;
                        match spot {
                            ko_wire::protocol::Spot::Tiled(window) if in_session.id == id => {
                                Some(window.id)
                            }
                            _ => None,
                        }
                    });
                let Some(draft_session) = draft.session_mut(id) else {
                    return Err(Error::new(ErrorKind::Missing, format!("no session {id}")));
                };
                let at = anchor
                    .and_then(|anchor| {
                        draft_session
                            .windows
                            .iter()
                            .position(|window| window.id == Some(anchor))
                    })
                    .map_or(draft_session.windows.len(), |position| position + 1);
                let mut window = DraftWindow::single(&pane);
                window.name = name;
                draft_session.windows.insert(at, window);
            }
            None => {
                let unnamed = Name::try_from(String::new())
                    .map_err(|message| Error::new(ErrorKind::Invalid, message))?;
                let mut fresh = DraftSession::single(unnamed, &pane);
                if let Some(window) = fresh.windows.first_mut() {
                    window.name = name;
                }
                draft.sessions.push(fresh);
            }
        }
        let before = layout.panes();
        let revision = self.document.revision();
        let snapshot = self
            .put_layout_in(
                poll,
                PutLayout {
                    revision,
                    layout: draft,
                },
                caller,
                origin,
                &read,
            )
            .map_err(Error::from)?;
        snapshot
            .layout
            .panes()
            .difference(&before)
            .next()
            .and_then(|created| {
                let (session, ko_wire::protocol::Spot::Tiled(window)) =
                    snapshot.layout.locate(*created)?
                else {
                    return None;
                };
                Some(Placement {
                    session: session.id,
                    window: window.id,
                    pane: *created,
                })
            })
            .ok_or_else(|| Error::new(ErrorKind::Io, "the new pane is missing"))
    }

    pub(crate) fn stop_route(
        &mut self,
        poll: &mut Poll,
        index: usize,
        caller: Option<PaneId>,
        pane: PaneId,
        wait: WaitMs,
    ) -> Option<Result<Empty, Error>> {
        if let Err(error) = self.may_reach(caller, pane) {
            return Some(Err(error));
        }
        let found = match self.pane(pane) {
            Ok(found) => found,
            Err(error) => return Some(Err(error)),
        };
        if found.dead().is_some() || wait == WaitMs::NONE {
            self.kill_pane(poll, pane);
            return Some(Ok(Empty {}));
        }
        let conn = self.hold(poll, index, Duration::from_millis(wait.get()));
        self.stops.waits.push(Stop { conn, pane });
        None
    }

    fn answer_stop(&mut self, poll: &mut Poll, stop: Stop) {
        self.kill_pane(poll, stop.pane);
        router::answer::<routes::StopPane>(self, poll, stop.conn, Ok(Empty {}));
    }

    pub(super) fn settle_stops(&mut self, poll: &mut Poll) {
        if self.stops.waits.is_empty() {
            return;
        }
        let waits = std::mem::take(&mut self.stops.waits);
        let (ended, pending): (Vec<Stop>, Vec<Stop>) = waits.into_iter().partition(|stop| {
            self.panes
                .find(stop.pane)
                .is_none_or(|pane| pane.dead().is_some())
        });
        self.stops.waits.extend(pending);
        for stop in ended {
            self.answer_stop(poll, stop);
        }
    }

    pub(super) fn stop_due(&mut self, poll: &mut Poll, timer: Timer) -> bool {
        let Some(token) = self.token_of_timer(timer) else {
            return false;
        };
        let Some(at) = self.stops.waits.iter().position(|stop| stop.conn == token) else {
            return false;
        };
        let stop = self.stops.waits.swap_remove(at);
        self.answer_stop(poll, stop);
        true
    }

    pub(super) fn forget_stops(&mut self, poll: &mut Poll, conn: Token) {
        let (closed, pending): (Vec<Stop>, Vec<Stop>) = std::mem::take(&mut self.stops.waits)
            .into_iter()
            .partition(|stop| stop.conn == conn);
        self.stops.waits = pending;
        for stop in closed {
            self.kill_pane(poll, stop.pane);
        }
    }

    pub(super) fn kill_pane(&mut self, poll: &mut Poll, pane: PaneId) {
        self.delete(
            poll,
            crate::layout::Remove::Pane(pane),
            crate::saved::Cause::Change,
        );
    }
}
