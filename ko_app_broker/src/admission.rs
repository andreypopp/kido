use std::fs::{self, File, OpenOptions};
use std::io::{self, PipeReader, Write};
use std::net::Shutdown;
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use ko_sys::event::{Events, Interest, Mode, Poll, Timer};
use ko_sys::fd;
use ko_sys::pid::{Exit, Pid, Waited};
use ko_sys::signal::{Signal, Signals};
use ko_sys::spawn::{self, Env};
use ko_wire::ids::{PaneId, PaneToken};
use ko_wire::protocol::page_view::{ClientProgram, WebviewSupport};
use ko_wire::protocol::{self, ClientRequest, Hello, Sizing};
use serde::{Deserialize, Serialize};

use crate::ipc::{append_record, record};
use crate::lease::{Lease, Stream};

#[derive(Debug)]
pub struct Programs<'a> {
    pub ko: &'a Path,
    pub node: &'a Path,
    pub gate: &'a Path,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub root: PathBuf,
    pub device: String,
    pub inode: String,
}

#[derive(Debug)]
pub(crate) struct Pinned {
    target: Target,
    directory: File,
}

impl Pinned {
    pub(crate) fn verify(&self) -> io::Result<()> {
        let path = &self.target.root;
        let held = self.directory.metadata()?;
        let current = path.metadata()?;
        if !held.is_dir()
            || path.canonicalize()?.as_os_str() != path.as_os_str()
            || held.dev() != current.dev()
            || held.ino() != current.ino()
            || self.target.device != held.dev().to_string()
            || self.target.inode != held.ino().to_string()
        {
            return Err(io::Error::other(
                "the directory does not match the approval",
            ));
        }
        Ok(())
    }
}

impl Target {
    fn present<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<Self>, D::Error> {
        Self::deserialize(input).map(Some)
    }

    pub(crate) fn pin(self) -> io::Result<Pinned> {
        if !self.root.is_absolute() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.root)?;
        Ok(Pinned {
            target: self,
            directory,
        })
    }
}

#[derive(Debug)]
struct Approval {
    project: Pinned,
    external: Option<Pinned>,
}

impl Approval {
    fn verify(&self) -> io::Result<()> {
        self.project.verify()?;
        if let Some(external) = &self.external {
            external.verify()?;
        }
        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Decision {
    Approved {
        root: PathBuf,
        device: String,
        inode: String,
        #[serde(
            default,
            deserialize_with = "Target::present",
            skip_serializing_if = "Option::is_none"
        )]
        external: Option<Target>,
    },
    Cancelled {},
}

#[derive(Debug)]
struct Child(Option<Pid>);

impl Child {
    fn status(&mut self) -> io::Result<Waited> {
        let Some(pid) = self.0 else {
            return Ok(Waited::NoChild);
        };
        let status = pid.try_wait()?;
        if status != Waited::Running {
            self.0 = None;
        }
        Ok(status)
    }

    fn exited(&mut self) -> io::Result<bool> {
        if self.0.is_none() {
            return Ok(true);
        }
        match self.status()? {
            Waited::Running => Ok(false),
            Waited::Ended(Exit::Exited(0)) => Ok(true),
            _ => Err(io::Error::other("broker child failed")),
        }
    }

    fn stop(&mut self, signals: &Signals) -> io::Result<()> {
        let Some(pid) = self.0 else { return Ok(()) };
        if self.status()? != Waited::Running {
            return Ok(());
        }
        pid.signal(Signal::Kill)?;
        let started = Instant::now();
        let mut pending = Vec::new();
        loop {
            signals.take(&mut pending)?;
            if self.status()? != Waited::Running {
                return Ok(());
            }
            let remaining = Duration::from_secs(5)
                .checked_sub(started.elapsed())
                .ok_or(io::ErrorKind::TimedOut)?;
            fd::wait(signals.fd(), fd::Want::Read, None, Some(remaining))?;
            pending.clear();
        }
    }
}

#[derive(Debug)]
struct Observer {
    child: Child,
    read: PipeReader,
    line: Vec<u8>,
    stream: Stream,
    signals: Signals,
    poll: Poll,
    resume: Timer,
    deferred: bool,
}

impl Drop for Observer {
    fn drop(&mut self) {
        let _ = self.child.stop(&self.signals);
    }
}

impl Observer {
    fn new(child: Child, read: PipeReader, signals: Signals, owner: PaneId) -> Self {
        let mut poll = Poll::new();
        poll.watch(read.as_fd(), Interest::Read);
        poll.watch(signals.fd(), Interest::Read);
        let resume = poll.timer();
        Self {
            child,
            read,
            line: Vec::new(),
            stream: Stream::Starting(owner),
            signals,
            poll,
            resume,
            deferred: false,
        }
    }

    fn finish(
        mut self,
        result: io::Result<Option<(Approval, File)>>,
        identity: Identity,
    ) -> io::Result<Option<Grant>> {
        match result {
            Ok(Some((approval, held))) => Ok(Some(Grant {
                approval,
                observer: self,
                _lock: held,
                identity,
            })),
            other => {
                self.child.stop(&self.signals)?;
                other.map(|_| None)
            }
        }
    }

    fn check(&mut self, admitted: bool) -> io::Result<bool> {
        let mut pending = Vec::new();
        self.signals.take(&mut pending)?;
        if pending.iter().any(|s| *s != Signal::Child) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        if self.child.exited()? {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let mut buf = [0; 8192];
        for _ in 0..16 {
            let count = match fd::read(self.read.as_fd(), &mut buf) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(self.line.is_empty()),
                Err(e) => return Err(e),
            };
            for piece in buf
                .get(..count)
                .ok_or(io::ErrorKind::InvalidData)?
                .split_inclusive(|b| *b == b'\n')
            {
                if self.line.len().saturating_add(piece.len()) > 128 << 20 {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if !piece.ends_with(b"\n") {
                    self.line.extend_from_slice(piece);
                    continue;
                }
                let line = if self.line.is_empty() {
                    piece
                } else {
                    self.line.extend_from_slice(piece);
                    self.line.as_slice()
                };
                let event = protocol::decode(line).map_err(|_| io::ErrorKind::InvalidData)?;
                self.line.clear();
                if self.line.capacity() > buf.len() {
                    self.line = Vec::new();
                }
                self.stream.apply(event, admitted)?;
            }
        }
        self.poll.start(self.resume, Duration::ZERO, None)?;
        Ok(false)
    }
}

pub struct Grant {
    approval: Approval,
    observer: Observer,
    _lock: File,
    identity: Identity,
}

impl std::fmt::Debug for Grant {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Grant").finish_non_exhaustive()
    }
}

impl Grant {
    pub fn project(&self) -> &Target {
        &self.approval.project.target
    }

    pub fn external(&self) -> Option<&Target> {
        self.approval.external.as_ref().map(|pin| &pin.target)
    }

    pub fn stop(mut self) -> io::Result<()> {
        self.observer.child.stop(&self.observer.signals)
    }

    pub fn poll(&mut self) -> &mut Poll {
        &mut self.observer.poll
    }

    pub(crate) fn verify(&self) -> io::Result<()> {
        self.approval.verify()
    }

    pub(crate) fn session_lock(&self) -> BorrowedFd<'_> {
        self._lock.as_fd()
    }

    pub(crate) fn session_socket(&self) -> io::Result<PathBuf> {
        let Stream::Live(lease) = &self.observer.stream else {
            return Err(io::ErrorKind::BrokenPipe.into());
        };
        Ok(session_directory().join(format!("{}.sock", session_stem(lease))))
    }

    pub(crate) fn pane(&self) -> PaneId {
        self.identity.pane
    }

    pub(crate) fn env(&self) -> [Vec<u8>; 3] {
        self.identity.env(self.identity.pane, &self.identity.token)
    }

    pub(crate) fn proof_env(&self, pane: PaneId, token: &PaneToken) -> [Vec<u8>; 3] {
        self.identity.env(pane, token)
    }

    pub(crate) fn signals(&self) -> &Signals {
        &self.observer.signals
    }

    pub(crate) fn held_lock_metadata(&self) -> io::Result<fs::Metadata> {
        self._lock.metadata()
    }

    pub fn refresh(&mut self) -> io::Result<Option<&Lease>> {
        let observer = &mut self.observer;
        let ready = observer.check(true).and_then(|ready| {
            if std::mem::replace(&mut observer.deferred, !ready) && ready {
                observer.poll.start(observer.resume, Duration::ZERO, None)?;
            }
            Ok(ready)
        });
        match ready {
            Err(error) => {
                self.observer.stream = Stream::Lost;
                Err(error)
            }
            Ok(ready) => match &self.observer.stream {
                Stream::Live(lease) => Ok(ready.then_some(lease)),
                _ => Err(io::ErrorKind::BrokenPipe.into()),
            },
        }
    }
}

pub(crate) fn session_directory() -> PathBuf {
    PathBuf::from(format!("/tmp/koapp-{}", ko_sys::sock::uid()))
}

pub(crate) fn session_stem(lease: &Lease) -> String {
    format!("{}-{}", lease.instance(), lease.session())
}

fn lock(dir: &Path, lease: &Lease) -> io::Result<File> {
    let uid = ko_sys::sock::uid();
    match fs::DirBuilder::new().mode(0o700).create(dir) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    let meta = dir.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join(format!("{}.lock", session_stem(lease))))?;
    verify_session_lock(&file)?;
    file.try_lock()?;
    Ok(file)
}

pub(crate) fn verify_session_lock(file: &File) -> io::Result<()> {
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.uid() != ko_sys::sock::uid()
        || meta.mode() & 0o7077 != 0
        || meta.nlink() != 1
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

struct Identity {
    socket: PathBuf,
    pane: PaneId,
    token: PaneToken,
}

impl std::fmt::Debug for Identity {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Identity").finish_non_exhaustive()
    }
}

impl Identity {
    fn env(&self, pane: PaneId, token: &PaneToken) -> [Vec<u8>; 3] {
        [
            [
                b"KO_SOCKET=".as_slice(),
                self.socket.as_os_str().as_encoded_bytes(),
            ]
            .concat(),
            format!("KO_PANE={pane}").into_bytes(),
            format!("KO_PANE_TOKEN={token}").into_bytes(),
        ]
    }
}

fn identity(
    socket: Option<String>,
    pane: Option<String>,
    token: Option<String>,
) -> io::Result<Identity> {
    let invalid = io::ErrorKind::InvalidInput;
    let socket = PathBuf::from(socket.ok_or(invalid)?);
    if !socket.is_absolute()
        || ko_wire::local::socket_path(socket.parent().ok_or(invalid)?)
            .map_err(|_| invalid)?
            .as_os_str()
            != socket.as_os_str()
    {
        return Err(invalid.into());
    }
    let pane = pane
        .ok_or(invalid)?
        .parse::<PaneId>()
        .map_err(|_| invalid)?;
    let token = PaneToken::try_from(token.ok_or(invalid)?).map_err(|_| invalid)?;
    Ok(Identity {
        socket,
        pane,
        token,
    })
}

fn require_foreground(input: bool, output: bool) -> io::Result<()> {
    if !input || !output {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

pub(crate) fn state_home() -> io::Result<PathBuf> {
    let invalid = io::ErrorKind::InvalidInput;
    let path = match std::env::var_os("XDG_STATE_HOME").filter(|path| !path.is_empty()) {
        Some(state) => PathBuf::from(state),
        None => PathBuf::from(std::env::var_os("HOME").ok_or(invalid)?).join(".local/state"),
    };
    if !path.is_absolute()
        || path.to_str().is_none()
        || path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        return Err(invalid.into());
    }
    Ok(path.components().collect())
}

pub fn admit(
    programs: Programs<'_>,
    connect_timeout: Duration,
    gate_timeout: Duration,
) -> io::Result<Option<Grant>> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let foreground = || {
        require_foreground(
            ko_sys::tty::is_foreground(stdin.as_fd())? && ko_sys::tty::is_canonical(stdin.as_fd())?,
            ko_sys::tty::is_foreground(stdout.as_fd())?,
        )
    };
    foreground()?;
    if !programs.ko.is_absolute() || !programs.node.is_absolute() || !programs.gate.is_absolute() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let gate = programs.gate.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    let cwd = File::open(".")?;
    let root = fs::canonicalize(".")?;
    let identity = identity(
        std::env::var("KO_SOCKET").ok(),
        std::env::var("KO_PANE").ok(),
        std::env::var("KO_PANE_TOKEN").ok(),
    )?;
    let signals = Signals::install(&[
        Signal::Child,
        Signal::Hup,
        Signal::Int,
        Signal::Quit,
        Signal::Term,
    ])?;
    let (input, mut hello) = io::pipe()?;
    let (read, output) = io::pipe()?;
    fd::set_nonblocking(read.as_fd())?;
    let child = Child(Some(spawn::program(
        programs.ko,
        &["api", "--stream", "/client"],
        &[(input.as_fd(), 0), (output.as_fd(), 1)],
        Env::Only(&identity.env(identity.pane, &identity.token)),
        None,
    )?));
    drop(input);
    drop(output);
    let mut observer = Observer::new(child, read, signals, identity.pane);
    let admission = (|| {
        let request = ClientRequest::Hello(Hello {
            program: ClientProgram::Ko,
            device: "koapp".into(),
            remote: false,
            webview: WebviewSupport::None,
            selection: None,
            focused: false,
            sizing: Sizing::Disabled,
            people: false,
        });
        hello.write_all(&record(&request)?.bytes)?;
        drop(hello);
        let mut events = Events::default();
        let timeout = observer.poll.timer();
        observer.poll.start(timeout, connect_timeout, None)?;
        let held = loop {
            observer.poll.turn(Mode::Wait, &mut events)?;
            if !observer.poll.is_active(timeout) {
                return Err(io::ErrorKind::TimedOut.into());
            }
            if observer.check(false)?
                && let Stream::Live(lease) = &observer.stream
            {
                break lock(&session_directory(), lease)?;
            }
        };
        let (result, writer) = UnixStream::pair()?;
        let mut env = ["HOME", "TERM"]
            .into_iter()
            .filter_map(|key| {
                std::env::var(key)
                    .ok()
                    .map(|value| format!("{key}={value}").into_bytes())
            })
            .collect::<Vec<_>>();
        env.push(
            [
                b"XDG_STATE_HOME=".as_slice(),
                state_home()?.as_os_str().as_encoded_bytes(),
            ]
            .concat(),
        );
        if let Some(birth) = cwd
            .metadata()?
            .created()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .filter(|time| !time.is_zero())
        {
            env.push(format!("KOAPP_ROOT_BIRTH_NS={}", birth.as_nanos()).into_bytes());
        }
        foreground()?;
        observer.poll.start(timeout, gate_timeout, None)?;
        let child = Child(Some(spawn::program(
            programs.node,
            &[gate],
            &[(stdin.as_fd(), 0), (stdout.as_fd(), 1), (writer.as_fd(), 3)],
            Env::Only(&env),
            None,
        )?));
        drop(writer);
        let approval = authorize(&mut observer, result, child, timeout, root, cwd)?;
        if approval.is_some() {
            foreground()?;
        }
        Ok(approval.map(|approval| (approval, held)))
    })();
    observer.finish(admission, identity)
}

#[derive(Debug)]
enum Handoff {
    Record {
        bytes: Vec<u8>,
        root: PathBuf,
        cwd: File,
    },
    Pinned(Approval),
    Acknowledged(Approval),
    AwaitEof(Option<Approval>),
    Closed(Option<Approval>),
}

impl Handoff {
    fn receive(self, chunk: &[u8]) -> io::Result<Self> {
        let invalid = io::ErrorKind::InvalidData;
        match self {
            Self::Record {
                mut bytes,
                root,
                cwd,
            } => {
                let Some(line) = append_record(&mut bytes, chunk)? else {
                    return Ok(Self::Record { bytes, root, cwd });
                };
                let Decision::Approved {
                    root: approved,
                    device,
                    inode,
                    external,
                } = protocol::decode(line).map_err(|_| invalid)?
                else {
                    return Ok(Self::AwaitEof(None));
                };
                if approved.as_os_str() != root.as_os_str() {
                    return Err(invalid.into());
                }
                let project = Pinned {
                    target: Target {
                        root,
                        device,
                        inode,
                    },
                    directory: cwd,
                };
                let approval = Approval {
                    project,
                    external: external.map(Target::pin).transpose()?,
                };
                approval.verify()?;
                Ok(Self::Pinned(approval))
            }
            Self::Acknowledged(approval) if chunk == [1] => Ok(Self::AwaitEof(Some(approval))),
            _ => Err(invalid.into()),
        }
    }
}

fn authorize(
    observer: &mut Observer,
    mut result: UnixStream,
    mut child: Child,
    timeout: Timer,
    root: PathBuf,
    cwd: File,
) -> io::Result<Option<Approval>> {
    let outcome = (|| {
        fd::set_nonblocking(result.as_fd())?;
        let token = observer.poll.watch(result.as_fd(), Interest::Read);
        let mut state = Handoff::Record {
            bytes: Vec::new(),
            root,
            cwd,
        };
        let mut events = Events::default();
        let invalid = io::ErrorKind::InvalidData;
        loop {
            observer.poll.turn(Mode::Wait, &mut events)?;
            if !observer.poll.is_active(timeout) {
                return Err(io::ErrorKind::TimedOut.into());
            }
            let ready = observer.check(false)?;
            if !matches!(state, Handoff::Closed(_)) {
                let mut buf = [0; 4096];
                match fd::read(result.as_fd(), &mut buf) {
                    Ok(0) => {
                        let Handoff::AwaitEof(approval) = state else {
                            return Err(invalid.into());
                        };
                        state = Handoff::Closed(approval);
                        observer.poll.unwatch(token);
                    }
                    Ok(n) => {
                        state = state.receive(buf.get(..n).ok_or(invalid)?)?;
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                    Err(e) => return Err(e),
                }
            }
            let exited = child.exited()?;
            if let Handoff::Pinned(approval) = state {
                if exited {
                    return Err(invalid.into());
                }
                if ready && observer.check(false)? {
                    match fd::read(result.as_fd(), &mut [0]) {
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                        _ => return Err(invalid.into()),
                    }
                    result.write_all(&[1])?;
                    result.shutdown(Shutdown::Write)?;
                    state = Handoff::Acknowledged(approval);
                } else {
                    state = Handoff::Pinned(approval);
                }
            }
            if exited
                && ready
                && let Handoff::Closed(approval) = state
            {
                let Some(approval) = approval else {
                    return Ok(None);
                };
                approval.verify()?;
                if !observer.check(false)? {
                    state = Handoff::Closed(Some(approval));
                    continue;
                }
                observer.poll.free(timeout);
                return Ok(Some(approval));
            }
        }
    })();
    child.stop(&observer.signals)?;
    outcome
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::lease::tests::{LAYOUT, WELCOME};
    use ko_wire::ids::Instance;
    use std::io::PipeWriter;

    pub(crate) fn wait_for_session_lock<T>(mut acquire: impl FnMut() -> io::Result<T>) -> T {
        let started = Instant::now();
        loop {
            match acquire() {
                Ok(value) => return value,
                Err(err)
                    if err.kind() == io::ErrorKind::WouldBlock
                        && started.elapsed() < Duration::from_secs(5) =>
                {
                    std::thread::yield_now();
                }
                Err(err) => panic!("cannot acquire session lock: {err:?}"),
            }
        }
    }

    #[test]
    fn a_background_terminal_is_not_admitted() {
        for (input, output) in [(true, false), (false, true), (false, false)] {
            assert_eq!(
                require_foreground(input, output).unwrap_err().kind(),
                io::ErrorKind::PermissionDenied
            );
        }
    }

    #[test]
    fn locks_are_private_and_exclusive_per_session() {
        use std::os::unix::fs::PermissionsExt;
        let dir = Path::new("/tmp").join(Instance::mint().unwrap().to_string());
        let session = |id: &str| {
            let mut stream = Stream::Starting(PaneId::new(1));
            for record in [WELCOME.to_owned(), LAYOUT.replace("session_1", id)] {
                stream
                    .apply(protocol::decode(record.as_bytes()).unwrap(), false)
                    .unwrap();
            }
            let Stream::Live(lease) = stream else {
                unreachable!()
            };
            lease
        };
        let first = session("session_1");
        let held = lock(&dir, &first).unwrap();
        assert_eq!(
            lock(&dir, &first).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        drop(lock(&dir, &session("session_2")).unwrap());
        let duplicate = held.try_clone().unwrap();
        drop(held);
        assert_eq!(
            lock(&dir, &first).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        drop(duplicate);
        drop(wait_for_session_lock(|| lock(&dir, &first)));
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            lock(&dir, &first).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn identity_never_defaults_to_user() {
        let token = "0123456789abcdef0123456789abcdef";
        let valid = [Some("/tmp/test/socket"), Some("pane_1"), Some(token)];
        for (index, bad) in [
            (0, "socket"),
            (0, "/tmp/other"),
            (1, "pane_01"),
            (2, "invalid"),
        ] {
            for value in [None, Some(bad)] {
                let mut args = valid;
                *args.get_mut(index).unwrap() = value;
                let [socket, pane, token] = args.map(|s| s.map(str::to_owned));
                assert_eq!(
                    identity(socket, pane, token).unwrap_err().kind(),
                    io::ErrorKind::InvalidInput
                );
            }
        }
        let [socket, pane, token] = valid.map(|s| s.map(str::to_owned));
        let identity = identity(socket, pane, token).unwrap();
        assert_eq!(identity.pane, PaneId::new(1));
        assert_eq!(identity.socket, Path::new("/tmp/test/socket"));
    }

    #[test]
    fn external_is_absent_or_has_a_complete_decimal_identity() {
        let approved = r#"{"type":"approved","root":"/","device":"1","inode":"2"}"#;
        assert!(matches!(
            protocol::decode::<Decision>(approved.as_bytes()).unwrap(),
            Decision::Approved { external: None, .. }
        ));
        for external in [
            "null",
            r#"{"root":"/tmp","device":"1"}"#,
            r#"{"root":"/tmp","device":"1","inode":"2","birth":"3"}"#,
            r#"{"root":"/tmp","device":"1","inode":2}"#,
        ] {
            let record = format!(
                r#"{},"external":{external}}}"#,
                approved.trim_end_matches('}')
            );
            assert!(
                protocol::decode::<Decision>(record.as_bytes()).is_err(),
                "{record}"
            );
        }
    }

    pub(crate) static SIGNAL_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

    pub(crate) fn grant_fixture(root: &Path) -> (Grant, PipeWriter, PipeWriter) {
        let (observer, keep, output) = fixture();
        let session = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(root.join("session.lock"))
            .unwrap();
        wait_for_session_lock(|| session.try_lock().map_err(io::Error::from));
        (fixture_grant(root, observer, session), keep, output)
    }

    pub(crate) fn tools_fixture(root: &Path) -> (Grant, PipeWriter, PipeWriter, PathBuf) {
        let instance = Instance::mint().unwrap();
        let welcome = WELCOME.replace(
            "\"instance\":\"0123456789abcdef0123456789abcdef\"",
            &format!("\"instance\":\"{instance}\""),
        );
        let (observer, keep, output) = fixture_with_welcome(&welcome);
        let Stream::Live(lease) = &observer.stream else {
            unreachable!()
        };
        let dir = PathBuf::from(format!("/tmp/koapp-{}", ko_sys::sock::uid()));
        let path = dir.join(format!("{}-{}.lock", lease.instance(), lease.session()));
        let session = lock(&dir, lease).unwrap();
        (fixture_grant(root, observer, session), keep, output, path)
    }

    fn fixture_grant(root: &Path, observer: Observer, session: File) -> Grant {
        let directory = File::open(root).unwrap();
        let meta = directory.metadata().unwrap();
        let approval = Approval {
            project: Pinned {
                target: Target {
                    root: root.to_owned(),
                    device: meta.dev().to_string(),
                    inode: meta.ino().to_string(),
                },
                directory,
            },
            external: None,
        };
        observer
            .finish(Ok(Some((approval, session))), test_identity())
            .unwrap()
            .unwrap()
    }

    fn test_identity() -> Identity {
        identity(
            Some("/tmp/fake-ko/socket".into()),
            Some("pane_1".into()),
            Some("0123456789abcdef0123456789abcdef".into()),
        )
        .unwrap()
    }

    #[test]
    fn pane_proof_keeps_the_granted_socket_and_replaces_the_identity() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root =
            std::env::temp_dir().join(format!("ko-proof-{}", ko_sys::entropy::hex(8).unwrap()));
        fs::create_dir(&root).unwrap();
        let (grant, _keep, _output) = grant_fixture(&root);
        let token = PaneToken::try_from("fedcba9876543210fedcba9876543210".to_owned()).unwrap();
        let env = grant.proof_env(PaneId::new(9), &token);
        assert_eq!(
            env,
            [
                b"KO_SOCKET=/tmp/fake-ko/socket".to_vec(),
                b"KO_PANE=pane_9".to_vec(),
                format!("KO_PANE_TOKEN={token}").into_bytes()
            ]
        );
        assert_eq!(grant.env()[1], b"KO_PANE=pane_1");
        assert_eq!(
            grant.env()[2],
            b"KO_PANE_TOKEN=0123456789abcdef0123456789abcdef"
        );
        grant.stop().unwrap();
        fs::remove_dir_all(&root).unwrap();
    }

    fn fixture() -> (Observer, PipeWriter, PipeWriter) {
        fixture_with_welcome(WELCOME)
    }

    fn fixture_with_welcome(welcome: &str) -> (Observer, PipeWriter, PipeWriter) {
        let signals = Signals::install(&[Signal::Child]).unwrap();
        let (input, keep) = io::pipe().unwrap();
        let (read, mut output) = io::pipe().unwrap();
        let child = Child(Some(
            spawn::program(
                Path::new("/bin/sh"),
                &["-c", "read line"],
                &[(input.as_fd(), 0)],
                Env::Only(&[]),
                None,
            )
            .unwrap(),
        ));
        fd::set_nonblocking(read.as_fd()).unwrap();
        let mut observer = Observer::new(child, read, signals, PaneId::new(1));
        write!(output, "{welcome}").unwrap();
        assert!(!observer.check(false).unwrap());
        writeln!(output, "\n{LAYOUT}").unwrap();
        assert!(observer.check(false).unwrap());
        assert!(matches!(observer.stream, Stream::Live(_)));
        (observer, keep, output)
    }

    fn run(
        mut observer: Observer,
        output: &PipeWriter,
        script: &str,
        duration: Duration,
    ) -> io::Result<Option<Grant>> {
        let held = File::open(".")?;
        let (result, writer) = UnixStream::pair()?;
        let child = Child(Some(spawn::program(
            Path::new("/bin/sh"),
            &["-c", script],
            &[(writer.as_fd(), 3), (output.as_fd(), 4)],
            Env::Only(&[]),
            None,
        )?));
        drop(writer);
        let timeout = observer.poll.timer();
        observer.poll.start(timeout, duration, None)?;
        let pid = child.0.unwrap();
        let observer_pid = observer.child.0.unwrap();
        let outcome = authorize(
            &mut observer,
            result,
            child,
            timeout,
            fs::canonicalize(".")?,
            File::open(".")?,
        );
        assert_eq!(pid.try_wait().unwrap(), Waited::NoChild);
        let grant = observer.finish(
            outcome.map(|approval| approval.map(|a| (a, held))),
            test_identity(),
        );
        if !matches!(grant, Ok(Some(_))) {
            assert_eq!(observer_pid.try_wait().unwrap(), Waited::NoChild);
        }
        grant
    }

    #[test]
    fn private_result_and_live_observer_must_agree_at_handoff() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let limit = Duration::from_secs(5);
        for script in [
            "exit 1",
            r#"echo '{"type":"cancelled"}' >&3; exec 3>&-; exit 1"#,
            r#"echo '{"type":"cancelled"}' >&3; echo extra >&3"#,
            r#"printf '%s' '{"type":"cancelled"}' >&3"#,
            r#"echo '{"type":"approved","root":"/","device":1,"inode":"2"}' >&3"#,
            r#"echo '{"type":"cancelled","root":"/"}' >&3"#,
            r#"echo garbage >&4; echo '{"type":"cancelled"}' >&3"#,
        ] {
            let (observer, _keep, output) = fixture();
            assert!(run(observer, &output, script, limit).is_err(), "{script}");
        }
        {
            let (observer, _keep, output) = fixture();
            assert!(
                run(
                    observer,
                    &output,
                    r#"echo '{"type":"cancelled"}' >&3"#,
                    limit
                )
                .unwrap()
                .is_none()
            );
        }
        {
            let (observer, _keep, output) = fixture();
            assert_eq!(
                run(observer, &output, "read line <&3", Duration::ZERO)
                    .unwrap_err()
                    .kind(),
                io::ErrorKind::TimedOut
            );
        }
        {
            let (mut observer, keep, _output) = fixture();
            drop(keep);
            let timer = observer.poll.timer();
            observer.poll.start(timer, limit, None).unwrap();
            while observer.check(false).is_ok() {
                observer
                    .poll
                    .turn(Mode::Wait, &mut Events::default())
                    .unwrap();
                assert!(observer.poll.is_active(timer));
            }
            assert_eq!(observer.child.0, None);
        }
        let root = fs::canonicalize(".").unwrap();
        let meta = root.metadata().unwrap();
        let scratch = fs::canonicalize("/tmp")
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::DirBuilder::new().mode(0o700).create(&scratch).unwrap();
        let external_root = scratch.join("external");
        fs::create_dir(&external_root).unwrap();
        let external_meta = external_root.metadata().unwrap();
        let external = Target {
            root: external_root,
            device: external_meta.dev().to_string(),
            inode: external_meta.ino().to_string(),
        };
        let approval = |device: String, external: Option<Target>| {
            let decision = Decision::Approved {
                root: root.clone(),
                device,
                inode: meta.ino().to_string(),
                external,
            };
            let record = protocol::json(&decision).replace('\'', "'\\''");
            format!("printf '%s\\n' '{record}' >&3")
        };
        let approved = approval(meta.dev().to_string(), Some(external.clone()));
        let ack = r#"IFS= read -r ack <&3 && exit 2; test "$ack" = "$(printf '\001')" || exit 3"#;
        let confirm = r#"printf '\001' >&3"#;
        let mut wrong = external.clone();
        wrong.inode = external_meta.ino().saturating_add(1).to_string();
        for script in [
            format!("{approved}; exit 0"),
            format!("{approved}; {ack}"),
            format!("{approved}; {ack}; printf '\\002' >&3"),
            format!("{approved}; {ack}; {confirm}; printf x >&3"),
            format!("{approved}; {ack}; {confirm}; exit 1"),
            format!(
                "{approved}; {ack}; {confirm}; echo '{{\"type\":\"refused\",\"message\":\"late\"}}' >&4"
            ),
            format!("{}; {ack}; {confirm}", approval("bad".into(), None)),
            format!(
                "{}; {ack}; {confirm}",
                approval(meta.dev().to_string(), Some(wrong))
            ),
            format!(
                "printf '%s\\n\\001' '{}' >&3; {ack}",
                protocol::json(&Decision::Approved {
                    root: root.clone(),
                    device: meta.dev().to_string(),
                    inode: meta.ino().to_string(),
                    external: None
                })
                .replace('\'', "'\\''")
            ),
        ] {
            let (observer, _keep, output) = fixture();
            assert!(run(observer, &output, &script, limit).is_err(), "{script}");
        }
        {
            let (observer, _keep, mut output) = fixture();
            let mut grant = run(
                observer,
                &output,
                &format!("{approved}; {ack}; {confirm}"),
                limit,
            )
            .unwrap()
            .unwrap();
            assert_eq!(grant.project().root, root);
            assert_eq!(grant.external(), Some(&external));
            let pinned = grant.approval.external.as_ref().unwrap();
            assert_eq!(
                pinned.directory.metadata().unwrap().ino(),
                external_meta.ino()
            );
            let peer = PaneId::new(2);
            let before = grant.refresh().unwrap().unwrap().membership(peer).unwrap();
            output
                .write_all(
                    br#"{"type":"pane_runtime","pane":"pane_2","runtime":"box"}
{"type":"pane_runtime","pane":"pane_2"}
"#,
                )
                .unwrap();
            let after = grant.refresh().unwrap().unwrap().membership(peer).unwrap();
            assert_ne!(before, after);
            drop(output);
            assert_eq!(
                grant.refresh().unwrap_err().kind(),
                io::ErrorKind::UnexpectedEof
            );
            let pid = grant.observer.child.0.unwrap();
            grant.stop().unwrap();
            assert_eq!(pid.try_wait().unwrap(), Waited::NoChild);
        }
        {
            let (observer, _keep, output) = fixture();
            let path = external.root.display();
            let script = format!(
                "{approved}; {ack}; /bin/mv {path} {path}.old && /bin/mkdir {path} || exit 4; {confirm}"
            );
            assert!(run(observer, &output, &script, limit).is_err());
            assert_ne!(external.root.metadata().unwrap().ino(), external_meta.ino());
        }
        fs::remove_dir_all(scratch).unwrap();
    }
}
