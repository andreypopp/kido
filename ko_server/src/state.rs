use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet};
use std::os::fd::AsFd;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ko_config::runtime::Runtime;
use ko_config::values::RuntimeName;
use ko_pane_wire::frame::{History, ImageKey, Req, ScreenFormat, ScreenRows, Size};
use ko_pane_wire::ring::Invalid;
use ko_sys::event::{Events, Mode, Poll, Reads, Ready, Timer, Token};
use tungstenite::Utf8Bytes;

use crate::client::{self, Change, Client, Current};
use crate::clipboard;
use crate::config::{Config, Read, Settings};
use crate::conn::{Conn, Phase};
use crate::deflate::Deflate;
use crate::delivery::{Delivery, Handle};
use crate::diagnostics::{self, Cause, InputSource};
use crate::layout::{self, Document, PutError, Removal, Resized};
use crate::link::{Role, Wire};
use crate::model::{self, Model};
use crate::pane::{Birth, Pane};
use crate::pane_proc::{self, Event, Io, PaneProc, Refusal, discard};
use crate::panes::{AddError, Panes};
use crate::person::Caller;
use crate::router;
use crate::runtime::Registry;
use crate::runtime::leaving::Leaving;
use crate::runtime::pane::Dir;
use crate::server::{Origin, Verified};
use crate::shm::Leaks;
use crate::view::View;
use crate::ws::{Next, Ping};
use ko_wire::api::routes;
use ko_wire::http::lossy;
use ko_wire::ids::{
    ClientId, IdSpace, Instance, Name, PaneId, PersonName, SessionId, VarName, WindowId,
};
use ko_wire::protocol::{
    self, CellPixels, ClientEvent, ClientListing, ClientRequest, CreatePane, DeleteVars, Input,
    Layout, LayoutPanes, Limits, Listing, PaneDead, PasteResult, Person, PutLayout, Pwd, Row,
    Selection, Snapshot, StatusChange, Title, VarCondition, ViewEvent, ViewRequest, Welcome,
};
use ko_wire::protocol::{binary, page_view::WebviewSupport, webview::ServeIn};
use ko_wire::vars::Refusal as VarRefusal;

const SERVER_MAX_TOTAL: usize = 16 << 20;

mod exec_ops;
pub(crate) mod forward;
mod inspect;
mod media;
mod messages;
mod pane_ops;
mod people;
mod prompt;
mod runtime_ops;
mod sweep;
pub(crate) mod visit_ops;
mod webview;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Owner {
    Screen {
        conn: Token,
        started: bool,
    },
    HttpPaste(Token, Option<u64>),
    ViewPaste(Token, Option<u64>),
    Snapshot(Token),
    Prompt(Token),
    Image {
        conn: Option<Token>,
        shm: bool,
        key: ImageKey,
        minted: ko_sys::mapping::Name,
    },
    Search(Token),
}

#[derive(Debug)]
pub(crate) enum PutFailure {
    Stale(Snapshot),
    Invalid(String),
    Io(String),
    Rejected(protocol::Error),
}

impl From<PutFailure> for protocol::Error {
    fn from(failure: PutFailure) -> protocol::Error {
        let (kind, message) = match failure {
            PutFailure::Rejected(error) => return error,
            PutFailure::Invalid(message) => (protocol::ErrorKind::Invalid, message),
            PutFailure::Io(message) => (protocol::ErrorKind::Io, message),
            PutFailure::Stale(_) => (protocol::ErrorKind::Io, "layout changed".to_owned()),
        };
        protocol::Error::new(kind, message)
    }
}

#[derive(Debug)]
enum OpenFailure {
    Reported(protocol::Error),
    Layout(layout::PutError),
}

impl From<protocol::Error> for OpenFailure {
    fn from(error: protocol::Error) -> Self {
        Self::Reported(error)
    }
}

#[derive(Debug)]
enum NewPanes {
    Requested(Vec<(PaneId, CreatePane, ko_wire::vars::Vars)>),
    Restored(Vec<crate::saved::RestoredPane>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Stream {
    Messages,
    Webview,
}

#[derive(Debug)]
pub(crate) struct State {
    pub(crate) config: Config,
    pub(crate) spill_dir: Arc<Path>,
    instance: Instance,
    pub(crate) owner: Person,
    pub(crate) panes: Panes,
    document: Document,
    pub(crate) saved: crate::saved::Store,
    saved_failures: Vec<crate::saved::Failure>,
    sizers: BTreeMap<WindowId, ClientId>,
    pub(crate) conns: Vec<Conn>,
    owners: BTreeMap<(PaneId, Req), Owner>,
    deflate: Deflate,
    next_client: u64,
    ticker: Timer,
    tick: Duration,
    model: Model,
    sweep: sweep::Sweep,
    people: people::People,
    runtimes: Registry,
    execs: exec_ops::Execs,
    leaving: Leaving,
    stops: pane_ops::Stops,
    messages: messages::Waits,
    leaks: Leaks,
    next_object: u32,
    clipboard: clipboard::Reads,
    inspects: crate::page_view::Inspects,
    spare: Vec<Vec<Event>>,
    ticked: Vec<(PaneId, Event)>,
    withheld: BTreeSet<PaneId>,
    held: Vec<(PaneId, Event)>,
    diagnostics: Vec<diagnostics::Event>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum Wake {
    Ready(Ready),
    Due(Timer),
}

pub(crate) fn client_of(conn: &Conn) -> Option<&Client> {
    match conn.role()? {
        Role::Client(client) => Some(client),
        Role::View(_)
        | Role::Search(_)
        | Role::Messages(_)
        | Role::Exec(_)
        | Role::Visit(_)
        | Role::Forward(_)
        | Role::WebviewServe(_)
        | Role::WebviewProxy { .. }
        | Role::Inspect { .. } => None,
    }
}

fn view_of(conn: &Conn) -> Option<&View> {
    match conn.role()? {
        Role::View(view) => Some(view),
        Role::Client(_)
        | Role::Search(_)
        | Role::Messages(_)
        | Role::Exec(_)
        | Role::Visit(_)
        | Role::Forward(_)
        | Role::WebviewServe(_)
        | Role::WebviewProxy { .. }
        | Role::Inspect { .. } => None,
    }
}

fn pane_listing(pane: &Pane, viewer: Option<&PersonName>) -> Listing {
    let telemetry = pane.telemetry();
    Listing {
        row: Row {
            surface: pane.surface(),
            id: pane.id(),
            started: pane.started().nanos(),
            pid: pane.child_pid().map(|pid| pid.get()),
            command: pane.command().iter().map(|arg| lossy(arg)).collect(),
            cwd: lossy(pane.cwd()),
            title: lossy(pane.title()),
            dead: pane.dead().map(Into::into),
            foreground: telemetry.foreground.clone(),
            status: pane
                .model()
                .status()
                .map(|status| model::projected(status, viewer)),
            progress: telemetry.progress,
            parent: pane.parent(),
            close: pane.close(),
            fixed_title: pane.fixed_title().cloned(),
            close_confirm: pane.close_confirm(),
            inbox: pane.inbox().stream().is_some(),
            runtime: pane.runtime().map(|key| key.name.clone()),
        },
        vars: pane.vars().clone(),
    }
}

fn layout_panes(
    document: &Document,
    panes: &Panes,
    keep: impl Fn(PaneId) -> bool,
    viewer: Option<&PersonName>,
) -> LayoutPanes {
    LayoutPanes {
        snapshot: document.snapshot(),
        panes: panes
            .iter()
            .filter(|pane| keep(pane.id()))
            .map(|pane| pane_listing(pane, viewer))
            .collect(),
    }
}

fn login_of(conn: &Conn) -> Option<&PersonName> {
    Some(&conn.caller.as_ref()?.person()?.login)
}

fn send_each(
    conns: &mut [Conn],
    labelled: bool,
    text: impl Fn(Option<&PersonName>) -> Option<Utf8Bytes>,
) {
    let mut texts = BTreeMap::new();
    for conn in conns {
        let login = labelled.then(|| login_of(conn).cloned()).flatten();
        if let Some((Role::Client(client), wire)) = conn.role_mut()
            && client.active.is_some()
            && let Some(text) = texts
                .entry(login)
                .or_insert_with_key(|login| text(login.as_ref()))
        {
            wire.ws.send(wire.out, text.clone());
        }
    }
}

fn find(conns: &mut [Conn], token: Token) -> Option<&mut Conn> {
    conns.iter_mut().find(|conn| conn.token == token)
}

fn deliver(
    conns: &mut [Conn],
    owners: &BTreeMap<(PaneId, Req), Owner>,
    deflate: &mut Deflate,
    pane: PaneId,
    handle: Handle<'_>,
) {
    if let Some(Owner::Snapshot(token)) = owners.get(&(pane, handle.req()))
        && let Some((Role::View(view), mut wire)) = find(conns, *token).and_then(Conn::role_mut)
        && view.on_slice(wire.out, deflate, handle).is_err()
    {
        view.reject(&mut wire);
    }
}

fn missing() -> protocol::Error {
    protocol::Error::new(protocol::ErrorKind::Missing, "pane not found")
}

fn dead(pane: PaneId) -> protocol::Error {
    protocol::Error::new(protocol::ErrorKind::Gone, format!("{pane} is dead"))
}

impl State {
    pub(crate) fn new(
        config: Config,
        instance: Instance,
        id_space: IdSpace,
        poll: &mut Poll,
        tick: Duration,
    ) -> State {
        let sweep = sweep::Sweep::new(poll);
        let people = people::People::new(poll);
        let runtimes = Registry::new(&config);
        let execs = exec_ops::Execs::new();
        let leaving = Leaving::new(poll);
        let stops = pane_ops::Stops::default();
        let (saved, document, saved_failures) = crate::saved::Store::scan(
            &config.dir,
            Read::new(&config.file).server().persist,
            id_space,
        );
        let leaks = Leaks::new(&config.dir);
        leaks.release_all();
        State {
            spill_dir: Arc::from(config.dir.as_path()),
            config,
            instance,
            owner: crate::person::owner(ko_sys::sock::uid()),
            panes: Panes::default(),
            document,
            saved,
            saved_failures,
            sizers: BTreeMap::new(),
            conns: Vec::new(),
            owners: BTreeMap::new(),
            deflate: Deflate::new(),
            next_client: 1,
            ticker: poll.timer(),
            tick,
            model: Model::new(poll),
            sweep,
            people,
            runtimes,
            execs,
            leaving,
            stops,
            messages: messages::Waits::default(),
            leaks,
            next_object: 0,
            clipboard: clipboard::Reads::default(),
            inspects: crate::page_view::Inspects::default(),
            spare: Vec::new(),
            ticked: Vec::new(),
            withheld: BTreeSet::new(),
            held: Vec::new(),
            diagnostics: Vec::new(),
        }
    }

    pub(crate) fn freeze_saved(&mut self, poll: &mut Poll) {
        if let Err(failure) = self.saved.freeze(poll, &self.document) {
            self.saved_failures.push(failure);
        }
    }

    pub(crate) fn take_saved_failures(&mut self) -> Vec<crate::saved::Failure> {
        std::mem::take(&mut self.saved_failures)
    }

    pub(crate) fn take_diagnostics(&mut self) -> Vec<diagnostics::Event> {
        std::mem::take(&mut self.diagnostics)
    }

    fn record(&mut self, event: diagnostics::Event) {
        if !matches!(
            self.config.diagnostics,
            crate::config::Diagnostics::Disabled
        ) {
            self.diagnostics.push(event);
        }
    }

    pub(crate) fn record_input(&mut self, pane: PaneId, source: InputSource, input: &Input) {
        if matches!(
            self.config.diagnostics,
            crate::config::Diagnostics::EventsAndInput { .. }
        ) {
            let bytes = match pane_proc::Input::from(input) {
                pane_proc::Input::Text(bytes) => bytes.len(),
                pane_proc::Input::Paste { text, .. } => text.len(),
                pane_proc::Input::Key(key) => key.text.len(),
                pane_proc::Input::Mouse(_) | pane_proc::Input::Focus(_) => 0,
            };
            self.record(diagnostics::Event::Input {
                pane,
                source,
                bytes,
            });
        }
    }

    pub(super) fn token_of_timer(&self, timer: Timer) -> Option<Token> {
        self.conns
            .iter()
            .find(|conn| conn.timer == timer)
            .map(|conn| conn.token)
    }

    pub(super) fn hold(&mut self, poll: &mut Poll, index: usize, within: Duration) -> Token {
        let conn = &mut self.conns[index];
        conn.phase = Phase::Handling(crate::conn::Handling::Wait);
        let _ = poll.start(conn.timer, within, None);
        conn.token
    }

    pub(crate) fn instance(&self) -> &Instance {
        &self.instance
    }

    fn index(&self, token: Token) -> Option<usize> {
        self.conns.iter().position(|conn| conn.token == token)
    }

    pub(crate) fn token(&self, index: usize) -> Option<Token> {
        self.conns.get(index).map(|conn| conn.token)
    }

    pub(crate) fn call<R>(
        &mut self,
        poll: &mut Poll,
        id: PaneId,
        f: impl FnOnce(&mut Pane, &mut Io<'_>) -> R,
    ) -> Option<(R, Vec<Event>)> {
        let State {
            panes,
            conns,
            owners,
            deflate,
            spare,
            ..
        } = self;
        let mut events = spare.pop().unwrap_or_default();
        let Some(pane) = panes.find_mut(id) else {
            spare.push(events);
            return None;
        };
        let mut sink = |handle: Handle<'_>| deliver(conns, owners, deflate, id, handle);
        let result = f(
            pane,
            &mut Io {
                poll,
                events: &mut events,
                sink: &mut sink,
            },
        );
        Some((result, events))
    }

    fn run<R>(
        &mut self,
        poll: &mut Poll,
        id: PaneId,
        f: impl FnOnce(&mut Pane, &mut Io<'_>) -> R,
    ) -> Option<R> {
        let (result, events) = self.call(poll, id, f)?;
        self.dispatch(poll, id, events);
        Some(result)
    }

    pub(crate) fn set_status(
        &mut self,
        poll: &mut Poll,
        id: PaneId,
        report: ko_wire::protocol::StatusReport,
        writer: crate::telemetry::Writer,
    ) -> Result<(), crate::program_status::CapacityExceeded> {
        let now = ko_sys::clock::Mono::now();
        if let Some(pane) = self.panes.find_mut(id) {
            let changed = if pane.terminal().is_none() {
                pane.telemetry_mut().records.apply(
                    report,
                    now,
                    Some(crate::program_status::Owner::Program),
                )?
            } else {
                pane.telemetry_mut().status(report, now, writer)?
            };
            if changed {
                self.model.mark(poll, pane);
            }
        }
        Ok(())
    }

    pub(crate) fn dispatch(&mut self, poll: &mut Poll, id: PaneId, mut events: Vec<Event>) {
        for event in events.drain(..) {
            self.event(poll, id, event);
        }
        self.spare.push(events);
    }

    fn add_pane(
        &mut self,
        poll: &mut Poll,
        settings: &Settings,
        id: PaneId,
        size: Size,
        birth: Birth,
    ) -> Result<(), AddError> {
        let has_vars = !birth.vars.is_empty();
        let mut events = self.spare.pop().unwrap_or_default();
        let added = self.panes.add(
            &self.config,
            settings,
            id,
            size,
            birth,
            &mut Io {
                poll,
                events: &mut events,
                sink: &mut discard,
            },
        );
        match added {
            Ok(()) => {
                if let Some(pane) = self.panes.find_mut(id)
                    && (has_vars || pane.terminal().is_none())
                {
                    self.model.mark(poll, pane);
                }
                self.dispatch(poll, id, events);
            }
            Err(_) => self.spare.push(events),
        }
        added
    }

    #[cfg(test)]
    pub(crate) fn layout_panes(&self) -> LayoutPanes {
        layout_panes(&self.document, &self.panes, |_| true, None)
    }

    pub(crate) fn layout_for(&self, origin: &Origin, who: &Caller) -> LayoutPanes {
        let visible = match (origin, who.pane()) {
            (Origin::Runtime(runtime), Some(caller)) => Some(self.visible_to(runtime, caller)),
            _ => None,
        };
        layout_panes(
            &self.document,
            &self.panes,
            |pane| visible.as_ref().is_none_or(|seen| seen.contains(&pane)),
            who.person().map(|person| &person.login),
        )
    }

    pub(crate) fn pane_listing(&self, id: PaneId, viewer: Option<&PersonName>) -> Option<Listing> {
        let pane = self.panes.find(id)?;
        Some(pane_listing(pane, viewer))
    }

    fn announce_layout(&mut self, keep: impl Fn(PaneId) -> bool) {
        let labelled = self
            .panes
            .iter()
            .any(|pane| keep(pane.id()) && pane.model().status().is_some_and(model::labelled));
        send_each(&mut self.conns, labelled, |viewer| {
            let announced = layout_panes(&self.document, &self.panes, &keep, viewer);
            Some(protocol::json(&ClientEvent::Layout(announced)).into())
        });
    }

    fn vars_used(&self) -> usize {
        let in_layout: usize = self
            .document
            .layout()
            .open_sessions()
            .map(|session| {
                session.vars.bytes()
                    + session
                        .windows
                        .iter()
                        .map(|window| window.vars.bytes())
                        .sum::<usize>()
            })
            .sum();
        in_layout
            + self
                .panes
                .iter()
                .map(|pane| pane.vars().bytes())
                .sum::<usize>()
    }

    pub(crate) fn put_layout(
        &mut self,
        poll: &mut Poll,
        request: PutLayout,
        caller: Option<PaneId>,
    ) -> Result<Snapshot, PutFailure> {
        let read = Read::new(&self.config.file);
        self.put_layout_in(poll, request, caller, &Origin::Host, &read)
    }

    fn put_layout_in(
        &mut self,
        poll: &mut Poll,
        request: PutLayout,
        caller: Option<PaneId>,
        origin: &Origin,
        read: &Read,
    ) -> Result<Snapshot, PutFailure> {
        let before = self.document.clone();
        let new_window = client::new_window_sizer(
            self.conns
                .iter()
                .filter_map(client_of)
                .filter_map(|client| client.active.as_ref()),
        );
        let shell = || layout::shell_name(&self.config.settings(&read.server()).shell);
        let created = self
            .document
            .put_with_shell(request, new_window, &shell, &|pane| self.panes.parent(pane))
            .map_err(|error| match error {
                PutError::Stale => PutFailure::Stale(self.document.snapshot()),
                PutError::Invalid(message) => PutFailure::Invalid(message),
            })?;
        self.spawn_layout(
            poll,
            before,
            NewPanes::Requested(created),
            caller,
            origin,
            read,
        )
    }

    fn spawn_layout(
        &mut self,
        poll: &mut Poll,
        before: Document,
        panes: NewPanes,
        caller: Option<PaneId>,
        origin: &Origin,
        read: &Read,
    ) -> Result<Snapshot, PutFailure> {
        let restoring = matches!(panes, NewPanes::Restored(_));
        let mut locations = BTreeMap::new();
        let created = match panes {
            NewPanes::Requested(created) => created,
            NewPanes::Restored(panes) => panes
                .into_iter()
                .map(|pane| {
                    let (command, fixed_title, close_confirm, resume) = match pane.body {
                        crate::saved::RestoredBody::Terminal { resume } => {
                            (None, None, Default::default(), resume)
                        }
                        crate::saved::RestoredBody::Page {
                            command,
                            page,
                            fixed_title,
                            close_confirm,
                        } => {
                            locations.insert(pane.id, page);
                            (Some(command), fixed_title, close_confirm, None)
                        }
                    };
                    let cwd = match resume.as_ref().and_then(|resume| resume.cwd.as_ref()) {
                        Some(cwd) => Path::new(cwd.as_str())
                            .is_dir()
                            .then(|| ko_config::values::AbsPath::from(cwd.clone()))
                            .or(pane.cwd),
                        None => pane.cwd,
                    };
                    let request = CreatePane {
                        cwd: cwd.map(protocol::Cwd::Path),
                        runtime: pane.runtime,
                        command,
                        env: resume
                            .map(|resume| protocol::Variable {
                                name: "KO_RESUME".to_owned(),
                                value: resume.path.to_string_lossy().into_owned(),
                            })
                            .into_iter()
                            .collect(),
                        vars: Default::default(),
                        parent: None,
                        close: Default::default(),
                        fixed_title,
                        close_confirm,
                    };
                    (pane.id, request, ko_wire::vars::Vars::default())
                })
                .collect(),
        };
        if let Err(error) = self.validate_runtime_layout(before.layout(), read) {
            self.document.rollback(before);
            return Err(PutFailure::Rejected(error));
        }
        let admitted = created
            .iter()
            .filter_map(|(_, request, _)| request.parent)
            .try_for_each(|parent| self.admit_parent(caller, parent))
            .and_then(|()| {
                created.iter().try_for_each(|(_, request, _)| {
                    self.admit_cwd(caller, &Origin::Host, request.cwd.as_ref())
                })
            });
        let chosen = admitted
            .and_then(|()| self.choose_runtimes(created.iter().map(|c| (c.0, &c.1)), origin, read));
        let runtime_ops::ChosenRuntimes {
            settings: chosen,
            destinations,
        } = match chosen {
            Ok(chosen) => chosen,
            Err(error) => {
                self.document.rollback(before);
                return Err(PutFailure::Rejected(error));
            }
        };
        let dirs: Vec<Dir> = created
            .iter()
            .zip(&destinations)
            .map(|((_, request, _), destination)| {
                if restoring {
                    match request.cwd.as_ref() {
                        Some(protocol::Cwd::Path(path)) if destination.inside().is_some() => {
                            Dir::Runtime(path.as_str().into())
                        }
                        Some(protocol::Cwd::Path(path)) if Path::new(path.as_str()).is_dir() => {
                            Dir::Host(path.as_str().into())
                        }
                        _ => Dir::Default,
                    }
                } else {
                    self.start_dir(destination.inside(), request, caller, read)
                }
            })
            .collect();
        let added: usize = created.iter().map(|(_, _, vars)| vars.bytes()).sum();
        if self.vars_used().saturating_add(added) > SERVER_MAX_TOTAL {
            self.document.rollback(before);
            return Err(PutFailure::Invalid(
                VarRefusal::ServerTotalTooLarge.to_string(),
            ));
        }
        let sizes: BTreeMap<PaneId, Size> =
            self.document.layout().pane_sizes().into_iter().collect();
        let settings = OnceCell::new();
        let mut started = Vec::new();
        self.withheld.extend(created.iter().map(|(id, _, _)| *id));
        for (((id, request, vars), dir), destination) in
            created.into_iter().zip(dirs).zip(destinations)
        {
            let size = sizes.get(&id).copied().unwrap_or(Size::DEFAULT);
            let settings = settings.get_or_init(|| self.config.settings(&read.server()));
            let added = self
                .birth(
                    id,
                    &settings.shell,
                    &request,
                    vars,
                    (&chosen, &dir, &destination),
                )
                .and_then(|birth| self.add_pane(poll, settings, id, size, birth));
            match added {
                Ok(()) => started.push(id),
                Err(error) => {
                    for id in started {
                        self.remove_pane(poll, id);
                    }
                    self.withheld.clear();
                    self.held.clear();
                    self.document.rollback(before);
                    return Err(match error {
                        AddError::Invalid(message) => PutFailure::Invalid(message.to_owned()),
                        AddError::Io(error) => PutFailure::Io(error.to_string()),
                    });
                }
            }
        }
        for (id, path) in locations {
            if let Some(pane) = self.panes.find_mut(id) {
                pane.webview_mut().set_location(path);
            }
        }
        if !restoring {
            if self.document.unpublished() {
                self.changed(poll, before.layout(), &[], crate::saved::Cause::Change);
            }
            self.release(poll);
        }
        for (name, settings) in chosen {
            self.runtimes.begin(poll, &name, settings);
            self.touch_runtime(poll, &name);
        }
        self.runtimes_changed(poll);
        Ok(self.document.snapshot())
    }

    fn open_session(
        &mut self,
        poll: &mut Poll,
        id: SessionId,
        read: &Read,
    ) -> Result<(), OpenFailure> {
        if self
            .document
            .layout()
            .session(id)
            .is_none_or(|session| session.open().is_some())
        {
            return Ok(());
        }
        if self
            .saved
            .quarantine_unfinished(poll, id, &mut self.saved_failures)
        {
            if let Some(removal) = self.document.remove(layout::Remove::Session(id), &|_| None) {
                self.changed(poll, &removal.before, &[], crate::saved::Cause::Change);
            }
            return Err(
                protocol::Error::new(protocol::ErrorKind::Gone, "unfinished restore").into(),
            );
        }
        let saved = self
            .saved
            .load(id)
            .map_err(|message| protocol::Error::new(protocol::ErrorKind::Io, message))?;
        let mut projection = Document::restore(
            vec![protocol::ClosedSession {
                id,
                name: saved.session.name.clone(),
                windows: vec![],
            }],
            (0, 0, 0),
        )
        .map_err(|message| protocol::Error::new(protocol::ErrorKind::Io, message))?;
        projection
            .open(saved.session)
            .map_err(OpenFailure::Layout)?;
        let mut panes = vec![];
        for pane in saved.panes {
            if let Some(name) = &pane.runtime
                && self.runtime_key(None, Some(id), name).is_err()
            {
                projection.remove(layout::Remove::Pane(pane.id), &|_| None);
                self.saved_failures.push(self.saved.failure(
                    id,
                    crate::saved::Operation::Open,
                    format!("removed {}: runtime {name} is missing", pane.id),
                ));
            } else {
                panes.push(pane);
            }
        }
        let Some(session) = projection.layout().open_sessions().next().cloned() else {
            self.delete(
                poll,
                layout::Remove::Session(id),
                crate::saved::Cause::Change,
            );
            return Err(protocol::Error::new(
                protocol::ErrorKind::Gone,
                "The saved session has no panes that can start",
            )
            .into());
        };
        let kept = projection.layout().panes();
        panes.retain(|pane| kept.contains(&pane.id));
        self.saved
            .begin_open(id)
            .map_err(|error| protocol::Error::new(protocol::ErrorKind::Io, error.to_string()))?;
        let panes = match self.saved.prepare_resume(id, panes) {
            Ok(paths) => paths,
            Err(error) => {
                let _ = self.saved.rollback_open(id);
                return Err(
                    protocol::Error::new(protocol::ErrorKind::Io, error.to_string()).into(),
                );
            }
        };
        let before = self.document.clone();
        if let Err(error) = self.document.open(session) {
            let _ = self.saved.rollback_open(id);
            return Err(OpenFailure::Layout(error));
        }
        if let Err(error) = self.spawn_layout(
            poll,
            before.clone(),
            NewPanes::Restored(panes),
            None,
            &Origin::Host,
            read,
        ) {
            let _ = self.saved.rollback_open(id);
            return Err(OpenFailure::Reported(error.into()));
        }
        let written = self
            .saved
            .save(poll, id, &self.document, &self.panes, &self.config.hostname)
            .and_then(|()| self.saved.finish_open(id));
        self.changed(poll, before.layout(), &[], crate::saved::Cause::Change);
        self.release(poll);
        written.map_err(|error| {
            protocol::Error::new(protocol::ErrorKind::Io, error.to_string()).into()
        })
    }

    fn mark_saved(&mut self, poll: &mut Poll, pane: PaneId, cause: crate::saved::Cause) {
        if let Some((session, _)) = self.document.layout().locate(pane) {
            self.saved.mark(poll, session.id, cause);
        }
    }

    fn release(&mut self, poll: &mut Poll) {
        self.withheld.clear();
        for (pane, event) in std::mem::take(&mut self.held) {
            self.event(poll, pane, event);
        }
    }

    #[cfg(any(test, feature = "fuzz"))]
    pub(crate) fn new_session(
        &mut self,
        poll: &mut Poll,
        request: &CreatePane,
    ) -> Result<PaneId, PutFailure> {
        use ko_wire::protocol::{DraftLayout, DraftSession};
        let name = Name::try_from("s".to_owned())
            .map_err(|message| PutFailure::Invalid(message.to_owned()))?;
        let mut layout = DraftLayout::from(self.document.layout());
        layout.sessions.push(DraftSession::single(name, request));
        let revision = self.document.revision();
        self.put_layout(poll, PutLayout { revision, layout }, None)?;
        self.document
            .layout()
            .open_sessions()
            .last()
            .and_then(|session| session.windows.first())
            .and_then(|window| window.panes().first().copied())
            .ok_or_else(|| PutFailure::Io("no pane".to_owned()))
    }

    #[cfg(test)]
    pub(crate) fn announce(&mut self, event: &ClientEvent) {
        self.broadcast(event);
    }

    pub(crate) fn delete(
        &mut self,
        poll: &mut Poll,
        target: layout::Remove,
        cause: crate::saved::Cause,
    ) -> bool {
        let closed = match target {
            layout::Remove::Session(id) => self
                .document
                .layout()
                .session(id)
                .is_some_and(|session| session.open().is_none())
                .then_some(id),
            _ => None,
        };
        let Some(Removal { panes, before }) = self
            .document
            .remove(target, &|pane| self.panes.parent(pane))
        else {
            return false;
        };
        if let Some(id) = closed
            && let Err(error) = self.saved.delete(poll, id)
        {
            self.saved_failures.push(self.saved.failure(
                id,
                crate::saved::Operation::Delete,
                error.to_string(),
            ));
        }
        let parents: Vec<_> = panes
            .iter()
            .filter_map(|id| Some((*id, self.panes.parent(*id)?)))
            .collect();
        for pane in panes {
            self.close_views(pane);
            self.stop_pane(poll, pane);
        }
        self.sweep_soon(poll);
        self.settle_stops(poll);
        self.changed(poll, &before, &parents, cause);
        true
    }

    pub(crate) fn clear_history(&mut self, poll: &mut Poll, id: PaneId) {
        self.run(poll, id, |pane, io| {
            if let Some(proc) = pane.terminal_mut() {
                proc.clear_history(io);
            }
        });
    }

    fn changed(
        &mut self,
        poll: &mut Poll,
        before: &Layout,
        parents: &[(PaneId, PaneId)],
        cause: crate::saved::Cause,
    ) {
        let changes = self.document.publish(self.saved.active().then_some(before));
        self.save_changes(poll, changes, cause);
        let State {
            document,
            sizers,
            conns,
            ..
        } = self;
        let layout = document.layout();
        sizers.retain(|window, _| layout.window(*window).is_some());
        let mut moved = Vec::new();
        for (index, conn) in conns.iter_mut().enumerate() {
            if let Some((Role::Client(client), _)) = conn.role_mut()
                && client.active.is_some()
            {
                client.forget(layout);
                let after = client.reconcile(before, layout, parents);
                if after != client.current() {
                    client.set_current(after);
                    moved.push((index, after));
                }
            }
        }
        if !moved.is_empty() {
            self.people_soon(poll);
        }
        for (index, _) in &moved {
            self.note_focus(poll, *index);
            self.claim(poll, *index);
        }
        let added: BTreeSet<PaneId> = self
            .document
            .layout()
            .panes()
            .difference(&before.panes())
            .copied()
            .collect();
        self.announce_layout(|pane| added.contains(&pane));
        let sizes = self.document.layout().pane_sizes().into_iter().collect();
        self.resize_panes(poll, &sizes);
        for (index, current) in moved {
            self.selected(index, current, None, None);
        }
        self.refocus(poll);
        self.remove_session_runtimes(poll, before);
    }

    fn selected(
        &mut self,
        index: usize,
        current: Option<Current>,
        request: Option<protocol::NavigationId>,
        error: Option<protocol::Error>,
    ) {
        if let Some((Role::Client(client), wire)) =
            self.conns.get_mut(index).and_then(Conn::role_mut)
        {
            let selection = current.map(Selection::from).unwrap_or_default();
            let id = client.id;
            wire.ws.send(
                wire.out,
                protocol::json(&ClientEvent::Selected {
                    request,
                    selection,
                    error,
                }),
            );
            self.record(diagnostics::Event::Selected {
                client: id,
                selection,
            });
        }
    }

    fn each_pane(&mut self, poll: &mut Poll, mut visit: impl FnMut(&mut Pane, &mut Io<'_>)) {
        let mut ticked = std::mem::take(&mut self.ticked);
        {
            let State {
                panes,
                conns,
                owners,
                deflate,
                spare,
                ..
            } = self;
            let mut events = spare.pop().unwrap_or_default();
            for pane in panes.iter_mut() {
                let id = pane.id();
                let mut sink = |handle: Handle<'_>| deliver(conns, owners, deflate, id, handle);
                visit(
                    pane,
                    &mut Io {
                        poll: &mut *poll,
                        events: &mut events,
                        sink: &mut sink,
                    },
                );
                ticked.extend(events.drain(..).map(|event| (id, event)));
            }
            spare.push(events);
        }
        for (id, event) in ticked.drain(..) {
            self.event(poll, id, event);
        }
        self.ticked = ticked;
    }

    fn resize_panes(&mut self, poll: &mut Poll, sizes: &BTreeMap<PaneId, Size>) {
        self.each_pane(poll, |pane, io| {
            if let Some(size) = sizes.get(&pane.id()) {
                pane.resize(*size, io);
            }
        });
    }

    fn size_window(&mut self, poll: &mut Poll, window: WindowId, size: Size) -> bool {
        let cell_px = size.cell_px.map(CellPixels);
        let resized =
            self.document
                .resize_window(window, size.cols.into(), size.rows.into(), cell_px);
        if resized == Resized::Changed {
            let sizes: BTreeMap<PaneId, Size> = self
                .document
                .layout()
                .window(window)
                .into_iter()
                .flat_map(|(_, window)| window.pane_sizes())
                .collect();
            self.resize_panes(poll, &sizes);
        }
        resized == Resized::Changed
    }

    pub(crate) fn focused_panes(&self) -> BTreeSet<PaneId> {
        self.conns
            .iter()
            .filter_map(client_of)
            .filter_map(|client| client.active.as_ref().filter(|active| active.focused))
            .filter_map(|active| active.current.map(|current| current.pane))
            .collect()
    }

    fn refocus(&mut self, poll: &mut Poll) {
        let shown = self.focused_panes();
        if self.sweep.shown_changed(&shown) {
            self.sweep_soon(poll);
        }
        self.each_pane(poll, |pane, io| pane.focus(shown.contains(&pane.id()), io));
    }

    fn note_focus(&mut self, poll: &mut Poll, index: usize) -> bool {
        let Some(active) = self
            .conns
            .get(index)
            .and_then(client_of)
            .and_then(|c| c.active.as_ref())
            .filter(|active| active.focused)
        else {
            return false;
        };
        let Some(current) = active.current else {
            return false;
        };
        let changed = self.document.focus(current.window, current.pane);
        if changed {
            self.saved
                .mark(poll, current.session, crate::saved::Cause::Change);
        }
        changed
    }

    fn arrive(&mut self, poll: &mut Poll, index: usize) {
        let focused = self.note_focus(poll, index);
        self.claim(poll, index);
        if self.document.unpublished() {
            self.publish(poll);
        } else if focused
            && let Some(current) = self
                .conns
                .get(index)
                .and_then(client_of)
                .and_then(|client| client.active.as_ref())
                .and_then(|active| active.current)
        {
            self.broadcast(&ClientEvent::Focus {
                window: current.window,
                pane: current.pane,
            });
        }
    }

    fn save_changes(
        &mut self,
        poll: &mut Poll,
        changes: layout::Changes,
        cause: crate::saved::Cause,
    ) {
        for id in changes.sessions {
            self.saved.mark(poll, id, cause);
        }
        if changes.order {
            self.saved.mark_order(poll, cause);
        }
    }

    fn publish(&mut self, poll: &mut Poll) {
        let changes = self.document.publish(None);
        self.save_changes(poll, changes, crate::saved::Cause::Change);
        self.announce_layout(|_| false);
    }

    fn enter(
        &mut self,
        poll: &mut Poll,
        index: usize,
        current: Option<Current>,
        request: Option<protocol::NavigationId>,
        error: Option<protocol::Error>,
    ) {
        if let Some((Role::Client(client), _)) = self.conns.get_mut(index).and_then(Conn::role_mut)
        {
            client.set_current(current);
        }
        self.selected(index, current, request, error);
        self.arrive(poll, index);
        self.refocus(poll);
        self.people_soon(poll);
    }

    pub(crate) fn remove_pane(&mut self, poll: &mut Poll, id: PaneId) {
        self.stop_pane(poll, id);
        self.sweep_soon(poll);
        self.settle_stops(poll);
    }

    fn stop_pane(&mut self, poll: &mut Poll, id: PaneId) {
        self.end_visit(poll, id, Some("pane removed".to_owned()));
        self.webview_pane_ended(poll, id);
        let runtime = self.panes.find(id).and_then(|pane| pane.runtime().cloned());
        self.pane_ended(poll, id);
        self.clipboard.drop_where(poll, |read| read.pane == id);
        self.inspect_pane_removed(poll, id);
        if let Some(timer) = self
            .panes
            .find_mut(id)
            .and_then(|pane| pane.model_mut().take_promotion())
        {
            poll.free(timer);
        }
        let mut events = self.spare.pop().unwrap_or_default();
        self.panes.remove(
            id,
            (self.config.stop_escalation, self.config.page_escalation),
            &mut Io {
                poll,
                events: &mut events,
                sink: &mut discard,
            },
        );
        self.dispatch(poll, id, events);
        self.leaks.release_pane(id);
        if let Some(runtime) = &runtime {
            self.runtimes.remove_token(runtime, id);
            self.touch_runtime(poll, runtime);
        }
        self.runtimes_changed(poll);
    }

    pub(crate) fn reap(&mut self, poll: &mut Poll) -> std::io::Result<()> {
        for name in self.runtimes.reap(poll) {
            let _ = self.down_runtime(poll, &name, true);
        }
        self.runtimes_changed(poll);
        self.exec_reap(poll);
        self.leaving.reap();
        let mut exited = Vec::new();
        for pane in self.panes.iter_mut() {
            if let crate::pane::Body::Page { process, .. } = pane.body_mut()
                && let Some(exit) = process.peek_exit()?
            {
                exited.push((pane.id(), exit));
            }
        }
        for (id, exit) in exited {
            self.mark_saved(poll, id, crate::saved::Cause::Exit);
            let Some(pane) = self.panes.find_mut(id) else {
                continue;
            };
            let crate::pane::Body::Page { process, .. } = pane.body_mut() else {
                continue;
            };
            let (output, cut) = process.finish_output(poll);
            let failure = match exit {
                ko_sys::pid::Exit::Exited(0) => None,
                ko_sys::pid::Exit::Exited(code) => Some(protocol::ProgramExit::Exited { code }),
                ko_sys::pid::Exit::Signaled(signal) => {
                    Some(protocol::ProgramExit::Signaled { signal })
                }
            };
            if let Some(exit) = failure {
                self.broadcast(&ClientEvent::Failed {
                    pane: id,
                    exit,
                    output,
                    cut,
                });
            }
            self.delete(
                poll,
                crate::layout::Remove::Pane(id),
                crate::saved::Cause::Exit,
            );
        }
        let terminals: Vec<_> = self
            .panes
            .iter()
            .filter(|pane| pane.terminal().is_some())
            .map(Pane::id)
            .collect();
        for id in terminals {
            self.run(poll, id, |pane, io| {
                pane.terminal_mut().map(|proc| proc.reap(io))
            })
            .flatten()
            .transpose()?;
        }
        self.panes.reap(&mut Io {
            poll,
            events: &mut Vec::new(),
            sink: &mut discard,
        })
    }

    pub(crate) fn shutdown(&mut self, poll: &mut Poll) {
        let panes: Vec<_> = self.panes.iter().map(Pane::id).collect();
        for id in panes {
            self.end_visit(poll, id, Some("server ended".to_owned()));
        }
        for conn in &mut self.conns {
            if let Some((Role::Client(_), wire)) = conn.role_mut() {
                wire.ws.shutdown(wire.out);
                wire.out.close();
            } else {
                conn.out.shut();
            }
        }
        self.panes.shutdown(
            (self.config.stop_escalation, self.config.page_escalation),
            &mut Io {
                poll,
                events: &mut Vec::new(),
                sink: &mut discard,
            },
        );
        self.leaks.release_all();
        self.exec_shutdown();
        self.runtimes.shutdown(poll);
        self.runtimes_changed(poll);
        poll.stop(self.ticker);
        self.model.stop(poll);
        self.sweep.stop(poll);
        self.people.stop(poll);
    }

    fn mark(&mut self, poll: &mut Poll, id: PaneId) {
        if let Some(pane) = self.panes.find_mut(id) {
            self.model.mark(poll, pane);
        }
    }

    fn model_tick(&mut self, poll: &mut Poll) {
        for pane in self.panes.iter_mut() {
            if !pane.model().dirty() {
                continue;
            }
            let Some((previous, status)) = model::observe(pane, poll) else {
                continue;
            };
            let now = ko_sys::clock::Mono::now().nanos();
            let labelled =
                model::labelled(&status) || previous.as_ref().is_some_and(model::labelled);
            let pane = pane.id();
            send_each(&mut self.conns, labelled, |viewer| {
                let status = model::change_for(previous.as_ref(), &status, viewer)?;
                Some(
                    protocol::json(&ClientEvent::Status(StatusChange { pane, status, now })).into(),
                )
            });
        }
        if self.sweep.take_due() {
            self.sweep(poll);
        }
    }

    pub(crate) fn set_var(
        &mut self,
        poll: &mut Poll,
        id: PaneId,
        name: VarName,
        value: serde_json::Value,
    ) -> Result<(), VarRefusal> {
        let watched = self.watched();
        let spare = SERVER_MAX_TOTAL.saturating_sub(self.vars_used());
        let Some(pane) = self.panes.find_mut(id) else {
            return Ok(());
        };
        if pane.vars_mut().set_within(&name, value, spare)? {
            self.model.mark(poll, pane);
            let event = watched
                .then(|| pane.vars().get(&name).cloned())
                .flatten()
                .map(|value| ClientEvent::Var {
                    pane: id,
                    name,
                    value,
                });
            if let Some(event) = event {
                self.broadcast(&event);
            }
        }
        Ok(())
    }

    pub(crate) fn delete_var(&mut self, poll: &mut Poll, id: PaneId, name: VarName) {
        let Some(pane) = self.panes.find_mut(id) else {
            return;
        };
        if pane.vars_mut().remove(&name) {
            self.model.mark(poll, pane);
            self.broadcast(&ClientEvent::VarDeleted { pane: id, name });
        }
    }

    pub(crate) fn delete_vars(&mut self, poll: &mut Poll, id: PaneId, request: DeleteVars) -> bool {
        let DeleteVars { names, condition } = request;
        if let Some(VarCondition { name, value }) = condition
            && self.panes.find(id).and_then(|pane| pane.vars().get(&name)) != Some(&value)
        {
            return false;
        }
        for name in names {
            self.delete_var(poll, id, name);
        }
        true
    }

    fn event(&mut self, poll: &mut Poll, id: PaneId, event: Event) {
        if self.withheld.contains(&id) {
            self.held.push((id, event));
            return;
        }
        match event {
            Event::Title => {
                self.mark(poll, id);
                if self.watched()
                    && let Some(pane) = self.panes.find(id)
                {
                    let title = lossy(pane.title());
                    self.broadcast(&ClientEvent::Title(Title { pane: id, title }));
                }
            }
            Event::Pwd => {
                self.mark_saved(poll, id, crate::saved::Cause::Change);
                if self.watched()
                    && let Some(pane) = self.panes.find(id)
                {
                    let pwd = lossy(pane.cwd());
                    self.broadcast(&ClientEvent::Pwd(Pwd { pane: id, pwd }));
                }
            }
            Event::Ready => {
                if let Some(pid) = self.panes.find(id).and_then(|pane| pane.child_pid()) {
                    self.broadcast(&ClientEvent::Pid {
                        pane: id,
                        pid: pid.get(),
                    });
                }
            }
            Event::Dead(death) => {
                if let Some(pane) = self.panes.find_mut(id) {
                    crate::resume::reap(pane);
                }
                self.mark_saved(poll, id, crate::saved::Cause::Exit);
                self.end_visit(poll, id, Some("pane ended".to_owned()));
                self.webview_pane_ended(poll, id);
                self.pump_views(poll, id);
                self.pane_ended(poll, id);
                if let Some(pane) = self.panes.find_mut(id) {
                    pane.telemetry_mut().records.clear();
                    self.model.mark(poll, pane);
                }
                self.broadcast(&ClientEvent::Dead(PaneDead {
                    pane: id,
                    dead: (&death).into(),
                }));
                if let pane_proc::Cause::Failed(_) = death.cause {
                    self.delete(
                        poll,
                        crate::layout::Remove::Pane(id),
                        crate::saved::Cause::Exit,
                    );
                }
                self.runtimes_changed(poll);
                self.sweep_soon(poll);
                self.settle_stops(poll);
            }
            Event::Resume { pid, report } => {
                if self
                    .panes
                    .find_mut(id)
                    .is_some_and(|pane| crate::resume::report(pane, pid, report))
                {
                    self.mark_saved(poll, id, crate::saved::Cause::Change);
                }
            }
            Event::Webview(page) => self.webview_page(id, page),
            Event::Prompt(prompt) => {
                if prompt.step == ko_pane_wire::frame::PromptStep::Start {
                    if self.panes.find_mut(id).is_some_and(crate::resume::reap) {
                        self.mark_saved(poll, id, crate::saved::Cause::Exit);
                    }
                    self.webview_page(id, None);
                }
                if let Some(pane) = self.panes.find_mut(id) {
                    pane.telemetry_mut().prompt(prompt);
                    self.model.mark(poll, pane);
                }
            }
            Event::Record(report) => {
                if self
                    .set_status(poll, id, report, crate::telemetry::Writer::Terminal)
                    .is_err()
                {
                    self.record(diagnostics::Event::StatusRefused { pane: id });
                }
            }
            Event::Foreground(foreground) => {
                if self.panes.find_mut(id).is_some_and(crate::resume::reap) {
                    self.mark_saved(poll, id, crate::saved::Cause::Exit);
                }
                if let Some(pane) = self.panes.find_mut(id)
                    && pane.telemetry_mut().foreground(foreground.clone())
                {
                    self.model.mark(poll, pane);
                    self.broadcast(&ClientEvent::Foreground {
                        pane: id,
                        foreground,
                    });
                }
            }
            Event::Alternate(on) => {
                if let Some(pane) = self.panes.find_mut(id)
                    && pane.telemetry_mut().set_alternate(on)
                {
                    self.model.mark(poll, pane);
                }
            }
            Event::Bell => self.broadcast(&ClientEvent::Bell { pane: id }),
            Event::Notify { title, body } => {
                self.broadcast(&ClientEvent::Notify {
                    pane: id,
                    title,
                    body,
                });
            }
            Event::Progress(progress) => {
                if let Some(pane) = self.panes.find_mut(id)
                    && pane.telemetry_mut().set_progress(progress)
                {
                    self.broadcast(&ClientEvent::Progress { pane: id, progress });
                }
            }
            Event::Image { req, object } => self.image_reply(poll, id, req, object),
            Event::ImageGone(name) => self.leaks.gone(&name),
            Event::ClipboardWrite { location, contents } => {
                self.clipboard_write(id, location, contents);
            }
            Event::ClipboardRead {
                req,
                location,
                mimes,
                list,
            } => self.clipboard_read(poll, id, req, location, mimes, list),
            Event::Matches { req, matches } => self.search_matches(id, req, matches),
            Event::SearchDone { req } => self.search_done(id, req),
            Event::Output => {
                let leading = !poll.is_active(self.ticker);
                if leading {
                    let _ = poll.start(self.ticker, self.tick, Some(self.tick));
                }
                let busy = self
                    .panes
                    .find(id)
                    .and_then(Pane::terminal)
                    .is_some_and(PaneProc::busy);
                if leading || !busy {
                    self.run(poll, id, |pane, io| {
                        pane.terminal_mut().is_some_and(|proc| proc.scan(io))
                    });
                    self.pump_views(poll, id);
                }
            }
            Event::Snapshot { done, dead } => {
                if let Some(Owner::Snapshot(token)) = self.owners.remove(&(id, done.req()))
                    && let Some(index) = self.index(token)
                {
                    if let Some((Role::View(view), mut wire)) = self.conns[index].role_mut() {
                        view.on_done(&mut wire, &done, dead);
                    }
                    self.pump_view(poll, index);
                }
            }
            Event::Screen { req, chunk, last } => {
                let key = (id, req);
                let Some(Owner::Screen { conn, started }) = self.owners.get(&key).cloned() else {
                    return;
                };
                if last {
                    self.owners.remove(&key);
                } else {
                    self.owners.insert(
                        key,
                        Owner::Screen {
                            conn,
                            started: true,
                        },
                    );
                }
                router::screen(routes::Screen, self, poll, conn, started, &chunk, last);
            }
            Event::Pasted {
                req,
                pasted,
                unsafe_paste,
            } => {
                let result = |id| PasteResult {
                    id,
                    pasted,
                    unsafe_paste,
                };
                match self.owners.remove(&(id, req)) {
                    Some(Owner::HttpPaste(conn, paste)) => {
                        router::pasted(self, poll, conn, result(paste));
                    }
                    Some(Owner::ViewPaste(conn, paste)) => {
                        if let Some((Role::View(_), wire)) =
                            find(&mut self.conns, conn).and_then(Conn::role_mut)
                        {
                            let event = ViewEvent::Pasted(result(paste));
                            wire.ws.send(wire.out, protocol::json(&event));
                        }
                    }
                    Some(Owner::Prompt(conn)) => self.prompt_pasted(poll, id, conn, pasted),
                    Some(
                        Owner::Screen { .. }
                        | Owner::Snapshot(_)
                        | Owner::Image { .. }
                        | Owner::Search(_),
                    )
                    | None => {}
                }
            }
            Event::Failed { req, message } => match self.owners.remove(&(id, req)) {
                Some(Owner::Screen { conn, started }) => {
                    router::failed(self, poll, conn, started, &message);
                }
                Some(Owner::HttpPaste(conn, _)) => {
                    router::failed(self, poll, conn, false, &message)
                }
                Some(Owner::ViewPaste(conn, _)) => {
                    if let Some((Role::View(view), mut wire)) =
                        find(&mut self.conns, conn).and_then(Conn::role_mut)
                    {
                        view.reject(&mut wire);
                    }
                }
                Some(Owner::Prompt(conn)) => router::failed(self, poll, conn, false, &message),
                Some(Owner::Image { conn, minted, .. }) => {
                    self.leaks.gone(&minted);
                    if let Some(conn) = conn {
                        router::failed(self, poll, conn, false, &message);
                    }
                }
                Some(Owner::Search(conn)) => self.search_failed(conn),
                Some(Owner::Snapshot(_)) | None => {}
            },
        }
    }

    fn leaving_due(&mut self, poll: &mut Poll, timer: Timer) -> bool {
        let ours = self.leaving.is_timer(timer);
        if ours {
            self.leaving.escalate(poll);
        }
        ours
    }

    fn watched(&self) -> bool {
        self.conns
            .iter()
            .any(|conn| client_of(conn).is_some_and(|client| client.active.is_some()))
    }

    fn broadcast(&mut self, event: &ClientEvent) {
        send_each(&mut self.conns, false, |_| {
            Some(protocol::json(event).into())
        });
    }

    pub(crate) fn registered(&self, id: ClientId) -> bool {
        self.conns
            .iter()
            .filter_map(client_of)
            .any(|client| client.id == id && client.active.is_some())
    }

    pub(crate) fn client_id(&mut self) -> ClientId {
        let id = ClientId::new(self.next_client);
        self.next_client = self.next_client.saturating_add(1);
        id
    }

    pub(crate) fn close_views(&mut self, pane: PaneId) {
        for conn in &mut self.conns {
            match conn.role_mut() {
                Some((Role::View(view), wire)) if view.pane == pane => {
                    wire.ws.reject(wire.out, crate::ws::Rejection::Gone);
                    view.close(wire.out);
                }
                _ => {}
            }
        }
    }

    fn pump_views(&mut self, poll: &mut Poll, pane: PaneId) {
        for index in 0..self.conns.len() {
            if self
                .conns
                .get(index)
                .and_then(view_of)
                .map(|view| view.pane)
                == Some(pane)
            {
                self.pump_view(poll, index);
            }
        }
    }

    fn drive(
        &mut self,
        poll: &mut Poll,
        index: usize,
        step: impl FnOnce(&mut View, &mut Wire<'_>, &mut Delivery) -> Result<Option<History>, Invalid>,
    ) {
        let State { panes, conns, .. } = self;
        let Some((Role::View(view), mut wire)) = conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        let Some(delivery) = panes
            .find_mut(view.pane)
            .and_then(Pane::terminal_mut)
            .and_then(PaneProc::delivery_mut)
        else {
            return view.reject(&mut wire);
        };
        match step(view, &mut wire, delivery) {
            Ok(None) => {}
            Ok(Some(history)) => self.snapshot(poll, index, history),
            Err(_) => view.reject(&mut wire),
        }
    }

    fn pump_view(&mut self, poll: &mut Poll, index: usize) {
        self.drive(poll, index, |view, wire, delivery| {
            view.pump(wire, delivery)
        });
    }

    pub(crate) fn open_view(&mut self, poll: &mut Poll, index: usize, offset: Option<u64>) {
        if let Some(view) = self.conns.get(index).and_then(view_of) {
            self.record(diagnostics::Event::ViewOpened {
                pane: view.pane,
                client: view.client,
            });
        }
        self.drive(poll, index, |view, wire, delivery| {
            view.open(wire, delivery, offset)
        });
    }

    fn snapshot(&mut self, poll: &mut Poll, index: usize, history: History) {
        let Some(conn) = self.conns.get(index) else {
            return;
        };
        let token = conn.token;
        let Some(pane) = view_of(conn).map(|view| view.pane) else {
            return;
        };
        let requested = self.call(poll, pane, |pane, io| {
            pane.terminal_mut()
                .and_then(|proc| proc.snapshot(history, io))
        });
        let (ticket, events) = requested.unwrap_or((None, Vec::new()));
        if let Some((_, req)) = ticket {
            self.owners.insert((pane, req), Owner::Snapshot(token));
        }
        if let Some((Role::View(view), mut wire)) = self.conns[index].role_mut() {
            match ticket {
                Some((serial, _)) => view.started(serial, history),
                None => view.reject(&mut wire),
            }
        }
        self.dispatch(poll, pane, events);
    }

    pub(crate) fn input(
        &mut self,
        poll: &mut Poll,
        pane: PaneId,
        input: &Input,
        owner: impl FnOnce(Option<u64>) -> Owner,
    ) -> (Result<Option<Req>, Refusal>, Vec<Event>) {
        let paste = match input {
            Input::Paste(paste) => paste.id,
            _ => None,
        };
        let sent = self.call(poll, pane, |pane, io| {
            pane.terminal_mut()
                .map_or(Err(Refusal::Ended), |proc| proc.input(input.into(), io))
        });
        let (sent, events) = sent.unwrap_or((Err(Refusal::Ended), Vec::new()));
        if let Ok(Some(req)) = sent {
            self.owners.insert((pane, req), owner(paste));
        }
        (sent, events)
    }

    pub(crate) fn screen(
        &mut self,
        poll: &mut Poll,
        index: usize,
        pane: PaneId,
        format: ScreenFormat,
        rows: ScreenRows,
    ) {
        let Some(conn) = self.token(index) else {
            return;
        };
        let Some((req, events)) = self.call(poll, pane, |pane, io| {
            pane.terminal_mut()
                .and_then(|proc| proc.screen(format, rows, io))
        }) else {
            return;
        };
        self.conns[index].phase = Phase::Handling(crate::conn::Handling::Wait);
        match req {
            Some(req) => {
                self.owners.insert(
                    (pane, req),
                    Owner::Screen {
                        conn,
                        started: false,
                    },
                );
            }
            None => router::failed(self, poll, conn, false, &Refusal::Ended.to_string()),
        }
        self.dispatch(poll, pane, events);
    }

    pub(crate) fn accept(&mut self, poll: &mut Poll, stream: Verified) {
        self.conns
            .push(Conn::new(stream, poll, self.config.view_queue.cap_bytes));
    }

    pub(crate) fn turn(
        &mut self,
        poll: &mut Poll,
        mode: Mode,
        events: &mut Events,
        mut own: impl FnMut(&mut State, &mut Poll, Wake) -> std::io::Result<bool>,
    ) -> std::io::Result<()> {
        for conn in &mut self.conns {
            conn.reads = Reads::new();
        }
        let turned = poll.turn(mode, events).and_then(|()| {
            for &ready in events.ready() {
                if !own(self, poll, Wake::Ready(ready))?
                    && !self.pane_ready(poll, ready)
                    && !self.runtime_ready(poll, ready)
                    && !self.exec_ready(poll, ready)
                {
                    self.conn_ready(poll, ready);
                }
            }
            for &due in events.due() {
                if !poll.current(due) || own(self, poll, Wake::Due(due.timer))? {
                } else if due.timer == self.ticker {
                    self.tick(poll);
                } else if let Some(result) = self.saved.save_due(
                    poll,
                    due.timer,
                    &self.document,
                    &self.panes,
                    &self.config.hostname,
                ) {
                    if let Err(failure) = result {
                        self.saved_failures.push(failure);
                    }
                } else if self.model.is_tick(due.timer) {
                    self.model_tick(poll);
                } else if self.sweep.is_timer(due.timer) {
                    self.sweep(poll);
                } else if self.people.is_timer(due.timer) {
                    self.send_people();
                } else if self.panes.is_escalation(due.timer) {
                    self.panes.reap(&mut Io {
                        poll,
                        events: &mut Vec::new(),
                        sink: &mut discard,
                    })?;
                    self.settle_stops(poll);
                } else if self.runtime_due(poll, due.timer)
                    || self.leaving_due(poll, due.timer)
                    || self.exec_due(poll, due.timer)
                    || self.forward_due(poll, due.timer)
                    || self.stop_due(poll, due.timer)
                    || self.message_due(poll, due.timer)
                    || self.image_due(poll, due.timer)
                    || self.clipboard_due(poll, due.timer)
                    || self.inspect_due(poll, due.timer)
                {
                } else if self.conns.iter().any(|conn| conn.timer == due.timer) {
                    self.ping(poll, due.timer);
                } else if let Some(id) = self.panes.by_promotion(due.timer) {
                    self.mark(poll, id);
                }
            }
            Ok(())
        });
        self.settle(poll);
        self.saved.mark_ids(poll, &self.document);
        turned
    }

    fn pane_ready(&mut self, poll: &mut Poll, ready: Ready) -> bool {
        let Some(id) = self.panes.by_token(ready.token).map(|pane| pane.id()) else {
            return false;
        };
        self.run(poll, id, |pane, io| match pane.body_mut() {
            crate::pane::Body::Terminal { proc, .. } => proc.ready(ready, io),
            crate::pane::Body::Page { process, .. } => {
                let _ = process.read(io.poll, 64 * 1024);
            }
        });
        true
    }

    fn conn_ready(&mut self, poll: &mut Poll, ready: Ready) {
        let Some(index) = self.conns.iter().position(|conn| {
            conn.token == ready.token || matches!(conn.role(), Some(Role::Forward(forward)) if forward.token() == Some(ready.token))
        }) else { return };
        if self.conns[index].token != ready.token {
            self.forward_ready(poll, ready, index);
            return;
        }
        if poll.interest_of(ready.token) == ko_sys::event::Interest::Hangup {
            self.conns[index].hung_up();
            return;
        }
        let ready = poll.wants(ready);
        if ready.write {
            let conn = &mut self.conns[index];
            conn.out.writable();
            if !conn.out.waiting() {
                if matches!(conn.phase, Phase::Streaming) {
                    conn.phase = Phase::Head;
                    self.serve(poll, index);
                }
                self.pump_view(poll, index);
            }
            self.pump_exec(poll, index);
            self.webview_ready(poll, index);
            self.inspect_ready(poll, index);
        }
        if ready.read {
            match self.conns[index].phase {
                Phase::Ws(_) => self.read_ws(poll, index),
                Phase::Handling(crate::conn::Handling::Exec(_)) => self.read_upload(poll, index),
                Phase::Handling(_) | Phase::Webview { .. } => {
                    self.conns[index].read(poll);
                }
                Phase::Closing(_) => self.conns[index].discard(poll),
                _ => self.read_http(poll, index),
            }
        }
    }

    fn read_http(&mut self, poll: &mut Poll, index: usize) {
        while let Some(conn) = self.conns.get_mut(index) {
            if !conn.reading_http() || !conn.read(poll) {
                break;
            }
            self.serve(poll, index);
        }
    }

    pub(crate) fn serve(&mut self, poll: &mut Poll, index: usize) {
        loop {
            if let Some(conn) = self.conns.get_mut(index) {
                conn.feed_upload(poll);
            }
            let Some(request) = self.conns.get_mut(index).and_then(Conn::next_request) else {
                break;
            };
            router::handle(self, poll, index, request);
        }
    }

    pub(super) fn pane(&self, id: PaneId) -> Result<&Pane, protocol::Error> {
        self.panes.find(id).ok_or_else(missing)
    }

    pub(super) fn live(&self, id: PaneId) -> Result<&Pane, protocol::Error> {
        let pane = self.pane(id)?;
        if pane.dead().is_some() {
            Err(dead(id))
        } else {
            Ok(pane)
        }
    }

    pub(crate) fn admit_stream(
        &self,
        caller: Option<PaneId>,
        id: PaneId,
        kind: Stream,
    ) -> Result<(), protocol::Error> {
        crate::authority::acts_as(caller, id, "open only its own stream")?;
        let pane = self.live(id)?;
        let (stream, message) = match kind {
            Stream::Messages => (
                pane.inbox().stream(),
                "the pane already has a message stream",
            ),
            Stream::Webview => (
                pane.webview().stream(),
                "the pane already has a webview stream",
            ),
        };
        if stream.is_some() {
            Err(protocol::Error::new(protocol::ErrorKind::Refused, message))
        } else {
            Ok(())
        }
    }

    pub(crate) fn read_ws(&mut self, poll: &mut Poll, index: usize) {
        let Some(conn) = self.conns.get_mut(index) else {
            return;
        };
        let mut reads = std::mem::replace(&mut conn.reads, Reads::new());
        while let Some(conn) = self.conns.get(index) {
            let token = conn.token;
            let Some(role) = conn.role() else { break };
            if !role.reads() || self.reads_paused(index) {
                break;
            }
            match role {
                Role::WebviewProxy { pane, req } => {
                    let (pane, req) = (*pane, *req);
                    if !self.webview_proxy_message(poll, index, pane, req, &mut reads) {
                        break;
                    }
                    continue;
                }
                Role::Inspect { ask, side } => {
                    let (ask, side) = (*ask, *side);
                    if !self.inspect_message(poll, index, (ask, side), &mut reads) {
                        break;
                    }
                    continue;
                }
                Role::Forward(_) => {
                    if !self.forward_message(poll, index, &mut reads) {
                        break;
                    }
                    continue;
                }
                _ => {}
            }
            let Some((role, wire)) = self.conns[index].role_mut() else {
                break;
            };
            let next = wire.ws.next(wire.out, poll, token, &mut reads);
            match (role, next) {
                (_, Next::Wait | Next::Close) => break,
                (Role::WebviewServe(pane), Next::Text(text)) => {
                    let pane = *pane;
                    self.webview_message(
                        poll,
                        index,
                        pane,
                        protocol::decode(text.as_bytes()).map_err(|_| binary::Error::Header),
                    );
                }
                (Role::WebviewServe(pane), Next::Binary(data)) => {
                    let pane = *pane;
                    self.webview_message(poll, index, pane, ServeIn::decode_binary(&data));
                }
                (Role::Exec(_), Next::Binary(data)) => self.exec_binary(poll, index, &data),
                (_, Next::Binary(_)) => wire.ws.end_read(wire.out, Cause::Refused),
                (Role::Client(_), Next::Text(text)) => {
                    self.client_text(poll, index, text.as_bytes())
                }
                (Role::View(_), Next::Text(text)) => self.view_text(poll, index, text.as_bytes()),
                (Role::Search(_), Next::Text(_)) => {
                    wire.ws.reject(wire.out, crate::ws::Rejection::Invalid)
                }
                (Role::Messages(pane), Next::Text(text)) => {
                    let pane = *pane;
                    self.stream_text(poll, index, pane, text.as_bytes());
                }
                (Role::Exec(_), Next::Text(text)) => self.exec_text(poll, index, text.as_bytes()),
                (Role::Visit(_), Next::Text(text)) => {
                    self.visit_text(poll, index, text.as_bytes());
                    self.runtimes_changed(poll);
                }
                (
                    Role::WebviewProxy { .. } | Role::Inspect { .. } | Role::Forward(_),
                    Next::Text(_),
                ) => break,
            }
        }
        if let Some(conn) = self.conns.get_mut(index) {
            conn.reads = reads;
        }
        self.pump_exec(poll, index);
    }

    fn reads_paused(&self, index: usize) -> bool {
        let backed_up = |token| {
            self.index(token)
                .is_some_and(|index| self.conns[index].out.backed_up())
        };
        let Some(conn) = self.conns.get(index) else {
            return false;
        };
        match conn.role() {
            Some(Role::WebviewServe(pane)) => self
                .panes
                .find(*pane)
                .and_then(|pane| pane.webview().serving.as_ref())
                .is_some_and(|serving| serving.waits.values().any(|wait| backed_up(wait.conn))),
            Some(Role::WebviewProxy { pane, .. }) => {
                conn.out.backed_up()
                    || self
                        .panes
                        .find(*pane)
                        .and_then(|pane| pane.webview().stream())
                        .is_some_and(backed_up)
            }
            Some(Role::Inspect { ask, side }) => {
                conn.out.backed_up()
                    || self
                        .inspects
                        .peer(*ask, *side)
                        .and_then(|token| self.index(token))
                        .is_none_or(|index| self.conns[index].out.backed_up())
            }
            Some(
                Role::Client(_)
                | Role::View(_)
                | Role::Search(_)
                | Role::Messages(_)
                | Role::Exec(_)
                | Role::Visit(_)
                | Role::Forward(_),
            )
            | None => false,
        }
    }

    fn reads_pongs(&self, index: usize) -> bool {
        match self.conns.get(index).and_then(Conn::role) {
            Some(Role::WebviewProxy { .. } | Role::Inspect { .. }) => !self.reads_paused(index),
            Some(role) => role.reads(),
            None => false,
        }
    }

    pub(crate) fn list_clients(&self) -> Vec<ClientListing> {
        let mut clients: Vec<_> = self
            .conns
            .iter()
            .filter_map(|conn| {
                let client = client_of(conn)?;
                let active = client.active.as_ref()?;
                Some(ClientListing {
                    client: client.id,
                    person: conn.caller.as_ref().and_then(Caller::person).cloned(),
                    device: active.device.clone(),
                    program: active.program,
                })
            })
            .collect();
        clients.sort_by_key(|listing| listing.client);
        clients
    }

    fn webview_supported(&self) -> bool {
        self.conns.iter().filter_map(client_of).any(|client| {
            client
                .active
                .as_ref()
                .is_some_and(|active| active.webview != WebviewSupport::None)
        })
    }

    fn webview_supported_changed(&mut self, poll: &mut Poll, before: bool) {
        let supported = self.webview_supported();
        if supported != before {
            self.each_pane(poll, |pane, io| {
                if let Some(proc) = pane.terminal_mut() {
                    proc.webview_supported(supported, io);
                }
            });
            self.webview_supported_streams();
        }
    }

    fn client_text(&mut self, poll: &mut Poll, index: usize, text: &[u8]) {
        let supported_before = self.webview_supported();
        let request = protocol::decode::<ClientRequest>(text).map(|request| match request {
            ClientRequest::Hello(mut hello) => {
                if let Some(remembered) = &mut hello.selection {
                    remembered.selection = remembered.resolve(self.saved.id_space());
                }
                ClientRequest::Hello(hello)
            }
            other => other,
        });
        let read = Read::new(&self.config.file);
        if matches!(request, Ok(ClientRequest::Hello(_)))
            && let Some(client) = self.conns.get(index).and_then(client_of)
        {
            self.record(diagnostics::Event::Hello { client: client.id });
        }
        let Some((Role::Client(client), wire)) = self.conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        let id = client.id;
        let change = request
            .map_err(|error| error.to_string())
            .and_then(|request| client.receive(request).map_err(str::to_owned));
        let change = match change {
            Ok(change) => change,
            Err(message) => {
                wire.ws
                    .send(wire.out, protocol::json(&ClientEvent::Refused { message }));
                return wire.ws.reject(wire.out, crate::ws::Rejection::Invalid);
            }
        };
        let prior = client.current();
        let hello = matches!(change, Change::Hello(_));
        let selected = match &change {
            Change::Hello(selection) | Change::Select(_, selection) => selection.session,
            _ => None,
        };
        let closed = selected.filter(|id| {
            self.document
                .layout()
                .session(*id)
                .is_some_and(|session| session.open().is_none())
        });
        let greeting = if hello { client.active.take() } else { None };
        let error = if let Some(id) = closed {
            match self.open_session(poll, id, &read) {
                Ok(()) => None,
                Err(failure) => {
                    let (message, error) = match failure {
                        OpenFailure::Reported(error) => (error.message.clone(), error),
                        OpenFailure::Layout(error) => (
                            format!("{error:?}"),
                            protocol::Error::new(
                                protocol::ErrorKind::Io,
                                "The saved session layout is not valid",
                            ),
                        ),
                    };
                    self.saved_failures.push(self.saved.failure(
                        id,
                        crate::saved::Operation::Open,
                        message,
                    ));
                    Some(error)
                }
            }
        } else {
            None
        };
        let person = if hello {
            self.conns
                .get(index)
                .and_then(|conn| conn.caller.as_ref()?.person())
                .cloned()
        } else {
            None
        };
        let welcome = if hello {
            Some(ClientEvent::Welcome(Welcome {
                id_space: self.saved.id_space().clone(),
                client: id,
                limits: Limits::of(
                    self.config.settings(&read.server()).limits,
                    &self.config.media,
                ),
                instance: self.instance.clone(),
                now: ko_sys::clock::Mono::now().nanos(),
                person: person.clone(),
                runtimes: self.client_runtimes(&read),
                runtimes_error: self.runtimes.config_error().map(str::to_owned),
            }))
        } else {
            None
        };
        let Some((Role::Client(client), wire)) = self.conns.get_mut(index).and_then(Conn::role_mut)
        else {
            return;
        };
        if let Some(active) = greeting {
            client.active = Some(active);
        }
        if let Some(welcome) = welcome {
            wire.ws.send(wire.out, protocol::json(&welcome));
        }
        let layout = self.document.layout();
        let repair = |mut selection: Selection| {
            if let Some(id) = closed {
                if selection.pane.is_some_and(|pane| {
                    layout
                        .locate(pane)
                        .is_none_or(|(session, _)| session.id != id)
                }) {
                    selection.pane = None;
                }
                if selection.window.is_some_and(|window| {
                    layout
                        .window(window)
                        .is_none_or(|(session, _)| session.id != id)
                }) {
                    selection.window = None;
                }
            }
            selection
        };
        let (current, request) = match change {
            Change::Hello(selection) => {
                let selection = repair(selection);
                client.forget(layout);
                let current = client.select(layout, selection).or_else(|| {
                    client.select(
                        layout,
                        Selection {
                            pane: None,
                            ..selection
                        },
                    )
                });
                let announced = ClientEvent::Layout(layout_panes(
                    &self.document,
                    &self.panes,
                    |_| true,
                    person.as_ref().map(|person| &person.login),
                ));
                wire.ws.send(wire.out, protocol::json(&announced));
                self.claim_sizes(poll, index, &protocol::Sizing::Disabled);
                (if error.is_some() { prior } else { current }, None)
            }
            Change::Select(request, _) if error.is_some() => (prior, Some(request)),
            Change::Select(request, selection) => match client.select(layout, repair(selection)) {
                Some(current) => (Some(current), Some(request)),
                None => return wire.ws.reject(wire.out, crate::ws::Rejection::Invalid),
            },
            Change::Switch(request, switch) => (client.switch(layout, switch), Some(request)),
            Change::Claim => {
                self.people_soon(poll);
                self.claim_sizes(poll, index, &protocol::Sizing::Disabled);
                self.arrive(poll, index);
                return self.refocus(poll);
            }
            Change::Resize { previous } => {
                client.forget(layout);
                self.claim_sizes(poll, index, &previous);
                if self.document.unpublished() {
                    self.publish(poll);
                }
                return;
            }
            Change::Page { pane, path } => return self.webview_location(poll, index, pane, path),
            Change::PageView { pane, view } => {
                if let Some(active) = &mut client.active {
                    match view {
                        Some(view) if self.panes.find(pane).is_some() => {
                            active.views.insert(pane, view);
                        }
                        _ => {
                            active.views.remove(&pane);
                        }
                    }
                }
                return;
            }
            Change::Nothing => return self.refocus(poll),
            Change::Answer { id: read, served } => {
                return self.clipboard_answered(poll, id, read, served);
            }
        };
        self.enter(poll, index, current, request, error);
        self.webview_supported_changed(poll, supported_before);
    }

    fn claim(&mut self, poll: &mut Poll, index: usize) -> bool {
        let Some(current) = self
            .conns
            .get(index)
            .and_then(client_of)
            .and_then(Client::current)
        else {
            return false;
        };
        self.claim_window(poll, index, current.window)
    }

    fn claim_window(&mut self, poll: &mut Poll, index: usize, window: WindowId) -> bool {
        let Some(client) = self.conns.get(index).and_then(client_of) else {
            return false;
        };
        let id = client.id;
        let Some(active) = client.active.as_ref() else {
            return false;
        };
        let others = self
            .conns
            .iter()
            .filter_map(client_of)
            .filter_map(|client| client.active.as_ref().map(|peer| (client.id, peer)));
        if client::claims(id, active, window, others)
            && let Some(size) = active.sizing.size(window)
        {
            self.sizers.insert(window, id);
            return self.size_window(poll, window, size);
        }
        false
    }

    fn claim_sizes(&mut self, poll: &mut Poll, index: usize, previous: &protocol::Sizing) {
        let Some(client) = self.conns.get(index).and_then(client_of) else {
            return;
        };
        let id = client.id;
        let Some(active) = client.active.as_ref() else {
            return;
        };
        self.sizers
            .retain(|window, owner| *owner != id || active.sizing.size(*window).is_some());
        let sizes: Vec<_> = match &active.sizing {
            protocol::Sizing::Disabled => Vec::new(),
            protocol::Sizing::Windows { windows, .. } => windows.iter().copied().collect(),
        };
        for entry in sizes {
            if previous.size(entry.window).is_some() {
                if self.sizers.get(&entry.window) == Some(&id) {
                    self.size_window(poll, entry.window, entry.size.0);
                }
            } else {
                self.claim_window(poll, index, entry.window);
            }
        }
    }

    fn view_text(&mut self, poll: &mut Poll, index: usize, text: &[u8]) {
        let request = protocol::decode::<ViewRequest>(text);
        let Some(token) = self.token(index) else {
            return;
        };
        let Some((Role::View(view), wire)) = self.conns[index].role_mut() else {
            return;
        };
        let (pane, client) = (view.pane, view.client);
        match request {
            Err(_) => {
                wire.ws.reject(wire.out, crate::ws::Rejection::Invalid);
                view.close(wire.out);
            }
            Ok(ViewRequest::Resync(options)) => {
                if let Some(history) = view.request(wire.out, options.history) {
                    self.snapshot(poll, index, history);
                }
            }
            Ok(ViewRequest::Input { input }) => {
                self.record_input(pane, InputSource::View, &input);
                self.client_used(poll, client);
                let (sent, events) =
                    self.input(poll, pane, &input, |paste| Owner::ViewPaste(token, paste));
                if let Some((Role::View(view), mut wire)) = self.conns[index].role_mut() {
                    match sent {
                        Ok(_) => {}
                        Err(Refusal::Ended) => view.reject(&mut wire),
                        Err(Refusal::TooLarge(_)) => {
                            wire.ws.reject(wire.out, crate::ws::Rejection::Invalid);
                            view.close(wire.out);
                        }
                    }
                }
                self.dispatch(poll, pane, events);
            }
        }
    }

    fn tick(&mut self, poll: &mut Poll) {
        let mut produced = false;
        self.each_pane(poll, |pane, io| {
            produced |= pane.terminal_mut().is_some_and(|proc| proc.scan(io))
        });
        for index in 0..self.conns.len() {
            self.pump_view(poll, index);
        }
        let waiting = self
            .conns
            .iter()
            .any(|conn| view_of(conn).is_some_and(|view| view.waiting(&conn.out)));
        if !produced && !waiting {
            poll.stop(self.ticker);
        }
    }

    fn ping(&mut self, poll: &mut Poll, timer: Timer) {
        let Some(index) = self.conns.iter().position(|conn| conn.timer == timer) else {
            return;
        };
        let conn = &mut self.conns[index];
        if conn.expire_close() {
            return;
        }
        if matches!(conn.phase, Phase::Handling(crate::conn::Handling::Exec(_))) {
            self.exec_fail(poll, index, "no upload input for 60 seconds".to_owned());
            return;
        }
        let pongs = self.reads_pongs(index);
        if let Conn {
            out,
            phase: Phase::Ws(link),
            ..
        } = &mut self.conns[index]
        {
            let now = Instant::now();
            let reads = link.role.reads();
            if !reads && ko_sys::sock::peer_closed(out.parts().0.as_fd()) {
                out.shut();
                return;
            }
            if let Ping::After(left) = link.ws.ping(out, now, pongs) {
                let _ = poll.start(timer, left, None);
                self.pump_exec(poll, index);
            }
        }
    }

    fn settle(&mut self, poll: &mut Poll) {
        let supported_before = self.webview_supported();
        self.announce_runtimes();
        let mut client_closed = false;
        loop {
            for conn in &mut self.conns {
                conn.settle(poll);
            }
            self.cancel_uploads(poll);
            let Some(index) = self.conns.iter().position(|conn| conn.out.is_shut()) else {
                break;
            };
            let conn = self.conns.remove(index);
            poll.unwatch(conn.token);
            poll.free(conn.timer);
            self.runtimes.forget_wait(poll, conn.token);
            self.forget_stops(poll, conn.token);
            self.messages.forget(conn.token);
            self.webview_closed(poll, &conn);
            self.inspect_conn_closed(poll, conn.token);
            if let Phase::Handling(crate::conn::Handling::Exec(session)) = conn.phase {
                self.exec_gone(poll, conn.token, *session);
                continue;
            }
            if let Phase::Ws(link) = conn.phase {
                let cause = conn.out.cause();
                match link.role {
                    Role::Client(client) => {
                        self.record(diagnostics::Event::ClientClosed {
                            client: client.id,
                            cause,
                        });
                        client_closed = true;
                        self.sizers.retain(|_, sizer| *sizer != client.id);
                        for conn in &mut self.conns {
                            if let Some((Role::View(view), wire)) = conn.role_mut()
                                && view.client == Some(client.id)
                            {
                                wire.out.closing(Cause::ClientClosed);
                                view.close(wire.out);
                            }
                        }
                        self.clipboard_forget(poll, |read| read.client == client.id);
                        self.inspect_client_left(poll, client.id);
                    }
                    Role::WebviewServe(_) | Role::WebviewProxy { .. } | Role::Inspect { .. } => {}
                    Role::Search(search) => self.cancel_search(poll, search),
                    Role::Messages(pane) => self.stream_closed(poll, pane, conn.token),
                    Role::Exec(session) => self.exec_gone(poll, conn.token, session),
                    Role::Forward(mut forward) => forward.dispose(poll),
                    Role::Visit(visit) => {
                        if self.panes.find(visit.pane).and_then(Pane::visit_conn)
                            == Some(conn.token)
                        {
                            self.end_visit(poll, visit.pane, None);
                            self.runtimes_changed(poll);
                        }
                    }
                    Role::View(view) => self.record(diagnostics::Event::ViewClosed {
                        pane: view.pane,
                        client: view.client,
                        cause,
                    }),
                }
            }
        }
        if client_closed {
            self.people_soon(poll);
            self.refocus(poll);
            self.webview_supported_changed(poll, supported_before);
        }
        for index in 0..self.conns.len() {
            self.settle_forward(poll, index);
            let mut interest = self.webview_interest(index);
            let pongs = self.reads_pongs(index);
            let Some(conn) = self.conns.get_mut(index) else {
                break;
            };
            let token = conn.token;
            if interest.reads() != poll.interest_of(token).reads()
                && let Phase::Ws(link) = &mut conn.phase
            {
                let now = Instant::now();
                link.ws.reads_changed(interest.reads(), now);
                if let Ping::After(left) = link.ws.ping(&mut conn.out, now, pongs) {
                    let _ = poll.start(conn.timer, left, None);
                    self.pump_exec(poll, index);
                    interest = self.webview_interest(index);
                }
            }
            poll.interest(token, interest);
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::conn::{Close, Life, Phase};
    use crate::fuzz::Rig;
    use crate::server::tests::scratch;
    use ko_sys::event::{Events, Mode, Poll};
    use ko_wire::protocol::{Command, CreatePane};
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    #[test]
    fn an_osc_status_capacity_refusal_records_a_diagnostic_without_mutation() {
        let exe =
            PathBuf::from(std::env::var_os("KO_PANE_EXE").expect("KO_PANE_EXE names ko-pane"));
        let mut rig = Rig::new(scratch("status-refused"), exe, "exec cat");
        rig.state.config.diagnostics = crate::config::Diagnostics::Events { cap: 1024 };
        let mut refused = None;
        for index in 0..200 {
            let report: ko_wire::protocol::StatusReport = ko_wire::protocol::decode(&serde_json::to_vec(&serde_json::json!({"type":"set","id":format!("r{index}"),"state":"idle","msg":"x".repeat(2048)})).unwrap()).unwrap();
            if rig
                .state
                .set_status(
                    &mut rig.poll,
                    rig.pane,
                    report.clone(),
                    crate::telemetry::Writer::Route,
                )
                .is_err()
            {
                refused = Some(report);
                break;
            }
        }
        let report = refused.expect("the records fill the byte budget");
        let before = rig
            .state
            .panes
            .find(rig.pane)
            .unwrap()
            .telemetry()
            .records
            .published();
        rig.state.take_diagnostics();
        rig.state.event(
            &mut rig.poll,
            rig.pane,
            crate::pane_proc::Event::Record(report),
        );
        assert_eq!(
            rig.state
                .panes
                .find(rig.pane)
                .unwrap()
                .telemetry()
                .records
                .published(),
            before
        );
        let events = rig.state.take_diagnostics();
        assert_eq!(
            events,
            vec![crate::diagnostics::Event::StatusRefused { pane: rig.pane }]
        );
    }

    #[test]
    fn opening_drops_a_missing_runtime_without_starting_a_program() {
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        let dir = scratch("state-saved-missing-runtime");
        let mut document = crate::layout::Document::new();
        document.put(serde_json::from_value(serde_json::json!({"revision":0,"layout":{"sessions":[{"name":"saved","windows":[{"tree":{"pane":{"new":{}}}}]}]}})).unwrap(), None).unwrap();
        let session = document.layout().open_sessions().next().unwrap().clone();
        let id = session.id;
        let pane = session.windows[0].focus;
        let path = dir.join("sessions").join(id.to_string());
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&path)
            .unwrap();
        let saved = crate::saved::Saved {
            session,
            panes: vec![crate::saved::SavedPane {
                id: pane,
                cwd: None,
                runtime: Some(
                    ko_config::values::RuntimeName::try_from("missing-saved-runtime".to_owned())
                        .unwrap(),
                ),
                body: crate::saved::SavedBody::Terminal { resume: None },
            }],
        };
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path.join("layout.json"))
            .unwrap()
            .write_all(&serde_json::to_vec(&saved).unwrap())
            .unwrap();
        let mut poll = Poll::new();
        let mut state = super::State::new(
            crate::config::scratch(&dir, PathBuf::from("/nonexistent/ko-pane")),
            ko_wire::ids::Instance::mint().unwrap(),
            ko_wire::ids::IdSpace::mint().unwrap(),
            &mut poll,
            Duration::from_secs(60),
        );
        let read = super::Read::new(&state.config.file);
        let super::OpenFailure::Reported(error) =
            state.open_session(&mut poll, id, &read).unwrap_err()
        else {
            panic!("expected a public failure");
        };
        assert_eq!(
            error,
            ko_wire::protocol::Error::new(
                ko_wire::protocol::ErrorKind::Gone,
                "The saved session has no panes that can start"
            )
        );
        assert!(state.document.layout().session(id).is_none());
        assert!(state.panes.iter().next().is_none());
        assert!(!path.join("layout.json").exists());
        assert!(
            state
                .take_saved_failures()
                .iter()
                .any(|failure| failure.message.contains("missing-saved-runtime"))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_loop_removes_a_lingering_connection_when_its_close_timer_expires() {
        let dir = scratch("state-close-timer");
        let mut poll = Poll::new();
        let mut state = super::State::new(
            crate::config::scratch(&dir, PathBuf::from("/nonexistent/ko-pane")),
            ko_wire::ids::Instance::mint().unwrap(),
            ko_wire::ids::IdSpace::mint().unwrap(),
            &mut poll,
            Duration::from_secs(60),
        );
        let (_client, stream) = UnixStream::pair().unwrap();
        state.accept(&mut poll, crate::server::Verified::admit(stream).unwrap());
        let conn = &mut state.conns[0];
        conn.phase = Phase::Closing(Close::body(1));
        conn.out.send(b"refused".to_vec());
        let timer = conn.timer;
        let mut events = Events::default();
        state
            .turn(&mut poll, Mode::Peek, &mut events, |_, _, _| Ok(false))
            .unwrap();
        assert_eq!(state.conns.len(), 1);
        assert_eq!(state.conns[0].out.life(), Life::WriteShut);
        assert!(poll.is_active(timer));
        poll.start(timer, Duration::ZERO, None).unwrap();
        state
            .turn(&mut poll, Mode::Peek, &mut events, |_, _, _| Ok(false))
            .unwrap();
        assert!(state.conns.is_empty());
        assert!(!poll.is_active(timer));
        state.shutdown(&mut poll);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_pane_row_has_no_pid_until_the_pane_is_ready() {
        let exe = PathBuf::from(
            std::env::var_os("KO_PANE_EXE")
                .expect("KO_PANE_EXE names ko-pane; make test builds it and sets it"),
        );
        let mut rig = Rig::new(scratch("state-pid"), exe, "exec cat");
        let request = CreatePane {
            cwd: None,
            command: Some(Command::Argv {
                argv: ["/bin/sh", "-c", "exec cat"].map(str::to_owned).to_vec(),
            }),
            env: Vec::new(),
            vars: Default::default(),
            parent: None,
            close: Default::default(),
            fixed_title: None,
            close_confirm: Default::default(),
            runtime: None,
        };
        let pane = rig.state.new_session(&mut rig.poll, &request).unwrap();
        assert_eq!(rig.state.pane_listing(pane, None).unwrap().row.pid, None);

        let deadline = Instant::now() + Duration::from_secs(5);
        while rig
            .state
            .pane_listing(pane, None)
            .unwrap()
            .row
            .pid
            .is_none()
        {
            assert!(Instant::now() < deadline, "the pane never became ready");
            rig.step(Mode::Wait);
        }
    }
}
