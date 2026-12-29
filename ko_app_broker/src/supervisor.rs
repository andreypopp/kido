#![deny(unsafe_code)]

use std::io;
use std::net::Shutdown;
use std::os::fd::AsFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use ko_sys::event::{Events, Interest, Mode, Token};
use ko_sys::fd::{self, Queue};
use ko_sys::pid::{Exit, Program};
use ko_sys::signal::Signal;
use ko_sys::sock;
use ko_sys::spawn::{self, Env};
use ko_wire::ids::{PaneId, SessionId};
use ko_wire::protocol::{
    self, Close, CloseConfirm, Command, CreatePane, Cwd, NewWindow, Placement, SessionRef, Variable,
};
use serde::{Deserialize, Serialize};

use crate::admission::{self, Grant, Programs, Target};
use crate::ipc::{RECORD_LIMIT, append_record, record, until};
use crate::lease::Lease;
use crate::storage::worker::{self, Link, Stopped};

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Project<'a> {
    Approved {
        #[serde(flatten)]
        target: &'a Target,
        #[serde(skip_serializing_if = "Option::is_none")]
        external: Option<&'a Target>,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Reply<'a> {
    Init {
        project: Project<'a>,
        owner: PaneId,
        session: SessionId,
    },
    Opened {
        placement: Placement,
    },
    Error {},
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Open { body: NewWindow },
}

#[derive(Debug)]
struct CheckedOpen {
    body: NewWindow,
    session: SessionId,
}

#[derive(Debug)]
struct HostEof;

impl std::fmt::Display for HostEof {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("dashboard host closed the link")
    }
}

impl std::error::Error for HostEof {}

fn append(bytes: &mut Vec<u8>, chunk: &[u8]) -> io::Result<()> {
    if bytes.len().saturating_add(chunk.len()) > RECORD_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    bytes.extend_from_slice(chunk);
    Ok(())
}

#[derive(Debug)]
struct Peer<'a> {
    stream: UnixStream,
    watch: Token,
    child: &'a Program,
}

impl Peer<'_> {
    fn read(&self, bytes: &mut [u8]) -> io::Result<usize> {
        let result = fd::read(self.stream.as_fd(), bytes);
        if result
            .as_ref()
            .is_err_and(|e| e.kind() == io::ErrorKind::WouldBlock)
            && self.child.peek_exit()?.is_some()
        {
            return match fd::read(self.stream.as_fd(), bytes) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => Err(io::Error::other(
                    "dashboard host exited before closing the link",
                )),
                other => other,
            };
        }
        result
    }

    fn quiet(&self) -> io::Result<()> {
        match self.read(&mut [0]) {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(()),
            Ok(0) => Err(io::Error::other(HostEof)),
            Ok(_) => Err(io::ErrorKind::InvalidData.into()),
            Err(error) => Err(error),
        }
    }
}

#[derive(Debug)]
struct Supervisor<'a> {
    grant: Grant,
    ko: &'a Path,
    node: PathBuf,
    host_dir: &'a Path,
    timeout: Duration,
    cleanup: Duration,
    events: Events,
    storage: Option<(Link, Token)>,
}

impl Supervisor<'_> {
    fn wait(&mut self, deadline: Option<Instant>) -> io::Result<()> {
        let poll = self.grant.poll();
        let Some(deadline) = deadline else {
            return poll.turn(Mode::Wait, &mut self.events);
        };
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let timer = poll.timer();
        let result = poll
            .start(timer, left, None)
            .and_then(|()| poll.turn(Mode::Wait, &mut self.events));
        poll.free(timer);
        result
    }

    fn refresh(&mut self) -> io::Result<Option<&Lease>> {
        let lease = self.grant.refresh()?;
        if let Some((storage, _)) = &self.storage {
            storage.quiet()?;
        }
        Ok(lease)
    }

    fn verified(&mut self) -> io::Result<bool> {
        if self.refresh()?.is_none() {
            return Ok(false);
        }
        self.grant.verify()?;
        Ok(self.refresh()?.is_some())
    }

    fn open_storage(&mut self, mut link: Link, deadline: Instant) -> io::Result<()> {
        let watch = self.grant.poll().watch(link.as_fd(), Interest::Read);
        let result = (|| {
            loop {
                let live = if link.writing_open() {
                    self.verified()?
                } else {
                    self.grant.refresh()?.is_some()
                };
                if Instant::now() >= deadline {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                let ready = link.advance(live)?;
                self.grant
                    .poll()
                    .interest(watch, Interest::of(true, live && link.writing_open()));
                if ready {
                    return Ok(());
                }
                self.wait(Some(deadline))?;
            }
        })();
        self.storage = Some((link, watch));
        result
    }

    fn stop_storage(&mut self) -> io::Result<()> {
        let Some((link, watch)) = self.storage.take() else {
            return Ok(());
        };
        self.grant.poll().unwatch(watch);
        match link.stop(self.grant.signals(), self.cleanup) {
            Stopped::Reaped(result) => result.map(drop),
            Stopped::Reap {
                child,
                grace,
                result,
            } => {
                let stopped = self.teardown(child, None, grace);
                result.and(stopped.map(drop))
            }
        }
    }

    fn send(&mut self, peer: &Peer, mut output: Queue, deadline: Instant) -> io::Result<()> {
        loop {
            let ready = self.verified()?;
            peer.quiet()?;
            if Instant::now() >= deadline {
                return Err(io::ErrorKind::TimedOut.into());
            }
            if ready {
                output.flush_with(|bytes| sock::send(peer.stream.as_fd(), bytes))?;
                if output.is_empty() {
                    self.grant.poll().interest(peer.watch, Interest::Read);
                    return Ok(());
                }
            }
            self.grant
                .poll()
                .interest(peer.watch, Interest::of(true, ready));
            self.wait(Some(deadline))?;
        }
    }

    fn receive(&mut self, peer: &Peer) -> io::Result<Option<(Request, Instant)>> {
        let mut bytes = Vec::new();
        let mut deadline = None;
        loop {
            self.refresh()?;
            let mut chunk = [0; 8192];
            match peer.read(&mut chunk) {
                Ok(0) if bytes.is_empty() => return Ok(None),
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(n) => {
                    let now = Instant::now();
                    let end = *deadline.get_or_insert(until(self.timeout)?);
                    if now >= end {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                    let chunk = chunk.get(..n).ok_or(io::ErrorKind::InvalidData)?;
                    if let Some(line) = append_record(&mut bytes, chunk)? {
                        let request =
                            protocol::decode(line).map_err(|_| io::ErrorKind::InvalidData)?;
                        return Ok(Some((request, end)));
                    }
                    continue;
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => return Err(error),
            }
            self.wait(deadline)?;
        }
    }

    fn validate(
        &self,
        body: NewWindow,
        owner: PaneId,
        session: SessionId,
    ) -> io::Result<CheckedOpen> {
        let invalid = io::ErrorKind::InvalidData;
        let NewWindow {
            session: target,
            name,
            pane,
        } = &body;
        let CreatePane {
            cwd,
            command,
            env,
            vars,
            parent,
            close,
            fixed_title,
            close_confirm,
            runtime,
        } = pane;
        let root = &self.grant.project().root;
        let Some(Cwd::Path(cwd)) = cwd else {
            return Err(invalid.into());
        };
        if *target != Some(SessionRef::Id(session))
            || name.is_none()
            || *parent != Some(owner)
            || Path::new(cwd.as_str()).as_os_str() != root.as_os_str()
            || runtime.is_some()
            || fixed_title.is_some()
            || *close != Close::Exit
            || *close_confirm != CloseConfirm::Busy
            || !vars.is_empty()
        {
            return Err(invalid.into());
        }
        let [
            Variable {
                name: options,
                value: empty_options,
            },
            Variable {
                name: path,
                value: empty_path,
            },
        ] = env.as_slice()
        else {
            return Err(invalid.into());
        };
        if options != "NODE_OPTIONS"
            || path != "NODE_PATH"
            || !empty_options.is_empty()
            || !empty_path.is_empty()
        {
            return Err(invalid.into());
        }
        let Some(Command::Page { argv }) = command else {
            return Err(invalid.into());
        };
        let [node, require, start, cli, run, entry, extra @ ..] = argv.as_slice() else {
            return Err(invalid.into());
        };
        if Path::new(node).as_os_str() != self.node.as_os_str()
            || require != "--require"
            || Path::new(start).as_os_str() != self.host_dir.join("start.cjs").as_os_str()
            || Path::new(cli).as_os_str() != self.host_dir.join("cli.ts").as_os_str()
            || run != "run"
        {
            return Err(invalid.into());
        }
        let entry = Path::new(entry);
        let apps = root.join(".koapp/apps");
        let rel = entry.strip_prefix(&apps).map_err(|_| invalid)?;
        let components: Vec<_> = rel.components().collect();
        use std::path::Component::Normal;
        match (components.as_slice(), extra) {
            ([Normal(file)], [flag])
                if flag == "--ko-page-only"
                    && file.as_bytes().ends_with(b".ts")
                    && !file.as_bytes().ends_with(b".d.ts") => {}
            ([Normal(_), Normal(file)], []) if *file == "page.ts" => {}
            _ => return Err(invalid.into()),
        }
        if entry.canonicalize()?.as_os_str() != entry.as_os_str() || !entry.metadata()?.is_file() {
            return Err(invalid.into());
        }
        Ok(CheckedOpen { body, session })
    }

    fn post(
        &mut self,
        peer: &Peer,
        open: CheckedOpen,
        deadline: Instant,
    ) -> io::Result<Option<Placement>> {
        self.refresh()?;
        let CheckedOpen { body, session } = open;
        let (input, reader) = UnixStream::pair()?;
        let (output, writer) = UnixStream::pair()?;
        input.set_nonblocking(true)?;
        output.set_nonblocking(true)?;
        let bytes = protocol::json(&body).into_bytes();
        if bytes.is_empty() || bytes.len() >= RECORD_LIMIT {
            return Ok(None);
        }
        let mut request = Queue::new(bytes);
        let child = match spawn::grouped(
            self.ko,
            &["api", "-X", "POST", "--input", "-", "/panes"],
            &[(reader.as_fd(), 0), (writer.as_fd(), 1)],
            Env::Only(self.grant.env()),
            None,
        ) {
            Ok(child) => child,
            Err(_) => return Ok(None),
        };
        drop((reader, writer));
        let write = self.grant.poll().watch(input.as_fd(), Interest::Write);
        let read = self.grant.poll().watch(output.as_fd(), Interest::Read);
        let result = (|| -> io::Result<Option<Placement>> {
            let mut response = Vec::new();
            let mut eof = false;
            let mut dispatched = false;
            loop {
                let ready = self.refresh()?.is_some();
                peer.quiet()?;
                if Instant::now() >= deadline {
                    return Ok(None);
                }
                self.grant
                    .poll()
                    .interest(write, Interest::of(false, ready && !request.is_empty()));
                if ready
                    && !request.is_empty()
                    && request
                        .flush_with(|bytes| sock::send(input.as_fd(), bytes))
                        .is_err()
                {
                    return Ok(None);
                }
                if request.is_empty() && !dispatched {
                    self.grant.poll().interest(write, Interest::Idle);
                    if ready {
                        let ready = self.verified()?;
                        peer.quiet()?;
                        if Instant::now() >= deadline {
                            return Ok(None);
                        }
                        if ready {
                            input.shutdown(Shutdown::Write)?;
                            dispatched = true;
                        }
                    }
                }
                if !eof {
                    let mut chunk = [0; 8192];
                    match fd::read(output.as_fd(), &mut chunk) {
                        Ok(0) => {
                            eof = true;
                            self.grant.poll().interest(read, Interest::Idle);
                        }
                        Ok(n) => {
                            if append(
                                &mut response,
                                chunk.get(..n).ok_or(io::ErrorKind::InvalidData)?,
                            )
                            .is_err()
                            {
                                return Ok(None);
                            }
                            continue;
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                        Err(_) => return Ok(None),
                    }
                }
                if let Some(exit) = child.peek_exit()? {
                    if exit != Exit::Exited(0) {
                        return Ok(None);
                    }
                    if dispatched && ready && eof {
                        return Ok(protocol::decode::<Placement>(&response)
                            .ok()
                            .filter(|placement| placement.session == session));
                    }
                }
                match self.wait(Some(deadline)) {
                    Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                        return Ok(None);
                    }
                    other => other?,
                }
            }
        })();
        let active = if result.is_ok() {
            Some(peer)
        } else {
            let _ = peer.stream.shutdown(Shutdown::Both);
            None
        };
        self.grant.poll().unwatch(write);
        self.grant.poll().unwatch(read);
        let stopped = self.teardown(child, active, Duration::ZERO);
        let placement = result?;
        stopped?;
        Ok(placement)
    }

    fn teardown(
        &mut self,
        child: Program,
        mut active: Option<&Peer>,
        grace: Duration,
    ) -> io::Result<Exit> {
        let mut failure = None;
        let mut pending = Vec::new();
        let mut exited = false;
        let mut storage = self.storage.is_some();
        for (kill, timeout) in [(false, grace), (true, self.cleanup)] {
            if kill && let Err(error) = child.signal(Signal::Kill) {
                failure.get_or_insert(error);
            }
            if exited {
                break;
            }
            let deadline = until(timeout)?;
            loop {
                if let Some(peer) = active {
                    if let Err(error) = self.refresh().map(|_| ()).and_then(|()| peer.quiet()) {
                        let _ = peer.stream.shutdown(Shutdown::Both);
                        active = None;
                        failure.get_or_insert(error);
                    }
                } else {
                    if let Err(error) = self.grant.signals().take(&mut pending) {
                        failure.get_or_insert(error);
                    }
                    pending.clear();
                    if storage
                        && let Some((link, _)) = &self.storage
                        && let Err(error) = link.quiet()
                    {
                        storage = false;
                        failure.get_or_insert(error);
                    }
                }
                match child.peek_exit() {
                    Ok(Some(_)) => {
                        exited = true;
                        break;
                    }
                    Ok(None) => {}
                    Err(error) => {
                        failure.get_or_insert(error);
                    }
                }
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                let wait = if active.is_some() {
                    self.wait(Some(deadline))
                } else {
                    let watch = self.storage.as_ref().filter(|_| storage);
                    fd::wait(
                        self.grant.signals().fd(),
                        fd::Want::Read,
                        watch.map(|(link, _)| link.as_fd()),
                        Some(left),
                    )
                    .map(|_| ())
                };
                if let Err(error) = wait {
                    failure.get_or_insert(error);
                    break;
                }
            }
        }
        let exit = if exited {
            child.reap()
        } else {
            match child.pid().try_wait()? {
                ko_sys::pid::Waited::Ended(exit) => Ok(exit),
                ko_sys::pid::Waited::NoChild => Err(io::ErrorKind::NotFound.into()),
                ko_sys::pid::Waited::Running => Err(io::ErrorKind::TimedOut.into()),
            }
        };
        failure.map_or(exit, Err)
    }

    fn supervise(
        &mut self,
        stream: UnixStream,
        child: Program,
        deadline: Instant,
    ) -> io::Result<()> {
        let watch = self.grant.poll().watch(stream.as_fd(), Interest::Read);
        let result = self.serve(
            &Peer {
                stream,
                watch,
                child: &child,
            },
            deadline,
        );
        self.grant.poll().unwatch(watch);
        let status = self.teardown(child, None, self.cleanup);
        if let Err(error) = result
            && !error.get_ref().is_some_and(|cause| cause.is::<HostEof>())
        {
            return Err(error);
        }
        let status = status?;
        if status != Exit::Exited(0) {
            return Err(io::Error::other("dashboard host failed"));
        }
        Ok(())
    }

    fn serve(&mut self, peer: &Peer, deadline: Instant) -> io::Result<()> {
        let (owner, session) = loop {
            if let Some(lease) = self.refresh()? {
                break (lease.owner(), lease.session());
            }
            peer.quiet()?;
            self.wait(Some(deadline))?;
        };
        let init = record(&Reply::Init {
            project: Project::Approved {
                target: self.grant.project(),
                external: self.grant.external(),
            },
            owner,
            session,
        })?;
        self.send(peer, init, deadline)?;
        while let Some((Request::Open { body }, deadline)) = self.receive(peer)? {
            let placement = match self.validate(body, owner, session) {
                Ok(open) => self.post(peer, open, deadline)?,
                Err(_) => None,
            };
            let reply = match placement {
                Some(placement) => Reply::Opened { placement },
                None => Reply::Error {},
            };
            self.send(peer, record(&reply)?, until(self.timeout)?)?;
        }
        Ok(())
    }
}

pub fn run(
    programs: Programs<'_>,
    host: &Path,
    connect: Duration,
    gate: Duration,
    timeout: Duration,
    grace: Duration,
) -> io::Result<()> {
    let invalid = io::ErrorKind::InvalidInput;
    if !host.is_absolute()
        || !programs.ko.is_absolute()
        || !programs.node.is_absolute()
        || !programs.gate.is_absolute()
    {
        return Err(invalid.into());
    }
    let host = host.canonicalize()?;
    let script = host.to_str().ok_or(invalid)?;
    let host_dir = host.parent().ok_or(invalid)?;
    let node = programs.node.canonicalize()?;
    let ko = programs.ko;
    let ko_dir = ko.parent().ok_or(invalid)?;
    if ko_dir.as_os_str().as_bytes().contains(&b':') {
        return Err(invalid.into());
    }
    let mut host_env = Vec::new();
    for (name, value) in [
        (
            b"HOME=".as_slice(),
            PathBuf::from(std::env::var_os("HOME").ok_or(invalid)?),
        ),
        (b"PATH=".as_slice(), ko_dir.to_owned()),
        (b"KO_DASHBOARD_KO=".as_slice(), ko.to_owned()),
    ] {
        if !value.is_absolute() {
            return Err(invalid.into());
        }
        host_env.push([name, value.as_os_str().as_bytes()].concat());
    }
    let Some(grant) = admission::admit(programs, connect, gate)? else {
        return Ok(());
    };
    let mut supervisor = Supervisor {
        grant,
        ko,
        node,
        host_dir,
        timeout,
        cleanup: grace,
        events: Events::default(),
        storage: None,
    };
    host_env.extend_from_slice(supervisor.grant.env());
    let result = (|| {
        let deadline = until(timeout)?;
        let storage = worker::start(&supervisor.grant)?;
        supervisor.open_storage(storage, deadline)?;
        let (stream, private) = UnixStream::pair()?;
        stream.set_nonblocking(true)?;
        loop {
            if supervisor.verified()? {
                if Instant::now() >= deadline {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                break;
            }
            supervisor.wait(Some(deadline))?;
        }
        let child = spawn::grouped(
            &supervisor.node,
            &[script],
            &[
                (io::stdin().as_fd(), 0),
                (io::stdout().as_fd(), 1),
                (private.as_fd(), 3),
            ],
            Env::Only(&host_env),
            None,
        )?;
        drop(private);
        supervisor.supervise(stream, child, deadline)
    })();
    let storage = supervisor.stop_storage();
    let grant = supervisor.grant.stop();
    result.and(storage).and(grant)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    use crate::admission::tests::{SIGNAL_TEST, grant_fixture};
    use ko_sys::pid::Waited;
    use ko_wire::ids::Instance;

    #[test]
    fn storage_reply_order_deadlines_and_idle_loss() {
        use std::io::Write;

        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let ready = r#"{"type":"ready","database":"55555555-5555-4555-8555-555555555555"}"#;
        let closed = r#"{"type":"closed"}"#;
        for (start, end, stale, open_error, close_error) in [
            (
                format!("printf '%s\\n' '{ready}'"),
                format!("printf '%s\\n' '{closed}'"),
                false,
                None,
                None,
            ),
            (
                format!("printf '%s\\n' '{ready}'"),
                "IFS= read -r ignored <&3".into(),
                false,
                None,
                Some(io::ErrorKind::TimedOut),
            ),
            (
                format!("printf '%s\\n' '{ready}'"),
                format!("printf '%s\\n' '{closed}' '{closed}'"),
                false,
                None,
                Some(io::ErrorKind::InvalidData),
            ),
            (
                format!("printf '%s\\n' '{ready}'"),
                "exit 0".into(),
                false,
                None,
                Some(io::ErrorKind::Other),
            ),
            (
                format!("printf '%s\\n' '{ready}'"),
                format!("printf '%s\\n' '{closed}'; exit 1"),
                false,
                None,
                Some(io::ErrorKind::Other),
            ),
            (
                "printf '{' >&3".into(),
                ":".into(),
                false,
                Some(io::ErrorKind::TimedOut),
                None,
            ),
            (
                ":".into(),
                ":".into(),
                false,
                Some(io::ErrorKind::TimedOut),
                None,
            ),
            (
                "printf '%s\\n' '{\"type\":\"ready\",\"database\":\"bad\"}'".into(),
                ":".into(),
                false,
                Some(io::ErrorKind::InvalidData),
                None,
            ),
            (
                format!("printf '%s\\n' '{closed}'"),
                ":".into(),
                false,
                Some(io::ErrorKind::Other),
                None,
            ),
            (
                format!("printf '%s\\n' '{ready}'"),
                ":".into(),
                true,
                Some(io::ErrorKind::TimedOut),
                None,
            ),
        ] {
            let (grant, _keep, mut observer) = grant_fixture(&root);
            let timeout = Duration::from_millis(250);
            let mut supervisor = Supervisor {
                grant,
                ko: Path::new("/bin/sh"),
                node: "/bin/sh".into(),
                host_dir: &root,
                timeout,
                cleanup: timeout,
                events: Events::default(),
                storage: None,
            };
            if stale {
                observer.write_all(b"{").unwrap();
            }
            let (stream, private) = UnixStream::pair().unwrap();
            stream.set_nonblocking(true).unwrap();
            let passed = root.join("received-open");
            let script = format!(
                "IFS= read -r open <&3 || exit 0; : > '{}'; {{ {start}; }} >&3; IFS= read -r close <&3 || exit 0; {{ {end}; }} >&3",
                passed.display()
            );
            let child = spawn::grouped(
                Path::new("/bin/sh"),
                &["-c", &script],
                &[(private.as_fd(), 3)],
                Env::Only(&[]),
                None,
            )
            .unwrap();
            let pid = child.pid();
            drop(private);
            let link = Link::opening(stream, child, Queue::new(b"open\n".to_vec()));
            let opened = supervisor.open_storage(link, until(timeout).unwrap());
            assert_eq!(
                opened.err().map(|error| error.kind()),
                open_error,
                "{start}"
            );
            let stopped = supervisor.stop_storage();
            let actual = stopped.err().map(|error| error.kind());
            if end.contains("; exit 1") {
                assert!(actual.is_some(), "nonzero exit after Closed");
            } else {
                assert_eq!(actual, close_error, "{end}");
            }
            supervisor.grant.stop().unwrap();
            assert_eq!(pid.try_wait().unwrap(), Waited::NoChild);
            assert_eq!(passed.exists(), !stale);
            if !stale {
                fs::remove_file(passed).unwrap();
            }
        }
        for exit in [
            "exec 3>&-; IFS= read -r block <&4",
            "exit 0",
            "printf 'unexpected' >&3; IFS= read -r block <&4",
        ] {
            let (grant, _keep, _observer) = grant_fixture(&root);
            let timeout = Duration::from_secs(2);
            let mut supervisor = Supervisor {
                grant,
                ko: Path::new("/bin/sh"),
                node: "/bin/sh".into(),
                host_dir: &root,
                timeout,
                cleanup: timeout,
                events: Events::default(),
                storage: None,
            };
            let (release, trigger) = io::pipe().unwrap();
            let (storage, private) = UnixStream::pair().unwrap();
            storage.set_nonblocking(true).unwrap();
            let script = format!(
                "IFS= read -r open <&3 || exit 1; printf '%s\\n' '{ready}' >&3; IFS= read -r trigger <&4 || exit 1; {exit}"
            );
            let child = spawn::grouped(
                Path::new("/bin/sh"),
                &["-c", &script],
                &[(private.as_fd(), 3), (release.as_fd(), 4)],
                Env::Only(&[]),
                None,
            )
            .unwrap();
            drop((private, release));
            supervisor
                .open_storage(
                    Link::opening(storage, child, Queue::new(b"open\n".to_vec())),
                    until(timeout).unwrap(),
                )
                .unwrap();
            let (host, private) = UnixStream::pair().unwrap();
            host.set_nonblocking(true).unwrap();
            let child = spawn::grouped(Path::new("/bin/sh"), &["-c", r#"IFS= read -r init <&3 || exit 1; printf 'now\n' >&4; exec /usr/bin/perl -e 'open my $fd, "<&=3" or exit 1; vec(my $read = "", fileno($fd), 1) = 1; exit 1 unless select($read, undef, undef, 2); exit(sysread($fd, my $b, 1) != 0)'"#], &[(private.as_fd(), 3), (trigger.as_fd(), 4)], Env::Only(&[]), None).unwrap();
            drop((private, trigger));
            let watch = supervisor.grant.poll().watch(host.as_fd(), Interest::Read);
            let peer = Peer {
                stream: host,
                child: &child,
                watch,
            };
            let deadline = until(timeout).unwrap();
            supervisor
                .send(&peer, Queue::new(b"init\n".to_vec()), deadline)
                .unwrap();
            let error = supervisor.receive(&peer).unwrap_err();
            assert!(matches!(
                error.kind(),
                io::ErrorKind::Other | io::ErrorKind::InvalidData
            ));
            drop(peer);
            supervisor.grant.poll().unwatch(watch);
            let _ = supervisor.teardown(child, None, timeout);
            assert!(supervisor.stop_storage().is_err());
            supervisor.grant.stop().unwrap();
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn storage_loss_stops_an_active_post_and_a_host_that_is_exiting() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let trigger = root.join("trigger");
        let released = root.join("storage-eof");
        let host_done = root.join("host-done");
        let ko = root.join("ko");
        fs::write(&ko, format!("#!/bin/sh\n/bin/cat >/dev/null || exit 1\nprintf '%s' \"$$\" > '{}'\nexec /usr/bin/perl -e 'select undef, undef, undef, 4'\n", trigger.display())).unwrap();
        fs::set_permissions(&ko, fs::Permissions::from_mode(0o700)).unwrap();
        let wait_for = |path: &Path| {
            format!(
                r#"/usr/bin/perl -MTime::HiRes=time -e '$d=time+3; until (-s $ARGV[0]) {{ exit 1 if time >= $d; select undef, undef, undef, 0.01 }}' '{}' || exit 2"#,
                path.display()
            )
        };
        for during_post in [true, false] {
            let (grant, _keep, _observer) = grant_fixture(&root);
            let timeout = Duration::from_secs(2);
            let mut supervisor = Supervisor {
                grant,
                ko: &ko,
                node: "/bin/sh".into(),
                host_dir: &root,
                timeout,
                cleanup: timeout,
                events: Events::default(),
                storage: None,
            };
            let (storage, private) = UnixStream::pair().unwrap();
            storage.set_nonblocking(true).unwrap();
            let storage_script = format!(
                r#"IFS= read -r open <&3 || exit 1
printf '%s\n' '{{"type":"ready","database":"55555555-5555-4555-8555-555555555555"}}' >&3
{}
exec 3>&-
printf 'closed' > '{}'
"#,
                wait_for(&trigger),
                released.display()
            );
            let child = spawn::grouped(
                Path::new("/bin/sh"),
                &["-c", &storage_script],
                &[(private.as_fd(), 3)],
                Env::Only(&[]),
                None,
            )
            .unwrap();
            let storage_pid = child.pid();
            drop(private);
            supervisor
                .open_storage(
                    Link::opening(storage, child, Queue::new(b"open\n".to_vec())),
                    until(timeout).unwrap(),
                )
                .unwrap();

            let (host, private) = UnixStream::pair().unwrap();
            host.set_nonblocking(true).unwrap();
            let wait = if during_post {
                r#"/usr/bin/perl -e 'open my $fd, "<&=3" or exit 1; vec(my $read = "", fileno($fd), 1) = 1; exit 1 unless select($read, undef, undef, 3); exit(sysread($fd, my $b, 1) != 0)' || exit 3"#.into()
            } else {
                format!("exec 3>&-\n{}", wait_for(&released))
            };
            let script = format!("{wait}\nprintf 'done' > '{}'", host_done.display());
            let child = spawn::grouped(
                Path::new("/bin/sh"),
                &["-c", &script],
                &[(private.as_fd(), 3)],
                Env::Only(&[]),
                None,
            )
            .unwrap();
            let host_pid = child.pid();
            drop(private);
            let watch = supervisor.grant.poll().watch(host.as_fd(), Interest::Read);
            let peer = Peer {
                stream: host,
                child: &child,
                watch,
            };
            if during_post {
                let session = SessionId::new(1);
                let open = CheckedOpen {
                    body: protocol::decode(br#"{"session":"session_1"}"#).unwrap(),
                    session,
                };
                let error = supervisor
                    .post(&peer, open, until(timeout).unwrap())
                    .unwrap_err();
                assert_eq!(error.to_string(), "dashboard storage process ended");
                let request = fs::read_to_string(&trigger).unwrap().parse().unwrap();
                assert_eq!(
                    ko_sys::pid::Pid::new(request).unwrap().try_wait().unwrap(),
                    Waited::NoChild
                );
            } else {
                let deadline = until(timeout).unwrap();
                assert_eq!(
                    fd::wait(peer.stream.as_fd(), fd::Want::Read, None, Some(timeout)).unwrap(),
                    fd::Waited::Ready
                );
                assert_eq!(peer.read(&mut [0]).unwrap(), 0);
                assert!(child.peek_exit().unwrap().is_none());
                fs::write(&trigger, b"host socket closed").unwrap();
                assert!(Instant::now() < deadline);
            }
            drop(peer);
            supervisor.grant.poll().unwatch(watch);
            let error = supervisor.teardown(child, None, timeout).unwrap_err();
            assert_eq!(error.to_string(), "dashboard storage process ended");
            assert!(supervisor.stop_storage().is_err());
            supervisor.grant.stop().unwrap();
            assert_eq!(host_pid.try_wait().unwrap(), Waited::NoChild);
            assert_eq!(storage_pid.try_wait().unwrap(), Waited::NoChild);
            assert_eq!(fs::read(&host_done).unwrap(), b"done");
            for path in [&trigger, &released, &host_done] {
                fs::remove_file(path).unwrap();
            }
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn private_host_open_errors_timeout_and_revocation() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        let ko = root.join("ko");
        let apps = root.join(".koapp/apps");
        let entry = apps.join("app.ts");
        let once = root.join("posted");
        let closed = root.join("closed");
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        fs::create_dir_all(&apps).unwrap();
        fs::write(&entry, "").unwrap();
        let valid = format!(
            r#"{{"type":"open","body":{{"session":"session_1","parent":"pane_1","name":"App","cwd":"{}","command":{{"type":"page","argv":["/bin/sh","--require","{}","{}","run","{}","--ko-page-only"]}},"env":[{{"name":"NODE_OPTIONS","value":""}},{{"name":"NODE_PATH","value":""}}]}}}}"#,
            root.display(),
            root.join("start.cjs").display(),
            root.join("cli.ts").display(),
            entry.display()
        );
        let bad = valid.replace("session_1", "session_2");
        let success = r#"{"type":"opened","placement":{"session":"session_1","window":"window_3","pane":"pane_4"}}"#;
        let failure = r#"{"type":"error"}"#;
        let placement = r#"{"session":"session_1","window":"window_3","pane":"pane_4"}"#;
        let owner_dead =
            r#"{"type":"dead","pane":"pane_1","dead":{"at":1,"cause":{"type":"exited","code":0}}}"#;
        let exchange = r#"exchange() { printf '%s\n' "$1" >&3; IFS= read -r reply <&3 && test "$reply" = "$2" || exit 4; }"#;
        let launch = format!("exchange '{bad}' '{failure}'; exchange '{valid}' '{success}'");
        let wait_for_ko = format!(
            r#"/usr/bin/perl -e '$d=time+5; until (-e $ARGV[0]) {{ exit 1 if time >= $d; select undef, undef, undef, 0.01 }}' '{}' || exit 5"#,
            once.display()
        );
        let dispatched = root.join("dispatched");
        for (host, api, error, count) in [
            (launch, format!("printf '%s' '{placement}'"), None, 1),
            (
                format!("exchange '{valid}' '{failure}'"),
                format!(
                    "printf '%s' '{}'",
                    placement.replace("session_1", "session_2")
                ),
                None,
                1,
            ),
            (
                format!("printf '%s\\n' '{valid}' >&3; {wait_for_ko}"),
                "exec /usr/bin/tail -f /dev/null".into(),
                None,
                1,
            ),
            (
                format!("exchange '{valid}' '{failure}'"),
                "exit 7".into(),
                None,
                1,
            ),
            (
                format!("exchange '{valid}' '{failure}'"),
                "exec /usr/bin/tail -f /dev/null".into(),
                None,
                1,
            ),
            (
                "printf '{' >&3; IFS= read -r unexpected <&3 && exit 5; :".into(),
                "exit 6".into(),
                Some(io::ErrorKind::TimedOut),
                0,
            ),
            (
                format!(
                    "printf '%s\\n' '{owner_dead}' >&4; printf '%s\\n' '{valid}' >&3; IFS= read -r unexpected <&3 && exit 5; :"
                ),
                "exit 6".into(),
                Some(io::ErrorKind::Other),
                0,
            ),
            (
                format!(
                    "printf '%s' '{owner_dead}' >&4; printf '%s\\n' '{valid}' >&3; {wait_for_ko}; printf '\\n' >&4; IFS= read -r unexpected <&3 && exit 5; :"
                ),
                format!(": > '{}'", dispatched.display()),
                Some(io::ErrorKind::Other),
                1,
            ),
        ] {
            let (grant, _keep, observer_output) = grant_fixture(&root);
            let timeout = Duration::from_secs(1);
            fs::write(
                &ko,
                format!(
                    r#"#!/bin/sh
printf 'post\n' >> '{once}'
[ "$*" = 'api -X POST --input - /panes' ] && [ "$KO_PANE" = pane_1 ] &&
[ "$KO_SOCKET" = /tmp/fake-ko/socket ] && [ "$KO_PANE_TOKEN" = 0123456789abcdef0123456789abcdef ] || exit 1
IFS= read -r request
case "$request" in *'"session":"session_1"'*'"parent":"pane_1"'*) ;; *) exit 3;; esac
{api}
"#,
                    once = once.display()
                ),
            )
            .unwrap();
            fs::set_permissions(&ko, fs::Permissions::from_mode(0o700)).unwrap();
            let (stream, private) = UnixStream::pair().unwrap();
            stream.set_nonblocking(true).unwrap();
            let script = format!(
                r#"IFS= read -r init <&3 || exit 1
case "$init" in '{{"type":"init","project":{{"type":"approved",'*'"owner":"pane_1","session":"session_1"}}') ;; *) exit 2;; esac
{exchange}
{host}
: > '{}'
"#,
                closed.display()
            );
            let child = spawn::grouped(
                Path::new("/bin/sh"),
                &["-c", &script],
                &[(private.as_fd(), 3), (observer_output.as_fd(), 4)],
                Env::Only(&[[b"HOME=".as_slice(), root.as_os_str().as_bytes()].concat()]),
                None,
            )
            .unwrap();
            let pid = child.pid();
            drop(private);
            let mut supervisor = Supervisor {
                grant,
                ko: &ko,
                node: "/bin/sh".into(),
                host_dir: &root,
                timeout,
                cleanup: Duration::from_secs(5),
                events: Events::default(),
                storage: None,
            };
            assert_eq!(
                supervisor
                    .supervise(stream, child, until(timeout).unwrap())
                    .err()
                    .map(|error| error.kind()),
                error,
                "{host}"
            );
            supervisor.grant.stop().unwrap();
            assert_eq!(pid.try_wait().unwrap(), Waited::NoChild);
            assert!(closed.exists(), "{host}");
            assert!(!dispatched.exists(), "{host}");
            fs::remove_file(&closed).unwrap();
            if count == 0 {
                assert!(!once.exists(), "{host}");
            } else {
                assert_eq!(
                    fs::read_to_string(&once).unwrap().lines().count(),
                    count,
                    "{host}"
                );
                fs::remove_file(&once).unwrap();
            }
        }
        fs::remove_dir_all(&root).unwrap();
    }
}
