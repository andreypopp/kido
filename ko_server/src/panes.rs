use std::fmt;
use std::fs;
use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

use ko_config::values::env_valid;
use ko_pane_wire::frame::Size;
use ko_sys::clock::Mono;
use ko_sys::event::{Poll, Timer, Token};

use crate::config::{Config, Settings, nvim_data_with, path_with, terminal};
use crate::delivery::{Stamps, mint_stamps};
use crate::pane::{Birth, Body, LaunchKind, Pane, Program, Spawn};
use crate::pane_proc::{Io, Launch, Life};
use crate::runtime::RuntimeKey;
use ko_config::values::RuntimeName;
use ko_wire::ids::{PaneId, PaneToken};
use ko_wire::protocol::{Close, Command, CreatePane, KoaStart, Variable};
use vstd::prelude::*;

#[derive(Debug)]
pub(crate) enum AddError {
    Invalid(&'static str),
    Io(io::Error),
}

impl fmt::Display for AddError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AddError::Invalid(message) => f.write_str(message),
            AddError::Io(error) => error.fmt(f),
        }
    }
}

#[derive(Debug)]
pub(crate) struct Panes {
    stamps: Stamps,
    panes: Vec<Pane>,
    removed: Vec<Ending>,
    escalation: Option<Timer>,
}

#[derive(Debug)]
struct Ending {
    body: Body,
    stage: EndingStage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EndingStage {
    Hanging { due: Instant },
    Killed,
}

impl Default for Panes {
    fn default() -> Panes {
        Panes {
            stamps: mint_stamps(),
            panes: Vec::new(),
            removed: Vec::new(),
            escalation: None,
        }
    }
}

fn environment(
    config: &Config,
    shell: &Path,
    id: PaneId,
    token: &PaneToken,
    requested: &[Variable],
    page: bool,
) -> Vec<Vec<u8>> {
    let mut forced: Vec<(&str, Vec<u8>)> = terminal(Some(&config.terminfo));
    forced.extend([
        (
            "KO_SOCKET",
            config.socket.as_os_str().as_encoded_bytes().to_vec(),
        ),
        ("KO_PANE", id.to_string().into_bytes()),
        ("KO_PANE_TOKEN", token.to_string().into_bytes()),
        ("KO_SHELL", shell.as_os_str().as_encoded_bytes().to_vec()),
    ]);
    if let Some(dir) = &config.nvim_data {
        let inherited = requested
            .iter()
            .rev()
            .find(|variable| variable.name == "XDG_DATA_DIRS")
            .map(|variable| variable.value.as_bytes())
            .or_else(|| {
                config
                    .env
                    .iter()
                    .find_map(|entry| entry.strip_prefix(b"XDG_DATA_DIRS="))
            })
            .unwrap_or_default();
        forced.push(("XDG_DATA_DIRS", nvim_data_with(dir, inherited)));
    }
    if let Some(dir) = &config.bin_dir {
        let path = path_with(dir, ko_sys::file::env_path(&config.env));
        forced.push(("PATH", path));
    }
    let agent = (
        "SSH_AUTH_SOCK",
        crate::agent::socket(&config.dir)
            .as_os_str()
            .as_encoded_bytes()
            .to_vec(),
    );
    let requested_agent = requested.iter().any(|variable| variable.name == agent.0);
    let overrides: Vec<(&str, Vec<u8>)> = forced
        .iter()
        .cloned()
        .chain(
            requested
                .iter()
                .filter(|variable| forced.iter().all(|(forced, _)| *forced != variable.name))
                .map(|variable| (variable.name.as_str(), variable.value.clone().into_bytes())),
        )
        .chain((!requested_agent).then_some(agent))
        .collect();
    let given: Vec<(&[u8], &[u8])> = overrides
        .iter()
        .map(|(name, value)| (name.as_bytes(), value.as_slice()))
        .collect();
    let mut env = crate::config::overlay(&given, &config.env);
    env.retain(|entry| !entry.starts_with(b"OSC7577_TOKEN="));
    if page {
        env.retain(|entry| !entry.starts_with(b"TERM=") && !entry.starts_with(b"TERMINFO_DIRS="));
    }
    env
}

pub(crate) type Wrap<'a> = &'a dyn Fn(Option<&[Vec<u8>]>) -> Vec<Vec<u8>>;

pub(crate) enum Start<'a> {
    Host {
        cwd: Option<&'a Path>,
        routed: Option<&'a RuntimeName>,
    },
    Runtime {
        cwd: &'a crate::runtime::pane::Dir,
        wrap: Wrap<'a>,
    },
}

pub(crate) fn program(
    config: &Config,
    shell: &Path,
    request: &CreatePane,
    start: Start<'_>,
) -> Result<Program, AddError> {
    if request
        .env
        .iter()
        .any(|variable| !env_valid(&variable.name, &variable.value))
    {
        return Err(AddError::Invalid("invalid environment"));
    }
    let bytes = |path: &Path| path.as_os_str().as_encoded_bytes().to_vec();
    let (shell, routed) = match start {
        Start::Runtime { .. } => (b"/bin/sh".to_vec(), None),
        Start::Host { routed, .. } => (bytes(shell), routed),
    };
    let inner: Option<Vec<Vec<u8>>> = match &request.command {
        None => None,
        Some(Command::Argv { argv } | Command::Page { argv }) => {
            if !argv
                .first()
                .is_some_and(|executable| executable.starts_with('/'))
            {
                return Err(AddError::Invalid("command executable must be absolute"));
            }
            Some(argv.iter().map(|arg| arg.clone().into_bytes()).collect())
        }
        Some(Command::Shell { command }) => {
            Some(vec![shell, b"-c".to_vec(), command.clone().into_bytes()])
        }
        Some(Command::Koa {
            start: koa,
            name,
            model,
            browser,
        }) => {
            let mut argv = vec![b"koa".to_vec()];
            if *browser {
                argv.push(b"--browser".to_vec());
            }
            let mut flag = |flag: &str, value: &str| {
                argv.push(format!("{flag}={value}").into_bytes());
            };
            if let Some(runtime) = routed {
                flag("--runtime", runtime.as_str());
            }
            let session_id = match koa {
                KoaStart::New { session_id } => session_id,
                KoaStart::Resume { session } => {
                    flag("--session", session.as_str());
                    &None
                }
                KoaStart::Fork {
                    session,
                    session_id,
                } => {
                    flag("--fork", session.as_str());
                    session_id
                }
            };
            for (option, value) in [
                ("--session-id", session_id),
                ("--name", name),
                ("--model", model),
            ] {
                if let Some(value) = value {
                    flag(option, value);
                }
            }
            Some(argv)
        }
    };
    let record = inner
        .clone()
        .unwrap_or_else(|| vec![bytes(&config.exe), b"shell".to_vec()]);
    Ok(match start {
        Start::Host { cwd, .. } => Program {
            argv: if matches!(request.command, Some(Command::Koa { .. })) {
                [bytes(&config.exe), b"shell".to_vec(), b"--".to_vec()]
                    .into_iter()
                    .chain(record.iter().cloned())
                    .collect()
            } else {
                record.clone()
            },
            record,
            cwd: crate::runtime::pane::Dir::Host(
                cwd.map_or_else(|| config.cwd.clone(), Path::to_path_buf),
            ),
            env: request.env.clone(),
        },
        Start::Runtime { cwd, wrap } => Program {
            argv: wrap(inner.as_deref()),
            record,
            cwd: cwd.clone(),
            env: Vec::new(),
        },
    })
}

impl Panes {
    pub(crate) fn find(&self, id: PaneId) -> Option<&Pane> {
        self.panes.iter().find(|pane| pane.id() == id)
    }

    pub(crate) fn parent(&self, id: PaneId) -> Option<PaneId> {
        self.find(id).and_then(Pane::parent)
    }

    pub(crate) fn find_mut(&mut self, id: PaneId) -> Option<&mut Pane> {
        self.panes.iter_mut().find(|pane| pane.id() == id)
    }

    pub(crate) fn by_token(&mut self, token: Token) -> Option<&mut Pane> {
        self.panes
            .iter_mut()
            .find(|pane| pane.token_ready() == Some(token))
    }

    pub(crate) fn by_promotion(&self, timer: ko_sys::event::Timer) -> Option<PaneId> {
        self.panes
            .iter()
            .find(|pane| pane.model().promotion() == Some(timer))
            .map(Pane::id)
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &Pane> {
        self.panes.iter()
    }

    pub(crate) fn iter_mut(&mut self) -> impl Iterator<Item = &mut Pane> {
        self.panes.iter_mut()
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.panes.len()
    }

    pub(crate) fn add(
        &mut self,
        config: &Config,
        settings: &Settings,
        id: PaneId,
        size: Size,
        birth: Birth,
        io: &mut Io<'_>,
    ) -> Result<(), AddError> {
        let program = &birth.program;
        if program.cwd.path().is_some_and(Path::is_relative) {
            return Err(AddError::Invalid("cwd must be absolute"));
        }
        let nul = |bytes: &[u8]| bytes.contains(&0);
        if program
            .cwd
            .path()
            .is_some_and(|path| nul(path.as_os_str().as_encoded_bytes()))
            || program.argv.iter().any(|arg| nul(arg))
        {
            return Err(AddError::Invalid("NUL in pane request"));
        }
        if let Some(path) = program.cwd.host() {
            match fs::metadata(path) {
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => return Err(AddError::Invalid("cwd must be a directory")),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::NotFound
                            | io::ErrorKind::NotADirectory
                            | io::ErrorKind::PermissionDenied
                    ) =>
                {
                    return Err(AddError::Invalid("cwd must be a directory"));
                }
                Err(error) => return Err(AddError::Io(error)),
            }
        }
        let token = PaneToken::mint().map_err(AddError::Io)?;
        let env = environment(
            config,
            &settings.shell,
            id,
            &token,
            &program.env,
            matches!(birth.launch, LaunchKind::Page { .. }),
        );
        let (cwd, argv) = (
            program.cwd.host().unwrap_or(&config.cwd).to_owned(),
            program.argv.clone(),
        );
        let launch = match birth.launch {
            LaunchKind::Terminal { webview_supported } => Spawn::Terminal(Launch {
                resume_token: if birth.destination.inside().is_none() && ko_sys::sock::uid() != 0 {
                    Some(ko_pane_wire::resume::ResumeToken::mint().map_err(AddError::Io)?)
                } else {
                    None
                },
                id,
                cwd: &cwd,
                argv: &argv,
                env: &env,
                size,
                limits: settings.limits,
                webview_supported,
            }),
            LaunchKind::Page { .. } => Spawn::Page {
                cwd: &cwd,
                id,
                size,
                env: &env,
            },
        };
        let pane = Pane::spawn(config, launch, birth, token, &mut self.stamps, io)
            .map_err(AddError::Io)?;
        self.panes.push(pane);
        Ok(())
    }

    pub(crate) fn in_runtime<'a>(
        &'a self,
        runtime: &'a RuntimeKey,
    ) -> impl Iterator<Item = &'a Pane> {
        self.panes
            .iter()
            .filter(move |pane| pane.runtime() == Some(runtime))
    }

    pub(crate) fn is_in(&self, id: PaneId, runtime: &RuntimeKey) -> bool {
        self.find(id)
            .is_some_and(|pane| pane.runtime() == Some(runtime))
    }

    pub(crate) fn any_in(&self, runtime: &RuntimeKey) -> bool {
        self.in_runtime(runtime).next().is_some()
    }

    pub(crate) fn remove(
        &mut self,
        id: PaneId,
        (terminal, page): (Duration, Duration),
        io: &mut Io<'_>,
    ) {
        if let Some(at) = self.panes.iter().position(|pane| pane.id() == id) {
            let mut pane = self.panes.remove(at);
            pane.shutdown(io);
            let body = pane.into_body();
            let escalation = match &body {
                Body::Terminal { .. } => terminal,
                Body::Page { .. } => page,
            };
            self.removed.push(Ending {
                body,
                stage: EndingStage::Hanging {
                    due: Instant::now() + escalation,
                },
            });
            self.arm_escalation(io.poll);
        }
    }

    pub(crate) fn shutdown(&mut self, escalation: (Duration, Duration), io: &mut Io<'_>) {
        let ids: Vec<_> = self.panes.iter().map(Pane::id).collect();
        for id in ids {
            self.remove(id, escalation, io);
        }
    }

    pub(crate) fn kill(&self) -> io::Result<()> {
        for pane in &self.panes {
            pane.kill()?;
        }
        for ending in &self.removed {
            ending.body.kill()?;
        }
        Ok(())
    }

    fn arm_escalation(&mut self, poll: &mut Poll) {
        let due = self
            .removed
            .iter()
            .filter_map(|ending| match ending.stage {
                EndingStage::Hanging { due } => Some(due),
                EndingStage::Killed => None,
            })
            .min();
        match due {
            Some(due) => {
                let timer = *self.escalation.get_or_insert_with(|| poll.timer());
                let _ = poll.start(timer, due.saturating_duration_since(Instant::now()), None);
            }
            None => {
                if let Some(timer) = self.escalation {
                    poll.stop(timer);
                }
            }
        }
    }

    pub(crate) fn is_escalation(&self, timer: Timer) -> bool {
        self.escalation == Some(timer)
    }

    pub(crate) fn has_ending(&self) -> bool {
        !self.removed.is_empty()
    }

    pub(crate) fn reap(&mut self, io: &mut Io<'_>) -> io::Result<()> {
        let now = Instant::now();
        let mut at = 0;
        while at < self.removed.len() {
            let ending = &mut self.removed[at];
            if matches!(ending.stage, EndingStage::Hanging { due } if due <= now) {
                ending.body.kill()?;
                ending.stage = EndingStage::Killed;
            }
            let ended = match &mut ending.body {
                Body::Terminal { proc, .. } => {
                    proc.reap(io)?;
                    proc.life() == Life::Reaped
                }
                Body::Page { process, .. } => process.peek_exit()?.is_some(),
            };
            if ended {
                let ending = self.removed.swap_remove(at);
                if let Body::Page { process, .. } = ending.body {
                    process.kill()?;
                    process.reap()?;
                }
            } else {
                at += 1;
            }
        }
        self.arm_escalation(io.poll);
        Ok(())
    }
}

verus! {

#[verifier::external_type_specification]
#[allow(dead_code, unreachable_pub)]
pub struct ExClose(Close);

#[derive(Debug, Clone, Copy)]
pub(crate) enum Condition {
    Live,
    Dead { at: u64 },
    Failed { at: u64 },
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Seen {
    pub(crate) id: u64,
    pub(crate) condition: Condition,
    pub(crate) parent: Option<u64>,
    pub(crate) close: Close,
    pub(crate) shown: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Standing {
    Live,
    Dead,
    Gone,
}

#[verifier::opaque]
pub(crate) closed spec fn standing_at(rows: Seq<Seen>, id: u64) -> Standing {
    if exists|i: int| 0 <= i < rows.len() && #[trigger] rows[i].id == id {
        let i = choose|i: int| 0 <= i < rows.len() && #[trigger] rows[i].id == id
            && forall|j: int| 0 <= j < i ==> #[trigger] rows[j].id != id;
        if rows[i].condition is Live { Standing::Live } else { Standing::Dead }
    } else {
        Standing::Gone
    }
}

pub(crate) fn standing(rows: &[Seen], id: u64) -> (out: Standing)
    ensures out == standing_at(rows@, id),
{
    reveal(standing_at);
    let mut i = 0;
    while i < rows.len()
        invariant i <= rows@.len(), forall|j: int| 0 <= j < i ==> #[trigger] rows@[j].id != id,
        decreases rows@.len() - i,
    {
        if rows[i].id == id {
            reveal(standing_at);
            assert(rows@[i as int].id == id);
            return if matches!(rows[i].condition, Condition::Live) { Standing::Live } else { Standing::Dead };
        }
        i += 1;
    }
    Standing::Gone
}

spec fn orphan(rows: Seq<Seen>, row: Seen) -> bool {
    match row.parent {
        None => false,
        Some(parent) => standing_at(rows, parent) != Standing::Live,
    }
}

spec fn lingers(row: Seen) -> bool {
    row.close == Close::OnExit && !(row.condition is Live)
}

fn is_orphan(rows: &[Seen], row: &Seen) -> (out: bool)
    ensures out == orphan(rows@, *row),
{
    match row.parent {
        None => false,
        Some(parent) => !matches!(standing(rows, parent), Standing::Live),
    }
}

fn needs_grace(rows: &[Seen]) -> (out: bool)
    ensures out <==> exists|i: int| 0 <= i < rows@.len() && lingers(#[trigger] rows@[i]) && !orphan(rows@, rows@[i]),
{
    let mut i = 0;
    while i < rows.len()
        invariant i <= rows@.len(),
            forall|j: int| 0 <= j < i ==> !lingers(#[trigger] rows@[j]) || orphan(rows@, rows@[j]),
        decreases rows@.len() - i,
    {
        let row = &rows[i];
        if matches!(row.close, Close::OnExit) && !matches!(row.condition, Condition::Live) && !is_orphan(rows, row) {
            assert(lingers(rows@[i as int]) && !orphan(rows@, rows@[i as int]));
            return true;
        }
        i += 1;
    }
    false
}

spec fn age(now: u64, row: Seen) -> int {
    match row.condition {
        Condition::Live => 0,
        Condition::Dead { at } | Condition::Failed { at } => if at <= now { now - at } else { 0 },
    }
}

spec fn removed(rows: Seq<Seen>, row: Seen, now: u64, grace: u128) -> bool {
    orphan(rows, row) || row.close == Close::Exit && row.condition is Dead
        || lingers(row) && !row.shown && age(now, row) >= grace
}

spec fn due(rows: Seq<Seen>, row: Seen, now: u64, grace: u128) -> Option<u128> {
    if lingers(row) && !orphan(rows, row) && age(now, row) < grace {
        Some((grace - age(now, row)) as u128)
    } else {
        None
    }
}

spec fn removed_prefix(rows: Seq<Seen>, i: nat, now: u64, grace: u128) -> Seq<u64>
    decreases i,
{
    if i == 0 { Seq::empty() } else {
        let prior = removed_prefix(rows, (i - 1) as nat, now, grace);
        if removed(rows, rows[i - 1], now, grace) { prior.push(rows[i - 1].id) } else { prior }
    }
}

spec fn earliest(rows: Seq<Seen>, i: nat, now: u64, grace: u128, next: Option<u128>) -> bool {
    match next {
        None => forall|j: int| 0 <= j < i ==> #[trigger] due(rows, rows[j], now, grace) is None,
        Some(n) => {
            &&& n > 0
            &&& exists|j: int| 0 <= j < i && #[trigger] due(rows, rows[j], now, grace) == Some(n)
            &&& forall|j: int| 0 <= j < i && #[trigger] due(rows, rows[j], now, grace) is Some
                ==> n <= due(rows, rows[j], now, grace)->Some_0
        },
    }
}

proof fn extend_earliest(rows: Seq<Seen>, i: nat, now: u64, grace: u128, prior: Option<u128>, next: Option<u128>)
    requires i < rows.len(), earliest(rows, i, now, grace, prior),
        ({
            let current = due(rows, rows[i as int], now, grace);
            &&& next is None <==> prior is None && current is None
            &&& next is Some ==> {
                &&& next == prior || next == current
                &&& prior is Some ==> next->Some_0 <= prior->Some_0
                &&& current is Some ==> next->Some_0 <= current->Some_0
            }
        }),
    ensures earliest(rows, i + 1, now, grace, next),
{
    let current = due(rows, rows[i as int], now, grace);
    match next {
        None => {
            assert forall|j: int| 0 <= j < i + 1 implies #[trigger] due(rows, rows[j], now, grace) is None by {
                if j == i { assert(current is None); }
            }
        }
        Some(n) => {
            if current == Some(n) {
                assert(n > 0);
                assert(due(rows, rows[i as int], now, grace) == Some(n));
            } else {
                assert(prior == Some(n));
            }
            assert forall|j: int| 0 <= j < i + 1 && #[trigger] due(rows, rows[j], now, grace) is Some
                implies n <= due(rows, rows[j], now, grace)->Some_0 by {
                if j < i {
                    assert(prior is Some);
                    assert(prior->Some_0 <= due(rows, rows[j], now, grace)->Some_0);
                }
            }
        }
    }
}

fn sweep_plan(rows: &[Seen], now: u64, grace: u128) -> (out: (Vec<u64>, Option<u128>))
    ensures out.0@ == removed_prefix(rows@, rows@.len(), now, grace),
        earliest(rows@, rows@.len(), now, grace, out.1),
        out.1 is None <==> forall|j: int| 0 <= j < rows@.len() ==> #[trigger] due(rows@, rows@[j], now, grace) is None,
{
    let mut panes = Vec::new();
    let mut next = None;
    let mut i = 0;
    while i < rows.len()
        invariant i <= rows@.len(), panes@ == removed_prefix(rows@, i as nat, now, grace),
            earliest(rows@, i as nat, now, grace, next),
        decreases rows@.len() - i,
    {
        let row = &rows[i];
        let mut remove = is_orphan(rows, row) || (matches!(row.close, Close::Exit) && matches!(row.condition, Condition::Dead { .. }));
        let mut remaining = None;
        if !remove && matches!(row.close, Close::OnExit) {
            match row.condition {
                Condition::Dead { at } | Condition::Failed { at } => {
                    let age = now.saturating_sub(at) as u128;
                    if age < grace {
                        remaining = Some(grace - age);
                    } else {
                        remove = !row.shown;
                    }
                }
                Condition::Live => {}
            }
        }
        assert(remove == removed(rows@, *row, now, grace));
        assert(remaining == due(rows@, *row, now, grace));
        let ghost prior = next;
        if let Some(left) = remaining {
            next = Some(match next { Some(n) if n < left => n, _ => left });
        }
        proof { extend_earliest(rows@, i as nat, now, grace, prior, next); }
        if remove {
            panes.push(row.id);
        }
        i += 1;
    }
    (panes, next)
}

}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Swept {
    pub(crate) removed: Vec<PaneId>,
    pub(crate) next: Option<Duration>,
}

pub(crate) fn sweep(panes: &[Seen], now: Mono, linger: impl FnOnce() -> Duration) -> Swept {
    let grace = if needs_grace(panes) {
        linger().as_nanos()
    } else {
        0
    };
    let (removed, next) = sweep_plan(panes, now.nanos(), grace);
    Swept {
        removed: removed.into_iter().map(PaneId::new).collect(),
        next: next
            .map(|ns| Duration::new((ns / 1_000_000_000) as u64, (ns % 1_000_000_000) as u32)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ko_wire::protocol::BUILD;
    use std::path::PathBuf;

    fn settings() -> Settings {
        config().settings(&ko_config::server::Server::default())
    }

    fn config() -> Config {
        Config {
            allow_uid: None,
            dir: PathBuf::from("/tmp"),
            socket: PathBuf::from("/tmp/ko/socket"),
            pane_exe: PathBuf::from("/nonexistent/ko-pane"),
            terminfo: PathBuf::from("/share/terminfo"),
            nvim_data: None,
            default_shell: PathBuf::from("/bin/sh"),
            exe: PathBuf::from("/bin/ko"),
            bin_dir: None,
            media: Vec::new(),
            env: vec![
                b"TERM=dumb".to_vec(),
                b"HOME=/home".to_vec(),
                b"LANG=C".to_vec(),
            ],
            cwd: PathBuf::from("/"),
            hostname: String::new(),
            stop_escalation: crate::config::STOP_ESCALATION,
            page_escalation: crate::config::PAGE_ESCALATION,
            clipboard_wait: crate::config::CLIPBOARD_WAIT,
            message_ack: crate::config::MESSAGE_ACK,
            view_queue: crate::config::ViewQueue::default(),
            runtimes: crate::config::RuntimesConfig {
                exec_wait: crate::config::RUNTIME_EXEC_WAIT,
                command_kind: false,
            },
            file: PathBuf::from("/tmp/config.yaml"),
            diagnostics: crate::config::Diagnostics::Disabled,
        }
    }

    const NOW: u64 = 1_000_000_000_000;
    const GRACE: Duration = Duration::from_secs(1);

    fn seen(id: u64, parent: Option<u64>, close: Close, condition: Condition) -> Seen {
        Seen {
            id,
            condition,
            parent,
            close,
            shown: false,
        }
    }

    fn dead(secs_ago: u64) -> Condition {
        Condition::Dead {
            at: NOW - secs_ago * 1_000_000_000,
        }
    }

    fn removed(panes: &[Seen]) -> Vec<u64> {
        sweep(panes, Mono::from_nanos(NOW), || GRACE)
            .removed
            .iter()
            .map(|pane| {
                pane.to_string()
                    .trim_start_matches("pane_")
                    .parse()
                    .unwrap()
            })
            .collect()
    }

    #[test]
    fn the_sweep_removes_a_lingered_on_exit_pane_and_a_pane_whose_parent_is_gone_or_dead() {
        let live = Condition::Live;
        let panes = [
            seen(1, None, Close::OnExit, dead(5)),
            seen(2, None, Close::Keep, dead(5)),
            seen(3, None, Close::OnExit, dead(0)),
            seen(4, None, Close::Keep, live),
            seen(5, Some(4), Close::Keep, live),
            seen(6, Some(2), Close::Keep, live),
            seen(7, Some(9), Close::Keep, dead(0)),
        ];
        assert_eq!(removed(&panes), [1, 6, 7]);
        assert_eq!(
            sweep(&panes, Mono::from_nanos(NOW), || GRACE).next,
            Some(GRACE),
            "the young on_exit pane is due when its grace ends"
        );
        let shown = Seen {
            shown: true,
            ..seen(1, None, Close::OnExit, dead(5))
        };
        assert_eq!(
            removed(std::slice::from_ref(&shown)),
            Vec::<u64>::new(),
            "a shown pane stays"
        );
        let focused = [
            Seen {
                shown: true,
                ..seen(10, Some(2), Close::Keep, live)
            },
            Seen {
                shown: true,
                ..seen(11, Some(2), Close::OnExit, dead(0))
            },
            shown,
        ];
        assert_eq!(removed(&focused), [10, 11]);
        assert_eq!(
            sweep(&focused[..2], Mono::from_nanos(NOW), || GRACE).next,
            None
        );
        assert_eq!(standing(&panes, 2), Standing::Dead);
        assert_eq!(standing(&panes, 4), Standing::Live);
        assert_eq!(standing(&panes, 8), Standing::Gone);
    }

    #[test]
    fn exit_removes_focused_dead_panes_but_keeps_failed_starts() {
        let panes = [
            Seen {
                shown: true,
                ..seen(1, None, Close::Exit, dead(0))
            },
            seen(2, None, Close::Exit, Condition::Failed { at: NOW }),
            seen(3, None, Close::Exit, Condition::Live),
            seen(4, None, Close::Keep, dead(0)),
            seen(5, None, Close::OnExit, dead(0)),
        ];
        assert_eq!(removed(&panes), [1]);
        assert_eq!(standing(&panes, 2), Standing::Dead);
    }

    #[test]
    fn the_sweep_uses_the_earliest_deadline_even_when_shown() {
        let focused = Seen {
            shown: true,
            ..seen(
                1,
                None,
                Close::OnExit,
                Condition::Dead {
                    at: NOW - 750_000_000,
                },
            )
        };
        let future = seen(2, None, Close::OnExit, Condition::Failed { at: NOW + 1 });
        let panes = [
            future,
            focused,
            seen(
                3,
                None,
                Close::OnExit,
                Condition::Failed {
                    at: NOW - 500_000_000,
                },
            ),
            seen(4, None, Close::OnExit, dead(1)),
        ];
        let result = sweep(&panes, Mono::from_nanos(NOW), || GRACE);
        assert_eq!(result.removed, [PaneId::new(4)]);
        assert_eq!(result.next, Some(Duration::from_millis(250)));
        let result = sweep(&[future], Mono::from_nanos(NOW), || GRACE);
        assert_eq!(result.next, Some(GRACE));
        assert_eq!(result.removed, []);
    }

    #[test]
    fn the_sweep_reads_the_linger_once_and_only_for_a_dead_on_exit_pane() {
        let reads = std::cell::Cell::new(0);
        let read = || {
            reads.set(reads.get() + 1);
            GRACE
        };
        let idle = [
            seen(1, None, Close::OnExit, Condition::Live),
            seen(2, None, Close::Keep, dead(5)),
            seen(3, Some(99), Close::OnExit, dead(5)),
        ];
        sweep(&idle, Mono::from_nanos(NOW), read);
        assert_eq!(reads.get(), 0);
        let two = [
            seen(1, None, Close::OnExit, dead(5)),
            seen(2, None, Close::OnExit, dead(0)),
        ];
        sweep(&two, Mono::from_nanos(NOW), read);
        assert_eq!(reads.get(), 1);
    }

    fn token() -> PaneToken {
        PaneToken::try_from("0123456789abcdef0123456789abcdef".to_owned()).unwrap()
    }

    #[test]
    fn the_forced_variables_override_the_request_and_the_inherited_environment() {
        let requested = [("TERM", "vt100"), ("LANG", "en")].map(|(name, value)| Variable {
            name: name.to_owned(),
            value: value.to_owned(),
        });
        let env: Vec<String> = environment(
            &config(),
            Path::new("/bin/sh"),
            PaneId::new(3),
            &token(),
            &requested,
            false,
        )
        .into_iter()
        .map(|entry| String::from_utf8(entry).unwrap())
        .collect();
        assert_eq!(
            env,
            [
                "TERM=xterm-ghostty".to_owned(),
                "TERM_PROGRAM=ko".to_owned(),
                format!("TERM_PROGRAM_VERSION={BUILD}"),
                "TERMINFO_DIRS=/share/terminfo:".to_owned(),
                "KO_SOCKET=/tmp/ko/socket".to_owned(),
                "KO_PANE=pane_3".to_owned(),
                format!("KO_PANE_TOKEN={}", token()),
                "KO_SHELL=/bin/sh".to_owned(),
                "LANG=en".to_owned(),
                "SSH_AUTH_SOCK=/tmp/agent.sock".to_owned(),
                "HOME=/home".to_owned(),
            ]
        );
    }

    #[test]
    fn nvim_data_extends_or_preserves_the_inherited_environment() {
        for (plugin, inherited, requested, expected) in [
            (
                true,
                Some("/custom"),
                Some("/request"),
                Some("/ko/share/ko:/request"),
            ),
            (
                true,
                None,
                None,
                Some("/ko/share/ko:/usr/local/share:/usr/share"),
            ),
            (
                true,
                Some(""),
                None,
                Some("/ko/share/ko:/usr/local/share:/usr/share"),
            ),
            (true, Some("/custom"), None, Some("/ko/share/ko:/custom")),
            (false, Some("/custom"), None, Some("/custom")),
            (false, None, None, None),
        ] {
            let mut config = config();
            config.nvim_data = plugin.then(|| PathBuf::from("/ko/share/ko"));
            config.env = inherited
                .map(|value| vec![format!("XDG_DATA_DIRS={value}").into_bytes()])
                .unwrap_or_default();
            let requested: Vec<Variable> = requested
                .map(|value| Variable {
                    name: "XDG_DATA_DIRS".to_owned(),
                    value: value.to_owned(),
                })
                .into_iter()
                .collect();
            let env = environment(
                &config,
                Path::new("/bin/sh"),
                PaneId::new(3),
                &token(),
                &requested,
                false,
            );
            let values: Vec<&[u8]> = env
                .iter()
                .filter_map(|entry| entry.strip_prefix(b"XDG_DATA_DIRS="))
                .collect();
            assert_eq!(
                values,
                expected
                    .map(|value| vec![value.as_bytes()])
                    .unwrap_or_default()
            );
        }
        assert_eq!(
            crate::config::nvim_data_of(Path::new("/nonexistent/bin/ko")),
            None
        );
    }

    #[test]
    fn a_requested_ssh_auth_sock_wins_over_the_default_agent_socket() {
        let requested = [Variable {
            name: "SSH_AUTH_SOCK".to_owned(),
            value: "/mine".to_owned(),
        }];
        let env: Vec<String> = environment(
            &config(),
            Path::new("/bin/sh"),
            PaneId::new(3),
            &token(),
            &requested,
            false,
        )
        .into_iter()
        .map(|entry| String::from_utf8(entry).unwrap())
        .filter(|entry| entry.starts_with("SSH_AUTH_SOCK"))
        .collect();
        assert_eq!(env, ["SSH_AUTH_SOCK=/mine".to_owned()]);
    }

    #[test]
    fn a_request_is_checked_before_anything_starts() {
        let mut panes = Panes::default();
        let mut poll = ko_sys::event::Poll::new();
        let mut events = Vec::new();
        let mut io = Io {
            poll: &mut poll,
            events: &mut events,
            sink: &mut crate::pane_proc::discard,
        };
        let request = |command: Option<Command>, env: &[(&str, &str)]| CreatePane {
            cwd: None,
            command,
            env: env
                .iter()
                .map(|(name, value)| Variable {
                    name: (*name).to_owned(),
                    value: (*value).to_owned(),
                })
                .collect(),
            vars: Default::default(),
            parent: None,
            close: Default::default(),
            fixed_title: None,
            close_confirm: Default::default(),
            runtime: None,
        };
        let argv = |argv: &[&str]| {
            Some(Command::Argv {
                argv: argv.iter().map(|a| (*a).to_owned()).collect(),
            })
        };
        let cases = [
            (
                "/",
                request(argv(&["sh"]), &[]),
                "command executable must be absolute",
            ),
            (
                "/",
                request(argv(&["/bin/sh", "a\0b"]), &[]),
                "NUL in pane request",
            ),
            (
                "/nonexistent",
                request(None, &[]),
                "cwd must be a directory",
            ),
            ("/etc/hosts", request(None, &[]), "cwd must be a directory"),
            ("/", request(None, &[("A=B", "c")]), "invalid environment"),
            ("/", request(None, &[("", "c")]), "invalid environment"),
        ];
        let add = |panes: &mut Panes, io: &mut Io<'_>, (cwd, request): (&str, &CreatePane)| {
            let program = program(
                &config(),
                Path::new("/bin/sh"),
                request,
                Start::Host {
                    cwd: Some(Path::new(cwd)),
                    routed: None,
                },
            )?;
            let birth = Birth {
                launch: LaunchKind::Terminal {
                    webview_supported: false,
                },
                vars: Default::default(),
                parent: None,
                close: Default::default(),
                fixed_title: None,
                close_confirm: Default::default(),
                destination: crate::pane::Destination::Host,
                program,
            };
            panes.add(
                &config(),
                &settings(),
                PaneId::new(1),
                Size::DEFAULT,
                birth,
                io,
            )
        };
        for (cwd, request, message) in cases {
            let refused = add(&mut panes, &mut io, (cwd, &request)).unwrap_err();
            assert_eq!(refused.to_string(), message);
        }
        let spawned = add(&mut panes, &mut io, ("/", &request(None, &[])));
        assert!(matches!(spawned, Err(AddError::Io(_))));
        assert!(panes.iter().next().is_none());
    }

    #[test]
    fn koa_option_values_are_single_arguments() {
        let mut config = config();
        config.bin_dir = Some(PathBuf::from("/ignored"));
        for name in ["--browser", "--help"] {
            let request = CreatePane {
                command: Some(Command::Koa {
                    start: KoaStart::New {
                        session_id: Some("-id".to_owned()),
                    },
                    name: Some(name.to_owned()),
                    model: Some("-x".to_owned()),
                    browser: false,
                }),
                cwd: None,
                env: Vec::new(),
                vars: Default::default(),
                parent: None,
                close: Default::default(),
                fixed_title: None,
                close_confirm: Default::default(),
                runtime: None,
            };
            let wrap = |inner: Option<&[Vec<u8>]>| inner.unwrap_or_default().to_vec();
            let host = program(
                &config,
                Path::new("/bin/sh"),
                &request,
                Start::Host {
                    cwd: None,
                    routed: None,
                },
            )
            .unwrap();
            let mut expected = vec![b"koa".to_vec()];
            expected.extend(
                ["--session-id=-id", &format!("--name={name}"), "--model=-x"]
                    .map(|arg| arg.as_bytes().to_vec()),
            );
            assert_eq!(host.record, expected);
            assert_eq!(
                host.argv,
                [
                    vec![
                        config.exe.as_os_str().as_encoded_bytes().to_vec(),
                        b"shell".to_vec(),
                        b"--".to_vec()
                    ],
                    expected
                ]
                .concat()
            );
            let made = program(
                &config,
                Path::new("/bin/sh"),
                &request,
                Start::Runtime {
                    cwd: &crate::runtime::pane::Dir::Default,
                    wrap: &wrap,
                },
            )
            .unwrap();
            assert_eq!(
                made.record,
                [
                    "koa",
                    "--session-id=-id",
                    &format!("--name={name}"),
                    "--model=-x"
                ]
                .map(|arg| arg.as_bytes().to_vec())
            );
        }
    }

    #[test]
    fn a_runtime_pane_records_the_command_that_was_asked_for_and_runs_the_wrapper() {
        let request = CreatePane {
            cwd: None,
            command: Some(Command::Shell {
                command: "echo hi".to_owned(),
            }),
            env: Vec::new(),
            vars: Default::default(),
            parent: None,
            close: Default::default(),
            fixed_title: None,
            close_confirm: Default::default(),
            runtime: None,
        };
        let wrap = |inner: Option<&[Vec<u8>]>| {
            let mut argv = vec![b"/bin/ko".to_vec(), b"runtime-exec".to_vec()];
            argv.extend(inner.unwrap_or_default().iter().cloned());
            argv
        };
        let program = program(
            &config(),
            Path::new("/bin/sh"),
            &request,
            Start::Runtime {
                cwd: &crate::runtime::pane::Dir::Default,
                wrap: &wrap,
            },
        )
        .unwrap();
        let text = |argv: &[Vec<u8>]| {
            argv.iter()
                .map(|arg| String::from_utf8_lossy(arg).into_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(text(&program.record), ["/bin/sh", "-c", "echo hi"]);
        assert_eq!(
            text(&program.argv),
            ["/bin/ko", "runtime-exec", "/bin/sh", "-c", "echo hi"]
        );
        assert_eq!(
            program.cwd,
            crate::runtime::pane::Dir::Default,
            "no runtime directory was resolved"
        );
    }
}
