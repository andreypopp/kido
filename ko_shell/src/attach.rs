#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::fmt::{self, Write as _};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use ko_client::api;
use ko_client::webview::{Serve, Step};
use ko_client::wire::Caller;
use ko_pane_wire::webview::{Command as Escape, encode};
use ko_sys::event::{Events, Interest, Mode, Poll};
use ko_sys::fd::{self, Queue};
use ko_sys::pid::Program;
use ko_sys::signal::{Signal, Signals};
use ko_sys::spawn::{self, Env};
use ko_sys::{retry::retry, sock};
use ko_wire::api::Route;
use ko_wire::ids::SessionId;
use ko_wire::protocol::webview::{ATTACH_LINE_MAX, AttachHost, AttachStub, ServeOut};
use ko_wire::protocol::{self, LayoutPanes, Surface};
use sha2::{Digest, Sha256};

use crate::enter::{private_dir, user_dir};

#[derive(Debug)]
pub struct Attach {
    pub dir: PathBuf,
    pub caller: Caller,
    pub key: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub exe: PathBuf,
    pub xdg_runtime_dir: Option<String>,
    pub home: PathBuf,
    pub env: Vec<(String, String)>,
    pub terminal: bool,
}

#[derive(Debug)]
pub enum Failure {
    Layout(String),
    NoSession,
    NotPrivate(PathBuf),
    Start(String),
    Peer,
    HostDied(String),
    Record(String),
    Restart(io::Error),
    Io(io::Error),
}

impl fmt::Display for Failure {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Layout(message) => out.write_str(message),
            Self::NoSession => out.write_str("the pane is not in an open session"),
            Self::NotPrivate(dir) => write!(
                out,
                "{} is not a private directory of this user",
                dir.display()
            ),
            Self::Start(log) => write!(out, "the shared program did not start{log}"),
            Self::Peer => out.write_str("the shared program is not owned by this user"),
            Self::HostDied(log) => {
                write!(out, "the shared program ended without an exit record{log}")
            }
            Self::Record(message) => write!(out, "invalid attach record: {message}"),
            Self::Restart(error) => write!(out, "cannot restart: {error}"),
            Self::Io(error) => error.fmt(out),
        }
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

fn name(server: &Path, session: SessionId, key: &str) -> String {
    let mut hash = Sha256::new();
    for field in [
        server.as_os_str().as_encoded_bytes(),
        session.to_string().as_bytes(),
        key.as_bytes(),
    ] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field);
    }
    let mut name = String::with_capacity(32);
    for byte in hash.finalize().iter().take(16) {
        let _ = write!(name, "{byte:02x}");
    }
    name
}

fn log_tail(file: &File) -> String {
    let mut bytes = [0; 4096];
    let read = file.metadata().and_then(|meta| {
        let start = meta.len().saturating_sub(bytes.len() as u64);
        retry(|| file.read_at(&mut bytes, start))
    });
    match read.ok().and_then(|count| bytes.get(..count)) {
        Some(bytes) if !bytes.is_empty() => {
            format!(": {}", String::from_utf8_lossy(bytes).trim_end())
        }
        _ => String::new(),
    }
}

fn host_env(stub: &[(String, String)]) -> Vec<Vec<u8>> {
    const PATH: &[u8] = b"PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    stub.iter()
        .filter(|(key, _)| {
            matches!(
                key.as_str(),
                "HOME"
                    | "USER"
                    | "LOGNAME"
                    | "SHELL"
                    | "KO_SHELL"
                    | "ZDOTDIR"
                    | "TMPDIR"
                    | "TZ"
                    | "LANG"
                    | "KO_RUNTIME"
            ) || key.starts_with("LC_")
                || key.starts_with("XDG_")
        })
        .map(|(key, value)| format!("{key}={value}").into_bytes())
        .chain(std::iter::once(PATH.to_vec()))
        .collect()
}

#[derive(Debug)]
struct Connected {
    stream: UnixStream,
    log: File,
    child: Option<Program>,
}

fn retry_before(deadline: Instant) -> bool {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return false;
    }
    std::thread::sleep(left.min(Duration::from_millis(20)));
    Instant::now() < deadline
}

fn start_deadline(start: Duration) -> io::Result<Instant> {
    Instant::now()
        .checked_add(start)
        .ok_or_else(|| io::Error::other("the start deadline overflowed"))
}

fn connect(
    attach: &Attach,
    socket: &Path,
    lock: &Path,
    log: &Path,
    start: Duration,
) -> Result<Connected, Failure> {
    if socket.as_os_str().len() > sock::SUN_PATH_MAX {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("shared socket path exceeds {} bytes", sock::SUN_PATH_MAX),
        )
        .into());
    }
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(lock)?;
    let deadline = start_deadline(start)?;
    loop {
        let acquired = retry(|| match lock.try_lock() {
            Ok(()) => Ok(true),
            Err(TryLockError::WouldBlock) => Ok(false),
            Err(TryLockError::Error(error)) => Err(error),
        })?;
        if acquired {
            break;
        }
        if !retry_before(deadline) {
            return Err(
                io::Error::new(io::ErrorKind::TimedOut, "shared program start lock").into(),
            );
        }
    }
    loop {
        match sock::connect_nonblocking(socket) {
            Ok(stream) => {
                return Ok(Connected {
                    stream,
                    log: File::open(log)?,
                    child: None,
                });
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => break,
            Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
                match fs::remove_file(socket) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
                break;
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if !retry_before(deadline) {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "shared program connection",
                    )
                    .into());
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
    let null = File::open("/dev/null")?;
    let staging = log.with_extension("log-new");
    let output = OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&staging)?;
    fs::rename(staging, log)?;
    let env = host_env(&attach.env);
    let socket_arg = socket
        .to_str()
        .ok_or_else(|| io::Error::other("the shared socket path is not UTF-8"))?;
    let exe = std::path::absolute(&attach.exe)?;
    let child = spawn::grouped(
        &exe,
        &[
            "shell",
            "--",
            &attach.program,
            &format!("--ko-host={socket_arg}"),
        ],
        &[(null.as_fd(), 0), (output.as_fd(), 1), (output.as_fd(), 2)],
        Env::Only(&env),
        Some(&attach.home),
    )?;
    let deadline = start_deadline(start)?;
    loop {
        match sock::connect_nonblocking(socket) {
            Ok(stream) => {
                return Ok(Connected {
                    stream,
                    log: output,
                    child: Some(child),
                });
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound
                        | io::ErrorKind::ConnectionRefused
                        | io::ErrorKind::WouldBlock
                ) => {}
            Err(error) => return Err(error.into()),
        }
        if child.peek_exit()?.is_some() {
            child.reap()?;
            break;
        }
        if !retry_before(deadline) {
            break;
        }
    }
    Err(Failure::Start(log_tail(&output)))
}

fn reap(child: &mut Option<Program>) -> io::Result<()> {
    if let Some(program) = child.as_ref()
        && program.peek_exit()?.is_some()
        && let Some(program) = child.take()
    {
        program.reap()?;
    }
    Ok(())
}

fn enqueue(queue: &mut Queue, record: &AttachStub) -> io::Result<()> {
    let line = protocol::json(record);
    if line.len() > ATTACH_LINE_MAX {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "attach record line too long",
        ));
    }
    queue.extend(line.as_bytes());
    queue.extend(b"\n");
    Ok(())
}

fn flush_control(
    queue: &mut Option<Queue>,
    send: impl FnMut(&[u8]) -> io::Result<usize>,
) -> io::Result<()> {
    let Some(out) = queue.as_mut() else {
        return Ok(());
    };
    match out.flush_with(send) {
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
            ) =>
        {
            *queue = None;
            Ok(())
        }
        result => result,
    }
}

pub fn run(attach: &Attach) -> Result<u8, Failure> {
    let response = api::get(
        &attach.dir,
        Some(attach.caller.clone()),
        &Route::GetLayout {},
    )
    .map_err(|error| Failure::Layout(api::describe(&attach.dir, api::ReplyError::Server(error))))?;
    if response.status != 200 {
        return Err(Failure::Layout(format!(
            "GET /layout answered {}",
            response.status
        )));
    }
    let layout: LayoutPanes =
        protocol::decode(&response.body).map_err(|error| Failure::Layout(error.to_string()))?;
    let session = layout
        .snapshot
        .layout
        .open_sessions()
        .find(|session| session.panes().contains(&attach.caller.pane))
        .ok_or(Failure::NoSession)?
        .id;
    let dir = user_dir("ko-app", attach.xdg_runtime_dir.as_deref(), sock::uid());
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    if !private_dir(&dir) {
        return Err(Failure::NotPrivate(dir));
    }
    let stem = dir.join(name(&attach.dir.canonicalize()?, session, &attach.key));
    let log = stem.with_extension("log");
    let Connected {
        stream,
        log,
        mut child,
    } = connect(
        attach,
        &stem.with_extension("sock"),
        &stem.with_extension("lock"),
        &log,
        Duration::from_secs(10),
    )?;
    if sock::peer_uid(stream.as_fd())? != sock::uid() {
        return Err(Failure::Peer);
    }
    let signals = Signals::install(&[Signal::Term, Signal::Int, Signal::Hup, Signal::Child])?;
    reap(&mut child)?;
    let mut queue = Queue::default();
    enqueue(
        &mut queue,
        &AttachStub::Attach {
            args: attach.args.clone(),
            cwd: attach
                .cwd
                .to_str()
                .ok_or_else(|| io::Error::other("the launch directory is not UTF-8"))?
                .to_owned(),
            env: attach.env.iter().cloned().collect(),
        },
    )?;
    let mut queue = Some(queue);
    let mut poll = Poll::new();
    let signal = poll.watch(signals.fd(), Interest::Read);
    let control = poll.watch(stream.as_fd(), Interest::ReadWrite);
    let stdin = io::stdin();
    let input = layout
        .panes
        .iter()
        .find(|pane| pane.row.id == attach.caller.pane)
        .map(|pane| &pane.row.surface)
        .ok_or(Failure::NoSession)
        .map(|surface| {
            matches!(surface, Surface::Page { .. })
                .then(|| poll.watch(stdin.as_fd(), Interest::Read))
        })?;
    let mut events = Events::default();
    let mut pending = Vec::new();
    let mut line = Vec::new();
    let mut serve: Option<Serve> = None;
    let mut shown = false;
    let mut out = io::stdout().lock();
    let result = (|| -> Result<u8, Failure> {
        loop {
            if let Some(serve) = &mut serve {
                let step = serve.before(&mut poll, &mut |status| {
                    let record = match status {
                        ServeOut::Surface { surface } => AttachStub::Surface { surface },
                        ServeOut::Supported { supported } => AttachStub::Supported { supported },
                        _ => return Err(io::Error::other("unexpected serve status")),
                    };
                    if let Some(queue) = &mut queue {
                        enqueue(queue, &record)?;
                    }
                    Ok(())
                })?;
                if matches!(step, Step::Ended) {
                    return Ok(0);
                }
            }
            poll.interest(
                control,
                Interest::of(true, queue.as_ref().is_some_and(|queue| !queue.is_empty())),
            );
            poll.turn(Mode::Wait, &mut events)?;
            if events.ready().iter().any(|ready| ready.token == signal) {
                signals.take(&mut pending)?;
                if pending
                    .iter()
                    .any(|signal| matches!(signal, Signal::Term | Signal::Int | Signal::Hup))
                {
                    return Ok(0);
                }
                if pending.contains(&Signal::Child) {
                    reap(&mut child)?;
                }
                pending.clear();
            }
            if input.is_some_and(|input| {
                events.ready().iter().any(|ready| {
                    let ready = poll.wants(*ready);
                    ready.token == input && ready.read
                })
            }) && fd::read(stdin.as_fd(), &mut [0; 4096])? == 0
            {
                return Ok(0);
            }
            for ready in events.ready() {
                let ready = poll.wants(*ready);
                if ready.token != control {
                    continue;
                }
                if ready.read {
                    let mut bytes = [0; 4096];
                    let count = match fd::read(stream.as_fd(), &mut bytes) {
                        Ok(0) if line.is_empty() => return Err(Failure::HostDied(log_tail(&log))),
                        Ok(0) => return Err(Failure::Record("incomplete line".into())),
                        Ok(count) => count,
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => 0,
                        Err(error) => return Err(error.into()),
                    };
                    for part in bytes
                        .get(..count)
                        .unwrap_or_default()
                        .split_inclusive(|byte| *byte == b'\n')
                    {
                        let body = part.strip_suffix(b"\n");
                        let data = body.unwrap_or(part);
                        if line.len().saturating_add(data.len()) > ATTACH_LINE_MAX {
                            return Err(Failure::Record("line too long".into()));
                        }
                        line.extend_from_slice(data);
                        if body.is_none() {
                            continue;
                        }
                        let record = protocol::decode::<AttachHost>(&line)
                            .map_err(|error| Failure::Record(error.to_string()))?;
                        line.clear();
                        match record {
                            AttachHost::Socket { .. } if queue.is_none() => {}
                            AttachHost::Socket { path } if serve.is_none() => {
                                serve = Some(Serve::open(
                                    &mut poll,
                                    &attach.dir,
                                    attach.caller.clone(),
                                    Path::new(&path),
                                )?);
                            }
                            AttachHost::Socket { .. } => {
                                return Err(Failure::Record("duplicate socket".into()));
                            }
                            AttachHost::Show { path } if attach.terminal => {
                                out.write_all(&encode(&Escape::Enter(path.into())))?;
                                shown = true;
                                out.flush()?;
                            }
                            AttachHost::Hide {} if attach.terminal => {
                                out.write_all(&encode(&Escape::Leave))?;
                                shown = false;
                                out.flush()?;
                            }
                            AttachHost::Show { .. } | AttachHost::Hide {} => {}
                            AttachHost::Output { data } => {
                                out.write_all(data.as_bytes())?;
                                out.flush()?;
                            }
                            AttachHost::Exit { code, message } => {
                                if shown {
                                    out.write_all(&encode(&Escape::Leave))?;
                                    shown = false;
                                    out.flush()?;
                                }
                                if !message.is_empty() {
                                    writeln!(io::stderr().lock(), "{message}")?;
                                }
                                return Ok(code);
                            }
                            AttachHost::Restart { args, env } => {
                                return Err(Failure::Restart(
                                    Command::new(&attach.program)
                                        .args(args)
                                        .env_clear()
                                        .envs(env)
                                        .exec(),
                                ));
                            }
                        }
                    }
                }
                if ready.write {
                    flush_control(&mut queue, |bytes| sock::send(stream.as_fd(), bytes))?;
                    if queue.is_none()
                        && let Some(serve) = serve.take()
                    {
                        serve.close(&mut poll);
                    }
                }
            }
            if let Some(serve) = &mut serve {
                serve.after(&mut poll, &events)?;
            }
        }
    })();
    if shown {
        let leave = out
            .write_all(&encode(&Escape::Leave))
            .and_then(|()| out.flush());
        if result.is_ok() {
            leave?;
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn attach_stops_writes_on_broken_pipe_without_a_read_error() {
        let mut queue = Some(Queue::new(b"status\n".to_vec()));
        let result = flush_control(&mut queue, |_| Err(io::ErrorKind::BrokenPipe.into()));
        assert_eq!(result.map_err(|error| error.kind()), Ok(()));
        assert!(queue.is_none());
        let mut queue = Some(Queue::new(b"status\n".to_vec()));
        let result = flush_control(&mut queue, |_| Err(io::ErrorKind::PermissionDenied.into()));
        assert_eq!(
            result.map_err(|error| error.kind()),
            Err(io::ErrorKind::PermissionDenied)
        );
        assert!(queue.is_some());
    }

    #[test]
    fn attach_checks_the_full_socket_path_before_starting_a_host() {
        let dir = crate::test_support::scratch("attach-socket");
        let socket = dir.join(
            "x".repeat(
                sock::SUN_PATH_MAX
                    .saturating_sub(dir.as_os_str().len())
                    .saturating_sub(1),
            ),
        );
        let log = dir.join("host.log");
        File::create(&log).unwrap();
        let attach = Attach {
            dir: dir.clone(),
            caller: Caller {
                pane: "pane_1".parse().unwrap(),
                token: ko_wire::ids::PaneToken::mint().unwrap(),
            },
            key: String::new(),
            program: String::new(),
            args: Vec::new(),
            cwd: dir.clone(),
            exe: dir.join("nonexistent"),
            xdg_runtime_dir: None,
            home: dir.clone(),
            env: Vec::new(),
            terminal: false,
        };
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert!(
            connect(
                &attach,
                &socket,
                &dir.join("host.lock"),
                &log,
                Duration::ZERO
            )
            .is_ok()
        );
        let long = dir.join(format!(
            "{}x",
            socket.file_name().unwrap().to_str().unwrap()
        ));
        let failure =
            connect(&attach, &long, &dir.join("host.lock"), &log, Duration::ZERO).unwrap_err();
        assert_eq!(
            failure.to_string(),
            format!("shared socket path exceeds {} bytes", sock::SUN_PATH_MAX)
        );
        drop(listener);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn attach_host_gets_only_login_environment() {
        let stub = [
            ("KO_PANE", "pane_1"),
            ("KO_PANE_TOKEN", "token"),
            ("KO_SOCKET", "/tmp/socket"),
            ("PATH", "/venv/bin"),
            ("SECRET", "x"),
            ("HOME", "/home/user"),
            ("LC_ALL", "C"),
            ("XDG_RUNTIME_DIR", "/tmp/runtime"),
        ]
        .map(|(key, value)| (key.to_owned(), value.to_owned()));
        assert_eq!(
            host_env(&stub),
            [
                b"HOME=/home/user".as_slice(),
                b"LC_ALL=C",
                b"XDG_RUNTIME_DIR=/tmp/runtime",
                b"PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            ]
        );
    }

    #[test]
    fn attach_name_includes_each_field() {
        let a = "session_1".parse().unwrap();
        let b = "session_2".parse().unwrap();
        let base = name(Path::new("/a"), a, "k");
        assert_eq!(base.len(), 32);
        for other in [
            name(Path::new("/b"), a, "k"),
            name(Path::new("/a"), b, "k"),
            name(Path::new("/a"), a, "l"),
        ] {
            assert_ne!(base, other);
        }
        assert_ne!(name(Path::new("ab"), a, "c"), name(Path::new("a"), a, "bc"));
    }

    #[test]
    fn attach_refuses_a_directory_readable_by_others() {
        let dir = crate::test_support::scratch("attach-dir");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!private_dir(&dir));
        fs::remove_dir(dir).unwrap();
    }
}
