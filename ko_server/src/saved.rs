use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use ko_config::values::{AbsPath, RuntimeName};
use ko_sys::event::{Poll, Timer};
use ko_wire::ids::{IdSpace, Name, PaneId, SessionId};
use ko_wire::protocol::{self, CloseConfirm, ClosedSession, Command, OpenSession, RuntimeSource};
use serde::{Deserialize, Serialize};

use crate::layout::{Document, Ids};
use crate::pane::{Body, Pane};
use crate::panes::Panes;

const SAVE_DELAY: Duration = Duration::from_millis(200);
const EXIT_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Saved {
    pub(crate) session: OpenSession,
    pub(crate) panes: Vec<SavedPane>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SavedPane {
    pub(crate) id: PaneId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cwd: Option<AbsPath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) runtime: Option<RuntimeName>,
    pub(crate) body: SavedBody,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum SavedBody {
    Terminal {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resume: Option<SavedCommand>,
    },
    Page {
        command: Command,
        page: protocol::webview::PageLocation,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fixed_title: Option<Name>,
        close_confirm: CloseConfirm,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct SavedCommand {
    pub(crate) argv: ko_pane_wire::resume::ResumeArgv,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cwd: Option<ko_pane_wire::resume::ResumeDir>,
}

#[derive(Debug)]
pub(crate) struct RestoredPane {
    pub(crate) id: PaneId,
    pub(crate) cwd: Option<AbsPath>,
    pub(crate) runtime: Option<RuntimeName>,
    pub(crate) body: RestoredBody,
}

#[derive(Debug)]
pub(crate) struct PreparedResume {
    pub(crate) path: PathBuf,
    pub(crate) cwd: Option<ko_pane_wire::resume::ResumeDir>,
}

#[derive(Debug)]
pub(crate) enum RestoredBody {
    Terminal {
        resume: Option<PreparedResume>,
    },
    Page {
        command: Command,
        page: protocol::webview::PageLocation,
        fixed_title: Option<Name>,
        close_confirm: CloseConfirm,
    },
}

impl Saved {
    fn validate(&self) -> Result<(), String> {
        let ids: BTreeSet<_> = self.session.panes().into_iter().collect();
        let records: BTreeSet<_> = self.panes.iter().map(|pane| pane.id).collect();
        if ids != records || records.len() != self.panes.len() {
            return Err("pane records do not match the layout".to_owned());
        }
        for pane in &self.panes {
            if let SavedBody::Page { command, .. } = &pane.body {
                match command {
                    Command::Page { argv } if protocol::invalid_argv(argv).is_none() => {}
                    Command::Koa { browser: false, .. } => {}
                    _ => return Err("invalid saved page command".to_owned()),
                }
            }
        }
        let mut document = Document::restore(vec![self.closed()], self.high())?;
        document
            .open(self.session.clone())
            .map_err(|error| format!("invalid layout: {error:?}"))?;
        Ok(())
    }

    fn closed(&self) -> ClosedSession {
        ClosedSession {
            id: self.session.id,
            name: self.session.name.clone(),
            windows: self
                .session
                .windows
                .iter()
                .map(|window| window.name.clone())
                .collect(),
        }
    }

    fn high(&self) -> (u64, u64, u64) {
        (
            self.session.id.number(),
            self.session
                .windows
                .iter()
                .map(|window| window.id.number())
                .max()
                .unwrap_or(0),
            self.panes
                .iter()
                .map(|pane| pane.id.number())
                .chain(self.session.panes().into_iter().map(PaneId::number))
                .max()
                .unwrap_or(0),
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Cause {
    Change,
    Exit,
}

impl Cause {
    fn delay(self) -> Duration {
        match self {
            Cause::Change => SAVE_DELAY,
            Cause::Exit => EXIT_GRACE,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    Scan,
    Quarantine,
    Write,
    Delete,
    Open,
}

#[derive(Debug)]
pub struct Failure {
    pub path: PathBuf,
    pub operation: Operation,
    pub message: String,
}

#[derive(Debug)]
struct Entry {
    written: Option<Vec<u8>>,
    pending: Option<Timer>,
}

impl Entry {
    fn write(&mut self, path: &Path, bytes: Vec<u8>) -> io::Result<()> {
        if self.written.as_ref() != Some(&bytes) || !path.exists() {
            replace(path, &bytes)?;
            self.written = Some(bytes);
        }
        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct IdState {
    id_space: IdSpace,
    next: Ids,
}

#[derive(Debug)]
pub(crate) struct Store {
    id_space: IdSpace,
    root: PathBuf,
    state: Status,
}

#[derive(Debug)]
enum Status {
    Disabled,
    Running {
        entries: BTreeMap<SessionId, Entry>,
        order: Vec<SessionId>,
        order_pending: Option<Timer>,
        ids_written: Option<Ids>,
        ids_pending: Option<Timer>,
        timers: HashMap<Timer, Pending>,
    },
    Frozen,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pending {
    Session { id: SessionId },
    Order,
    Ids,
}

fn private(path: &Path, directory: bool) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if meta.uid() != ko_sys::sock::uid()
        || meta.mode() & 0o077 != 0
        || if directory {
            !meta.is_dir()
        } else {
            !meta.is_file()
        }
    {
        return Err(io::Error::other(
            "not a private owned regular file or directory",
        ));
    }
    Ok(())
}

fn directory(path: &Path) -> io::Result<()> {
    match DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => private(path, true),
        Err(error) => Err(error),
    }
}

fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if path.exists() || fs::symlink_metadata(path).is_ok() {
        private(path, false)?;
    }
    let mut temporary = path.as_os_str().to_os_string();
    temporary.push(".tmp");
    let temp = PathBuf::from(temporary);
    if fs::symlink_metadata(&temp).is_ok() {
        private(&temp, false)?;
        fs::remove_file(&temp)?;
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    let result = file.write_all(bytes).and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn quarantine(path: &Path, reason: impl ToString, failures: &mut Vec<Failure>) {
    failures.push(Failure {
        path: path.to_path_buf(),
        operation: Operation::Quarantine,
        message: reason.to_string(),
    });
    if let Err(error) = fs::rename(path, path.with_file_name("layout.bad")) {
        failures.push(Failure {
            path: path.to_path_buf(),
            operation: Operation::Quarantine,
            message: error.to_string(),
        });
    }
}

fn load(path: &Path, id: SessionId) -> Result<(Saved, Vec<u8>), Failure> {
    private(path, true).map_err(|error| Failure {
        path: path.to_path_buf(),
        operation: Operation::Scan,
        message: error.to_string(),
    })?;
    let file = path.join("layout.json");
    let loaded = (|| -> Result<(Saved, Vec<u8>), String> {
        if fs::symlink_metadata(path.join("layout.restoring")).is_ok() {
            return Err("unfinished restore".to_owned());
        }
        private(&file, false).map_err(|error| error.to_string())?;
        let bytes = fs::read(&file).map_err(|error| error.to_string())?;
        let saved: Saved = protocol::decode(&bytes).map_err(|error| error.to_string())?;
        if saved.session.id != id {
            return Err("session id differs from directory".to_owned());
        }
        saved.validate()?;
        Ok((saved, bytes))
    })();
    loaded.map_err(|message| Failure {
        path: file,
        operation: Operation::Quarantine,
        message,
    })
}

fn quarantine_entry(path: &Path, reason: impl ToString, failures: &mut Vec<Failure>) {
    let newest = ["layout.bad", "layout.restoring", "layout.json"]
        .into_iter()
        .enumerate()
        .filter_map(|(at, name)| {
            let file = path.join(name);
            let modified = fs::symlink_metadata(&file).ok()?.modified().ok()?;
            Some((modified, at, file))
        })
        .max()
        .map(|(_, _, file)| file);
    if let Some(file) = newest {
        quarantine(&file, reason, failures);
    }
    for name in ["layout.json", "layout.restoring"] {
        let file = path.join(name);
        if let Err(error) = fs::remove_file(&file)
            && error.kind() != io::ErrorKind::NotFound
        {
            failures.push(Failure {
                path: file,
                operation: Operation::Quarantine,
                message: error.to_string(),
            });
        }
    }
}

impl Store {
    pub(crate) fn scan(
        root: &Path,
        enabled: bool,
        fresh: IdSpace,
    ) -> (Store, Document, Vec<Failure>) {
        let root = root.join("sessions");
        if !enabled {
            return (
                Store {
                    id_space: fresh,
                    root,
                    state: Status::Disabled,
                },
                Document::new(),
                vec![],
            );
        }
        let mut failures = vec![];
        let mut accepted = BTreeMap::new();
        let mut entries = BTreeMap::new();
        let mut order = vec![];
        let mut high = (0, 0, 0);
        let mut windows = BTreeSet::new();
        let mut panes = BTreeSet::new();
        let mut id_state: Option<IdState> = None;
        let scanned = (|| -> io::Result<()> {
            directory(&root)?;
            let identity = root.join("id-space.json");
            if fs::symlink_metadata(&identity).is_ok() {
                match private(&identity, false)
                    .and_then(|()| fs::read(&identity))
                    .and_then(|bytes| protocol::decode(&bytes).map_err(io::Error::other))
                {
                    Ok(decoded) => id_state = Some(decoded),
                    Err(error) => {
                        failures.push(Failure {
                            path: identity.clone(),
                            operation: Operation::Scan,
                            message: error.to_string(),
                        });
                        if let Err(error) = fs::rename(&identity, identity.with_extension("bad")) {
                            failures.push(Failure {
                                path: identity,
                                operation: Operation::Quarantine,
                                message: error.to_string(),
                            });
                        }
                    }
                }
            }
            let order_path = root.join("order");
            if fs::symlink_metadata(&order_path).is_ok() {
                match private(&order_path, false)
                    .and_then(|()| fs::read(&order_path))
                    .and_then(|bytes| protocol::decode(&bytes).map_err(io::Error::other))
                {
                    Ok(decoded) => order = decoded,
                    Err(error) => failures.push(Failure {
                        path: order_path,
                        operation: Operation::Scan,
                        message: error.to_string(),
                    }),
                }
            }
            let mut paths: Vec<_> = fs::read_dir(&root)?
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with("session_"))
                })
                .collect();
            paths.sort_by_key(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .and_then(|name| name.parse::<SessionId>().ok())
            });
            for path in paths {
                let file = path.join("layout.json");
                let marker = path.join("layout.restoring");
                if fs::symlink_metadata(&file).is_err() && fs::symlink_metadata(&marker).is_err() {
                    if let Err(error) = private(&path, true) {
                        failures.push(Failure {
                            path,
                            operation: Operation::Scan,
                            message: error.to_string(),
                        });
                    }
                    continue;
                }
                let loaded = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .and_then(|name| name.parse::<SessionId>().ok())
                    .ok_or_else(|| Failure {
                        path: path.clone(),
                        operation: Operation::Scan,
                        message: "invalid session directory".to_owned(),
                    })
                    .and_then(|id| load(&path, id))
                    .and_then(|(saved, bytes)| {
                        if accepted.contains_key(&saved.session.id)
                            || saved
                                .session
                                .windows
                                .iter()
                                .any(|window| windows.contains(&window.id))
                            || saved.panes.iter().any(|pane| panes.contains(&pane.id))
                        {
                            return Err(Failure {
                                path: file.clone(),
                                operation: Operation::Quarantine,
                                message: "duplicate saved id".to_owned(),
                            });
                        }
                        Ok((saved, bytes))
                    });
                match loaded {
                    Ok((saved, bytes)) => {
                        let maxima = saved.high();
                        high = (
                            high.0.max(maxima.0),
                            high.1.max(maxima.1),
                            high.2.max(maxima.2),
                        );
                        windows.extend(saved.session.windows.iter().map(|window| window.id));
                        panes.extend(saved.panes.iter().map(|pane| pane.id));
                        entries.insert(
                            saved.session.id,
                            Entry {
                                written: Some(bytes),
                                pending: None,
                            },
                        );
                        accepted.insert(saved.session.id, saved.closed());
                    }
                    Err(failure) => {
                        if failure.operation == Operation::Scan {
                            failures.push(failure);
                        } else if fs::symlink_metadata(&marker).is_ok() {
                            quarantine_entry(&path, failure.message, &mut failures);
                        } else {
                            quarantine(&file, failure.message, &mut failures);
                        }
                    }
                }
            }
            Ok(())
        })();
        if let Err(error) = scanned {
            failures.push(Failure {
                path: root.clone(),
                operation: Operation::Scan,
                message: error.to_string(),
            });
        }
        let mut seen = BTreeSet::new();
        order.retain(|id| accepted.contains_key(id) && seen.insert(*id));
        order.extend(accepted.keys().filter(|id| !seen.contains(id)).copied());
        let closed = order.iter().filter_map(|id| accepted.remove(id)).collect();
        let mut document = match Document::restore(closed, high) {
            Ok(document) => document,
            Err(error) => {
                failures.push(Failure {
                    path: root.clone(),
                    operation: Operation::Scan,
                    message: error,
                });
                return (
                    Store {
                        id_space: fresh,
                        root,
                        state: Status::Frozen,
                    },
                    Document::new(),
                    failures,
                );
            }
        };
        let (id_space, ids_written) = if let Some(state) = id_state {
            document.reserve(state.next);
            (state.id_space, Some(state.next))
        } else {
            (fresh, None)
        };
        let mut store = Store {
            id_space,
            root,
            state: Status::Running {
                entries,
                order,
                order_pending: None,
                ids_written,
                ids_pending: None,
                timers: HashMap::new(),
            },
        };
        if let Err(error) = store.save_ids(&document) {
            failures.push(store.ids_failure(error));
        }
        (store, document, failures)
    }

    pub(crate) fn mark(&mut self, poll: &mut Poll, id: SessionId, cause: Cause) {
        if let Status::Running {
            entries, timers, ..
        } = &mut self.state
        {
            let entry = entries.entry(id).or_insert(Entry {
                written: None,
                pending: None,
            });
            if entry.pending.is_none() {
                let timer = poll.timer();
                let _ = poll.start(timer, cause.delay(), None);
                entry.pending = Some(timer);
                timers.insert(timer, Pending::Session { id });
            }
        }
    }

    fn due(&mut self, poll: &mut Poll, timer: Timer) -> Option<Pending> {
        let Status::Running {
            entries,
            timers,
            order_pending,
            ids_pending,
            ..
        } = &mut self.state
        else {
            return None;
        };
        let pending = timers.remove(&timer)?;
        match pending {
            Pending::Session { id } => {
                if let Some(entry) = entries.get_mut(&id) {
                    entry.pending = None;
                }
            }
            Pending::Order => *order_pending = None,
            Pending::Ids => *ids_pending = None,
        }
        poll.free(timer);
        Some(pending)
    }

    pub(crate) fn active(&self) -> bool {
        matches!(self.state, Status::Running { .. })
    }

    pub(crate) fn failure(
        &self,
        id: SessionId,
        operation: Operation,
        error: impl ToString,
    ) -> Failure {
        Failure {
            path: self.root.join(id.to_string()),
            operation,
            message: error.to_string(),
        }
    }

    pub(crate) fn mark_order(&mut self, poll: &mut Poll, cause: Cause) {
        if let Status::Running {
            timers,
            order_pending,
            ..
        } = &mut self.state
            && order_pending.is_none()
        {
            let timer = poll.timer();
            let _ = poll.start(timer, cause.delay(), None);
            timers.insert(timer, Pending::Order);
            *order_pending = Some(timer);
        }
    }

    pub(crate) fn save_due(
        &mut self,
        poll: &mut Poll,
        timer: Timer,
        document: &Document,
        panes: &Panes,
        hostname: &str,
    ) -> Option<Result<(), Failure>> {
        let pending = self.due(poll, timer)?;
        let result = match pending {
            Pending::Session { id } => self.save(poll, id, document, panes, hostname),
            Pending::Order => self.save_order(document),
            Pending::Ids => self.save_ids(document),
        };
        Some(result.map_err(|error| match pending {
            Pending::Session { id } => self.failure(id, Operation::Write, error),
            Pending::Order => Failure {
                path: self.root.join("order"),
                operation: Operation::Write,
                message: error.to_string(),
            },
            Pending::Ids => self.ids_failure(error),
        }))
    }

    pub(crate) fn freeze(&mut self, poll: &mut Poll, document: &Document) -> Result<(), Failure> {
        let saved = self
            .save_ids(document)
            .map_err(|error| self.ids_failure(error));
        if let Status::Running { timers, .. } = &self.state {
            for &timer in timers.keys() {
                poll.free(timer);
            }
        }
        self.state = Status::Frozen;
        saved
    }

    pub(crate) fn id_space(&self) -> &IdSpace {
        &self.id_space
    }

    pub(crate) fn mark_ids(&mut self, poll: &mut Poll, document: &Document) {
        if let Status::Running {
            ids_written,
            ids_pending,
            timers,
            ..
        } = &mut self.state
            && *ids_written != Some(document.ids())
            && ids_pending.is_none()
        {
            let timer = poll.timer();
            let _ = poll.start(timer, SAVE_DELAY, None);
            *ids_pending = Some(timer);
            timers.insert(timer, Pending::Ids);
        }
    }

    fn ids_failure(&self, error: impl ToString) -> Failure {
        Failure {
            path: self.root.join("id-space.json"),
            operation: Operation::Write,
            message: error.to_string(),
        }
    }

    fn save_ids(&mut self, document: &Document) -> io::Result<()> {
        let Status::Running { ids_written, .. } = &mut self.state else {
            return Ok(());
        };
        let path = self.root.join("id-space.json");
        if *ids_written != Some(document.ids()) || !path.exists() {
            directory(&self.root)?;
            let state = IdState {
                id_space: self.id_space.clone(),
                next: document.ids(),
            };
            replace(
                &path,
                &serde_json::to_vec(&state).map_err(io::Error::other)?,
            )?;
            *ids_written = Some(state.next);
        }
        Ok(())
    }

    pub(crate) fn quarantine_unfinished(
        &mut self,
        poll: &mut Poll,
        id: SessionId,
        failures: &mut Vec<Failure>,
    ) -> bool {
        let Status::Running {
            entries, timers, ..
        } = &mut self.state
        else {
            return false;
        };
        let path = self.root.join(id.to_string());
        if private(&path, true).is_err() {
            return false;
        }
        let marker = path.join("layout.restoring");
        if fs::symlink_metadata(&marker).is_err() {
            return false;
        }
        quarantine_entry(&path, "unfinished restore", failures);
        if let Some(entry) = entries.remove(&id)
            && let Some(timer) = entry.pending
        {
            timers.remove(&timer);
            poll.free(timer);
        }
        true
    }

    pub(crate) fn load(&self, id: SessionId) -> Result<Saved, String> {
        if !self.active() {
            return Err("session store is not running".to_owned());
        }
        load(&self.root.join(id.to_string()), id)
            .map(|(saved, _)| saved)
            .map_err(|failure| failure.message)
    }

    pub(crate) fn prepare_resume(
        &self,
        id: SessionId,
        panes: Vec<SavedPane>,
    ) -> io::Result<Vec<RestoredPane>> {
        let root = self.root.join(id.to_string()).join("resume");
        if fs::symlink_metadata(&root).is_ok() {
            private(&root, true)?;
            fs::remove_dir_all(&root)?;
        }
        directory(&root)?;
        panes
            .into_iter()
            .map(|pane| {
                let body = match pane.body {
                    SavedBody::Terminal { resume } => {
                        let resume = resume
                            .map(|command| {
                                let mut bytes = command
                                    .cwd
                                    .as_ref()
                                    .map_or_else(Vec::new, |cwd| cwd.as_str().as_bytes().to_vec());
                                bytes.push(0);
                                for arg in command.argv.as_slice() {
                                    bytes.extend_from_slice(arg.as_bytes());
                                    bytes.push(0);
                                }
                                let path = root.join(pane.id.to_string());
                                let mut file = OpenOptions::new()
                                    .write(true)
                                    .create_new(true)
                                    .mode(0o600)
                                    .open(&path)?;
                                file.write_all(&bytes)?;
                                Ok::<_, io::Error>(PreparedResume {
                                    path,
                                    cwd: command.cwd,
                                })
                            })
                            .transpose()?;
                        RestoredBody::Terminal { resume }
                    }
                    SavedBody::Page {
                        command,
                        page,
                        fixed_title,
                        close_confirm,
                    } => RestoredBody::Page {
                        command,
                        page,
                        fixed_title,
                        close_confirm,
                    },
                };
                Ok(RestoredPane {
                    id: pane.id,
                    cwd: pane.cwd,
                    runtime: pane.runtime,
                    body,
                })
            })
            .collect()
    }

    pub(crate) fn begin_open(&self, id: SessionId) -> io::Result<()> {
        let Status::Running { .. } = &self.state else {
            return Err(io::Error::other("session store is not running"));
        };
        let path = self.root.join(id.to_string());
        fs::rename(path.join("layout.json"), path.join("layout.restoring"))
    }

    pub(crate) fn rollback_open(&self, id: SessionId) -> io::Result<()> {
        let Status::Running { .. } = &self.state else {
            return Err(io::Error::other("session store is not running"));
        };
        let path = self.root.join(id.to_string());
        fs::rename(path.join("layout.restoring"), path.join("layout.json"))
    }

    pub(crate) fn finish_open(&mut self, id: SessionId) -> io::Result<()> {
        let Status::Running { .. } = &self.state else {
            return Err(io::Error::other("session store is not running"));
        };
        fs::remove_file(self.root.join(id.to_string()).join("layout.restoring"))
    }

    pub(crate) fn delete(&mut self, poll: &mut Poll, id: SessionId) -> io::Result<()> {
        let root = &self.root;
        let Status::Running {
            entries,
            order,
            timers,
            ..
        } = &mut self.state
        else {
            return Ok(());
        };
        if let Some(entry) = entries.remove(&id)
            && let Some(timer) = entry.pending
        {
            timers.remove(&timer);
            poll.free(timer);
        }
        let path = root.join(id.to_string());
        match private(&path, true) {
            Ok(()) => fs::remove_dir_all(path)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        if order.contains(&id) {
            let current: Vec<_> = order.iter().copied().filter(|entry| *entry != id).collect();
            replace(
                &root.join("order"),
                &serde_json::to_vec(&current).map_err(io::Error::other)?,
            )?;
            *order = current;
        }
        Ok(())
    }

    pub(crate) fn save(
        &mut self,
        poll: &mut Poll,
        id: SessionId,
        document: &Document,
        panes: &Panes,
        hostname: &str,
    ) -> io::Result<()> {
        let Some(session) = document
            .layout()
            .session(id)
            .and_then(protocol::Session::open)
        else {
            if document.layout().session(id).is_none() {
                self.delete(poll, id)?;
            }
            return Ok(());
        };
        let mut projected = Document::restore(
            vec![ClosedSession {
                id,
                name: session.name.clone(),
                windows: vec![],
            }],
            (0, 0, 0),
        )
        .map_err(io::Error::other)?;
        projected
            .open(session.clone())
            .map_err(|error| io::Error::other(format!("{error:?}")))?;
        let mut records = vec![];
        for id in session.panes() {
            match panes.find(id).and_then(|pane| project(pane, hostname)) {
                Some(record) => records.push(record),
                None => {
                    projected.remove(crate::layout::Remove::Pane(id), &|pane| panes.parent(pane));
                }
            }
        }
        let Some(session) = projected.layout().open_sessions().next() else {
            return self.delete(poll, id);
        };
        let kept = projected.layout().panes();
        records.retain(|record| kept.contains(&record.id));
        let bytes = serde_json::to_vec(&Saved {
            session: session.clone(),
            panes: records,
        })
        .map_err(io::Error::other)?;
        let root = &self.root;
        let Status::Running { entries, .. } = &mut self.state else {
            return Ok(());
        };
        directory(root)?;
        let path = root.join(id.to_string());
        directory(&path)?;
        let entry = entries.entry(id).or_insert(Entry {
            written: None,
            pending: None,
        });
        entry.write(&path.join("layout.json"), bytes)?;
        self.save_order(document)
    }

    fn save_order(&mut self, document: &Document) -> io::Result<()> {
        let Status::Running { order, .. } = &mut self.state else {
            return Ok(());
        };
        let root = &self.root;
        directory(root)?;
        let current: Vec<_> = document
            .layout()
            .sessions
            .iter()
            .map(protocol::Session::id)
            .collect();
        if &current != order || !root.join("order").exists() {
            replace(
                &root.join("order"),
                &serde_json::to_vec(&current).map_err(io::Error::other)?,
            )?;
            *order = current;
        }
        Ok(())
    }
}

fn project(pane: &Pane, hostname: &str) -> Option<SavedPane> {
    if pane.dead().is_some() || pane.parent().is_some() {
        return None;
    }
    let (body, runtime, directory) = pane.saved_facts(hostname);
    if runtime.is_some_and(|key| matches!(key.source, RuntimeSource::Session { .. })) {
        return None;
    }
    let cwd = directory.and_then(|path| {
        path.to_str()
            .and_then(|path| AbsPath::try_from(path.to_owned()).ok())
    });
    Some(SavedPane {
        id: pane.id(),
        cwd,
        runtime: runtime.map(|key| key.name.clone()),
        body: match body {
            Body::Terminal { resume, .. } => SavedBody::Terminal {
                resume: resume.as_ref().map(|record| record.command.clone()),
            },
            Body::Page { command, .. } => SavedBody::Page {
                command: command.clone(),
                page: pane.webview().page_location()?.clone(),
                fixed_title: pane.fixed_title().cloned(),
                close_confirm: pane.close_confirm(),
            },
        },
    })
}

#[cfg(test)]
mod tests {

    use super::*;
    use ko_wire::protocol::{CreatePane, DraftLayout, DraftSession, PutLayout};

    #[test]
    fn a_saved_session_float_round_trips_with_its_geometry_and_pixels() {
        let mut saved = fixture();
        let float = protocol::decode::<protocol::Float>(br#"{"pane":"pane_2","x":400,"y":300,"cols":200,"rows":100,"cell_px":{"width":9,"height":18},"z":0,"border":true,"title":"saved float"}"#).unwrap();
        saved.session.floats.push(float);
        let mut record = saved.panes[0].clone();
        record.id = PaneId::new(2);
        saved.panes.push(record);
        let decoded: Saved = protocol::decode(&serde_json::to_vec(&saved).unwrap()).unwrap();
        assert_eq!(decoded, saved);
        assert_eq!(decoded.validate(), Ok(()));
    }

    #[test]
    fn saved_session_without_session_floats_is_set_aside() {
        let saved = fixture();
        let mut old = serde_json::to_value(&saved).unwrap();
        old["session"].as_object_mut().unwrap().remove("floats");
        for window in old["session"]["windows"].as_array_mut().unwrap() {
            window["floats"] = serde_json::json!([]);
        }
        let old = serde_json::to_string(&old).unwrap();
        let root = std::env::temp_dir().join(format!(
            "ko-old-saved-{}",
            ko_wire::ids::Instance::mint().unwrap()
        ));
        directory(&root).unwrap();
        let sessions = root.join("sessions");
        directory(&sessions).unwrap();
        let home = sessions.join(saved.session.id.to_string());
        directory(&home).unwrap();
        replace(&home.join("layout.json"), old.as_bytes()).unwrap();
        let (_, document, failures) = Store::scan(&root, true, IdSpace::mint().unwrap());
        assert_eq!(document.layout().sessions.len(), 0);
        assert_eq!(failures.len(), 1);
        assert!(home.join("layout.bad").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    fn fixture() -> Saved {
        let mut document = Document::new();
        let name = Name::try_from("saved".to_owned()).unwrap();
        document
            .put(
                PutLayout {
                    revision: document.revision(),
                    layout: DraftLayout {
                        sessions: vec![DraftSession::single(
                            name,
                            &protocol::decode::<CreatePane>(b"{}").unwrap(),
                        )],
                    },
                },
                None,
            )
            .unwrap();
        let session = document.layout().open_sessions().next().unwrap().clone();
        Saved {
            panes: session
                .panes()
                .into_iter()
                .map(|id| SavedPane {
                    id,
                    cwd: None,
                    runtime: None,
                    body: SavedBody::Terminal { resume: None },
                })
                .collect(),
            session,
        }
    }

    #[test]
    fn saved_commands_validate_the_resume_directory() {
        let decode = |cwd: &str| {
            serde_json::from_str::<SavedCommand>(&format!(r#"{{"argv":["prog"],"cwd":{cwd}}}"#))
        };
        assert!(decode(r#""/tmp/work""#).is_ok());
        assert!(decode(r#""relative""#).is_err());
        assert!(decode(r#""/tmp/line\nbreak""#).is_err());
        assert!(decode(r#""/tmp/\u0080""#).is_err());
    }

    #[test]
    fn scanning_checks_private_files_duplicates_and_unfinished_restores() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!(
            "ko-saved-{}",
            ko_wire::ids::Instance::mint().unwrap()
        ));
        directory(&root).unwrap();
        let sessions = root.join("sessions");
        directory(&sessions).unwrap();
        let saved = fixture();
        let first = sessions.join(saved.session.id.to_string());
        directory(&first).unwrap();
        replace(
            &first.join("layout.json"),
            &serde_json::to_vec(&saved).unwrap(),
        )
        .unwrap();
        assert_eq!(fs::metadata(&first).unwrap().mode() & 0o777, 0o700);
        assert_eq!(
            fs::metadata(first.join("layout.json")).unwrap().mode() & 0o777,
            0o600
        );
        let (_, document, failures) = Store::scan(&root, true, IdSpace::mint().unwrap());
        assert!(failures.is_empty());
        assert_eq!(document.layout().sessions.len(), 1);
        let mut duplicate = saved.clone();
        duplicate.session.id = SessionId::new(8);
        duplicate.session.windows[0].id = ko_wire::ids::WindowId::new(8);
        let second = sessions.join("session_8");
        directory(&second).unwrap();
        replace(
            &second.join("layout.json"),
            &serde_json::to_vec(&duplicate).unwrap(),
        )
        .unwrap();
        let (_, mut document, failures) = Store::scan(&root, true, IdSpace::mint().unwrap());
        assert_eq!(document.layout().sessions.len(), 1);
        assert!(second.join("layout.bad").is_file());
        assert_eq!(failures.len(), 1);
        document.open(saved.session.clone()).unwrap();
        let existing = protocol::DraftLayout::from(document.layout());
        let mut draft = existing;
        draft.sessions.push(protocol::DraftSession::single(
            Name::try_from("next".to_owned()).unwrap(),
            &protocol::decode(b"{}").unwrap(),
        ));
        let created = document
            .put(
                protocol::PutLayout {
                    revision: document.revision(),
                    layout: draft,
                },
                None,
            )
            .unwrap();
        assert!(created[0].0.number() > saved.panes[0].id.number());
        fs::set_permissions(first.join("layout.json"), fs::Permissions::from_mode(0o640)).unwrap();
        let (_, document, failures) = Store::scan(&root, true, IdSpace::mint().unwrap());
        assert!(document.layout().sessions.is_empty());
        assert!(first.join("layout.bad").is_file());
        assert!(!failures.is_empty());
        let marker = sessions.join("session_9");
        directory(&marker).unwrap();
        replace(&marker.join("layout.restoring"), b"unfinished").unwrap();
        let (_, document, failures) = Store::scan(&root, true, IdSpace::mint().unwrap());
        assert!(document.layout().sessions.is_empty());
        assert!(marker.join("layout.bad").is_file());
        assert!(
            failures
                .iter()
                .any(|failure| failure.message == "unfinished restore")
        );
        let (_, document, failures) = Store::scan(&root, false, IdSpace::mint().unwrap());
        assert!(document.layout().sessions.is_empty());
        assert!(failures.is_empty());
        assert!(marker.join("layout.bad").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unfinished_restore_quarantines_both_files_across_two_scans() {
        let root = std::env::temp_dir().join(format!(
            "ko-saved-both-{}",
            ko_wire::ids::Instance::mint().unwrap()
        ));
        directory(&root).unwrap();
        let sessions = root.join("sessions");
        directory(&sessions).unwrap();
        let saved = fixture();
        let path = sessions.join(saved.session.id.to_string());
        directory(&path).unwrap();
        let bytes = serde_json::to_vec(&saved).unwrap();
        replace(&path.join("layout.restoring"), b"older").unwrap();
        replace(&path.join("layout.json"), &bytes).unwrap();
        for _ in 0..2 {
            let (_, document, _) = Store::scan(&root, true, IdSpace::mint().unwrap());
            assert!(document.layout().sessions.is_empty());
            assert!(!path.join("layout.json").exists());
            assert!(!path.join("layout.restoring").exists());
            assert_eq!(fs::read(path.join("layout.bad")).unwrap(), bytes);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn freeze_saves_ids_of_a_deleted_session_before_the_timer() {
        let root = PathBuf::from(format!("/tmp/ko-saved-id-freeze-{}", std::process::id()));
        directory(&root).unwrap();
        let (mut store, mut document, failures) =
            Store::scan(&root, true, IdSpace::mint().unwrap());
        assert!(failures.is_empty());
        let space = store.id_space().clone();
        let request = || {
            serde_json::from_str(r#"{"revision":0,"layout":{"sessions":[{"name":"one","windows":[{"tree":{"pane":{"new":{}}}}]}]}}"#).unwrap()
        };
        document.put(request(), None).unwrap();
        document
            .remove(crate::layout::Remove::Session(SessionId::new(1)), &|_| None)
            .unwrap();
        let mut poll = Poll::new();
        store.mark_ids(&mut poll, &document);
        store.freeze(&mut poll, &document).unwrap();
        let identity = root.join("sessions/id-space.json");
        let inode = fs::metadata(&identity).unwrap().ino();
        let (store, mut document, failures) = Store::scan(&root, true, IdSpace::mint().unwrap());
        assert_eq!(fs::metadata(identity).unwrap().ino(), inode);
        assert!(failures.is_empty());
        assert_eq!(store.id_space(), &space);
        assert_eq!(document.put(request(), None).unwrap()[0].0, PaneId::new(2));
        assert_eq!(document.layout().sessions[0].id(), SessionId::new(2));
        assert_eq!(
            document.layout().open_sessions().next().unwrap().windows[0].id,
            ko_wire::ids::WindowId::new(2)
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn first_dirty_mark_keeps_its_deadline_and_freeze_cancels_it() {
        let mut poll = Poll::new();
        let mut store = Store {
            id_space: IdSpace::mint().unwrap(),
            root: PathBuf::from(format!("/tmp/ko-saved-dirty-{}", std::process::id())),
            state: Status::Running {
                entries: BTreeMap::new(),
                order: vec![],
                order_pending: None,
                ids_written: None,
                ids_pending: None,
                timers: HashMap::new(),
            },
        };
        let id = SessionId::new(1);
        store.mark(&mut poll, id, Cause::Change);
        let Status::Running { entries, .. } = &store.state else {
            unreachable!()
        };
        let timer = entries[&id].pending.unwrap();
        store.mark(&mut poll, id, Cause::Exit);
        let deadline = poll.timer();
        poll.start(deadline, Duration::from_secs(1), None).unwrap();
        let mut events = ko_sys::event::Events::default();
        loop {
            poll.turn(ko_sys::event::Mode::Wait, &mut events).unwrap();
            if let Some(first) = events.due().first() {
                assert_eq!(first.timer, timer);
                break;
            }
        }
        assert_eq!(store.due(&mut poll, timer), Some(Pending::Session { id }));
        store.mark(&mut poll, id, Cause::Exit);
        let Status::Running { entries, .. } = &store.state else {
            unreachable!()
        };
        let pending = entries[&id].pending.unwrap();
        store.freeze(&mut poll, &Document::new()).unwrap();
        fs::remove_dir_all(&store.root).unwrap();
        assert!(!poll.is_active(pending));
        store.mark(&mut poll, id, Cause::Change);
        assert!(matches!(store.state, Status::Frozen));
        poll.free(deadline);
    }

    #[test]
    fn order_dirty_mark_preserves_the_timer_and_freeze_cancels_it() {
        let mut poll = Poll::new();
        let mut store = Store {
            id_space: IdSpace::mint().unwrap(),
            root: PathBuf::from(format!("/tmp/ko-saved-order-{}", std::process::id())),
            state: Status::Running {
                entries: BTreeMap::new(),
                order: vec![],
                order_pending: None,
                ids_written: None,
                ids_pending: None,
                timers: HashMap::new(),
            },
        };
        store.mark_order(&mut poll, Cause::Exit);
        let Status::Running { order_pending, .. } = &store.state else {
            unreachable!()
        };
        let timer = order_pending.unwrap();
        store.mark_order(&mut poll, Cause::Change);
        let Status::Running {
            order_pending,
            timers,
            ..
        } = &store.state
        else {
            unreachable!()
        };
        assert_eq!(*order_pending, Some(timer));
        assert_eq!(timers.get(&timer), Some(&Pending::Order));
        store.freeze(&mut poll, &Document::new()).unwrap();
        fs::remove_dir_all(&store.root).unwrap();
        assert!(!poll.is_active(timer));
        store.mark_order(&mut poll, Cause::Exit);
        assert!(!store.active());
    }

    #[test]
    fn startup_exposes_quarantine_failures_to_the_cli() {
        let root = std::env::temp_dir().join(format!(
            "ko-saved-log-{}",
            ko_wire::ids::Instance::mint().unwrap()
        ));
        directory(&root).unwrap();
        let sessions = root.join("sessions");
        directory(&sessions).unwrap();
        let session = sessions.join("session_1");
        directory(&session).unwrap();
        replace(&session.join("layout.json"), b"invalid").unwrap();
        let config = crate::config::scratch(&root, PathBuf::from("/nonexistent/ko-pane"));
        let mut poll = Poll::new();
        let mut state = crate::state::State::new(
            config,
            ko_wire::ids::Instance::mint().unwrap(),
            IdSpace::mint().unwrap(),
            &mut poll,
            Duration::from_millis(10),
        );
        let failures = state.take_saved_failures();
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].operation, Operation::Quarantine);
        assert_eq!(failures[0].path, session.join("layout.json"));
        assert!(state.take_saved_failures().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn equal_bytes_preserve_the_file_and_failed_writes_preserve_the_cache() {
        let root = std::env::temp_dir().join(format!(
            "ko-saved-write-{}",
            ko_wire::ids::Instance::mint().unwrap()
        ));
        directory(&root).unwrap();
        let file = root.join("layout.json");
        let mut entry = Entry {
            written: None,
            pending: None,
        };
        entry.write(&file, b"first".to_vec()).unwrap();
        let original = fs::File::open(&file).unwrap();
        let before = original.metadata().unwrap();
        entry.write(&file, b"first".to_vec()).unwrap();
        let after = fs::metadata(&file).unwrap();
        assert_eq!(
            (after.ino(), after.mtime(), after.mtime_nsec()),
            (before.ino(), before.mtime(), before.mtime_nsec())
        );
        let blocked = root.join("blocked");
        directory(&blocked).unwrap();
        assert!(entry.write(&blocked, b"second".to_vec()).is_err());
        assert_eq!(entry.written.as_deref(), Some(b"first".as_slice()));
        entry.write(&file, b"second".to_vec()).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"second");
        assert_ne!(fs::metadata(&file).unwrap().ino(), before.ino());
        assert_eq!(entry.written.as_deref(), Some(b"second".as_slice()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn saved_pane_records_must_match_the_layout_exactly() {
        let saved = fixture();
        assert!(saved.validate().is_ok());
        let mut missing = saved.clone();
        missing.panes.clear();
        assert!(missing.validate().is_err());
        let mut duplicate = saved.clone();
        duplicate.panes.push(saved.panes[0].clone());
        assert!(duplicate.validate().is_err());
        let mut unknown = saved;
        unknown.panes[0].id = PaneId::new(999);
        assert!(unknown.validate().is_err());
    }

    #[test]
    fn saved_terminal_and_page_bodies_round_trip() {
        let mut saved = fixture();
        let bytes = serde_json::to_vec(&saved).unwrap();
        assert_eq!(protocol::decode::<Saved>(&bytes).unwrap(), saved);
        saved.panes[0].body = SavedBody::Page {
            command: protocol::decode(br#"{"type":"page","argv":["/bin/echo","saved"]}"#).unwrap(),
            page: "/saved?topic=two".to_owned().try_into().unwrap(),
            fixed_title: None,
            close_confirm: CloseConfirm::default(),
        };
        let bytes = serde_json::to_vec(&saved).unwrap();
        assert_eq!(protocol::decode::<Saved>(&bytes).unwrap(), saved);
    }
}
