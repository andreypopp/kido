use std::collections::BTreeMap;
use std::time::Instant;

use ko_config::values::RuntimeName;
use ko_pane_wire::frame::Limits;
use ko_wire::ids::{ClientId, IdSpace, Instance, PaneId, SessionId, VarName, WindowId};
use ko_wire::protocol::page_view::{AskId, AskKind};
use ko_wire::protocol::{
    self, ClientEvent, ClientRequest, ClientRuntime, ClipboardContent, ClipboardLocation, Hello,
    LayoutPanes, Listing, Live, Local, Present, Row, Selection, Snapshot,
};
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::Value;

#[cfg(all(target_vendor = "apple", feature = "tls"))]
use crate::status;
use crate::status::{Mark, Seen};
use crate::wire::{Link, Next, text};

const KOA_RUNTIME: VarName = VarName::known("koa.runtime");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
pub struct ProgramFailure {
    pub(crate) pane: PaneId,
    title: String,
    command: Vec<String>,
    session: SessionId,
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<WindowId>,
    exit: protocol::ProgramExit,
    output: String,
    cut: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Notice {
    Failed(ProgramFailure),
    Bell(PaneId),
    Notify {
        pane: PaneId,
        title: Option<String>,
        body: String,
    },
    ClipboardWrite {
        pane: PaneId,
        location: ClipboardLocation,
        contents: Vec<ClipboardContent>,
    },
    ClipboardRead {
        pane: PaneId,
        id: u64,
        location: ClipboardLocation,
        mimes: Vec<String>,
        list: bool,
    },
    PageAsk {
        pane: PaneId,
        ask: AskId,
        kind: AskKind,
        caller: Option<PaneId>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pane {
    pub row: Row,
    pub vars: BTreeMap<VarName, Value>,
}

#[cfg(any(all(target_vendor = "apple", feature = "tls"), test))]
#[derive(Debug)]
pub(crate) struct KeptSeen {
    instance: Instance,
    id_space: IdSpace,
    seen: Seen,
}

#[derive(Debug)]
pub struct Model {
    pub client: ClientId,
    pub instance: Instance,
    pub id_space: IdSpace,
    pub limits: Limits,
    pub layout: Snapshot,
    pub selection: Selection,
    pub panes: Vec<Pane>,
    pub runtimes: Vec<ClientRuntime>,
    pub runtimes_error: Option<String>,
    /// The other people who are connected, by login.
    pub people: Vec<Present>,
    anchor: (u64, Instant),
    seen: Seen,
    // What the caller shows, and whether the user looks: the panes that each change acknowledges.
    watched: (Vec<PaneId>, bool),
}

/// Where a pane's program runs, when not on the host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Place {
    /// A pane of the runtime.
    Pane {
        name: RuntimeName,
        source: protocol::RuntimeSource,
    },
    /// A host pane of a koa agent whose tools run in the runtime.
    Routed {
        name: RuntimeName,
        source: protocol::RuntimeSource,
    },
}

impl Place {
    pub fn source(&self) -> protocol::RuntimeSource {
        match self {
            Place::Pane { source, .. } | Place::Routed { source, .. } => *source,
        }
    }

    pub fn name(&self) -> &RuntimeName {
        let (Place::Pane { name, .. } | Place::Routed { name, .. }) = self;
        name
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Item {
    Session { id: SessionId, name: String },
    ClosedSession { id: SessionId, name: String },
    Pane { id: PaneId, window: WindowId },
    Float { id: PaneId },
}

#[derive(Serialize, JsonSchema)]
pub(crate) struct PaneJson<'a> {
    label: String,
    mark: Mark,
    records_seen: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    place: Option<Place>,
    #[serde(flatten)]
    row: &'a Row,
    vars: &'a BTreeMap<VarName, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, JsonSchema)]
pub struct CountedRuntime<'a> {
    pub runtime: &'a ClientRuntime,
    pub live_panes: usize,
    section: bool,
}

#[derive(Serialize, JsonSchema)]
pub(crate) struct ModelJson<'a> {
    /// The server's estimated monotonic time in nanoseconds when this model was read.
    now: u64,
    instance: String,
    id_space: &'a IdSpace,
    selection: &'a Selection,
    layout: &'a Snapshot,
    panes: Vec<PaneJson<'a>>,
    runtimes: Vec<CountedRuntime<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtimes_error: &'a Option<String>,
    people: &'a [Present],
    outline: Vec<Item>,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NavigationIds {
    last: Option<protocol::NavigationId>,
}

impl NavigationIds {
    pub fn next_request(&mut self) -> Result<protocol::NavigationId, &'static str> {
        let id = protocol::NavigationId::next(self.last).ok_or("navigation ids exhausted")?;
        self.last = Some(id);
        Ok(id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Applied {
    Nothing,
    State,
    Layout,
    Selected(Option<protocol::NavigationId>, Option<protocol::Error>),
    Notice(Notice),
}

#[derive(Debug)]
pub enum Rejoin {
    Resume(Model),
    Fresh(Model),
}

#[derive(Debug)]
pub enum JoinError {
    Io(std::io::Error),
    Refused(String),
    Protocol(String),
}

#[derive(Debug)]
pub(crate) enum Greeting {
    Welcome,
    Layout(protocol::Welcome),
    Selected(Model),
}

impl Greeting {
    pub(crate) fn advance(
        &mut self,
        event: ClientEvent,
    ) -> Result<Option<(Model, Applied)>, JoinError> {
        if let ClientEvent::Refused { message } = event {
            return Err(JoinError::Refused(message));
        }
        match (std::mem::replace(self, Self::Welcome), event) {
            (Self::Welcome, ClientEvent::Welcome(welcome)) => {
                *self = Self::Layout(welcome);
                Ok(None)
            }
            (Self::Layout(welcome), ClientEvent::Layout(layout)) => {
                *self = Self::Selected(Model::new(welcome, layout));
                Ok(None)
            }
            (Self::Selected(mut model), event @ ClientEvent::Selected { .. }) => {
                let applied = model.apply(event);
                Ok(Some((model, applied)))
            }
            (Self::Welcome, _) => Err(JoinError::Protocol("welcome missing".to_owned())),
            (Self::Layout(_), _) => Err(JoinError::Protocol("layout missing".to_owned())),
            (Self::Selected(_), _) => Err(JoinError::Protocol("selection missing".to_owned())),
        }
    }
}

impl Model {
    pub fn join(link: &mut Link, hello: Hello) -> Result<Model, JoinError> {
        link.send(protocol::json(&ClientRequest::Hello(hello)))
            .and_then(|()| link.flush_blocking())
            .map_err(JoinError::Io)?;
        let mut greeting = Greeting::Welcome;
        loop {
            let Next::Text(event) = link.receive().map_err(JoinError::Io)? else {
                return Err(JoinError::Protocol("client event missing".to_owned()));
            };
            let event = protocol::decode::<ClientEvent>(event.as_bytes())
                .map_err(|error| JoinError::Protocol(text(error)))?;
            if let Some((model, _)) = greeting.advance(event)? {
                return Ok(model);
            }
        }
    }

    fn new(welcome: protocol::Welcome, announced: LayoutPanes) -> Model {
        let LayoutPanes { snapshot, panes } = announced;
        let mut model = Model {
            client: welcome.client,
            instance: welcome.instance,
            id_space: welcome.id_space,
            limits: welcome.limits.terminal.limits(),
            layout: snapshot,
            selection: Selection::default(),
            panes: Vec::new(),
            runtimes: welcome.runtimes,
            runtimes_error: welcome.runtimes_error,
            people: Vec::new(),
            anchor: (welcome.now, Instant::now()),
            seen: Seen::new(welcome.now),
            watched: (Vec::new(), false),
        };
        model.add(panes);
        model.acknowledge();
        model
    }

    pub fn remembered_selection(&self) -> protocol::RememberedSelection {
        protocol::RememberedSelection {
            id_space: self.id_space.clone(),
            selection: self.selection,
        }
    }

    pub fn rejoin(&mut self, link: &mut Link, hello: Hello) -> Result<Rejoin, JoinError> {
        let joined = Model::join(link, hello)?;
        Ok(self.gate(joined))
    }

    fn matches_seen_space(&self, instance: &Instance, id_space: &IdSpace) -> bool {
        &self.instance == instance && &self.id_space == id_space
    }

    fn install_seen(&mut self, mut seen: Seen) {
        seen.retain(&self.layout.layout.panes());
        self.seen = seen;
    }

    pub(crate) fn gate(&mut self, mut joined: Model) -> Rejoin {
        if joined.matches_seen_space(&self.instance, &self.id_space) {
            let seen = std::mem::replace(&mut self.seen, Seen::new(joined.anchor.0));
            joined.install_seen(seen);
            Rejoin::Resume(joined)
        } else {
            Rejoin::Fresh(joined)
        }
    }

    #[cfg(any(all(target_vendor = "apple", feature = "tls"), test))]
    pub(crate) fn kept_seen(&self) -> KeptSeen {
        KeptSeen {
            instance: self.instance.clone(),
            id_space: self.id_space.clone(),
            seen: self.seen.clone(),
        }
    }

    #[cfg(any(all(target_vendor = "apple", feature = "tls"), test))]
    pub(crate) fn restore_seen(&mut self, kept: &KeptSeen) {
        if self.matches_seen_space(&kept.instance, &kept.id_space) {
            self.install_seen(kept.seen.clone());
        }
    }

    #[cfg(all(target_vendor = "apple", feature = "tls"))]
    pub(crate) fn json(&self) -> ModelJson<'_> {
        ModelJson {
            now: self.server_now(),
            instance: self.instance.to_string(),
            id_space: &self.id_space,
            selection: &self.selection,
            layout: &self.layout,
            panes: self
                .panes
                .iter()
                .map(|pane| PaneJson {
                    label: status::title(pane),
                    mark: self.mark(pane),
                    records_seen: self.seen.records_seen(pane),
                    place: self.place(pane),
                    row: &pane.row,
                    vars: &pane.vars,
                })
                .collect(),
            runtimes: self.counted_runtimes(self.current_session()),
            runtimes_error: &self.runtimes_error,
            people: &self.people,
            outline: self.outline(),
        }
    }

    #[cfg(any(all(target_vendor = "apple", feature = "tls"), test))]
    fn server_now(&self) -> u64 {
        let elapsed = u64::try_from(self.anchor.1.elapsed().as_nanos()).unwrap_or(u64::MAX);
        self.anchor.0.saturating_add(elapsed)
    }

    // Whether a mark changed.
    pub fn observe(&mut self, shown: &[PaneId], attending: bool) -> bool {
        let marks = |model: &Model| -> Vec<(Mark, bool)> {
            model
                .panes
                .iter()
                .map(|pane| (model.seen.mark(pane), model.seen.records_seen(pane)))
                .collect()
        };
        let before = marks(self);
        self.watched = (shown.to_vec(), attending);
        self.acknowledge();
        marks(self) != before
    }

    fn acknowledge(&mut self) {
        let (shown, attending) = &self.watched;
        self.seen.observe(shown, *attending, &self.panes);
    }

    // A koa agent's `koa.runtime` counts only while ko reads the pane as that agent, as `koa.session`
    // does. `ko.runtime` is a marker that any program may set, so it is never read.
    pub fn place(&self, pane: &Pane) -> Option<Place> {
        let source = |name: &RuntimeName| {
            self.runtimes
                .iter()
                .find(|entry| {
                    entry.name == *name
                        && matches!(entry.source, protocol::RuntimeSource::Session { .. })
                })
                .and_then(|_| self.locate(pane.row.id))
                .and_then(|(id, _)| {
                    self.runtimes
                        .iter()
                        .find(|entry| entry.is(name, protocol::RuntimeSource::Session { id }))
                        .map(|entry| entry.source)
                })
                .unwrap_or(protocol::RuntimeSource::Config)
        };
        if let Some(name) = &pane.row.runtime {
            return Some(Place::Pane {
                source: source(name),
                name: name.clone(),
            });
        }
        if !matches!(
            pane.row.status.as_ref().map(|status| &status.kind),
            Some(Live::Host {
                pane: Local::KoaAgent { .. }
            })
        ) {
            return None;
        }
        let named = pane.vars.get(&KOA_RUNTIME)?["name"].as_str()?;
        let name = RuntimeName::try_from(named.to_owned()).ok()?;
        Some(Place::Routed {
            source: source(&name),
            name,
        })
    }

    pub fn mark(&self, pane: &Pane) -> Mark {
        self.seen.mark(pane)
    }

    fn install(&mut self, announced: LayoutPanes) {
        let LayoutPanes { snapshot, panes } = announced;
        let in_layout = snapshot.layout.panes();
        self.layout = snapshot;
        self.panes.retain(|pane| {
            let present = in_layout.contains(&pane.row.id);
            if !present {
                self.seen.remove(pane.row.id);
            }
            present
        });
        self.add(panes);
    }

    fn add(&mut self, panes: Vec<Listing>) {
        let mut at: BTreeMap<PaneId, usize> = self
            .panes
            .iter()
            .enumerate()
            .map(|(index, pane)| (pane.row.id, index))
            .collect();
        for entry in panes {
            let added = Pane {
                row: entry.row,
                vars: entry.vars.into(),
            };
            match at.get(&added.row.id) {
                Some(index) => self.panes[*index] = added,
                None => {
                    at.insert(added.row.id, self.panes.len());
                    self.panes.push(added);
                }
            }
        }
    }

    fn pane_mut(&mut self, id: PaneId) -> Option<&mut Pane> {
        self.panes.iter_mut().find(|pane| pane.row.id == id)
    }

    pub fn apply(&mut self, event: ClientEvent) -> Applied {
        let applied = self.apply_now(event);
        self.acknowledge();
        applied
    }

    fn apply_now(&mut self, event: ClientEvent) -> Applied {
        match event {
            ClientEvent::Failed {
                pane,
                exit,
                output,
                cut,
            } => {
                let Some(record) = self.panes.iter().find(|record| record.row.id == pane) else {
                    return Applied::Nothing;
                };
                let Some((session, window)) = self.locate(pane) else {
                    return Applied::Nothing;
                };
                return Applied::Notice(Notice::Failed(ProgramFailure {
                    pane,
                    title: crate::status::title(record),
                    command: record.row.command.clone(),
                    session,
                    window,
                    exit,
                    output,
                    cut,
                }));
            }
            ClientEvent::People { people } => {
                self.people = people;
                return Applied::State;
            }
            ClientEvent::Layout(announced) => {
                self.install(announced);
                return Applied::Layout;
            }
            ClientEvent::Focus { window, pane } => {
                let found = self
                    .layout
                    .layout
                    .sessions
                    .iter_mut()
                    .filter_map(protocol::Session::open_mut)
                    .flat_map(|session| &mut session.windows)
                    .find(|candidate| candidate.id == window);
                if let Some(found) = found {
                    found.focus = pane;
                    return Applied::Layout;
                }
            }
            ClientEvent::Pwd(pwd) => {
                if let Some(pane) = self.pane_mut(pwd.pane) {
                    pane.row.cwd = pwd.pwd;
                    return Applied::State;
                }
            }
            ClientEvent::Pid { pane, pid } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.row.pid = Some(pid);
                    return Applied::State;
                }
            }
            ClientEvent::Foreground { pane, foreground } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.row.foreground = Some(foreground);
                    return Applied::State;
                }
            }
            ClientEvent::Selected {
                request,
                selection,
                error,
            } => {
                self.selection = selection;
                return Applied::Selected(request, error);
            }
            ClientEvent::Title(title) => {
                if let Some(pane) = self.pane_mut(title.pane) {
                    pane.row.title = title.title;
                    return Applied::State;
                }
            }
            ClientEvent::Inbox { pane, inbox } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.row.inbox = inbox;
                    return Applied::State;
                }
            }
            ClientEvent::Dead(dead) => {
                if let Some(pane) = self.pane_mut(dead.pane) {
                    pane.row.dead = Some(dead.dead);
                    return Applied::State;
                }
            }
            ClientEvent::Status(change) => {
                self.anchor = (change.now, Instant::now());
                if let Some(pane) = self.pane_mut(change.pane) {
                    pane.row.status = Some(change.status);
                    return Applied::State;
                }
            }
            ClientEvent::Var { pane, name, value } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.vars.insert(name, value);
                    return Applied::State;
                }
            }
            ClientEvent::VarDeleted { pane, name } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.vars.remove(&name);
                    return Applied::State;
                }
            }
            ClientEvent::Progress { pane, progress } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.row.progress = progress;
                    return Applied::State;
                }
            }
            ClientEvent::Bell { pane } => return Applied::Notice(Notice::Bell(pane)),
            ClientEvent::Notify { pane, title, body } => {
                return Applied::Notice(Notice::Notify { pane, title, body });
            }
            ClientEvent::ClipboardWrite {
                pane,
                location,
                contents,
            } => {
                return Applied::Notice(Notice::ClipboardWrite {
                    pane,
                    location,
                    contents,
                });
            }
            ClientEvent::ClipboardRead {
                pane,
                id,
                location,
                mimes,
                list,
            } => {
                return Applied::Notice(Notice::ClipboardRead {
                    pane,
                    id,
                    location,
                    mimes,
                    list,
                });
            }
            ClientEvent::PageAsk {
                pane,
                ask,
                kind,
                caller,
            } => {
                return Applied::Notice(Notice::PageAsk {
                    pane,
                    ask,
                    kind,
                    caller,
                });
            }
            ClientEvent::PaneRuntime { pane, runtime } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.row.runtime = runtime;
                    return Applied::State;
                }
            }
            ClientEvent::Runtime(runtime) => {
                match self
                    .runtimes
                    .iter_mut()
                    .find(|known| known.is(&runtime.name, runtime.source))
                {
                    Some(known) => *known = runtime,
                    None => self.runtimes.push(runtime),
                }
                return Applied::State;
            }
            ClientEvent::RuntimesError { message } => {
                self.runtimes_error = message;
                return Applied::State;
            }
            ClientEvent::RuntimeDeleted { name, source } => {
                self.runtimes.retain(|known| !known.is(&name, source));
                return Applied::State;
            }
            ClientEvent::Surface { pane, surface } => {
                if let Some(pane) = self.pane_mut(pane) {
                    pane.row.surface = surface;
                    return Applied::State;
                }
            }
            ClientEvent::Welcome(_) | ClientEvent::Refused { .. } => {}
        }
        Applied::Nothing
    }

    pub fn current_session(&self) -> Option<SessionId> {
        self.selection
            .pane
            .and_then(|pane| self.locate(pane).map(|(session, _)| session))
            .or_else(|| {
                self.selection
                    .session
                    .filter(|id| self.layout.layout.session(*id).is_some())
            })
            .or_else(|| {
                self.layout
                    .layout
                    .sessions
                    .first()
                    .map(protocol::Session::id)
            })
    }

    fn counted_runtimes(&self, session: Option<SessionId>) -> Vec<CountedRuntime<'_>> {
        let mut runtimes: Vec<_> = self
            .runtimes
            .iter()
            .map(|runtime| CountedRuntime {
                runtime,
                live_panes: 0,
                section: match runtime.source {
                    protocol::RuntimeSource::Config => true,
                    protocol::RuntimeSource::Session { id } => Some(id) == session,
                },
            })
            .collect();
        for pane in self.panes.iter().filter(|pane| pane.row.dead.is_none()) {
            if let Some(Place::Pane { name, source }) = self.place(pane)
                && let Some(entry) = runtimes
                    .iter_mut()
                    .find(|entry| entry.runtime.is(&name, source))
            {
                entry.live_panes += 1;
            }
        }
        runtimes
    }

    pub fn runtime_section(&self, session: Option<SessionId>) -> Vec<CountedRuntime<'_>> {
        self.counted_runtimes(session)
            .into_iter()
            .filter(|entry| entry.section)
            .collect()
    }

    pub fn outline(&self) -> Vec<Item> {
        let mut items = Vec::new();
        for entry in &self.layout.layout.sessions {
            let Some(session) = entry.open() else {
                items.push(Item::ClosedSession {
                    id: entry.id(),
                    name: entry.name().clone().into(),
                });
                continue;
            };
            items.push(Item::Session {
                id: session.id,
                name: String::from(session.name.clone()),
            });
            items.extend(session.windows.iter().flat_map(|window| {
                window.panes().into_iter().map(|id| Item::Pane {
                    id,
                    window: window.id,
                })
            }));
            items.extend(
                session
                    .floats
                    .iter()
                    .map(|float| Item::Float { id: float.pane }),
            );
        }
        items
    }

    pub fn order(&self) -> Vec<PaneId> {
        self.outline()
            .into_iter()
            .filter_map(|item| match item {
                Item::Pane { id, .. } | Item::Float { id } => Some(id),
                Item::Session { .. } | Item::ClosedSession { .. } => None,
            })
            .collect()
    }

    pub fn step(&self, from: Option<PaneId>, steps: isize) -> Option<PaneId> {
        cycle(&self.order(), from, steps)
    }

    pub fn locate(&self, pane: PaneId) -> Option<(SessionId, Option<WindowId>)> {
        self.layout.layout.locate(pane).map(|(session, spot)| {
            (
                session.id,
                match spot {
                    protocol::Spot::Tiled(window) => Some(window.id),
                    protocol::Spot::Float(_) => None,
                },
            )
        })
    }
}

pub fn cycle(order: &[PaneId], from: Option<PaneId>, steps: isize) -> Option<PaneId> {
    let count = isize::try_from(order.len())
        .ok()
        .filter(|count| *count > 0)?;
    let at = match from.and_then(|pane| order.iter().position(|found| *found == pane)) {
        Some(at) => isize::try_from(at).ok()? + steps,
        None if steps >= 0 => 0,
        None => count - 1,
    };
    order
        .get(usize::try_from(at.rem_euclid(count)).ok()?)
        .copied()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use ko_wire::ids::Name;
    use ko_wire::protocol::{
        Axis, Cause, Cells, Dead, Float, Layout, Leaf, Listing, Node, Revision, Session,
    };
    use ko_wire::vars::Vars;
    use proptest::prelude::*;
    use serde_json::{Value, json};

    use super::*;
    use ko_wire::protocol::Window;

    #[derive(Debug, Clone)]
    enum Shape {
        Leaf,
        Split(bool, Vec<Shape>),
    }

    fn shapes() -> impl Strategy<Value = Shape> {
        Just(Shape::Leaf).prop_recursive(3, 12, 3, |inner| {
            (any::<bool>(), prop::collection::vec(inner, 2..4))
                .prop_map(|(horizontal, children)| Shape::Split(horizontal, children))
        })
    }

    fn layouts() -> impl Strategy<Value = Vec<Vec<(Shape, usize)>>> {
        prop::collection::vec(prop::collection::vec((shapes(), 0usize..3), 1..4), 0..4)
    }

    fn cells() -> Cells {
        Cells::new(10).unwrap()
    }

    fn build(shape: &Shape, next: &mut u64) -> Node<Leaf> {
        match shape {
            Shape::Leaf => {
                *next += 1;
                Node::Leaf(Leaf {
                    pane: id("pane_", *next),
                    cols: cells(),
                    rows: cells(),
                })
            }
            Shape::Split(horizontal, children) => Node::Split {
                split: if *horizontal {
                    Axis::Horizontal
                } else {
                    Axis::Vertical
                },
                children: children.iter().map(|child| build(child, next)).collect(),
            },
        }
    }

    fn layout_of(sessions: &[Vec<(Shape, usize)>]) -> Layout {
        let (mut pane, mut window) = (0, 0);
        let name = || Name::try_from("n".to_owned()).unwrap();
        Layout {
            sessions: sessions
                .iter()
                .zip(1..)
                .map(|(windows, n)| {
                    let mut session_floats = Vec::new();
                    Session::Open(protocol::OpenSession {
                        id: id("session_", n),
                        name: name(),
                        vars: Vars::default(),
                        windows: windows
                            .iter()
                            .map(|(shape, floats)| {
                                window += 1;
                                let tree = build(shape, &mut pane);
                                let floats: Vec<_> = (0..*floats)
                                    .map(|z| {
                                        pane += 1;
                                        Float {
                                            pane: id("pane_", pane),
                                            x: 0,
                                            y: 0,
                                            cols: cells(),
                                            rows: cells(),
                                            cell_px: None,
                                            z: u32::try_from(z).unwrap(),
                                            border: false,
                                            title: String::new(),
                                        }
                                    })
                                    .collect();
                                session_floats.extend(floats);
                                let focus = {
                                    let mut leaves = Vec::new();
                                    tree.leaves(&mut leaves);
                                    leaves[0].pane
                                };
                                Window {
                                    id: id("window_", window),
                                    name: name(),
                                    vars: Vars::default(),
                                    cols: cells(),
                                    rows: cells(),
                                    cell_px: None,
                                    zoom: None,
                                    focus,
                                    tree,
                                }
                            })
                            .collect(),
                        floats: session_floats,
                    })
                })
                .collect(),
        }
    }

    #[test]
    fn remembered_selection_is_kept_only_in_its_id_space() {
        let mut current = model(Layout { sessions: vec![] });
        current.selection = Selection {
            session: Some(SessionId::new(1)),
            window: Some(WindowId::new(2)),
            pane: Some(PaneId::new(3)),
        };
        let remembered = current.remembered_selection();
        assert_eq!(remembered.resolve(&current.id_space), current.selection);
        let other: IdSpace = "fedcba9876543210fedcba9876543210".parse().unwrap();
        assert_eq!(remembered.resolve(&other), Selection::default());
    }

    fn model(layout: Layout) -> Model {
        let welcome = serde_json::from_value::<protocol::Welcome>(json!({
            "client": "client_1",
            "limits": {"terminal": {"scrollback": {"type": "disabled"}, "apc_max_bytes": 0,
                "kitty_images_max_bytes": 0, "continuation_max_bytes": 0}, "media": []},
            "instance": "0123456789abcdef0123456789abcdef",
            "id_space": "0123456789abcdef0123456789abcdef",
            "now": 1000,
            "runtimes": []
        }))
        .unwrap();
        let snapshot = Snapshot {
            revision: Revision::FIRST,
            layout,
        };
        Model::new(
            welcome,
            LayoutPanes {
                snapshot,
                panes: Vec::new(),
            },
        )
    }

    fn announced(snapshot: Snapshot, panes: Vec<Listing>) -> ClientEvent {
        ClientEvent::Layout(LayoutPanes { snapshot, panes })
    }

    fn revision(number: u64) -> Revision {
        protocol::decode(number.to_string().as_bytes()).unwrap()
    }

    fn row(id: PaneId) -> Row {
        serde_json::from_value(json!({
            "surface": {"type": "terminal"}, "id": id, "started": 0, "pid": 1, "command": [], "cwd": "/", "title": "", "dead": null
        }))
        .unwrap()
    }

    fn rows_of(layout: &Layout) -> Vec<Pane> {
        layout
            .windows()
            .flat_map(|(_, window)| window.panes())
            .map(|id| Pane {
                row: row(id),
                vars: BTreeMap::new(),
            })
            .collect()
    }

    fn listings_of(layout: &Layout) -> Vec<Listing> {
        rows_of(layout)
            .into_iter()
            .map(|pane| Listing {
                row: pane.row,
                vars: Vars::default(),
            })
            .collect()
    }

    fn name(text: &str) -> VarName {
        VarName::new(text).unwrap()
    }

    fn entry(number: u64, vars: &[(&str, Value)]) -> Listing {
        Listing {
            row: row(pane(number)),
            vars: vars_of(vars),
        }
    }

    fn vars_of(vars: &[(&str, Value)]) -> Vars {
        vars.iter()
            .map(|(key, value)| (name(key), value.clone()))
            .collect::<BTreeMap<_, _>>()
            .try_into()
            .unwrap()
    }

    fn var(number: u64, key: &str, value: Value) -> ClientEvent {
        ClientEvent::Var {
            pane: pane(number),
            name: name(key),
            value,
        }
    }

    fn vars_in(model: &Model, number: u64) -> Option<BTreeMap<VarName, Value>> {
        model
            .panes
            .iter()
            .find(|found| found.row.id == pane(number))
            .map(|found| found.vars.clone())
    }

    fn one_pane_layout(numbers: &[u64]) -> Snapshot {
        let sessions = numbers
            .iter()
            .map(|_| vec![(Shape::Leaf, 0)])
            .collect::<Vec<_>>();
        let mut layout = layout_of(&sessions);
        for (session, number) in layout
            .sessions
            .iter_mut()
            .filter_map(Session::open_mut)
            .zip(numbers)
        {
            session.windows[0].tree = Node::Leaf(Leaf {
                pane: pane(*number),
                cols: cells(),
                rows: cells(),
            });
        }
        Snapshot {
            revision: Revision::FIRST,
            layout,
        }
    }

    fn pane(number: u64) -> PaneId {
        id("pane_", number)
    }

    fn id<T: std::str::FromStr>(prefix: &str, number: u64) -> T {
        format!("{prefix}{number}").parse().ok().unwrap()
    }

    #[test]
    fn navigation_ids_refuse_zero_and_never_wrap() {
        assert_eq!(
            protocol::NavigationId::try_from(0),
            Err("navigation id must be nonzero")
        );
        let mut ids = NavigationIds::default();
        assert_eq!(ids.next_request().map(u64::from), Ok(1));
        assert_eq!(ids.next_request().map(u64::from), Ok(2));
        ids.last = Some(protocol::NavigationId::try_from(u64::MAX - 1).unwrap());
        assert_eq!(ids.next_request().map(u64::from), Ok(u64::MAX));
        assert_eq!(ids.next_request(), Err("navigation ids exhausted"));
        assert_eq!(ids.next_request(), Err("navigation ids exhausted"));
        assert!(protocol::decode::<protocol::NavigationId>(b"0").is_err());
    }

    #[test]
    fn the_outline_groups_panes_under_their_session_in_document_order() {
        let sessions = vec![
            vec![
                (Shape::Split(true, vec![Shape::Leaf, Shape::Leaf]), 1),
                (Shape::Leaf, 0),
            ],
            vec![(Shape::Leaf, 0)],
        ];
        let model = model(layout_of(&sessions));
        let shown: Vec<String> = model
            .outline()
            .iter()
            .map(|item| match item {
                Item::Session { id, name } | Item::ClosedSession { id, name } => {
                    format!("{id} {name}")
                }
                Item::Pane { id, .. } | Item::Float { id } => id.to_string(),
            })
            .collect();
        assert_eq!(
            shown,
            [
                "session_1 n",
                "pane_1",
                "pane_2",
                "pane_4",
                "pane_3",
                "session_2 n",
                "pane_5"
            ]
        );
        assert_eq!(
            model.locate(pane(4)),
            Some((id("session_", 1), Some(id("window_", 2))))
        );
        assert_eq!(model.locate(pane(9)), None);
    }

    fn set_parent(model: &mut Model, child: u64, parent: Option<u64>) {
        model.pane_mut(pane(child)).unwrap().row.parent = parent.map(pane);
    }

    fn outline_of(model: &Model) -> Vec<String> {
        model
            .outline()
            .iter()
            .filter_map(|item| match item {
                Item::Pane { id, .. } | Item::Float { id } => Some(id.to_string()),
                Item::Session { .. } | Item::ClosedSession { .. } => None,
            })
            .collect()
    }

    #[test]
    fn a_pane_whose_parent_is_in_another_window_stays_a_root_in_document_order() {
        let windows = vec![
            (Shape::Leaf, 0),
            (Shape::Leaf, 0),
            (Shape::Leaf, 0),
            (Shape::Leaf, 0),
        ];
        let mut model = model(layout_of(&[windows, vec![(Shape::Leaf, 0)]]));
        model.panes = rows_of(&model.layout.layout);
        set_parent(&mut model, 3, Some(1));
        set_parent(&mut model, 4, Some(3));
        set_parent(&mut model, 2, Some(5));
        assert_eq!(
            outline_of(&model),
            ["pane_1", "pane_2", "pane_3", "pane_4", "pane_5"]
        );
        assert_eq!(model.step(Some(pane(1)), 1), Some(pane(2)));
        assert_eq!(model.step(Some(pane(4)), 1), Some(pane(5)));
    }

    #[test]
    fn a_tiled_child_beside_its_parent_stays_a_root_in_layout_order() {
        let windows = vec![(Shape::Split(true, vec![Shape::Leaf, Shape::Leaf]), 0)];
        let mut model = model(layout_of(&[windows, vec![(Shape::Leaf, 0)]]));
        model.panes = rows_of(&model.layout.layout);
        set_parent(&mut model, 1, Some(2));
        assert_eq!(outline_of(&model), ["pane_1", "pane_2", "pane_3"]);
        assert_eq!(model.step(Some(pane(1)), 1), Some(pane(2)));
    }

    #[test]
    fn a_layout_event_that_adds_a_pane_in_a_window_of_its_own_makes_it_a_root() {
        let first = layout_of(&[vec![(Shape::Leaf, 0)]]);
        let mut model = model(first);
        model.panes = rows_of(&model.layout.layout);
        let grown = layout_of(&[vec![(Shape::Leaf, 0), (Shape::Leaf, 0)]]);
        let mut listings = listings_of(&grown);
        listings[1].row.parent = Some(pane(1));
        let snapshot = Snapshot {
            revision: revision(2),
            layout: grown,
        };
        assert_eq!(model.apply(announced(snapshot, listings)), Applied::Layout);
        assert_eq!(outline_of(&model), ["pane_1", "pane_2"]);
    }

    #[test]
    fn a_step_crosses_sessions_wraps_and_starts_at_either_end() {
        let sessions = vec![
            vec![(Shape::Leaf, 0)],
            vec![(Shape::Leaf, 0), (Shape::Leaf, 0)],
        ];
        let model = model(layout_of(&sessions));
        assert_eq!(model.step(Some(pane(1)), 1), Some(pane(2)));
        assert_eq!(model.step(Some(pane(3)), 1), Some(pane(1)));
        assert_eq!(model.step(Some(pane(1)), -1), Some(pane(3)));
        assert_eq!(model.step(None, 1), Some(pane(1)));
        assert_eq!(model.step(None, -1), Some(pane(3)));
        assert_eq!(model.step(Some(pane(9)), 1), Some(pane(1)));
        let empty = Model {
            layout: Snapshot {
                revision: Revision::FIRST,
                layout: Layout { sessions: vec![] },
            },
            ..model
        };
        assert_eq!(empty.step(None, 1), None);
    }

    #[test]
    fn a_layout_event_brings_the_rows_of_its_new_panes_and_a_selected_event_the_selection() {
        let mut model = model(Layout { sessions: vec![] });
        let next = Snapshot {
            revision: revision(1),
            layout: layout_of(&[vec![(Shape::Leaf, 0)]]),
        };
        let rows = vec![entry(1, &[("a", json!(1))])];
        assert_eq!(model.apply(announced(next.clone(), rows)), Applied::Layout);
        assert_eq!(model.layout, next);
        assert_eq!(vars_in(&model, 1), Some(plain(&[("a", json!(1))])));
        let selection = Selection {
            pane: Some(pane(1)),
            ..Selection::default()
        };
        assert_eq!(
            model.apply(ClientEvent::Selected {
                request: None,
                error: None,
                selection
            }),
            Applied::Selected(None, None)
        );
        assert_eq!(model.selection, selection);
        let title = ClientEvent::Title(protocol::Title {
            pane: pane(1),
            title: "t".to_owned(),
        });
        assert_eq!(model.apply(title), Applied::State);
    }

    #[test]
    fn a_focus_event_moves_the_focus_of_its_window_and_keeps_the_revision() {
        let layout = layout_of(&[vec![(Shape::Leaf, 1), (Shape::Leaf, 0)]]);
        let mut model = model(layout);
        model.layout.revision = revision(4);
        let focus = |window, number| ClientEvent::Focus {
            window: id("window_", window),
            pane: pane(number),
        };
        assert_eq!(model.apply(focus(1, 2)), Applied::Layout);
        let focused: Vec<_> = model
            .layout
            .layout
            .windows()
            .map(|(_, w)| w.focus)
            .collect();
        assert_eq!(focused, [pane(2), pane(3)]);
        assert_eq!(model.layout.revision, revision(4));
        assert_eq!(model.apply(focus(9, 1)), Applied::Nothing);
        let focused: Vec<_> = model
            .layout
            .layout
            .windows()
            .map(|(_, w)| w.focus)
            .collect();
        assert_eq!(focused, [pane(2), pane(3)]);
    }

    #[test]
    fn a_rejoin_resumes_on_the_same_instance_and_starts_fresh_on_another() {
        let mut old = model(Layout { sessions: vec![] });
        let mut same = model(Layout { sessions: vec![] });
        same.client = id("client_", 2);
        let mut other = model(Layout { sessions: vec![] });
        other.instance = Instance::try_from("fedcba9876543210fedcba9876543210".to_owned()).unwrap();
        assert!(
            matches!(old.gate(same), Rejoin::Resume(joined) if joined.client == id("client_", 2))
        );
        assert!(matches!(old.gate(other), Rejoin::Fresh(_)));
    }

    fn plain(vars: &[(&str, Value)]) -> BTreeMap<VarName, Value> {
        vars.iter()
            .map(|(key, value)| (name(key), value.clone()))
            .collect()
    }

    #[test]
    fn variables_arrive_with_their_pane_and_its_events_change_them() {
        let mut model = model(Layout { sessions: vec![] });
        let layout = one_pane_layout(&[1]);
        let rows = vec![entry(
            1,
            &[("a", json!(1)), ("gone", json!(true)), ("b", json!(5))],
        )];
        model.apply(announced(layout, rows));
        model.apply(var(1, "a", json!(2)));
        model.apply(ClientEvent::VarDeleted {
            pane: pane(1),
            name: name("gone"),
        });
        assert_eq!(
            vars_in(&model, 1),
            Some(plain(&[("a", json!(2)), ("b", json!(5))]))
        );
    }

    #[test]
    fn a_pane_shows_its_runtime_or_a_routed_koa_agents_and_a_runtime_event_changes_the_state() {
        let mut model = model(Layout { sessions: vec![] });
        model.runtimes = serde_json::from_value(json!([
            {"source": {"type": "config"}, "name": "box", "kind": "ssh", "state": {"type": "up"}},
            {"source": {"type": "config"}, "name": "other", "kind": "command", "state": {"type": "down"}},
        ]))
        .unwrap();
        let routed = |name: &str| (("koa.runtime"), json!({"name": name, "cwd": "/w"}));
        let pi_status = serde_json::from_value::<protocol::PaneStatus>(json!({
            "kind": {"type": "host", "pane": {"type": "koa_agent", "session": "s", "status":
                {"since": 0, "state": {"type": "idle"}}}},
            "program_status": {"serial": 0, "records": []}, "title": "koa", "since": 0}))
        .unwrap();
        let mut entries = vec![
            entry(1, &[]),
            entry(2, &[routed("box")]),
            entry(3, &[routed("box")]),
            entry(4, &[routed("gone")]),
            entry(5, &[routed("box")]),
            entry(6, &[("ko.runtime", json!("box"))]),
        ];
        entries[0].row.runtime = Some("other".parse().unwrap());
        entries[4].row.runtime = Some("other".parse().unwrap());
        for number in [1, 2, 4, 5, 6] {
            entries[number - 1].row.status = Some(pi_status.clone());
        }
        model.apply(announced(one_pane_layout(&[1, 2, 3, 4, 5, 6]), entries));
        let place = |number: usize| model.place(&model.panes[number - 1]);
        let box_name = || "box".parse::<RuntimeName>().unwrap();
        assert_eq!(
            [1, 2, 3, 4, 5, 6].map(place),
            [
                Some(Place::Pane {
                    name: "other".parse().unwrap(),
                    source: protocol::RuntimeSource::Config
                }),
                Some(Place::Routed {
                    name: box_name(),
                    source: protocol::RuntimeSource::Config
                }),
                None,
                Some(Place::Routed {
                    name: "gone".parse().unwrap(),
                    source: protocol::RuntimeSource::Config
                }),
                Some(Place::Pane {
                    name: "other".parse().unwrap(),
                    source: protocol::RuntimeSource::Config
                }),
                None,
            ],
            "the row first; a variable only on a koa agent, whether or not the runtime is listed; never ko.runtime"
        );
    }

    #[test]
    fn runtime_sources_keep_equal_names_apart_and_place_uses_the_panes_session() {
        let mut model = model(Layout { sessions: vec![] });
        let snapshot = one_pane_layout(&[1, 2]);
        let id = snapshot.layout.sessions[0].id();
        let mut entries = vec![entry(1, &[]), entry(2, &[])];
        for entry in &mut entries {
            entry.row.runtime = Some("dev".parse().unwrap());
        }
        model.apply(announced(snapshot, entries));
        let config: ClientRuntime = serde_json::from_value(json!({
            "name": "dev", "source": {"type": "config"}, "kind": "ssh", "state": {"type": "up"}
        }))
        .unwrap();
        let session = ClientRuntime {
            source: protocol::RuntimeSource::Session { id },
            state: protocol::LinkState::Down,
            ..config.clone()
        };
        model.apply(ClientEvent::Runtime(config.clone()));
        model.apply(ClientEvent::Runtime(session.clone()));
        assert_eq!(model.runtimes, [config.clone(), session.clone()]);
        assert_eq!(
            model.place(&model.panes[0]).unwrap().source(),
            session.source
        );
        assert_eq!(
            model.place(&model.panes[1]).unwrap().source(),
            config.source
        );
        let counted = model.counted_runtimes(Some(id));
        assert_eq!(
            counted
                .iter()
                .map(|entry| (entry.runtime.source, entry.live_panes, entry.section))
                .collect::<Vec<_>>(),
            [(config.source, 1, true), (session.source, 1, true)]
        );
        assert_eq!(
            model
                .runtime_section(Some("session_999".parse().unwrap()))
                .iter()
                .map(|entry| entry.runtime.source)
                .collect::<Vec<_>>(),
            [config.source]
        );
        model.panes[0].row.dead = Some(protocol::Dead {
            at: 0,
            cause: protocol::Cause::Exited { code: 0 },
        });
        assert_eq!(
            model
                .runtime_section(Some(id))
                .iter()
                .map(|entry| entry.live_panes)
                .collect::<Vec<_>>(),
            [1, 0]
        );
        model.apply(ClientEvent::RuntimeDeleted {
            name: session.name,
            source: session.source,
        });
        assert_eq!(model.runtimes, [config]);
        assert_eq!(
            model.place(&model.panes[0]).unwrap().source(),
            protocol::RuntimeSource::Config
        );
    }

    #[test]
    fn a_runtime_event_adds_or_replaces_an_entry_and_a_deleted_event_drops_it() {
        let mut model = model(Layout { sessions: vec![] });
        let entry = |name: &str, color: Option<&str>, state: &str| -> ClientRuntime {
            let mut value = json!({"source": {"type": "config"}, "name": name, "kind": "ssh", "state": {"type": state}});
            if let Some(color) = color {
                value["color"] = json!(color);
            }
            serde_json::from_value(value).unwrap()
        };
        let names = |model: &Model| -> Vec<String> {
            model
                .runtimes
                .iter()
                .map(|runtime| runtime.name.to_string())
                .collect()
        };
        for runtime in [entry("a", None, "down"), entry("b", None, "up")] {
            assert_eq!(model.apply(ClientEvent::Runtime(runtime)), Applied::State);
        }
        model.apply(ClientEvent::Runtime(entry(
            "a",
            Some("#d08a2a"),
            "starting",
        )));
        assert_eq!(names(&model), ["a", "b"]);
        assert_eq!(model.runtimes[0], entry("a", Some("#d08a2a"), "starting"));
        assert_eq!(
            model.apply(ClientEvent::RuntimeDeleted {
                name: "a".parse().unwrap(),
                source: protocol::RuntimeSource::Config
            }),
            Applied::State
        );
        assert_eq!(names(&model), ["b"]);
        let welcome = serde_json::from_value::<protocol::Welcome>(json!({
            "client": "client_1",
            "limits": {"terminal": {"scrollback": {"type": "disabled"}, "apc_max_bytes": 0,
                "kitty_images_max_bytes": 0, "continuation_max_bytes": 0}, "media": []},
            "instance": "0123456789abcdef0123456789abcdef",
            "id_space": "0123456789abcdef0123456789abcdef",
            "now": 1000,
            "runtimes": [{"source": {"type": "config"}, "name": "c", "kind": "command", "state": {"type": "up"}}]
        }))
        .unwrap();
        let rejoined = Model::new(
            welcome,
            LayoutPanes {
                snapshot: model.layout.clone(),
                panes: Vec::new(),
            },
        );
        assert_eq!(names(&rejoined), ["c"], "the new Welcome replaces the list");
    }

    fn failed_status(end: u64) -> protocol::PaneStatus {
        serde_json::from_value(json!({
            "kind": {"type": "host", "pane": {"type": "terminal", "phase": {"type": "idle", "last":
                {"code": 1, "command": "false", "started_at": 1500, "ended_at": end}}}},
            "program_status": {"serial": end, "records": []}, "title": "sh", "since": 0
        }))
        .unwrap()
    }

    #[test]
    fn an_outcome_of_a_watched_pane_is_seen_as_it_arrives_and_others_stay_marked() {
        let mut model = model(Layout { sessions: vec![] });
        let layout = one_pane_layout(&[1, 2]);
        model.apply(announced(layout, vec![entry(1, &[]), entry(2, &[])]));
        assert!(!model.observe(&[pane(1)], true), "no mark changed");
        let failed = |number| {
            ClientEvent::Status(protocol::StatusChange {
                pane: pane(number),
                now: 2000,
                status: failed_status(1600),
            })
        };
        model.apply(failed(1));
        model.apply(failed(2));
        let marks: Vec<Mark> = model.panes.iter().map(|found| model.mark(found)).collect();
        assert_eq!(marks, [Mark::None, Mark::Failed]);
        assert!(
            model.observe(&[pane(2)], true),
            "showing pane 2 acknowledges its failure"
        );
    }

    #[test]
    fn kept_seen_restores_only_the_matching_space_and_current_panes() {
        let listing = |number, end| {
            let mut listing = entry(number, &[]);
            listing.row.status = Some(failed_status(end));
            listing
        };
        let populate = |panes: &[u64]| {
            let mut model = model(Layout { sessions: vec![] });
            model.apply(announced(
                one_pane_layout(panes),
                panes.iter().map(|&number| listing(number, 1600)).collect(),
            ));
            model
        };
        let marks = |model: &Model| {
            model
                .panes
                .iter()
                .map(|pane| (model.mark(pane), model.seen.records_seen(pane)))
                .collect::<Vec<_>>()
        };
        let quiet = (Mark::None, true);
        let failed = (Mark::Failed, false);
        let mut old = populate(&[1, 2, 3]);
        assert!(old.observe(&[pane(1), pane(2)], true));
        let kept = old.kept_seen();
        let mut kept_join = populate(&[1, 3]);
        kept_join.seen = Seen::new(2000);
        kept_join.restore_seen(&kept);
        assert_eq!(marks(&kept_join), [quiet, failed]);
        kept_join.apply(announced(
            one_pane_layout(&[1, 2, 3]),
            vec![listing(1, 1700), listing(2, 1600)],
        ));
        assert_eq!(marks(&kept_join), [failed; 3]);

        let mut wrong_instance = populate(&[1]);
        wrong_instance.instance = "fedcba9876543210fedcba9876543210".parse().unwrap();
        wrong_instance.restore_seen(&kept);
        assert_eq!(marks(&wrong_instance), [failed]);
        let mut wrong_space = populate(&[1]);
        wrong_space.id_space = "fedcba9876543210fedcba9876543210".parse().unwrap();
        wrong_space.restore_seen(&kept);
        assert_eq!(marks(&wrong_space), [failed]);
        assert!(matches!(old.gate(wrong_space), Rejoin::Fresh(_)));

        old.apply(announced(one_pane_layout(&[1, 3]), vec![]));
        old.observe(&[pane(1)], false);
        old.apply(announced(
            one_pane_layout(&[1, 2, 3]),
            vec![listing(2, 1600)],
        ));
        assert_eq!(marks(&old), [quiet, failed, failed]);
        old.observe(&[pane(1)], true);
        let Rejoin::Resume(mut resumed) = old.gate(populate(&[1, 2, 3])) else {
            panic!("expected a same-instance rejoin");
        };
        assert_eq!(marks(&resumed), [quiet, failed, failed]);
        resumed.apply(announced(
            one_pane_layout(&[1, 2, 3]),
            vec![listing(1, 1700)],
        ));
        assert_eq!(marks(&resumed), [failed; 3]);
    }

    #[test]
    fn each_row_field_that_changes_has_its_event() {
        let mut model = model(Layout { sessions: vec![] });
        model.apply(announced(one_pane_layout(&[1]), vec![entry(1, &[])]));
        let dead = Dead {
            at: 1,
            cause: Cause::Exited { code: 0 },
        };
        let events = [
            ClientEvent::Dead(protocol::PaneDead {
                pane: pane(1),
                dead: dead.clone(),
            }),
            ClientEvent::Title(protocol::Title {
                pane: pane(1),
                title: "t".to_owned(),
            }),
            ClientEvent::Pwd(protocol::Pwd {
                pane: pane(1),
                pwd: "/tmp".to_owned(),
            }),
            ClientEvent::Pid {
                pane: pane(1),
                pid: 4242,
            },
            ClientEvent::Foreground {
                pane: pane(1),
                foreground: protocol::Foreground {
                    pid: 7,
                    name: "vim".to_owned(),
                },
            },
            ClientEvent::Progress {
                pane: pane(1),
                progress: Some(protocol::Progress {
                    state: protocol::ProgressState::Set,
                    progress: Some(40),
                }),
            },
        ];
        for event in events {
            assert_eq!(model.apply(event), Applied::State);
        }
        let row = &model.panes[0].row;
        assert_eq!(
            (
                row.dead.clone(),
                row.title.as_str(),
                row.cwd.as_str(),
                row.pid,
                row.foreground.as_ref().map(|f| f.name.as_str()),
                row.progress.and_then(|p| p.progress),
            ),
            (Some(dead), "t", "/tmp", Some(4242), Some("vim"), Some(40))
        );
    }

    #[test]
    fn program_failure_survives_coalesced_removal() {
        let mut model = model(Layout { sessions: vec![] });
        let mut listing = entry(1, &[]);
        listing.row.surface = protocol::Surface::Page {
            serving: false,
            page: ko_wire::protocol::webview::Page {
                path: "/".to_owned().try_into().unwrap(),
            },
        };
        listing.row.title = "Configuration draft".to_owned();
        listing.row.command = vec![
            "/usr/bin/konfigure".to_owned(),
            "/tmp/config.yaml".to_owned(),
        ];
        model.apply(announced(one_pane_layout(&[1]), vec![listing]));
        let notice = model.apply(ClientEvent::Failed {
            pane: pane(1),
            exit: protocol::ProgramExit::Exited { code: 3 },
            output: "last".to_owned(),
            cut: true,
        });
        model.apply(announced(one_pane_layout(&[]), vec![]));
        assert_eq!(model.panes, vec![]);
        let Applied::Notice(Notice::Failed(failure)) = notice else {
            panic!("missing failure")
        };
        assert_eq!(failure.title, "Configuration draft");
        assert_eq!(failure.command, ["/usr/bin/konfigure", "/tmp/config.yaml"]);
        assert_eq!(failure.session.to_string(), "session_1");
        assert_eq!(failure.window.unwrap().to_string(), "window_1");
        assert_eq!(failure.output, "last");
        assert!(failure.cut);
    }

    #[test]
    fn page_failure_keeps_the_row_until_layout_removes_it() {
        let mut model = model(Layout { sessions: vec![] });
        let mut listing = entry(1, &[]);
        listing.row.surface = protocol::Surface::Page {
            serving: false,
            page: protocol::webview::Page {
                path: "/".to_owned().try_into().unwrap(),
            },
        };
        model.apply(announced(one_pane_layout(&[1]), vec![listing]));
        model.apply(ClientEvent::Surface {
            pane: pane(1),
            surface: protocol::Surface::Page {
                serving: true,
                page: protocol::webview::Page {
                    path: "/".to_owned().try_into().unwrap(),
                },
            },
        });
        let before = model.panes.clone();
        assert_eq!(
            model.apply(ClientEvent::Failed {
                pane: pane(1),
                exit: protocol::ProgramExit::Exited { code: 3 },
                output: "last".to_owned(),
                cut: true
            }),
            Applied::Notice(Notice::Failed(ProgramFailure {
                pane: pane(1),
                title: crate::status::title(&before[0]),
                command: before[0].row.command.clone(),
                session: "session_1".parse().unwrap(),
                window: Some("window_1".parse().unwrap()),
                exit: protocol::ProgramExit::Exited { code: 3 },
                output: "last".to_owned(),
                cut: true
            }))
        );
        assert_eq!(model.panes, before);
        assert_eq!(
            model.panes[0].row.surface,
            protocol::Surface::Page {
                serving: true,
                page: protocol::webview::Page {
                    path: "/".to_owned().try_into().unwrap()
                }
            }
        );
        model.apply(announced(one_pane_layout(&[]), vec![]));
        assert_eq!(model.panes, vec![]);
    }

    #[test]
    fn webview_events_replace_and_clear_the_pane_record() {
        let mut model = model(Layout { sessions: vec![] });
        model.apply(announced(one_pane_layout(&[1]), vec![entry(1, &[])]));
        let webview = protocol::webview::Webview {
            page: Some(protocol::webview::Page {
                path: protocol::webview::PagePath::try_from("/page?q=1".to_owned()).unwrap(),
            }),
            serving: true,
        };
        assert_eq!(
            model.apply(ClientEvent::Surface {
                pane: pane(1),
                surface: protocol::Surface::Terminal {
                    webview: Some(webview.clone())
                }
            }),
            Applied::State
        );
        assert_eq!(
            model.panes[0].row.surface,
            protocol::Surface::Terminal {
                webview: Some(webview)
            }
        );
        #[cfg(all(target_vendor = "apple", feature = "tls"))]
        assert_eq!(
            serde_json::to_value(model.json()).unwrap()["panes"][0]["surface"]["webview"]["page"]["path"],
            "/page?q=1"
        );
        assert_eq!(
            model.apply(ClientEvent::Surface {
                pane: pane(1),
                surface: protocol::Surface::Terminal { webview: None }
            }),
            Applied::State
        );
        assert_eq!(
            model.panes[0].row.surface,
            protocol::Surface::Terminal { webview: None }
        );
        #[cfg(all(target_vendor = "apple", feature = "tls"))]
        assert!(
            serde_json::to_value(model.json()).unwrap()["panes"][0]["surface"]
                .get("webview")
                .is_none()
        );
        assert_eq!(
            model.apply(ClientEvent::Surface {
                pane: pane(99),
                surface: protocol::Surface::Terminal { webview: None }
            }),
            Applied::Nothing
        );
    }

    #[test]
    fn a_layout_event_adds_the_rows_it_carries_and_drops_the_panes_it_no_longer_names() {
        let mut model = model(Layout { sessions: vec![] });
        model.apply(announced(one_pane_layout(&[1]), vec![entry(1, &[])]));
        model.apply(ClientEvent::Title(protocol::Title {
            pane: pane(1),
            title: "t".to_owned(),
        }));
        model.apply(announced(
            one_pane_layout(&[1, 2]),
            vec![entry(2, &[("x", json!(1))])],
        ));
        let titles: Vec<_> = model
            .panes
            .iter()
            .map(|found| (found.row.id, found.row.title.clone()))
            .collect();
        assert_eq!(
            titles,
            [(pane(1), "t".to_owned()), (pane(2), String::new())],
            "the old row stays as its events left it"
        );
        model.apply(announced(one_pane_layout(&[1]), Vec::new()));
        assert_eq!(vars_in(&model, 2), None);
        assert_eq!(
            model.apply(var(2, "x", json!(1))),
            Applied::Nothing,
            "an event of a pane the layout lacks does nothing"
        );
        assert_eq!(vars_in(&model, 2), None);
    }

    #[test]
    fn the_server_clock_estimate_starts_at_the_last_now() {
        let model = model(Layout { sessions: vec![] });
        assert!(model.server_now() >= 1_000);
    }

    proptest! {
        #[test]
        fn any_sequence_of_layout_events_leaves_the_outline_consistent(
            sequence in prop::collection::vec(layouts(), 1..6),
            from in any::<prop::sample::Index>(),
            steps in -9isize..9,
        ) {
            let mut model = model(Layout { sessions: vec![] });
            for (n, sessions) in sequence.iter().enumerate() {
                let layout = layout_of(sessions);
                let revision = revision(n as u64 + 1);
                model.apply(announced(
                    Snapshot { revision, layout: layout.clone() },
                    listings_of(&layout),
                ));
                let outline = model.outline();
                let headers = outline
                    .iter()
                    .filter(|item| matches!(item, Item::Session { .. }))
                    .count();
                prop_assert_eq!(headers, layout.sessions.len());
                let starts_with_header = outline
                    .first()
                    .is_none_or(|first| matches!(first, Item::Session { .. }));
                prop_assert!(starts_with_header);
                let order = model.order();
                let mut sorted = order.clone();
                sorted.sort();
                sorted.dedup();
                prop_assert_eq!(sorted.len(), order.len());
                for (session, window) in layout.windows() {
                    for pane in window.panes() {
                        prop_assert_eq!(model.locate(pane), Some((session.id, Some(window.id))));
                    }
                }
                if order.is_empty() {
                    prop_assert_eq!(model.step(None, steps), None);
                } else {
                    let start = order[from.index(order.len())];
                    let moved = model.step(Some(start), steps).unwrap();
                    prop_assert!(order.contains(&moved));
                    let count = isize::try_from(order.len()).unwrap();
                    let back = model.step(Some(moved), -steps).unwrap();
                    prop_assert_eq!(back, start);
                    prop_assert_eq!(model.step(Some(start), count), Some(start));
                }
            }
        }
    }
}
