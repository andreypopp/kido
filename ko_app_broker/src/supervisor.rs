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
use ko_wire::ids::{Instance, PaneId, SessionId};
use ko_wire::protocol::{
    self, CellPixels, Cells, Close, CloseConfirm, Command, CreatePane, Cwd, NewWindow, Placement,
    SessionRef, Variable, tools::ServiceRow,
};
use serde::{Deserialize, Serialize};

use crate::admission::{self, Grant, Programs, Target};
use crate::ipc::{RECORD_LIMIT, append_record, limited_record, record, until};
use crate::lease::{Lease, Room};
use crate::services::Notice;
use crate::storage::worker::{self, Dispatch, Link, Progress, Stopped};
use crate::tools::{Ticket, Tools};

mod data;
mod proof;
mod service_host;

use service_host::Host;

const SERVICES_LIMIT: usize = 4 * 1024 * 1024;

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
        services: bool,
    },
    Services {
        rows: Vec<ServiceRow>,
        failures: &'a [Notice],
    },
    ServicesUnavailable {},
    Tables {
        tables: Vec<TableName>,
    },
    Opened {
        placement: Placement,
    },
    Floated {
        pane: PaneId,
    },
    /// The edit ran and gave no pane: the float can be there.
    Unknown {},
    Panes {
        panes: Vec<PaneId>,
    },
    Error {},
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Open { body: Box<NewWindow> },
    Services {},
    Tables {},
    Panes {},
    Float { body: Box<NewWindow> },
}

/// A table of the database, by the name of its service and its own name.
#[derive(Debug, Serialize)]
struct TableName {
    service: String,
    name: String,
}

fn tables_record(tables: Option<Vec<TableName>>) -> io::Result<Queue> {
    if let Some(tables) = tables
        && let Some(record) = limited_record(&Reply::Tables { tables }, SERVICES_LIMIT)?
    {
        return Ok(record);
    }
    record(&Reply::Error {})
}

/// The `ko layout edit` edit which makes the float of an app.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Edit {
    AddFloat {
        session: SessionId,
        new: CreatePane,
        x: u16,
        y: u16,
        cols: Cells,
        rows: Cells,
        #[serde(skip_serializing_if = "Option::is_none")]
        cell_px: Option<CellPixels>,
    },
}

/// Half of the dashboard's window in each direction, at least 80x24 but not larger than the
/// window, in its centre. A dashboard which floats has no window.
fn add_float(session: SessionId, new: CreatePane, room: Option<Room>) -> Edit {
    let half = |whole: Cells, least: u16| {
        let cells = whole.get().div_ceil(2).max(least).min(whole.get());
        let start = whole.get().saturating_sub(cells) / 2;
        (Cells::clamped(usize::from(cells)), start)
    };
    let ((cols, x), (rows, y)) = match room {
        Some(room) => (half(room.cols, 80), half(room.rows, 24)),
        None => ((Cells::clamped(80), 4), (Cells::clamped(24), 2)),
    };
    Edit::AddFloat {
        session,
        new,
        x,
        y,
        cols,
        rows,
        cell_px: room.and_then(|room| room.cell_px),
    }
}

/// The part of the answer of `ko layout edit` which names the new pane.
#[derive(Debug, Serialize, Deserialize)]
struct Made {
    target: MadeTarget,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum MadeTarget {
    Pane { pane: PaneId },
}

fn made_pane(answer: &[u8]) -> Option<PaneId> {
    let Made {
        target: MadeTarget::Pane { pane },
    } = protocol::decode(answer).ok()?;
    Some(pane)
}

#[derive(Debug)]
struct CheckedOpen {
    body: NewWindow,
    session: SessionId,
}

/// Why a `ko` command gave no answer: it never ran, or its outcome is not known.
#[derive(Debug)]
enum Lost {
    Unsent,
    Unknown,
}

#[derive(Debug)]
struct HostEof;

impl std::fmt::Display for HostEof {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("dashboard host closed the link")
    }
}

impl std::error::Error for HostEof {}

fn service_record(rows: Vec<ServiceRow>, failures: &[Notice]) -> io::Result<Queue> {
    match limited_record(&Reply::Services { rows, failures }, SERVICES_LIMIT)? {
        Some(record) => Ok(record),
        None => record(&Reply::ServicesUnavailable {}),
    }
}

fn append(bytes: &mut Vec<u8>, chunk: &[u8], limit: usize) -> io::Result<()> {
    if bytes.len().saturating_add(chunk.len()) > limit {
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
    resume: bool,
    storage: Option<(Link, Token)>,
    data: Option<data::Data>,
    tools: Option<Tools>,
    services: Host,
    proofs: Vec<(Ticket, proof::Pending)>,
    proved: Vec<(Ticket, Option<Instance>)>,
    /// The panes that `open` created in this run.
    opened: Vec<PaneId>,
}

impl Supervisor<'_> {
    fn wait(&mut self, deadline: Option<Instant>, children: &[&Program]) -> io::Result<()> {
        let now = Instant::now();
        if deadline.is_some_and(|end| now >= end) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        for child in children {
            if child.peek_exit()?.is_some() {
                return Ok(());
            }
        }
        let mut wake = self
            .resume
            .then_some(now)
            .into_iter()
            .chain(deadline)
            .chain(self.services.wake(now))
            .chain(self.proofs.iter().map(|(_, proof)| proof.deadline()))
            .chain(self.data.as_ref().and_then(data::Data::deadline))
            .min();
        for (_, proof) in &self.proofs {
            if proof.exited_since_turn()? {
                wake = Some(now);
                break;
            }
        }
        let poll = self.grant.poll();
        if let Some(wake) = wake {
            let timer = poll.timer();
            let result = poll
                .start(timer, wake.saturating_duration_since(Instant::now()), None)
                .and_then(|()| poll.turn(Mode::Wait, &mut self.events));
            poll.free(timer);
            result?;
        } else {
            poll.turn(Mode::Wait, &mut self.events)?;
        }
        self.resume = self.pump()?;
        Ok(())
    }

    fn pump(&mut self) -> io::Result<bool> {
        if self.data.as_ref().is_some_and(data::Data::failed) {
            return self.turn_data(Ok(()));
        }
        self.turn_services()?;
        let Some(tools) = &mut self.tools else {
            return Ok(false);
        };
        tools.turn(&mut self.grant, &self.events)?;
        let mut index = 0;
        while let Some((ticket, proof)) = self.proofs.get_mut(index) {
            let obsolete = self
                .grant
                .refresh()?
                .is_some_and(|lease| !tools.current(*ticket, lease));
            if let Some(result) = proof.advance(&mut self.grant, self.cleanup, obsolete)? {
                let (ticket, proof) = self.proofs.swap_remove(index);
                proof.finish(&mut self.grant, self.cleanup)?;
                self.proved.push((ticket, result));
            } else {
                index = index.saturating_add(1);
            }
        }
        while let Some(lease) = self.grant.refresh()? {
            if let Some((ticket, result)) = self.proved.pop() {
                tools.complete_proof(ticket, result, lease)?;
                continue;
            }
            let Some(proof) = tools.take_proof(lease) else {
                break;
            };
            let ticket = proof.ticket;
            if !tools.current(ticket, lease) {
                tools.cancel(ticket);
            } else {
                match proof::Pending::start(&mut self.grant, self.ko, proof) {
                    Ok(proof) => self.proofs.push((ticket, proof)),
                    Err(_) => self.proved.push((ticket, None)),
                }
            }
        }
        let catalog = if let Some((link, watch)) = &mut self.storage {
            let result = catalog(&mut self.grant, tools, link).map_err(io::Error::other);
            let interest = result.as_ref().map_or(Interest::Idle, |progress| {
                Interest::of(true, *progress == Progress::Write)
            });
            self.grant.poll().interest(*watch, interest);
            result
        } else {
            Ok(Progress::Idle)
        };
        tools.turn(&mut self.grant, &Events::default())?;
        let cancelled = matches!(catalog, Ok(Progress::Cancelled));
        let control = catalog.map(drop).and_then(|()| {
            self.storage
                .as_ref()
                .map_or(Ok(()), |(link, _)| link.child_alive())
        });
        let resume = self.turn_data(control)?;
        Ok(cancelled || resume)
    }

    fn turn_data(&mut self, control: io::Result<()>) -> io::Result<bool> {
        let (Some(data), Some(tools)) = (&mut self.data, &mut self.tools) else {
            return control.map(|()| false);
        };
        data.watch_catalog(
            self.storage
                .as_ref()
                .is_some_and(|(link, _)| link.catalog_outstanding()),
        );
        let result = data.turn(&mut self.grant, tools, control.err());
        if data.failed()
            && let Some((_, watch)) = &self.storage
        {
            self.grant.poll().interest(*watch, Interest::Idle);
        }
        if result.is_err() {
            let _ = tools.drain_data_replies(&mut self.grant);
        }
        result
    }

    fn stop_tools(&mut self) -> io::Result<()> {
        let data = self
            .data
            .as_mut()
            .map_or(Ok(()), |data| data.stop(&mut self.grant));
        let result = self
            .tools
            .take()
            .map_or(Ok(()), |tools| tools.stop(&mut self.grant));
        self.proved.clear();
        data.and(result).and(proof::stop(
            std::mem::take(&mut self.proofs)
                .into_iter()
                .map(|(_, proof)| proof)
                .collect(),
            &mut self.grant,
            self.cleanup,
        ))
    }

    fn refresh(&mut self) -> io::Result<Option<&Lease>> {
        if self.data.as_ref().is_some_and(data::Data::failed) {
            return Ok(None);
        }
        if let Some((storage, _)) = &mut self.storage {
            if self.tools.is_some() {
                if let Err(error) = storage.child_alive() {
                    self.resume |= self.turn_data(Err(error))?;
                    return Ok(None);
                }
            } else {
                storage.receive_catalog()?;
            }
        }
        self.grant.refresh()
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
                self.wait(Some(deadline), &[])?;
            }
        })();
        if let Some(data) = link.take_data() {
            self.data = Some(data::Data::new(data, &mut self.grant));
        }
        self.storage = Some((link, watch));
        result
    }

    fn stop_storage(&mut self) -> io::Result<()> {
        let Some((link, watch)) = self.storage.take() else {
            return Ok(());
        };
        self.grant.poll().unwatch(watch);
        let _data = self.data.take();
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
            self.wait(Some(deadline), &[peer.child])?;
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
            self.wait(deadline, &[peer.child])?;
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
            ([Normal(file)], [page_only, watch])
                if page_only == "--ko-page-only"
                    && watch == "--ko-watch"
                    && file.as_bytes().ends_with(b".ts")
                    && !file.as_bytes().ends_with(b".d.ts") => {}
            ([Normal(_), Normal(file)], [watch]) if watch == "--ko-watch" && *file == "page.ts" => {
            }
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
        let CheckedOpen { body, session } = open;
        let bytes = protocol::json(&body).into_bytes();
        if bytes.is_empty() || bytes.len() >= RECORD_LIMIT {
            return Ok(None);
        }
        let response = self.command(
            peer,
            &["api", "-X", "POST", "--input", "-", "/panes"],
            Some(bytes),
            RECORD_LIMIT,
            deadline,
        )?;
        Ok(response.ok().and_then(|response| {
            protocol::decode::<Placement>(&response)
                .ok()
                .filter(|placement| placement.session == session)
        }))
    }

    /// Runs one `ko` command with the grant. It dispatches only while the lease holds: with an
    /// input at the close of the input, else at the start.
    fn command(
        &mut self,
        peer: &Peer,
        args: &[&str],
        input: Option<Vec<u8>>,
        limit: usize,
        deadline: Instant,
    ) -> io::Result<Result<Vec<u8>, Lost>> {
        let has_input = input.is_some();
        if !has_input {
            while !self.verified()? {
                peer.quiet()?;
                if Instant::now() >= deadline {
                    return Ok(Err(Lost::Unsent));
                }
                self.wait(Some(deadline), &[peer.child])?;
            }
            if self.refresh()?.is_none() {
                return Ok(Err(Lost::Unsent));
            }
        } else {
            self.refresh()?;
        }
        let (input_end, reader) = UnixStream::pair()?;
        let (output, writer) = UnixStream::pair()?;
        input_end.set_nonblocking(true)?;
        output.set_nonblocking(true)?;
        let mut request = Queue::new(input.unwrap_or_default());
        let child = match spawn::grouped(
            self.ko,
            args,
            &[(reader.as_fd(), 0), (writer.as_fd(), 1)],
            Env::Only(&self.grant.env()),
            None,
        ) {
            Ok(child) => child,
            Err(_) => return Ok(Err(Lost::Unsent)),
        };
        drop((reader, writer));
        if !has_input {
            input_end.shutdown(Shutdown::Write)?;
        }
        let write = self.grant.poll().watch(input_end.as_fd(), Interest::Write);
        let read = self.grant.poll().watch(output.as_fd(), Interest::Read);
        let result = (|| -> io::Result<Result<Vec<u8>, Lost>> {
            let mut response = Vec::new();
            let mut eof = false;
            let mut dispatched = !has_input;
            loop {
                let ready = self.refresh()?.is_some();
                peer.quiet()?;
                if Instant::now() >= deadline {
                    return Ok(Err(Lost::Unknown));
                }
                self.grant
                    .poll()
                    .interest(write, Interest::of(false, ready && !request.is_empty()));
                if ready
                    && !request.is_empty()
                    && request
                        .flush_with(|bytes| sock::send(input_end.as_fd(), bytes))
                        .is_err()
                {
                    return Ok(Err(Lost::Unknown));
                }
                if request.is_empty() && !dispatched {
                    self.grant.poll().interest(write, Interest::Idle);
                    if ready {
                        let ready = self.verified()?;
                        peer.quiet()?;
                        if Instant::now() >= deadline {
                            return Ok(Err(Lost::Unknown));
                        }
                        if ready {
                            if self.refresh()?.is_none() {
                                return Ok(Err(Lost::Unknown));
                            }
                            input_end.shutdown(Shutdown::Write)?;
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
                                limit,
                            )
                            .is_err()
                            {
                                return Ok(Err(Lost::Unknown));
                            }
                            continue;
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                        Err(_) => return Ok(Err(Lost::Unknown)),
                    }
                }
                let exit = child.peek_exit()?;
                if let Some(exit) = exit {
                    if exit != Exit::Exited(0) {
                        return Ok(Err(Lost::Unknown));
                    }
                    if dispatched && ready && eof {
                        return Ok(Ok(response));
                    }
                }
                let children = [&child, peer.child];
                let children = if exit.is_none() {
                    &children[..]
                } else {
                    &children[1..]
                };
                match self.wait(Some(deadline), children) {
                    Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                        return Ok(Err(Lost::Unknown));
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
        let response = result?;
        stopped?;
        Ok(response)
    }

    /// The current lease, after the observer's waiting events.
    fn leased(&mut self, peer: &Peer, deadline: Instant) -> io::Result<&Lease> {
        self.grant.poll().turn(Mode::Peek, &mut self.events)?;
        self.resume = self.pump()?;
        while self.grant.refresh()?.is_none() {
            peer.quiet()?;
            self.wait(Some(deadline), &[peer.child])?;
        }
        self.grant
            .refresh()?
            .ok_or(io::ErrorKind::NotConnected.into())
    }

    fn float(
        &mut self,
        peer: &Peer,
        open: CheckedOpen,
        deadline: Instant,
    ) -> io::Result<Result<PaneId, Lost>> {
        let CheckedOpen { body, session } = open;
        let room = self.leased(peer, deadline)?.room();
        let edit = protocol::json(&add_float(session, body.pane, room));
        let response = self.command(
            peer,
            &["layout", "edit", &edit],
            None,
            // The answer has the whole layout document.
            SERVICES_LIMIT,
            deadline,
        )?;
        // The exit status of `ko` does not tell a refusal from a lost answer.
        Ok(response.and_then(|response| made_pane(&response).ok_or(Lost::Unknown)))
    }

    /// `None`: the broker has no list now.
    fn tables(&mut self, peer: &Peer, deadline: Instant) -> io::Result<Option<Vec<TableName>>> {
        let Some(receipt) = self.data.as_mut().and_then(data::Data::request_tables) else {
            return Ok(None);
        };
        self.resume = true;
        loop {
            if let Some(tables) = self
                .data
                .as_mut()
                .and_then(|data| data.take_tables(receipt))
            {
                return Ok(tables.ok().map(|tables| {
                    tables
                        .as_ref()
                        .iter()
                        // The page shows stored tables, not table functions.
                        .filter(|table| table.args.is_none())
                        .filter_map(|table| {
                            let service = table.owner.name.as_ref();
                            let name =
                                table.name.as_ref().get(service.len().saturating_add(1)..)?;
                            Some(TableName {
                                service: service.to_owned(),
                                name: name.to_owned(),
                            })
                        })
                        .collect()
                }));
            }
            peer.quiet()?;
            match self.wait(Some(deadline), &[peer.child]) {
                Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                    if let Some(data) = &mut self.data {
                        data.cancel_tables(receipt)?;
                        self.resume = true;
                    }
                    return Ok(None);
                }
                other => other?,
            }
        }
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
                        && let Some((link, _)) = &mut self.storage
                        && let Err(error) = link.receive_catalog()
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
                    self.wait(
                        Some(deadline),
                        &[&child, active.map_or(&child, |peer| peer.child)],
                    )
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
        let stopping = Instant::now();
        let services = self.stop_services();
        let tools = self.stop_tools();
        let status = self.teardown(child, None, self.cleanup.saturating_sub(stopping.elapsed()));
        if !matches!(status, Ok(Exit::Exited(0))) {
            self.clear_records();
        }
        if let Err(error) = result
            && !error.get_ref().is_some_and(|cause| cause.is::<HostEof>())
        {
            return Err(error);
        }
        services?;
        tools?;
        let status = status?;
        if status != Exit::Exited(0) {
            return Err(io::Error::other("dashboard host failed"));
        }
        Ok(())
    }

    /// A host which did not exit cleanly leaves its status records, and the final ones of them
    /// stay over the next prompt. A failure leaves them.
    fn clear_records(&mut self) {
        let path = format!("/panes/{}/status", self.grant.pane());
        let Ok((mut input, reader)) = UnixStream::pair() else {
            return;
        };
        if io::Write::write_all(&mut input, br#"{"type":"clear","id":""}"#).is_err() {
            return;
        }
        drop(input);
        if let Ok(child) = spawn::grouped(
            self.ko,
            &["api", "-X", "POST", "--input", "-", &path],
            &[(reader.as_fd(), 0)],
            Env::Only(&self.grant.env()),
            None,
        ) {
            let _ = self.teardown(child, None, self.cleanup);
        }
    }

    fn serve(&mut self, peer: &Peer, deadline: Instant) -> io::Result<()> {
        let (owner, session) = loop {
            if let Some(lease) = self.refresh()? {
                break (lease.owner(), lease.session());
            }
            peer.quiet()?;
            self.wait(Some(deadline), &[peer.child])?;
        };
        let init = record(&Reply::Init {
            project: Project::Approved {
                target: self.grant.project(),
                external: self.grant.external(),
            },
            owner,
            session,
            services: true,
        })?;
        self.send(peer, init, deadline)?;
        while let Some((request, deadline)) = self.receive(peer)? {
            match request {
                Request::Open { body } => {
                    let placement = match self.validate(*body, owner, session) {
                        Ok(open) => self.post(peer, open, deadline)?,
                        Err(_) => None,
                    };
                    let reply = match placement {
                        Some(placement) => {
                            self.opened.push(placement.pane);
                            Reply::Opened { placement }
                        }
                        None => Reply::Error {},
                    };
                    self.send(peer, record(&reply)?, until(self.timeout)?)?;
                }
                Request::Panes {} => {
                    let mut opened = std::mem::take(&mut self.opened);
                    let lease = self.leased(peer, deadline)?;
                    opened.retain(|id| !lease.gone(*id));
                    self.opened = opened;
                    let panes = self.opened.clone();
                    self.send(peer, record(&Reply::Panes { panes })?, deadline)?;
                }
                Request::Float { body } => {
                    let pane = match self.validate(*body, owner, session) {
                        Ok(open) => self.float(peer, open, deadline)?,
                        Err(_) => Err(Lost::Unsent),
                    };
                    let reply = match pane {
                        Ok(pane) => {
                            self.opened.push(pane);
                            Reply::Floated { pane }
                        }
                        Err(Lost::Unsent) => Reply::Error {},
                        Err(Lost::Unknown) => Reply::Unknown {},
                    };
                    self.send(peer, record(&reply)?, until(self.timeout)?)?;
                }
                Request::Tables {} => {
                    // Below the page's limit of 3 s for a services read, which waits behind.
                    let deadline = deadline.min(until(Duration::from_secs(2))?);
                    let tables = self.tables(peer, deadline)?;
                    // A read which used its whole time still gets the answer.
                    self.send(peer, tables_record(tables)?, until(self.timeout)?)?;
                }
                Request::Services {} => {
                    let deadline = deadline.min(until(Duration::from_secs(3))?);
                    self.grant.poll().turn(Mode::Peek, &mut self.events)?;
                    self.resume = self.pump()?;
                    let rows = loop {
                        if let Some(lease) = self.grant.refresh()? {
                            break self
                                .tools
                                .as_mut()
                                .ok_or(io::ErrorKind::NotConnected)?
                                .rows(lease);
                        }
                        peer.quiet()?;
                        self.wait(Some(deadline), &[peer.child])?;
                    };
                    self.send(
                        peer,
                        service_record(rows, self.service_failures())?,
                        deadline,
                    )?;
                }
            }
        }
        Ok(())
    }
}

fn catalog(grant: &mut Grant, tools: &mut Tools, link: &mut Link) -> io::Result<Progress> {
    link.receive_catalog()?;
    let Some(lease) = grant.refresh()? else {
        return Ok(Progress::Paused);
    };
    if let Some((ticket, outcome)) = link.take_catalog() {
        tools.complete_catalog(ticket, outcome, lease)?;
    }
    if link.catalog_idle()
        && let Some(call) = tools.take_catalog(lease)
    {
        let ticket = call.ticket;
        if let Err(error) = link.begin_catalog(call) {
            tools.cancel(ticket);
            return Err(error);
        }
    }
    link.send_catalog(|ticket| {
        grant.verify()?;
        let Some(lease) = grant.refresh()? else {
            return Ok(Dispatch::Pending);
        };
        if tools.current(ticket, lease) {
            Ok(Dispatch::Live)
        } else {
            tools.cancel(ticket);
            Ok(Dispatch::Stale)
        }
    })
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
    let home = PathBuf::from(std::env::var_os("HOME").ok_or(invalid)?);
    let state = admission::state_home()?;
    // The app children get the user's environment, which the host itself does not.
    let mut host_env: Vec<Vec<u8>> = std::env::vars_os()
        .map(|(name, value)| {
            [
                b"KO_DASHBOARD_ENV_".as_slice(),
                name.as_bytes(),
                b"=",
                value.as_bytes(),
            ]
            .concat()
        })
        .collect();
    for (name, value) in [
        (b"HOME=".as_slice(), home),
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
        resume: false,
        storage: None,
        data: None,
        tools: None,
        services: Host::Off,
        proofs: Vec::new(),
        proved: Vec::new(),
        opened: Vec::new(),
    };
    host_env.extend(supervisor.grant.env());
    let result = (|| {
        let deadline = until(timeout)?;
        let storage = worker::start(&supervisor.grant)?;
        supervisor.open_storage(storage, deadline)?;
        let database = supervisor
            .storage
            .as_ref()
            .and_then(|(link, _)| link.database())
            .ok_or(io::ErrorKind::InvalidData)?;
        let (stream, private) = UnixStream::pair()?;
        stream.set_nonblocking(true)?;
        loop {
            if supervisor.verified()? {
                if Instant::now() >= deadline {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                supervisor.tools = Tools::start(&mut supervisor.grant, database.clone())?;
                if supervisor.tools.is_some() {
                    break;
                }
            }
            supervisor.wait(Some(deadline), &[])?;
        }
        while !supervisor.start_services(&host, &database, &state)? {
            supervisor.wait(Some(deadline), &[])?;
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
    let services = supervisor.stop_services();
    let tools = supervisor.stop_tools();
    let storage = supervisor.stop_storage();
    let grant = supervisor.grant.stop();
    result.and(services).and(tools).and(storage).and(grant)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    use crate::admission::tests::{SIGNAL_TEST, grant_fixture, tools_fixture};
    use ko_sys::pid::Waited;
    use ko_wire::ids::Instance;

    use crate::ipc::GUARD;
    use crate::storage::data::DataLink;

    #[test]
    fn observer_wake_and_stale_catalog_do_not_strand_queued_work() {
        use crate::lease::tests::LAYOUT;
        use ko_wire::protocol::tools::{DatabaseId, HostGrant};
        use std::io::{BufRead, BufReader, Write};

        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let (mut grant, _observer_keep, mut observer, lock) = tools_fixture(&root);
        let database = "55555555-5555-4555-8555-555555555555";
        let mut tools = Tools::start(
            &mut grant,
            DatabaseId::try_from(database.to_owned()).unwrap(),
        )
        .unwrap()
        .unwrap();
        let host = "1".repeat(64);
        tools.set_host(Some(HostGrant::try_from(host.clone()).unwrap()));
        let timeout = Duration::from_secs(2);
        let mut supervisor = Supervisor {
            grant,
            ko: Path::new("/bin/sh"),
            node: PathBuf::from("/bin/sh"),
            host_dir: &root,
            timeout,
            cleanup: Duration::from_millis(100),
            events: Events::default(),
            resume: false,
            storage: None,
            data: None,
            tools: Some(tools),
            services: Host::Off,
            proofs: Vec::new(),
            proved: Vec::new(),
            opened: Vec::new(),
        };
        observer.write_all(b"{").unwrap();
        assert!(supervisor.refresh().unwrap().is_none());
        writeln!(observer, "{}", &LAYOUT[1..]).unwrap();
        supervisor.wait(Some(until(timeout).unwrap()), &[]).unwrap();
        assert!(
            !supervisor.events.ready().is_empty(),
            "the observer must wake the poll"
        );
        assert!(supervisor.refresh().unwrap().is_some());

        observer.write_all(b"{").unwrap();
        supervisor.wait(Some(until(timeout).unwrap()), &[]).unwrap();
        assert!(supervisor.refresh().unwrap().is_none());
        writeln!(observer, "{}", &LAYOUT[1..]).unwrap();
        assert!(supervisor.refresh().unwrap().is_some());

        let mut connect = || {
            let mut socket = UnixStream::connect(lock.with_extension("sock")).unwrap();
            socket.set_nonblocking(true).unwrap();
            writeln!(
                socket,
                "{{\"type\":\"host_hello\",\"version\":1,\"grant\":\"{host}\"}}"
            )
            .unwrap();
            let deadline = until(timeout).unwrap();
            let mut reader = BufReader::new(socket);
            let mut line = Vec::new();
            loop {
                supervisor.wait(Some(deadline), &[]).unwrap();
                match reader.read_until(b'\n', &mut line) {
                    Ok(n) if n > 0 => {
                        assert!(line.ends_with(b"\n"));
                        assert!(line.starts_with(br#"{"type":"welcome""#));
                        return reader.into_inner();
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                    other => panic!("welcome: {other:?}"),
                }
            }
        };
        let mut first = connect();
        let mut next = connect();
        let secret = "2".repeat(64);
        for (peer, name) in [(&mut first, "first"), (&mut next, "next")] {
            writeln!(
                peer,
                "{{\"type\":\"enroll\",\"id\":1,\"name\":\"{name}\",\"secret\":\"{secret}\"}}"
            )
            .unwrap();
            supervisor.wait(Some(until(timeout).unwrap()), &[]).unwrap();
        }
        let call = supervisor
            .tools
            .as_mut()
            .unwrap()
            .take_catalog(supervisor.grant.refresh().unwrap().unwrap())
            .unwrap();
        let (stream, mut worker) = UnixStream::pair().unwrap();
        stream.set_nonblocking(true).unwrap();
        worker.set_nonblocking(true).unwrap();
        let (input, _worker_keep) = io::pipe().unwrap();
        let child = spawn::grouped(
            Path::new("/bin/sh"),
            &["-c", "read line"],
            &[(input.as_fd(), 0)],
            Env::Only(&[]),
            None,
        )
        .unwrap();
        let mut link = Link::opening(stream, child, Queue::new(Vec::new()));
        writeln!(worker, "{{\"type\":\"ready\",\"database\":\"{database}\"}}").unwrap();
        assert!(link.advance(true).unwrap());
        link.begin_catalog(call).unwrap();
        let watch = supervisor.grant.poll().watch(link.as_fd(), Interest::Read);
        supervisor.storage = Some((link, watch));
        first.shutdown(Shutdown::Both).unwrap();
        supervisor.wait(Some(until(timeout).unwrap()), &[]).unwrap();
        assert!(
            supervisor.resume,
            "cancel must schedule the next catalog call"
        );
        supervisor.wait(Some(until(timeout).unwrap()), &[]).unwrap();
        let mut reader = BufReader::new(worker);
        let mut request = String::new();
        reader.read_line(&mut request).unwrap();
        assert!(request.contains(r#""name":"next""#));
        assert!(request.contains(r#""sequence":2"#));
        supervisor.stop_tools().unwrap();
        assert_eq!(
            supervisor.stop_storage().unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        assert_eq!(reader.read_line(&mut String::new()).unwrap(), 0);
        supervisor.grant.stop().unwrap();
        fs::remove_file(lock).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_auth_waits_longer_than_the_supervisor_timeout() {
        use ko_wire::protocol::tools::{DatabaseId, HostGrant};
        use std::io::{BufRead, BufReader, Write};

        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let (mut grant, _observer_keep, _observer, lock) = tools_fixture(&root);
        let database = "55555555-5555-4555-8555-555555555555";
        let mut tools = Tools::start(
            &mut grant,
            DatabaseId::try_from(database.to_owned()).unwrap(),
        )
        .unwrap()
        .unwrap();
        let host = "1".repeat(64);
        tools.set_host(Some(HostGrant::try_from(host.clone()).unwrap()));
        let timeout = Duration::from_millis(200);
        let mut supervisor = Supervisor {
            grant,
            ko: Path::new("/bin/sh"),
            node: PathBuf::from("/bin/sh"),
            host_dir: &root,
            timeout,
            cleanup: timeout,
            events: Events::default(),
            resume: false,
            storage: None,
            data: None,
            tools: Some(tools),
            services: Host::Off,
            proofs: Vec::new(),
            proved: Vec::new(),
            opened: Vec::new(),
        };
        let (stream, mut worker) = UnixStream::pair().unwrap();
        stream.set_nonblocking(true).unwrap();
        worker
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let (input, _worker_keep) = io::pipe().unwrap();
        let child = spawn::grouped(
            Path::new("/bin/sh"),
            &["-c", "read line"],
            &[(input.as_fd(), 0)],
            Env::Only(&[]),
            None,
        )
        .unwrap();
        let mut link = Link::opening(stream, child, Queue::new(Vec::new()));
        writeln!(worker, "{{\"type\":\"ready\",\"database\":\"{database}\"}}").unwrap();
        assert!(link.advance(true).unwrap());
        let watch = supervisor.grant.poll().watch(link.as_fd(), Interest::Read);
        supervisor.storage = Some((link, watch));

        let mut socket = UnixStream::connect(lock.with_extension("sock")).unwrap();
        socket.set_nonblocking(true).unwrap();
        writeln!(
            socket,
            "{{\"type\":\"host_hello\",\"version\":1,\"grant\":\"{host}\"}}"
        )
        .unwrap();
        let mut reader = BufReader::new(socket);
        let mut receive = |supervisor: &mut Supervisor<'_>| {
            let end = until(Duration::from_secs(5)).unwrap();
            let mut line = String::new();
            loop {
                supervisor.wait(Some(end), &[]).unwrap();
                match reader.read_line(&mut line) {
                    Ok(n) if n > 0 => break (line, reader.get_ref().try_clone().unwrap()),
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                    other => panic!("reply: {other:?}"),
                }
            }
        };
        let (welcome, mut socket) = receive(&mut supervisor);
        assert!(welcome.starts_with(r#"{"type":"welcome""#));
        let service = r#"{"id":"55555555-5555-4555-8555-555555555555","name":"notes"}"#;
        writeln!(
            socket,
            "{{\"type\":\"auth\",\"id\":1,\"credential\":{{\"service\":{service},\"secret\":\"{}\"}}}}",
            "2".repeat(64)
        )
        .unwrap();
        // The worker waits for the write lock: no timer of the supervisor ends the call.
        let end = until(timeout.saturating_mul(3)).unwrap();
        while supervisor.wait(Some(end), &[]).is_ok() {}
        assert!(Instant::now() >= end);
        let mut request = String::new();
        BufReader::new(&worker).read_line(&mut request).unwrap();
        assert!(request.contains(r#""type":"auth""#));
        writeln!(
            worker,
            "{{\"type\":\"accepted\",\"sequence\":1,\"service\":{service},\"title\":\"Notes\",\"description\":\"\"}}"
        )
        .unwrap();
        let (reply, _) = receive(&mut supervisor);
        assert!(reply.starts_with(r#"{"type":"authenticated""#), "{reply}");
        supervisor.stop_tools().unwrap();
        let _ = supervisor.stop_storage();
        supervisor.grant.stop().unwrap();
        fs::remove_file(lock).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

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
                tools: None,
                services: Host::Off,
                proofs: Vec::new(),
                proved: Vec::new(),
                opened: Vec::new(),
                resume: false,
                data: None,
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
                tools: None,
                services: Host::Off,
                proofs: Vec::new(),
                proved: Vec::new(),
                opened: Vec::new(),
                resume: false,
                data: None,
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
    fn a_read_of_tables_without_an_answer_ends_at_its_deadline() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let (mut grant, _keep, _observer) = grant_fixture(&root);
        let (link, _silent_worker) = UnixStream::pair().unwrap();
        link.set_nonblocking(true).unwrap();
        let data = data::Data::new(DataLink::fixture(link).unwrap(), &mut grant);
        let mut supervisor = Supervisor {
            grant,
            ko: Path::new("/bin/false"),
            node: "/bin/sh".into(),
            host_dir: &root,
            timeout: GUARD,
            cleanup: GUARD,
            events: Events::default(),
            storage: None,
            tools: None,
            services: Host::Off,
            proofs: Vec::new(),
            proved: Vec::new(),
            opened: Vec::new(),
            resume: false,
            data: Some(data),
        };
        let (host, private) = UnixStream::pair().unwrap();
        host.set_nonblocking(true).unwrap();
        let child = spawn::grouped(
            Path::new("/bin/sh"),
            &["-c", "read line <&3"],
            &[(private.as_fd(), 3)],
            Env::Only(&[]),
            None,
        )
        .unwrap();
        drop(private);
        let watch = supervisor.grant.poll().watch(host.as_fd(), Interest::Read);
        let peer = Peer {
            stream: host,
            child: &child,
            watch,
        };
        let deadline = until(Duration::from_millis(20)).unwrap();
        assert!(supervisor.tables(&peer, deadline).unwrap().is_none());
        assert!(Instant::now() >= deadline);
        supervisor.grant.poll().unwatch(watch);
        peer.stream.shutdown(Shutdown::Both).unwrap();
        supervisor.teardown(child, None, GUARD).unwrap();
        supervisor.grant.stop().unwrap();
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
                tools: None,
                services: Host::Off,
                proofs: Vec::new(),
                proved: Vec::new(),
                opened: Vec::new(),
                resume: false,
                data: None,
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
    fn a_float_takes_its_size_from_the_window_and_its_pane_from_a_large_answer() {
        let placed = |room: Option<(u16, u16)>| {
            let room = room.map(|(cols, rows)| Room {
                cols: Cells::new(cols).unwrap(),
                rows: Cells::new(rows).unwrap(),
                cell_px: None,
            });
            let new = protocol::decode(b"{}").unwrap();
            let Edit::AddFloat {
                x, y, cols, rows, ..
            } = add_float(SessionId::new(1), new, room);
            (x, y, cols.get(), rows.get())
        };
        assert_eq!(placed(Some((300, 80))), (75, 20, 150, 40));
        assert_eq!(placed(Some((100, 30))), (10, 3, 80, 24));
        assert_eq!(placed(Some((60, 20))), (0, 0, 60, 20));
        assert_eq!(placed(None), (4, 2, 80, 24));
        let answer = format!(
            r#"{{"snapshot":{{"revision":1,"padding":"{}"}},"target":{{"type":"pane","pane":"pane_7"}}}}"#,
            "x".repeat(RECORD_LIMIT)
        );
        let mut bytes = Vec::new();
        append(&mut bytes, answer.as_bytes(), SERVICES_LIMIT).unwrap();
        assert_eq!(made_pane(&bytes), Some(PaneId::new(7)));
    }

    #[test]
    fn service_reply_uses_escaped_wire_size_and_refuses_oversize() {
        let row = ServiceRow::try_from(protocol::tools::ServiceRowFields {
            connection: "1".repeat(32).try_into().unwrap(),
            id: "ba81fb1a-7fff-4bd0-8f25-f2796f002c23"
                .to_owned()
                .try_into()
                .unwrap(),
            name: "tasks".to_owned().try_into().unwrap(),
            title: "Tasks".to_owned().try_into().unwrap(),
            description: "\u{001f}".repeat(4096).try_into().unwrap(),
            connected_at: "2025-03-19T13:15:00.000Z".to_owned().try_into().unwrap(),
            ready: true,
            tools: Vec::new(),
        })
        .unwrap();
        let encode = |rows| {
            let mut result = Vec::new();
            service_record(rows, &[])
                .unwrap()
                .flush_with(|bytes| {
                    result.extend_from_slice(bytes);
                    Ok(bytes.len())
                })
                .unwrap();
            String::from_utf8(result).unwrap()
        };
        let large = encode(vec![row.clone(); 3]);
        assert!(large.len() > RECORD_LIMIT);
        assert!(large.starts_with("{\"type\":\"services\","));
        assert!(large.ends_with('\n'));
        assert_eq!(
            encode(vec![row; 180]),
            "{\"type\":\"services_unavailable\"}\n"
        );
        assert_eq!(
            encode(vec![]),
            "{\"type\":\"services\",\"rows\":[],\"failures\":[]}\n"
        );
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
            r#"{{"type":"open","body":{{"session":"session_1","parent":"pane_1","name":"App","cwd":"{}","command":{{"type":"page","argv":["/bin/sh","--require","{}","{}","run","{}","--ko-page-only","--ko-watch"]}},"env":[{{"name":"NODE_OPTIONS","value":""}},{{"name":"NODE_PATH","value":""}}]}}}}"#,
            root.display(),
            root.join("start.cjs").display(),
            root.join("cli.ts").display(),
            entry.display()
        );
        let bad = valid.replace("session_1", "session_2");
        let success = r#"{"type":"opened","placement":{"session":"session_1","window":"window_3","pane":"pane_4"}}"#;
        let failure = r#"{"type":"error"}"#;
        let float = valid.replace(r#""type":"open""#, r#""type":"float""#);
        let bad_float = float.replace("session_1", "session_2");
        let unknown = r#"{"type":"unknown"}"#;
        let placement = r#"{"session":"session_1","window":"window_3","pane":"pane_4"}"#;
        let owner_dead =
            r#"{"type":"dead","pane":"pane_1","dead":{"at":1,"cause":{"type":"exited","code":0}}}"#;
        let exchange = r#"exchange() { printf '%s\n' "$1" >&3; IFS= read -r reply <&3 && test "$reply" = "$2" || exit 4; }"#;
        let launch = format!(
            r#"exchange '{{"type":"services"}}' '{{"type":"services","rows":[],"failures":[]}}'; exchange '{bad}' '{failure}'; exchange '{valid}' '{success}'"#
        );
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
                format!("exchange '{bad_float}' '{failure}'; exchange '{float}' '{unknown}'"),
                "exit 1".into(),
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
            let (mut grant, _keep, observer_output, lock) = tools_fixture(&root);
            let database = "12345678-1234-4234-8234-123456789abc"
                .to_owned()
                .try_into()
                .unwrap();
            let tools = Tools::start(&mut grant, database).unwrap();
            let timeout = Duration::from_secs(1);
            fs::write(
                &ko,
                format!(
                    r#"#!/bin/sh
printf 'post\n' >> '{once}'
[ "$1" != layout ] || exit 1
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
case "$init" in '{{"type":"init","project":{{"type":"approved",'*'"owner":"pane_1","session":"session_1","services":true}}') ;; *) exit 2;; esac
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
                data: None,
                tools,
                services: Host::Off,
                proofs: Vec::new(),
                proved: Vec::new(),
                opened: Vec::new(),
                resume: false,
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
            fs::remove_file(lock).unwrap();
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
