use std::io;
use std::path::PathBuf;

use ko_pane_wire::frame::Size;
use ko_sys::clock::Mono;
use ko_sys::event::Token;

use crate::config::Config;
use crate::delivery::Stamps;
use crate::inbox::Inbox;
use crate::model::PaneModel;
use crate::pane_proc::{Input, Io, Launch, PaneProc};
use crate::runtime::RuntimeKey;
use crate::telemetry::Telemetry;
use ko_wire::ids::Name;
use ko_wire::ids::{PaneId, PaneToken};
use ko_wire::protocol::{Close, CloseConfirm, Variable};
use ko_wire::vars::Vars;

#[derive(Debug)]
pub(crate) struct Program {
    pub(crate) argv: Vec<Vec<u8>>,
    pub(crate) record: Vec<Vec<u8>>,
    pub(crate) cwd: crate::runtime::pane::Dir,
    pub(crate) env: Vec<Variable>,
}

#[derive(Debug)]
pub(crate) struct Birth {
    pub(crate) launch: LaunchKind,
    pub(crate) vars: Vars,
    pub(crate) parent: Option<PaneId>,
    pub(crate) close: Close,
    pub(crate) fixed_title: Option<Name>,
    pub(crate) close_confirm: CloseConfirm,
    pub(crate) destination: Destination,
    pub(crate) program: Program,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LaunchKind {
    Terminal { webview_supported: bool },
    Page { command: ko_wire::protocol::Command },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Destination {
    Host,
    Routed { key: RuntimeKey },
    Inside { key: RuntimeKey },
}

impl Destination {
    pub(crate) fn inside(&self) -> Option<&RuntimeKey> {
        match self {
            Destination::Inside { key } => Some(key),
            Destination::Host | Destination::Routed { .. } => None,
        }
    }
}

#[derive(Debug)]
pub(crate) enum Spawn<'a> {
    Terminal(Launch<'a>),
    Page {
        cwd: &'a std::path::Path,
        id: PaneId,
        size: Size,
        env: &'a [Vec<u8>],
    },
}

#[derive(Debug)]
pub(crate) enum Body {
    Terminal {
        resume: Option<crate::resume::TerminalResume>,
        proc: Box<PaneProc>,
    },
    Page {
        process: Box<crate::page_program::PageProgram>,
        command: ko_wire::protocol::Command,
    },
}

impl Body {
    pub(crate) fn kill(&self) -> io::Result<()> {
        match self {
            Body::Terminal { proc, .. } => proc.kill(),
            Body::Page { process, .. } => process.kill(),
        }
    }
}

#[derive(Debug)]
enum Membership {
    Born {
        key: RuntimeKey,
    },
    Visit {
        key: RuntimeKey,
        token: PaneToken,
        conn: Token,
    },
}

#[derive(Debug)]
pub(crate) struct Pane {
    id: PaneId,
    started: Mono,
    body: Body,
    command: Vec<Vec<u8>>,
    size: Size,
    focused: bool,
    telemetry: Telemetry,
    vars: Vars,
    parent: Option<PaneId>,
    close: Close,
    fixed_title: Option<Name>,
    close_confirm: CloseConfirm,
    membership: Option<Membership>,
    creation_runtime: Option<RuntimeKey>,
    creation_dir: crate::runtime::pane::Dir,
    token: PaneToken,
    model: PaneModel,
    inbox: Inbox,
    webview: crate::webview::PaneWebview,
}

impl Pane {
    pub(crate) fn spawn(
        config: &Config,
        spawn: Spawn<'_>,
        birth: Birth,
        token: PaneToken,
        stamps: &mut Stamps,
        io: &mut Io<'_>,
    ) -> io::Result<Pane> {
        let creation_dir = birth.program.cwd.clone();
        let (membership, creation_runtime) = match birth.destination {
            Destination::Host => (None, None),
            Destination::Routed { key } => (None, Some(key)),
            Destination::Inside { key } => (Some(Membership::Born { key: key.clone() }), Some(key)),
        };
        let (id, size, body) = match spawn {
            Spawn::Terminal(launch) => (
                launch.id,
                launch.size,
                Body::Terminal {
                    resume: None,
                    proc: Box::new(PaneProc::spawn(config, &launch, stamps, io)?),
                },
            ),
            Spawn::Page { id, size, env, cwd } => (
                id,
                size,
                Body::Page {
                    command: match birth.launch {
                        LaunchKind::Page { command } => command,
                        LaunchKind::Terminal { .. } => {
                            return Err(io::Error::other("terminal launch for page"));
                        }
                    },
                    process: Box::new(crate::page_program::PageProgram::spawn(
                        &birth.program.argv,
                        env,
                        birth.program.cwd,
                        cwd,
                        io.poll,
                    )?),
                },
            ),
        };
        let location = match &body {
            Body::Terminal { .. } => crate::webview::Location::Terminal { page: None },
            Body::Page { .. } => crate::webview::Location::Page {
                path: "/".to_owned().try_into().map_err(io::Error::other)?,
            },
        };
        Ok(Pane {
            id,
            started: Mono::now(),
            body,
            command: birth.program.record,
            size,
            focused: false,
            telemetry: Telemetry::default(),
            vars: birth.vars,
            parent: birth.parent,
            close: birth.close,
            fixed_title: birth.fixed_title,
            close_confirm: birth.close_confirm,
            creation_runtime,
            creation_dir,
            membership,
            token,
            model: PaneModel::default(),
            inbox: Inbox::default(),
            webview: crate::webview::PaneWebview {
                location,
                serial: 0,
                serving: None,
            },
        })
    }

    pub(crate) fn id(&self) -> PaneId {
        self.id
    }

    pub(crate) fn started(&self) -> Mono {
        self.started
    }

    pub(crate) fn terminal(&self) -> Option<&PaneProc> {
        match &self.body {
            Body::Terminal { proc, .. } => Some(proc),
            Body::Page { .. } => None,
        }
    }

    pub(crate) fn require_terminal(&self) -> Result<&PaneProc, ko_wire::protocol::Error> {
        self.terminal().ok_or_else(|| {
            ko_wire::protocol::Error::new(
                ko_wire::protocol::ErrorKind::Refused,
                format!("{} has no terminal", self.id),
            )
        })
    }

    pub(crate) fn terminal_mut(&mut self) -> Option<&mut PaneProc> {
        match &mut self.body {
            Body::Terminal { proc, .. } => Some(proc),
            Body::Page { .. } => None,
        }
    }

    pub(crate) fn saved_facts(
        &self,
        hostname: &str,
    ) -> (&Body, Option<&RuntimeKey>, Option<PathBuf>) {
        let place = match &self.creation_dir {
            crate::runtime::pane::Dir::Host(_) => crate::pane_proc::Place::Host(hostname),
            crate::runtime::pane::Dir::Runtime(_) | crate::runtime::pane::Dir::Default => {
                crate::pane_proc::Place::Runtime
            }
        };
        let directory = match &self.body {
            Body::Terminal { proc, .. } => proc
                .saved_directory(place)
                .or_else(|| self.creation_dir.path().map(std::path::Path::to_path_buf)),
            Body::Page { process, .. } => process.directory().map(std::path::Path::to_path_buf),
        };
        (&self.body, self.creation_runtime.as_ref(), directory)
    }

    pub(crate) fn body_mut(&mut self) -> &mut Body {
        &mut self.body
    }
    pub(crate) fn into_body(self) -> Body {
        self.body
    }

    pub(crate) fn child_pid(&self) -> Option<ko_sys::pid::Pid> {
        match &self.body {
            Body::Terminal { proc, .. } => proc.child_pid(),
            Body::Page { process, .. } => Some(process.pid()),
        }
    }

    pub(crate) fn cwd(&self) -> &[u8] {
        match &self.body {
            Body::Terminal { proc, .. } => proc.cwd(),
            Body::Page { process, .. } => process
                .directory()
                .map_or(&[], |path| path.as_os_str().as_encoded_bytes()),
        }
    }

    pub(crate) fn directory(
        &self,
        place: crate::pane_proc::Place<'_>,
        foreground: Option<ko_sys::pid::Pid>,
        mut resolve: impl FnMut(PathBuf) -> Option<PathBuf>,
    ) -> Option<PathBuf> {
        match &self.body {
            Body::Terminal { proc, .. } => proc.directory(place, foreground, resolve),
            Body::Page { process, .. } => process
                .directory()
                .and_then(|path| resolve(path.to_owned())),
        }
    }

    pub(crate) fn dead(&self) -> Option<&crate::pane_proc::Death> {
        self.terminal().and_then(PaneProc::dead)
    }

    pub(crate) fn title(&self) -> &[u8] {
        self.terminal().map_or(&[], PaneProc::title)
    }

    pub(crate) fn status_title(&self) -> String {
        match &self.body {
            Body::Terminal { proc, .. } => String::from_utf8_lossy(proc.title()).into_owned(),
            Body::Page { .. } => self
                .telemetry
                .records
                .root_title()
                .unwrap_or_default()
                .to_owned(),
        }
    }

    pub(crate) fn page(&self) -> Option<&ko_wire::protocol::webview::Page> {
        match &self.webview.location {
            crate::webview::Location::Terminal { page } => page.as_ref(),
            crate::webview::Location::Page { .. } => None,
        }
    }

    pub(crate) fn set_page(&mut self, next: Option<ko_wire::protocol::webview::Page>) -> bool {
        match &mut self.webview.location {
            crate::webview::Location::Terminal { page } if *page != next => {
                *page = next;
                true
            }
            _ => false,
        }
    }

    pub(crate) fn surface(&self) -> ko_wire::protocol::Surface {
        let serving = self.webview.serving.is_some();
        match &self.webview.location {
            crate::webview::Location::Page { path } => ko_wire::protocol::Surface::Page {
                serving,
                page: ko_wire::protocol::webview::Page {
                    path: path.clone().into(),
                },
            },
            crate::webview::Location::Terminal { page } => ko_wire::protocol::Surface::Terminal {
                webview: (page.is_some() || serving).then(|| ko_wire::protocol::webview::Webview {
                    page: page.clone(),
                    serving,
                }),
            },
        }
    }

    pub(crate) fn token_ready(&self) -> Option<Token> {
        match &self.body {
            Body::Terminal { proc, .. } => proc.token(),
            Body::Page { process, .. } => process.token(),
        }
    }

    pub(crate) fn shutdown(&mut self, io: &mut Io<'_>) {
        match &mut self.body {
            Body::Terminal { proc, .. } => proc.shutdown(io),
            Body::Page { process, .. } => process.shutdown(io.poll),
        }
    }

    pub(crate) fn kill(&self) -> io::Result<()> {
        self.body.kill()
    }

    pub(crate) fn telemetry(&self) -> &Telemetry {
        &self.telemetry
    }

    pub(crate) fn telemetry_mut(&mut self) -> &mut Telemetry {
        &mut self.telemetry
    }

    pub(crate) fn vars(&self) -> &Vars {
        &self.vars
    }

    pub(crate) fn parent(&self) -> Option<PaneId> {
        self.parent
    }

    pub(crate) fn set_close(&mut self, close: Close) {
        self.close = close;
    }

    pub(crate) fn close(&self) -> Close {
        self.close
    }

    pub(crate) fn fixed_title(&self) -> Option<&Name> {
        self.fixed_title.as_ref()
    }

    pub(crate) fn close_confirm(&self) -> CloseConfirm {
        self.close_confirm
    }

    pub(crate) fn runtime(&self) -> Option<&RuntimeKey> {
        self.membership.as_ref().map(|membership| match membership {
            Membership::Born { key } | Membership::Visit { key, .. } => key,
        })
    }

    pub(crate) fn begin_visit(&mut self, key: RuntimeKey, token: PaneToken, conn: Token) -> bool {
        if self.membership.is_some() {
            return false;
        }
        self.membership = Some(Membership::Visit { key, token, conn });
        true
    }

    pub(crate) fn visit_conn(&self) -> Option<Token> {
        match &self.membership {
            Some(Membership::Visit { conn, .. }) => Some(*conn),
            _ => None,
        }
    }

    pub(crate) fn end_visit(&mut self) -> Option<(RuntimeKey, Token)> {
        let Some(Membership::Visit { key, conn, .. }) = &self.membership else {
            return None;
        };
        let ended = (key.clone(), *conn);
        self.membership = None;
        Some(ended)
    }

    pub(crate) fn credential(
        &self,
        runtime: Option<&RuntimeKey>,
        given: &PaneToken,
    ) -> crate::authority::Credential {
        use crate::authority::{Credential, Membership as Check};

        let membership = match &self.membership {
            None => Check::None,
            Some(Membership::Born { key }) => Check::Born {
                same_runtime: runtime == Some(key),
            },
            Some(Membership::Visit { key, token, .. }) => Check::Visit {
                same_runtime: runtime == Some(key),
                visit_matches: token.matches(given),
            },
        };
        Credential {
            live: self.dead().is_none(),
            own_matches: self.token.matches(given),
            membership,
        }
    }

    pub(crate) fn runtime_token(&self) -> Option<&PaneToken> {
        match self.membership.as_ref()? {
            Membership::Born { .. } => Some(&self.token),
            Membership::Visit { token, .. } => Some(token),
        }
    }

    #[cfg(test)]
    pub(crate) fn token(&self) -> &PaneToken {
        &self.token
    }

    pub(crate) fn webview(&self) -> &crate::webview::PaneWebview {
        &self.webview
    }
    pub(crate) fn webview_mut(&mut self) -> &mut crate::webview::PaneWebview {
        &mut self.webview
    }

    pub(crate) fn inbox(&self) -> &Inbox {
        &self.inbox
    }

    pub(crate) fn inbox_mut(&mut self) -> &mut Inbox {
        &mut self.inbox
    }

    pub(crate) fn vars_mut(&mut self) -> &mut Vars {
        &mut self.vars
    }

    pub(crate) fn model(&self) -> &PaneModel {
        &self.model
    }

    pub(crate) fn model_mut(&mut self) -> &mut PaneModel {
        &mut self.model
    }

    pub(crate) fn parts_mut(&mut self) -> (&mut Telemetry, &mut PaneModel) {
        (&mut self.telemetry, &mut self.model)
    }

    pub(crate) fn command(&self) -> &[Vec<u8>] {
        &self.command
    }

    pub(crate) fn resize(&mut self, size: Size, io: &mut Io<'_>) {
        if self.size != size {
            self.size = size;
            if let Some(proc) = self.terminal_mut() {
                proc.resize(size, io);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn focused(&self) -> bool {
        self.focused
    }

    pub(crate) fn focus(&mut self, focused: bool, io: &mut Io<'_>) {
        if self.focused != focused {
            self.focused = focused;
            if let Some(proc) = self.terminal_mut() {
                let _ = proc.input(Input::Focus(focused), io);
            }
        }
    }
}
