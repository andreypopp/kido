use super::{INCOMPATIBLE, Incompatible, cancel::Cancel, with_stop};
use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::num::NonZeroU64;
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use ko_sys::event::Wake;
use ko_sys::fd::{self, Queue, Waited, Want};
use ko_sys::pid::{Exit, Program};
use ko_sys::retry::retry;
use ko_sys::signal::Signals;
use ko_sys::sock;
use ko_sys::spawn::{self, Env};
use ko_wire::protocol::{self, tools as wire};
use serde::{Deserialize, Deserializer, Serialize};

pub mod data;
mod exchange;
mod schedule;
pub(in crate::storage) mod threads;

use exchange::Exchange;
pub(crate) use exchange::{Dispatch, Progress};

use super::Database;
use super::catalog::CatalogRejection;
#[cfg(test)]
use super::checkpoint;
use super::checkpoint::Limits;
use super::transactions::Pool;
use crate::admission::{Grant, Target, verify_session_lock};
use crate::ipc::{append_record, record, until};

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Open {
        project: Target,
    },
    Enroll {
        sequence: NonZeroU64,
        name: wire::ServiceName,
        secret: wire::EnrollmentSecret,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        title: Option<wire::Title>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        description: Option<wire::Description>,
    },
    Auth {
        sequence: NonZeroU64,
        credential: wire::Credential,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        title: Option<wire::Title>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        description: Option<wire::Description>,
    },
    Close {},
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Reply {
    Ready {
        database: String,
    },
    Accepted {
        sequence: NonZeroU64,
        service: wire::Service,
        title: wire::Title,
        description: wire::Description,
    },
    Rejected {
        sequence: NonZeroU64,
        kind: CatalogRejection,
    },
    /// The database of another version of koapp, which the open leaves as it is.
    Incompatible {},
    Closed {},
}

#[derive(Debug)]
enum Input<T> {
    Pending,
    Eof,
    Record(T),
}

fn read(mut stream: &UnixStream, bytes: &mut [u8]) -> io::Result<usize> {
    retry(|| stream.read(bytes))
}

fn receive<T: Serialize + serde::de::DeserializeOwned>(
    stream: &UnixStream,
    bytes: &mut Vec<u8>,
) -> io::Result<Input<T>> {
    let mut chunk = [0; 8192];
    match read(stream, &mut chunk) {
        Ok(0) if bytes.is_empty() => Ok(Input::Eof),
        Ok(0) => Err(io::ErrorKind::UnexpectedEof.into()),
        Ok(n) => match append_record(bytes, chunk.get(..n).ok_or(io::ErrorKind::InvalidData)?)? {
            Some(line) => {
                let value = protocol::decode(line).map_err(|_| io::ErrorKind::InvalidData)?;
                bytes.clear();
                Ok(Input::Record(value))
            }
            None => Ok(Input::Pending),
        },
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(Input::Pending),
        Err(error) => Err(error),
    }
}

fn trailing(stream: &UnixStream) -> io::Result<bool> {
    match read(stream, &mut [0]) {
        Ok(0) => Ok(true),
        Ok(_) => Err(io::ErrorKind::InvalidData.into()),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(error) => Err(error),
    }
}

fn flush(stream: &UnixStream, queue: &mut Queue) -> io::Result<()> {
    queue.flush_with(|bytes| sock::send(stream.as_fd(), bytes))
}

#[derive(Debug)]
pub(crate) struct Link {
    stream: UnixStream,
    child: Program,
    data: Option<data::DataLink>,
    state: State,
    sequence: u64,
}

#[derive(Debug)]
enum State {
    Opening {
        open: Queue,
        reply: Vec<u8>,
    },
    Ready {
        database: wire::DatabaseId,
        exchange: Exchange,
    },
}

#[derive(Debug)]
pub(crate) enum Stopped {
    Reaped(io::Result<Exit>),
    Reap {
        child: Program,
        grace: Duration,
        result: io::Result<()>,
    },
}

pub(crate) fn start(grant: &Grant) -> io::Result<Link> {
    let open = record(&Request::Open {
        project: grant.project().clone(),
    })?;
    start_program(
        &std::env::current_exe()?,
        grant,
        &grant.session_socket()?,
        open,
    )
}

fn start_program(
    executable: &std::path::Path,
    grant: &Grant,
    tools: &std::path::Path,
    open: Queue,
) -> io::Result<Link> {
    let tools = tools.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    let (stream, private) = UnixStream::pair()?;
    let (data, private_data) = UnixStream::pair()?;
    stream.set_nonblocking(true)?;
    data.set_nonblocking(true)?;
    let data = data::DataLink::new(data)?;
    let null = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/null")?;
    let child = spawn::grouped(
        executable,
        &["--storage", tools],
        &[
            (null.as_fd(), 0),
            (null.as_fd(), 1),
            (null.as_fd(), 2),
            (private.as_fd(), 3),
            (grant.session_lock(), 4),
            (private_data.as_fd(), 5),
        ],
        Env::Only(&[]),
        None,
    )?;
    let mut link = Link::opening(stream, child, open);
    link.data = Some(data);
    Ok(link)
}

impl AsFd for Link {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.stream.as_fd()
    }
}

impl Link {
    pub(crate) fn opening(stream: UnixStream, child: Program, open: Queue) -> Self {
        Self {
            stream,
            child,
            data: None,
            state: State::Opening {
                open,
                reply: Vec::new(),
            },
            sequence: 0,
        }
    }

    pub(crate) fn writing_open(&self) -> bool {
        matches!(&self.state, State::Opening { open, .. } if !open.is_empty())
    }

    pub(crate) fn advance(&mut self, live: bool) -> io::Result<bool> {
        let State::Opening { open, reply } = &mut self.state else {
            return Ok(true);
        };
        if !open.is_empty() {
            if trailing(&self.stream)? || self.child.peek_exit()?.is_some() {
                return Err(io::Error::other(
                    "dashboard storage process ended before open",
                ));
            }
            if live {
                flush(&self.stream, open)?;
            }
            return Ok(false);
        }
        match receive(&self.stream, reply)? {
            Input::Record(Reply::Ready { database }) => {
                self.state = State::Ready {
                    database: wire::DatabaseId::try_from(database)
                        .map_err(|_| io::ErrorKind::InvalidData)?,
                    exchange: Exchange::Idle,
                };
                self.quiet()?;
                Ok(true)
            }
            Input::Record(Reply::Incompatible {}) => Err(io::Error::other(INCOMPATIBLE)),
            Input::Pending if self.child.peek_exit()?.is_none() => Ok(false),
            _ => Err(io::Error::other("dashboard storage did not become ready")),
        }
    }

    pub(crate) fn database(&self) -> Option<wire::DatabaseId> {
        match &self.state {
            State::Ready { database, .. } => Some(database.clone()),
            State::Opening { .. } => None,
        }
    }

    pub(crate) fn child_alive(&self) -> io::Result<()> {
        if self.child.peek_exit()?.is_some() {
            return Err(io::Error::other("dashboard storage process ended"));
        }
        Ok(())
    }

    fn quiet(&self) -> io::Result<()> {
        self.child_alive()?;
        let reading = matches!(
            self.state,
            State::Ready {
                exchange: Exchange::Reading { .. },
                ..
            }
        );
        if !reading && trailing(&self.stream)? {
            return Err(io::Error::other("dashboard storage process ended"));
        }
        Ok(())
    }

    pub(crate) fn take_data(&mut self) -> Option<data::DataLink> {
        if matches!(self.state, State::Ready { .. }) {
            self.data.take()
        } else {
            None
        }
    }

    pub(crate) fn stop(mut self, signals: &Signals, timeout: Duration) -> Stopped {
        let _data = self.take_data();
        if matches!(self.state, State::Ready { .. }) {
            let result = until(timeout).and_then(|end| self.close(signals, end));
            if result.is_ok() {
                return Stopped::Reaped(self.child.reap());
            }
            Stopped::Reap {
                child: self.child,
                grace: Duration::ZERO,
                result,
            }
        } else {
            Stopped::Reap {
                child: self.child,
                grace: timeout,
                result: Ok(()),
            }
        }
    }

    fn close(&mut self, signals: &Signals, deadline: Instant) -> io::Result<()> {
        let mut output = record(&Request::Close {})?;
        let mut bytes = Vec::new();
        let mut pending = Vec::new();
        let mut phase = Closing::Drain;
        loop {
            remaining(deadline)?;
            signals.take(&mut pending)?;
            pending.clear();
            let exit = self.child.peek_exit()?;
            if exit.is_some_and(|exit| exit != Exit::Exited(0)) {
                return Err(io::Error::other("dashboard storage close failed"));
            }
            let want = match phase {
                Closing::Drain => {
                    let State::Ready { exchange, .. } = &mut self.state else {
                        return Err(io::ErrorKind::InvalidData.into());
                    };
                    if !exchange.can_close() || exit.is_some() {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    exchange.receive(&self.stream)?;
                    if !matches!(exchange, Exchange::Reading { .. }) {
                        *exchange = Exchange::Idle;
                        phase = Closing::Send;
                        continue;
                    }
                    Want::Read
                }
                Closing::Send => {
                    if exit.is_some() || trailing(&self.stream)? {
                        return Err(io::Error::other(
                            "dashboard storage process ended before close",
                        ));
                    }
                    flush(&self.stream, &mut output)?;
                    if output.is_empty() {
                        phase = Closing::Ack;
                        continue;
                    }
                    Want::Write
                }
                Closing::Ack => {
                    match receive(&self.stream, &mut bytes)? {
                        Input::Record(Reply::Closed {}) => {
                            phase = Closing::Eof;
                            continue;
                        }
                        Input::Pending => (),
                        _ => {
                            return Err(io::Error::other(
                                "missing dashboard storage close confirmation",
                            ));
                        }
                    }
                    Want::Read
                }
                Closing::Eof => {
                    if trailing(&self.stream)? {
                        phase = Closing::Exit;
                        continue;
                    }
                    Want::Read
                }
                Closing::Exit if exit.is_some() => return Ok(()),
                Closing::Exit => {
                    fd::wait(signals.fd(), Want::Read, None, Some(remaining(deadline)?))?;
                    continue;
                }
            };
            fd::wait(
                self.stream.as_fd(),
                want,
                Some(signals.fd()),
                Some(remaining(deadline)?),
            )?;
        }
    }
}

#[derive(Debug)]
enum Closing {
    Drain,
    Send,
    Ack,
    Eof,
    Exit,
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(left)
}

fn next(
    stream: &UnixStream,
    mut deadline: Option<Instant>,
    timeout: Duration,
) -> io::Result<Option<Request>> {
    let mut bytes = Vec::new();
    loop {
        if let Some(deadline) = deadline {
            remaining(deadline)?;
        }
        match receive(stream, &mut bytes)? {
            Input::Eof => return Ok(None),
            Input::Record(request) => return Ok(Some(request)),
            Input::Pending => (),
        }
        if !bytes.is_empty() && deadline.is_none() {
            deadline = Some(until(timeout)?);
        }
        if fd::wait(
            stream.as_fd(),
            Want::Read,
            None,
            deadline.map(remaining).transpose()?,
        )? == Waited::TimedOut
        {
            return Err(io::ErrorKind::TimedOut.into());
        }
    }
}

fn reply(stream: &UnixStream, value: &Reply, deadline: Instant) -> io::Result<bool> {
    let mut output = record(value)?;
    loop {
        remaining(deadline)?;
        let eof = trailing(stream)?;
        if eof && !matches!(value, Reply::Closed {}) {
            return Ok(false);
        }
        flush(stream, &mut output)?;
        if output.is_empty() {
            return Ok(true);
        }
        if fd::wait(
            stream.as_fd(),
            Want::Write,
            (!eof).then(|| stream.as_fd()),
            Some(remaining(deadline)?),
        )? == Waited::TimedOut
        {
            return Err(io::ErrorKind::TimedOut.into());
        }
    }
}

pub fn run(
    control: UnixStream,
    session_lock: File,
    data: UnixStream,
    startup: Duration,
    record_timeout: Duration,
) -> io::Result<()> {
    let stream = control;
    let bootstrap = until(startup)?;
    for socket in [&stream, &data] {
        socket.peer_addr()?;
        if sock::peer_uid(socket.as_fd())? != sock::uid() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        socket.set_nonblocking(true)?;
    }
    verify_session_lock(&session_lock)?;
    let Some(Request::Open { project }) = next(&stream, Some(bootstrap), record_timeout)? else {
        return Err(io::ErrorKind::InvalidData.into());
    };
    if trailing(&stream)? {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    if trailing(&data)? {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    let mut database = match Database::open(&project) {
        Ok(database) => database,
        Err(error) => {
            if error
                .get_ref()
                .is_some_and(|source| source.is::<Incompatible>())
            {
                reply(&stream, &Reply::Incompatible {}, bootstrap)?;
            }
            return Err(error);
        }
    };
    let mut pool = match Pool::open(&mut database) {
        Ok(pool) => pool,
        Err(error) => return database.close().and(Err(error)),
    };
    let early_data = trailing(&data);
    let action = (|| {
        if early_data? {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        if !reply(
            &stream,
            &Reply::Ready {
                database: database.id().to_string(),
            },
            bootstrap,
        )? {
            return Ok(false);
        }
        serve(&mut database, &mut pool, (&stream, &data), record_timeout)
    })();
    let pool_close = pool.close();
    let close = database.close();
    if pool_close.and(close).and(action)? {
        reply(&stream, &Reply::Closed {}, until(startup)?)?;
    }
    Ok(())
}

#[cfg(test)]
fn limits(database: &Database) -> Limits {
    checkpoint::injected::take(&database.store.files.state).unwrap_or_default()
}

#[cfg(not(test))]
fn limits(_: &Database) -> Limits {
    Limits::default()
}

/// Runs SQL on this thread and the sockets on a link thread, until one of them ends. Returns
/// `true` for a `Close` record.
fn serve(
    database: &mut Database,
    pool: &mut Pool,
    sockets: (&UnixStream, &UnixStream),
    record_timeout: Duration,
) -> io::Result<bool> {
    let (to_storage, inbox) = mpsc::channel();
    let (to_link, replies) = mpsc::channel();
    let wake = Arc::new(Wake::new()?);
    let unsent = Arc::new(AtomicUsize::new(0));
    let stop = Cancel::new();
    let gauge = Arc::default();
    let limits = limits(database);
    let stopped = stop.clone();
    let relay = data::Relay::new(
        sockets,
        (record_timeout, limits),
        to_storage.clone(),
        replies,
        (Arc::clone(&wake), Arc::clone(&unsent)),
        stop.clone(),
        (
            data::Readers::new(
                Arc::clone(&database.store.files),
                database.store.schema.clone(),
                database.id(),
                Arc::clone(&wake),
                to_storage,
            ),
            Arc::clone(&gauge),
        ),
    );
    thread::scope(|scope| {
        let link = thread::Builder::new()
            .name("koapp-link".to_owned())
            .spawn_scoped(scope, || relay.run())?;
        let mut child = data::Child::new(
            database.id(),
            pool.slots(),
            to_link,
            (Arc::clone(&wake), unsent),
            stop.clone(),
            gauge,
            limits,
        );
        let serve = || with_stop(stopped, || child.serve(database, &inbox));
        let storage = catch_unwind(AssertUnwindSafe(serve))
            .unwrap_or_else(|_| Err(io::Error::other("the storage thread panicked")));
        // This also closes the replies of the child, so the link thread ends.
        let abort = child.close();
        wake.wake();
        let link = link
            .join()
            .unwrap_or_else(|_| Err(io::Error::other("the link thread panicked")));
        storage.and(abort).and(link)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::tests::js;
    use std::fs;
    use std::io::{BufRead, BufReader, Write};
    use std::net::Shutdown;
    use std::os::unix::fs::PermissionsExt;

    use crate::admission::tests::{SIGNAL_TEST, grant_fixture, wait_for_session_lock};
    use crate::ipc::{GUARD, RECORD_LIMIT};
    use crate::storage::tests::{Project, start_worker};
    use ko_sys::signal::Signal;
    use ko_wire::ids::Instance;

    fn send(client: &mut BufReader<UnixStream>, request: &Request) {
        let mut line = protocol::json(request);
        line.push('\n');
        client.get_mut().write_all(line.as_bytes()).unwrap();
    }

    fn receive_reply(client: &mut BufReader<UnixStream>) -> Reply {
        let mut line = String::new();
        client.read_line(&mut line).unwrap();
        protocol::decode(line.as_bytes()).unwrap()
    }

    fn open(
        project: &Project,
    ) -> (
        BufReader<UnixStream>,
        UnixStream,
        std::thread::JoinHandle<io::Result<()>>,
        String,
    ) {
        let (client, data, worker) = start_worker(project.session_lock(), GUARD);
        let mut client = BufReader::new(client);
        send(
            &mut client,
            &Request::Open {
                project: project.target(),
            },
        );
        let Reply::Ready { database } = receive_reply(&mut client) else {
            panic!("expected Ready");
        };
        (client, data, worker, database)
    }

    fn finish(
        client: &mut BufReader<UnixStream>,
        worker: std::thread::JoinHandle<io::Result<()>>,
    ) -> io::Result<()> {
        let mut rest = Vec::new();
        assert_eq!(client.read_to_end(&mut rest).unwrap(), 0);
        worker.join().unwrap()
    }

    fn seq(value: u64) -> NonZeroU64 {
        NonZeroU64::new(value).unwrap()
    }

    fn enroll(sequence: u64, digit: u8) -> Request {
        Request::Enroll {
            sequence: seq(sequence),
            name: wire::ServiceName::try_from("example".to_owned()).unwrap(),
            secret: wire::EnrollmentSecret::try_from(format!("{digit:064}")).unwrap(),
            title: None,
            description: None,
        }
    }

    fn execute_data(
        link: &mut data::DataLink,
        peer: data::PeerHandle,
        op: wire::data::Operation,
    ) -> Result<wire::data::Outcome, data::Failure> {
        let end = until(GUARD).unwrap();
        let receipt = link.submit(peer, op).unwrap();
        loop {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            if let Some(completion) = link.take_completion() {
                assert_eq!(completion.receipt, receipt);
                return completion.result;
            }
            wait_data(link, end);
        }
    }

    fn wait_data(link: &data::DataLink, end: Instant) {
        if link
            .deadline()
            .is_some_and(|deadline| deadline <= Instant::now())
        {
            return;
        }
        let left = remaining(end).unwrap();
        let wait = if link.interest().writes() {
            Want::Write
        } else {
            Want::Read
        };
        assert_eq!(
            fd::wait(link.as_fd(), wait, None, Some(left)).unwrap(),
            Waited::Ready
        );
    }

    fn other_definition() -> wire::data::Definition {
        protocol::decode(br#"{"name":"Other","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^other_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap()
    }

    fn item_definition() -> wire::data::Definition {
        protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap()
    }

    fn execute_tx(
        link: &mut data::DataLink,
        key: NonZeroU64,
        op: data::TxOp,
        dispatch: data::Dispatch,
    ) -> Result<data::TxResult, data::Failure> {
        let end = until(GUARD).unwrap();
        let receipt = link.submit_tx(key, op).unwrap();
        loop {
            link.turn(Instant::now(), |_| Ok(dispatch)).unwrap();
            if let Some(dispatched) = link.take_dispatched() {
                assert_eq!(dispatched, receipt);
            }
            if let Some(completion) = link.take_tx_completion() {
                assert_eq!(completion.receipt, receipt);
                return completion.result;
            }
            wait_data(link, end);
        }
    }

    fn execute_tool(
        link: &mut data::DataLink,
        peer: data::PeerHandle,
        op: data::ToolOp,
    ) -> Result<data::ToolResult, data::Failure> {
        let end = until(GUARD).unwrap();
        let receipt = link.submit_tool(peer, op).unwrap();
        loop {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            if let Some(completion) = link.take_tool_completion() {
                assert_eq!(completion.receipt, receipt);
                return completion.result;
            }
            wait_data(link, end);
        }
    }

    const ENDLESS: &str =
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";

    fn statement(sql: &str) -> wire::data::Operation {
        wire::data::Operation::Execute {
            statement: wire::data::Statement {
                sql: sql.to_owned(),
                params: Vec::new(),
            },
        }
    }

    fn settle(link: &mut data::DataLink, end: Instant) -> data::Completion<wire::data::Outcome> {
        loop {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            if let Some(completion) = link.take_completion() {
                return completion;
            }
            wait_data(link, end);
        }
    }

    type Said = (data::Failure, Option<String>);

    fn said(link: &mut data::DataLink, peer: data::PeerHandle, op: wire::data::Operation) -> Said {
        let end = until(GUARD).unwrap();
        let receipt = link.submit(peer, op).unwrap();
        let completion = settle(link, end);
        assert_eq!(completion.receipt, receipt);
        let text = completion.message.map(|text| text.as_ref().to_owned());
        (completion.result.expect_err("a refusal"), text)
    }

    fn said_tx(link: &mut data::DataLink, key: NonZeroU64, op: data::TxOp) -> Said {
        let end = until(GUARD).unwrap();
        let receipt = link.submit_tx(key, op).unwrap();
        loop {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            link.take_dispatched();
            if let Some(completion) = link.take_tx_completion() {
                assert_eq!(completion.receipt, receipt);
                let text = completion.message.map(|text| text.as_ref().to_owned());
                return (completion.result.expect_err("a refusal"), text);
            }
            wait_data(link, end);
        }
    }

    fn text_of(sql: &str) -> wire::data::Statement {
        wire::data::Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        }
    }

    #[test]
    fn a_statement_error_has_its_text_on_each_path() {
        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service.clone()).unwrap();
        let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"},"label":{"type":"string","minLength":2}},"required":["id","label"]}}"#).unwrap();
        execute_data(
            &mut link,
            peer,
            wire::data::Operation::Define { definition },
        )
        .unwrap();
        let definition = protocol::decode(br#"{"name":"List","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^list_[0-9a-hjkmnp-tv-z]{20}$"},"tags":{"type":"array","items":{"type":"string"}}},"required":["id","tags"]}}"#).unwrap();
        execute_data(
            &mut link,
            peer,
            wire::data::Operation::Define { definition },
        )
        .unwrap();
        let row = r#"INSERT INTO "example.item" VALUES ('item_00000000000000000001', 'aa')"#;
        execute_data(&mut link, peer, statement(row)).unwrap();
        let named = format!("SELECT 1 AS {}", "n".repeat(257));
        let columns = format!("SELECT {}", vec!["1"; 129].join(", "));
        let long = format!(
            "SELECT \"{}\u{1}é\" FROM \"example.item\"",
            "é".repeat(2_000)
        );
        let sql = [
            "SELECT id,\n nope FROM \"example.item\"",
            "SELECT * FROM missing",
            "SELECT * FROM sqlite_schema",
            "SELEC 1",
            "SELECT ?, ?",
            "SELECT 1; SELECT 2",
            r#"INSERT INTO "example.item" VALUES ('item_00000000000000000001', 'bb')"#,
            r#"INSERT INTO "example.item" VALUES ('item_00000000000000000002', NULL)"#,
            r#"INSERT INTO "example.item" VALUES ('item_00000000000000000002', 'b')"#,
            "SELECT RAISE(ABORT, 'no')",
            "SELECT load_extension('x')",
            "PRAGMA user_version",
            "CREATE TABLE t (n)",
            "BEGIN",
            "SELECT ?1",
            "SELECT :name",
            "SELECT $01",
            "SELECT ?, $1",
            "SELECT $1, $1",
            "EXPLAIN SELECT 1",
            "SELECT 1 AS id, 2 AS id",
            named.as_str(),
            columns.as_str(),
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 10001) SELECT x FROM c",
            "-- nothing",
            r#"SELECT * FROM "example.item" NATURAL JOIN sqlite_schema"#,
            r#"INSERT INTO "example.item" VALUES ('event_00000000000000000001', 'aa')"#,
            r#"INSERT INTO "example.list" VALUES ('list_00000000000000000001', '[1]')"#,
            long.as_str(),
        ];
        let actor = service;
        let mut seen = Vec::new();
        let mut key = 0;
        for &sql in &sql {
            let write = sql.starts_with("INSERT");
            let one = said(&mut link, peer, statement(sql));
            let batch = wire::data::Operation::ExecuteBatch {
                statements: vec![text_of("SELECT 1"), text_of(sql)],
            };
            let batched = said(&mut link, peer, batch);
            key += 1;
            let key_of = seq(key);
            execute_tx(
                &mut link,
                key_of,
                data::TxOp::Begin { read_only: false },
                data::Dispatch::Live,
            )
            .unwrap();
            let held = said_tx(
                &mut link,
                key_of,
                data::TxOp::Execute {
                    actor: actor.clone(),
                    command: crate::storage::worker::data::Command::Statement(text_of(sql)),
                },
            );
            execute_tx(
                &mut link,
                key_of,
                data::TxOp::Rollback,
                data::Dispatch::Live,
            )
            .unwrap();
            key += 1;
            let key_of = seq(key);
            execute_tx(
                &mut link,
                key_of,
                data::TxOp::Begin { read_only: true },
                data::Dispatch::Live,
            )
            .unwrap();
            let read = said_tx(
                &mut link,
                key_of,
                data::TxOp::Execute {
                    actor: actor.clone(),
                    command: crate::storage::worker::data::Command::Statement(text_of(sql)),
                },
            );
            execute_tx(
                &mut link,
                key_of,
                data::TxOp::Rollback,
                data::Dispatch::Live,
            )
            .unwrap();
            let text = one.1.clone().unwrap();
            assert_eq!(batched.0, one.0, "{sql}");
            // A batch adds the number, and then the limit can cut more.
            let numbered = format!("statement 2: {text}");
            let batched = batched.1.unwrap();
            assert_eq!(batched, numbered, "{sql}");
            assert_eq!(held, one, "{sql}");
            if write {
                let text = "This transaction is readOnly and cannot write.";
                assert_eq!(
                    read,
                    (data::Failure::Refused, Some(text.to_owned())),
                    "{sql}"
                );
            } else {
                assert_eq!(read, one, "{sql}");
                let watch = wire::data::Operation::Watch {
                    statement: text_of(sql),
                };
                let watched = said(&mut link, peer, watch);
                assert_eq!(watched, one, "{sql}");
            }
            assert!(
                text.len() <= 1024 && !text.chars().any(char::is_control),
                "{sql}"
            );
            seen.push((one.0, text));
        }
        use data::Failure::{Conflict, Invalid, Refused};
        let expected = [
            (
                Invalid,
                "no such column: nope (line 2, column 2, near \"nope\")",
            ),
            (Invalid, "no such table: missing"),
            (Refused, "table \"sqlite_master\" is not available to apps"),
            (Invalid, "near \"SELEC\": syntax error (line 1, column 1)"),
            (
                Invalid,
                "the statement has 2 parameters, but 0 values were given",
            ),
            (
                Invalid,
                "only one statement is allowed; use executeBatch for several",
            ),
            (Conflict, "UNIQUE constraint failed: example.Item.id"),
            (Conflict, "NOT NULL constraint failed: example.Item.label"),
            (
                Conflict,
                "CHECK constraint failed: field \"label\" of table \"example.Item\"",
            ),
            (Invalid, "RAISE() may only be used within a trigger-program"),
            (
                Refused,
                "function load_extension is not available (line 1, column 8, near \"load_extension\")",
            ),
            (Refused, "PRAGMA is not allowed"),
            (Refused, "DDL is not allowed; use define()"),
            (
                Refused,
                "transaction control is not allowed; use transact()",
            ),
            (
                Invalid,
                "use ? or $1, $2 for parameters, and not both in one statement",
            ),
            (
                Invalid,
                "use ? or $1, $2 for parameters, and not both in one statement",
            ),
            (
                Invalid,
                "use ? or $1, $2 for parameters, and not both in one statement",
            ),
            (
                Invalid,
                "use ? or $1, $2 for parameters, and not both in one statement",
            ),
            (
                Invalid,
                "the statement has 1 parameters, but 0 values were given",
            ),
            (Invalid, "EXPLAIN is not allowed"),
            (
                Invalid,
                "the result has two columns with the name \"id\"; give one an alias with AS",
            ),
            (
                Invalid,
                "a column name of the result is longer than 256 bytes; give it an alias with AS",
            ),
            (Invalid, "the result has 129 columns; the limit is 128"),
            (
                Invalid,
                "the result has too many rows; the limit is 10000 rows and 250000 values",
            ),
            (Invalid, "the SQL text has no statement"),
            (Refused, "table \"sqlite_schema\" is not available to apps"),
            (
                Conflict,
                "example.Item.id: expected an id of \"item\" (item_ and 20 characters), got one with the prefix \"event\"",
            ),
            (
                Conflict,
                "example.List.tags[0]: expected a string, got a number",
            ),
        ];
        for ((sql, expected), got) in sql.iter().zip(expected).zip(&seen) {
            assert_eq!((got.0, got.1.as_str()), expected, "{sql}");
        }
        for (sql, values, text) in [
            ("SELECT $2", 1, "parameter $2 has no value"),
            ("SELECT $1, $3", 2, "parameter $3 has no value"),
            (
                "SELECT $1, $1",
                2,
                "the statement has 1 parameters, but 2 values were given",
            ),
        ] {
            let one = protocol::decode(br#"{"type":"integer","value":"1"}"#).unwrap();
            let statement = wire::data::Statement {
                sql: sql.to_owned(),
                params: vec![one; values],
            };
            let got = said(
                &mut link,
                peer,
                wire::data::Operation::Execute { statement },
            );
            assert_eq!(got, (Invalid, Some(text.to_owned())), "{sql}");
        }
        // A row which OR IGNORE skipped leaves its text to no later statement.
        let skipped =
            r#"INSERT OR IGNORE INTO "example.item" VALUES ('event_00000000000000000001', 'aa')"#;
        let failed = r#"INSERT INTO "example.item" VALUES ('item_00000000000000000002', 'b')"#;
        let own = "CHECK constraint failed: field \"label\" of table \"example.Item\"";
        let batch = wire::data::Operation::ExecuteBatch {
            statements: vec![text_of(skipped), text_of(failed)],
        };
        assert_eq!(
            said(&mut link, peer, batch),
            (Conflict, Some(format!("statement 2: {own}")))
        );
        let key = seq(key + 1);
        execute_tx(
            &mut link,
            key,
            data::TxOp::Begin { read_only: false },
            data::Dispatch::Live,
        )
        .unwrap();
        let execute = |sql| data::TxOp::Execute {
            actor: actor.clone(),
            command: crate::storage::worker::data::Command::Statement(text_of(sql)),
        };
        execute_tx(&mut link, key, execute(skipped), data::Dispatch::Live).unwrap();
        assert_eq!(
            said_tx(&mut link, key, execute(failed)),
            (Conflict, Some(own.to_owned()))
        );
        let statement = text_of(r#"DELETE FROM "example.item""#);
        let got = said(&mut link, peer, wire::data::Operation::Watch { statement });
        assert_eq!(got, (Refused, Some("a watch can only read".to_owned())));
        let long = seen.last().unwrap();
        assert!(long.1.starts_with("no such column: \"é") && long.1.len() > 980);
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn a_batch_has_no_count_of_statements() {
        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service).unwrap();
        let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"},"label":{"type":"string","minLength":2}},"required":["id","label"]}}"#).unwrap();
        execute_data(
            &mut link,
            peer,
            wire::data::Operation::Define { definition },
        )
        .unwrap();
        let batch = |statements| wire::data::Operation::ExecuteBatch { statements };
        let insert = text_of(r#"INSERT INTO "example.item" (label) VALUES ('aa')"#);
        let count = |link: &mut data::DataLink| {
            let op = statement(r#"SELECT count(*) FROM "example.item""#);
            let Ok(wire::data::Outcome::Executed { result }) = execute_data(link, peer, op) else {
                panic!("expected rows")
            };
            protocol::json(&result.rows[0])
        };
        let mut statements = vec![insert.clone(); 1_000];
        let Ok(wire::data::Outcome::Batch { results }) =
            execute_data(&mut link, peer, batch(statements.clone()))
        else {
            panic!("expected a batch")
        };
        assert_eq!(results.len(), 1_000);
        let saved = count(&mut link);
        statements[899] = text_of(r#"INSERT INTO "example.item" (label) VALUES ('b')"#);
        assert_eq!(
            said(&mut link, peer, batch(statements)),
            (
                data::Failure::Conflict,
                Some("statement 900: CHECK constraint failed: field \"label\" of table \"example.Item\"".to_owned())
            )
        );
        assert_eq!(count(&mut link), saved);
        // The results do not fit their budget: an error, and the link stays.
        let (kind, text) = said(
            &mut link,
            peer,
            batch(vec![text_of("SELECT hex(zeroblob(1000))"); 1_000]),
        );
        assert_eq!(kind, data::Failure::Invalid);
        assert!(
            text.unwrap()
                .ends_with("the result is larger than 8 MiB; read or write fewer rows at a time")
        );
        let end = until(GUARD).unwrap();
        let receipt = link.submit(peer, batch(vec![insert; 20_000])).unwrap();
        for _ in 0..3 {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
        }
        link.cancel(receipt).unwrap();
        let completion = settle(&mut link, end);
        assert_eq!(completion.receipt, receipt);
        assert_eq!(completion.result.unwrap_err(), data::Failure::Cancelled);
        assert_eq!(count(&mut link), saved);
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn a_cancel_stops_a_running_query_and_the_next_job_succeeds() {
        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let first = link.open_peer(service.clone()).unwrap();
        let second = link.open_peer(service).unwrap();
        let end = until(GUARD).unwrap();
        let endless = format!("{ENDLESS} /* cancel */");
        let receipt = link.submit(first, statement(&endless)).unwrap();
        // The prepare record and the go record.
        for _ in 0..3 {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
        }
        data::probe::wait(&endless);
        link.cancel(receipt).unwrap();
        let completion = settle(&mut link, end);
        assert_eq!(completion.receipt, receipt);
        assert_eq!(completion.result.unwrap_err(), data::Failure::Cancelled);
        let receipt = link.submit(second, statement("SELECT 1")).unwrap();
        let completion = settle(&mut link, end);
        assert_eq!(completion.receipt, receipt);
        assert!(completion.result.is_ok());
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn a_job_longer_than_the_pong_time_does_not_fail_the_link() {
        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        // An injected clock: a ping each minute, and its pong within half of that.
        let (every, pong) = (Duration::from_secs(60), Duration::from_secs(30));
        link.heartbeat(every, pong);
        let peer = link.open_peer(service).unwrap();
        let endless = format!("{ENDLESS} /* pong */");
        let receipt = link.submit(peer, statement(&endless)).unwrap();
        let mut at = Instant::now();
        // The prepare record and the go record.
        for _ in 0..3 {
            link.turn(at, |_| Ok(data::Dispatch::Live)).unwrap();
        }
        data::probe::wait(&endless);
        let end = until(GUARD).unwrap();
        for _ in 0..3 {
            at += every;
            link.turn(at, |_| Ok(data::Dispatch::Live)).unwrap();
            // The deadline is the pong time until the pong, then the next ping.
            while link.deadline() != Some(at + every) {
                fd::wait(
                    link.as_fd(),
                    Want::Read,
                    None,
                    Some(remaining(end).unwrap()),
                )
                .unwrap();
                link.turn(at, |_| Ok(data::Dispatch::Live)).unwrap();
            }
        }
        assert!(link.take_completion().is_none());
        // Only a cancel ends the query.
        link.cancel(receipt).unwrap();
        let completion = settle(&mut link, end);
        assert_eq!(completion.receipt, receipt);
        assert_eq!(completion.result.unwrap_err(), data::Failure::Cancelled);
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn a_lease_lost_before_go_has_no_effect() {
        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service).unwrap();
        let define = wire::data::Operation::Define {
            definition: item_definition(),
        };
        execute_data(&mut link, peer, define).unwrap();
        let insert =
            statement(r#"INSERT INTO "example.item" VALUES ('item_00000000000000000001')"#);
        let end = until(GUARD).unwrap();
        link.submit(peer, insert).unwrap();
        let completion = loop {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Stale))
                .unwrap();
            if let Some(completion) = link.take_completion() {
                break completion;
            }
            wait_data(&link, end);
        };
        assert_eq!(completion.result.unwrap_err(), data::Failure::Cancelled);
        let rows = statement(r#"SELECT id FROM "example.item""#);
        let wire::data::Outcome::Executed { result } = execute_data(&mut link, peer, rows).unwrap()
        else {
            panic!("expected rows")
        };
        assert!(result.rows.is_empty());
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn a_registration_replaces_the_tools_of_its_owner_and_of_no_other() {
        use data::{Failure, ToolOp, ToolResult};
        use wire::data::{Operation, Outcome};
        use wire::invoke::{Definition, Definitions};

        let project = Project::new();
        let (mut client, stream, worker, database) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected service")
        };
        send(
            &mut client,
            &Request::Enroll {
                sequence: seq(2),
                name: wire::ServiceName::try_from("other".to_owned()).unwrap(),
                secret: wire::EnrollmentSecret::try_from("2".repeat(64)).unwrap(),
                title: None,
                description: None,
            },
        );
        let Reply::Accepted { service: other, .. } = receive_reply(&mut client) else {
            panic!("expected service")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let provider = link.open_peer(service.clone()).unwrap();
        let second = link.open_peer(other.clone()).unwrap();
        let definition = |name: &str, description: &str, input: &str, output: &str| Definition {
            name: name.to_owned().try_into().unwrap(),
            description: description.to_owned().try_into().unwrap(),
            input: input.to_owned().try_into().unwrap(),
            output: output.to_owned().try_into().unwrap(),
        };
        let register = |tools: Vec<Definition>, keep: &[&str]| ToolOp::Register {
            tools: Definitions::try_from(tools).unwrap(),
            keep: keep
                .iter()
                .map(|name| (*name).to_owned().try_into().unwrap())
                .collect(),
        };
        let contracts = |link: &mut data::DataLink| {
            let ToolResult::Found { tools } = execute_tool(
                link,
                provider,
                ToolOp::Search {
                    query: String::new().try_into().unwrap(),
                },
            )
            .unwrap() else {
                panic!("expected summaries")
            };
            tools
                .as_ref()
                .iter()
                .map(|tool| {
                    let name = tool.name.clone();
                    let ToolResult::Described { contract } =
                        execute_tool(link, provider, ToolOp::Describe { name }).unwrap()
                    else {
                        panic!("expected a contract")
                    };
                    [
                        contract.name.as_ref().clone(),
                        contract.description.as_ref().clone(),
                        contract.input.as_ref().clone(),
                        contract.output.as_ref().clone(),
                    ]
                })
                .collect::<Vec<_>>()
        };
        let ab = r#"{"type":"object","required":["a","b"]}"#;
        let ba = r#"{"type":"object","required":["b","a"]}"#;

        execute_data(
            &mut link,
            provider,
            Operation::Define {
                definition: item_definition(),
            },
        )
        .unwrap();
        let watched = Operation::Watch {
            statement: text_of(r#"SELECT id FROM "example.item""#),
        };
        let Outcome::Reset { watch, version, .. } =
            execute_data(&mut link, provider, watched).unwrap()
        else {
            panic!("expected Reset")
        };
        execute_tool(
            &mut link,
            second,
            register(vec![definition("Keep", "theirs", "true", "true")], &[]),
        )
        .unwrap();
        let theirs = ["other.Keep", "theirs", "true", "true"].map(str::to_owned);
        execute_tool(
            &mut link,
            provider,
            register(
                vec![
                    definition("Run", "old", ab, "true"),
                    definition("Array", "Ångström", "true", "true"),
                    definition("Gone", "", "true", "true"),
                ],
                &[],
            ),
        )
        .unwrap();
        let next = link
            .submit(
                provider,
                Operation::Next {
                    watch,
                    after: Some(version),
                },
            )
            .unwrap();
        link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
            .unwrap();

        let check = |link: &mut data::DataLink, tools: &[[&str; 4]]| {
            let mut expected: Vec<_> = tools.iter().map(|tool| tool.map(str::to_owned)).collect();
            expected.push(theirs.clone());
            assert_eq!(contracts(link), expected);
        };
        let array = ["example.Array", "Ångström", "true", "true"];
        for (input, output) in [(ba, "true"), ("false", "true"), ("false", "false")] {
            execute_tool(
                &mut link,
                provider,
                register(
                    vec![
                        definition("Run", "new", input, output),
                        definition("Array", "Ångström", "true", "true"),
                    ],
                    &[],
                ),
            )
            .unwrap();
            check(&mut link, &[array, ["example.Run", "new", input, output]]);
        }
        execute_tool(
            &mut link,
            provider,
            register(
                vec![definition("Fresh", "", "true", "true")],
                &["example.Run"],
            ),
        )
        .unwrap();
        let fresh = ["example.Fresh", "", "true", "true"];
        let run = ["example.Run", "new", "false", "false"];
        check(&mut link, &[fresh, run]);

        let db = rusqlite::Connection::open(project.state().join("db")).unwrap();
        db.execute(
            "INSERT INTO koapp_tools VALUES ('example.Stolen', ?1, '', 'true', 'true')",
            [other.id.as_ref()],
        )
        .unwrap();
        let taken = register(
            vec![
                definition("New", "", "true", "true"),
                definition("Stolen", "mine", "true", "true"),
            ],
            &[],
        );
        let receipt = link.submit_tool(provider, taken).unwrap();
        let end = until(GUARD).unwrap();
        let refused = loop {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            if let Some(completion) = link.take_tool_completion() {
                assert_eq!(completion.receipt, receipt);
                break completion;
            }
            wait_data(&link, end);
        };
        assert_eq!(refused.result.unwrap_err(), Failure::Conflict);
        assert_eq!(
            refused.message.as_ref().map(|text| text.as_ref().as_str()),
            Some("Tool \"example.Stolen\" belongs to another service.")
        );
        let stolen: (String, String) = db
            .query_row(
                "SELECT service_id, description FROM koapp_tools WHERE name = 'example.Stolen'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stolen, (other.id.as_ref().clone(), String::new()));
        db.execute("DELETE FROM koapp_tools WHERE name = 'example.Stolen'", [])
            .unwrap();
        check(&mut link, &[fresh, run]);

        execute_tool(&mut link, provider, register(vec![], &[])).unwrap();
        check(&mut link, &[]);
        let last = register(vec![definition("Last", "ÅNGSTRÖM", "true", "true")], &[]);
        execute_tool(&mut link, provider, last).unwrap();
        let revoked = wire::Service {
            id: "00000000-0000-4000-8000-000000000000"
                .to_owned()
                .try_into()
                .unwrap(),
            ..service.clone()
        };
        let revoked = link.open_peer(revoked).unwrap();
        let describe = |name: &str| ToolOp::Describe {
            name: name.to_owned().try_into().unwrap(),
        };
        assert_eq!(
            execute_tool(&mut link, revoked, describe("example.Last")).unwrap_err(),
            Failure::Refused
        );

        // A registration neither wakes nor resets a watch: the next change is its first result.
        let row = r#"INSERT INTO "example.item" VALUES ('item_00000000000000000001')"#;
        let receipt = link.submit(provider, statement(row)).unwrap();
        let mut done = Vec::new();
        let end = until(GUARD).unwrap();
        while done.len() < 2 {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            while let Some(completion) = link.take_completion() {
                done.push((completion.receipt, completion.result.unwrap()));
            }
            if done.len() < 2 {
                wait_data(&link, end);
            }
        }
        assert_eq!(done[0].0, receipt);
        assert_eq!(done[1].0, next);
        assert!(
            matches!(done[1].1, Outcome::Patch { .. }),
            "{:?}",
            done[1].1
        );
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
        drop(link);

        let (mut client, stream, worker, reopened) = open(&project);
        assert_eq!(database, reopened);
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let caller = link.open_peer(service).unwrap();
        assert_eq!(
            execute_tool(&mut link, caller, describe("example.Run")).unwrap_err(),
            Failure::Unavailable
        );
        let search = ToolOp::Search {
            query: "ångstrÖm".to_owned().try_into().unwrap(),
        };
        let ToolResult::Found { tools } = execute_tool(&mut link, caller, search).unwrap() else {
            panic!("expected summaries")
        };
        let found: Vec<_> = tools.as_ref().iter().map(|t| t.name.as_ref()).collect();
        assert_eq!(found, ["example.Last"]);
        let ToolResult::Described { contract } =
            execute_tool(&mut link, caller, describe("example.Last")).unwrap()
        else {
            panic!("expected a contract")
        };
        assert_eq!(contract.description.as_ref(), "ÅNGSTRÖM");
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn a_read_of_tables_waits_for_no_write_lock_and_needs_no_connected_owner() {
        use data::{Failure, ToolOp, ToolResult};

        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected service")
        };
        send(
            &mut client,
            &Request::Enroll {
                sequence: seq(2),
                name: wire::ServiceName::try_from("other".to_owned()).unwrap(),
                secret: wire::EnrollmentSecret::try_from("2".repeat(64)).unwrap(),
                title: None,
                description: None,
            },
        );
        let Reply::Accepted { service: other, .. } = receive_reply(&mut client) else {
            panic!("expected service")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let owner = link.open_peer(service).unwrap();
        let define = wire::data::Operation::Define {
            definition: item_definition(),
        };
        execute_data(&mut link, owner, define).unwrap();
        link.retire_peer(owner).unwrap();
        let caller = link.open_peer(other).unwrap();

        let blocker = rusqlite::Connection::open(project.state().join("db")).unwrap();
        blocker.execute_batch("BEGIN IMMEDIATE").unwrap();
        let list = ToolOp::Tables {
            query: String::new().try_into().unwrap(),
        };
        let ToolResult::Tables { tables } = execute_tool(&mut link, caller, list).unwrap() else {
            panic!("expected tables")
        };
        assert_eq!(
            tables
                .as_ref()
                .iter()
                .map(|table| table.name.as_ref().as_str())
                .collect::<Vec<_>>(),
            ["example.Item"]
        );
        let describe = |name: &str| ToolOp::DescribeTable {
            name: name.to_owned().try_into().unwrap(),
        };
        // A read without an actor is for the names of the tables only.
        let own = link.open_own_peer().unwrap();
        let list = ToolOp::Tables {
            query: String::new().try_into().unwrap(),
        };
        assert!(matches!(
            execute_tool(&mut link, own, list).unwrap(),
            ToolResult::Tables { .. }
        ));
        assert_eq!(
            execute_tool(&mut link, own, describe("example.Item")).unwrap_err(),
            Failure::Refused
        );
        let ToolResult::Table { table } =
            execute_tool(&mut link, caller, describe("example.ITEM")).unwrap()
        else {
            panic!("expected a table")
        };
        assert_eq!(table.definition, item_definition());
        let end = until(Duration::from_secs(3)).unwrap();
        link.submit_tool(caller, describe("example.absent"))
            .unwrap();
        let completion = loop {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            if let Some(completion) = link.take_tool_completion() {
                break completion;
            }
            wait_data(&link, end);
        };
        assert_eq!(completion.result.unwrap_err(), Failure::Unavailable);
        assert_eq!(
            completion.message.unwrap().as_ref(),
            r#"Table "example.absent" does not exist."#
        );
        blocker.execute_batch("ROLLBACK").unwrap();
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn transaction_projects_dated_todo_to_calendar_only_on_commit() {
        use data::{Dispatch, Failure, TxOp, TxResult};
        use wire::data::{Cell, Operation, Outcome, Row, Statement};

        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service.clone()).unwrap();
        for name in ["Todo", "Calendar"] {
            let table = crate::table_name::row_prefix(name);
            let definition = protocol::decode(format!(r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}},"date":{{"type":"string","format":"date-time"}}}},"required":["id","date"]}}}}"#).as_bytes()).unwrap();
            execute_data(&mut link, peer, Operation::Define { definition }).unwrap();
        }
        let statement = |sql: &str| Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        let todo = r#"INSERT INTO "example.todo" (date) VALUES ('2026-01-02T03:04:05Z')"#;
        let project_date =
            r#"INSERT INTO "example.calendar" (date) SELECT date FROM "example.todo""#;
        let calendar = r#"SELECT date FROM "example.calendar" ORDER BY id"#;
        let tx_sql = |sql| TxOp::Execute {
            actor: service.clone(),
            command: crate::storage::worker::data::Command::Statement(statement(sql)),
        };
        let count = |link: &mut data::DataLink| {
            let Outcome::Executed { result } = execute_data(
                link,
                peer,
                Operation::Execute {
                    statement: statement(r#"SELECT count(*) FROM "example.calendar""#),
                },
            )
            .unwrap() else {
                panic!("expected rows")
            };
            result.rows
        };
        let expect_empty = |link: &mut data::DataLink| {
            assert_eq!(
                js::cells(&count(link)),
                js::cells(&[Row(vec![Cell::Integer {
                    value: "0".to_owned().try_into().unwrap()
                }])])
            );
        };
        let Outcome::Reset { watch, version, .. } = execute_data(
            &mut link,
            peer,
            Operation::Watch {
                statement: statement(calendar),
            },
        )
        .unwrap() else {
            panic!("expected reset")
        };
        let key = seq(20);
        assert_eq!(
            execute_tx(
                &mut link,
                key,
                TxOp::Begin { read_only: false },
                Dispatch::Stale
            )
            .unwrap_err(),
            Failure::Cancelled
        );
        assert_eq!(
            execute_tx(&mut link, key, TxOp::Commit, Dispatch::Live).unwrap_err(),
            Failure::Refused
        );
        let mut parked = None;
        for (index, end) in [TxOp::Rollback, TxOp::Commit].into_iter().enumerate() {
            assert!(matches!(
                execute_tx(
                    &mut link,
                    key,
                    TxOp::Begin { read_only: false },
                    Dispatch::Live
                )
                .unwrap(),
                TxResult::Begun
            ));
            for sql in [todo, project_date] {
                assert!(matches!(
                    execute_tx(&mut link, key, tx_sql(sql), Dispatch::Live).unwrap(),
                    TxResult::Executed { .. }
                ));
            }
            expect_empty(&mut link);
            if index == 0 {
                // It waits for the write lock.
                send(&mut client, &enroll(2, 1));
            }
            let outcome = execute_tx(&mut link, key, end, Dispatch::Live).unwrap();
            if index == 0 {
                assert!(matches!(outcome, TxResult::RolledBack));
                expect_empty(&mut link);
                assert!(matches!(receive_reply(&mut client), Reply::Accepted { .. }));
                let deadline = until(GUARD).unwrap();
                parked = Some(
                    link.submit(
                        peer,
                        Operation::Next {
                            watch,
                            after: Some(version),
                        },
                    )
                    .unwrap(),
                );
                loop {
                    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
                    assert!(
                        link.take_completion().is_none(),
                        "rollback published a watch update"
                    );
                    if link.parked(parked.unwrap()) {
                        break;
                    }
                    wait_data(&link, deadline);
                }
            } else {
                assert!(matches!(outcome, TxResult::Committed));
            }
        }
        let deadline = until(GUARD).unwrap();
        let completion = loop {
            link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
            if let Some(completion) = link.take_completion() {
                break completion;
            }
            wait_data(&link, deadline);
        };
        assert_eq!(completion.receipt, parked.unwrap());
        let Outcome::Patch { put, .. } = completion.result.unwrap() else {
            panic!("expected the committed changes")
        };
        assert_eq!(
            put.into_iter().map(|item| item.row).collect::<Vec<_>>(),
            vec![Row(vec![Cell::Text {
                value: "2026-01-02T03:04:05Z".to_owned()
            }])]
        );
        assert!(matches!(
            execute_tx(
                &mut link,
                key,
                TxOp::Begin { read_only: false },
                Dispatch::Live
            )
            .unwrap(),
            TxResult::Begun
        ));
        let delete = r#"DELETE FROM "example.calendar""#;
        execute_tx(&mut link, key, tx_sql(delete), Dispatch::Live).unwrap();
        assert_eq!(
            execute_tx(&mut link, key, tx_sql("SELECT FROM"), Dispatch::Live).unwrap_err(),
            Failure::Invalid
        );
        assert_eq!(
            execute_tx(&mut link, key, TxOp::Commit, Dispatch::Live).unwrap_err(),
            Failure::Refused
        );
        assert!(matches!(
            execute_tx(&mut link, key, TxOp::Rollback, Dispatch::Live).unwrap(),
            TxResult::RolledBack
        ));
        execute_tx(
            &mut link,
            key,
            TxOp::Begin { read_only: false },
            Dispatch::Live,
        )
        .unwrap();
        execute_tx(&mut link, key, tx_sql(delete), Dispatch::Live).unwrap();
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
        let reopened = project.open();
        assert_eq!(
            reopened
                .store
                .connection
                .query_row(calendar, [], |row| row.get::<_, String>(0))
                .unwrap(),
            "2026-01-02T03:04:05Z"
        );
        reopened.close().unwrap();
    }

    #[test]
    fn close_does_not_wait_for_an_unread_data_reply() {
        use wire::data::{Cell, Operation, Statement};

        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut unread = stream.try_clone().unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service.clone()).unwrap();
        let end = until(GUARD).unwrap();
        let statement = Statement {
            sql: "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000) SELECT $1 AS text FROM n".to_owned(),
            params: vec![Cell::Text { value: "x".repeat(512) }],
        };
        link.submit(peer, Operation::Execute { statement }).unwrap();
        link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
            .unwrap();
        assert_eq!(
            fd::wait(
                link.as_fd(),
                Want::Read,
                None,
                Some(remaining(end).unwrap())
            )
            .unwrap(),
            Waited::Ready
        );
        send(
            &mut client,
            &Request::Auth {
                sequence: seq(2),
                credential: wire::Credential {
                    service,
                    secret: wire::EnrollmentSecret::try_from(format!("{:064}", 1)).unwrap(),
                },
                title: None,
                description: None,
            },
        );
        assert!(
            matches!(receive_reply(&mut client), Reply::Accepted { sequence, .. } if sequence == seq(2))
        );
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
        drop(link);
        let mut partial = Vec::new();
        unread.read_to_end(&mut partial).unwrap();
        assert!(partial.starts_with(br#"{"type":"result""#));
        assert!(!partial.contains(&b'\n'));
    }

    #[test]
    fn close_does_not_wait_for_a_parked_next_or_drop_sibling_watches_on_cancel() {
        use wire::data::{Operation, Outcome, Statement};

        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service.clone()).unwrap();
        let foreign = link.open_peer(service.clone()).unwrap();
        let mut revoked_actor = service;
        revoked_actor.id =
            wire::ServiceId::try_from("00000000-0000-4000-8000-000000000000".to_owned()).unwrap();
        let revoked = link.open_peer(revoked_actor).unwrap();
        execute_data(
            &mut link,
            peer,
            Operation::Define {
                definition: item_definition(),
            },
        )
        .unwrap();
        let watch_op = Operation::Watch {
            statement: Statement {
                sql: r#"SELECT id FROM "example.item" ORDER BY id"#.to_owned(),
                params: Vec::new(),
            },
        };
        let Outcome::Reset { watch, version, .. } =
            execute_data(&mut link, peer, watch_op.clone()).unwrap()
        else {
            panic!("expected Reset")
        };
        let end = until(GUARD).unwrap();
        let receipt = link.submit(peer, watch_op).unwrap();
        link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
            .unwrap();
        link.cancel(receipt).unwrap();
        assert_eq!(
            fd::wait(
                link.as_fd(),
                Want::Read,
                None,
                Some(remaining(end).unwrap())
            )
            .unwrap(),
            Waited::Ready
        );
        link.turn(Instant::now(), |_| {
            panic!("the registration already crossed")
        })
        .unwrap();
        let completion = link.take_completion().unwrap();
        assert_eq!(completion.receipt, receipt);
        let Outcome::Reset { watch: orphan, .. } = completion.result.unwrap() else {
            panic!("expected late Reset")
        };
        assert_ne!(orphan, watch);
        let blocker = rusqlite::Connection::open(project.state().join("db")).unwrap();
        blocker.execute_batch("BEGIN IMMEDIATE").unwrap();
        for (actor, token) in [(foreign, watch), (revoked, watch), (peer, orphan)] {
            assert!(
                matches!(execute_data(&mut link, actor, Operation::Unwatch { watch: token }), Ok(Outcome::Unwatched { watch }) if watch == token)
            );
        }
        blocker.execute_batch("ROLLBACK").unwrap();
        let future = seq(NonZeroU64::from(version).get().checked_add(1).unwrap()).into();
        for (actor, token, after, error) in [
            (foreign, watch, None, data::Failure::Invalid),
            (peer, orphan, None, data::Failure::Invalid),
            (peer, watch, Some(future), data::Failure::Invalid),
            (revoked, watch, None, data::Failure::Refused),
        ] {
            assert_eq!(
                execute_data(
                    &mut link,
                    actor,
                    Operation::Next {
                        watch: token,
                        after
                    }
                )
                .unwrap_err(),
                error
            );
        }
        let end = until(GUARD).unwrap();
        link.submit(
            peer,
            Operation::Next {
                watch,
                after: Some(version),
            },
        )
        .unwrap();
        link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
            .unwrap();
        assert_eq!(
            fd::wait(
                link.as_fd(),
                Want::Read,
                None,
                Some(remaining(end).unwrap())
            )
            .unwrap(),
            Waited::Ready
        );
        link.turn(Instant::now(), |_| unreachable!()).unwrap();
        assert!(link.capacity());
        assert!(link.take_completion().is_none());
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
        drop(link);
    }

    #[test]
    fn data_rejects_bad_sql_and_rolls_back_the_batch_without_stopping_the_worker() {
        use wire::data::{Cell, Operation, Outcome, Statement};

        let project = Project::new();
        let (mut client, stream, worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service.clone()).unwrap();
        let statement = |sql: &str| Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        let execute = |sql| Operation::Execute {
            statement: statement(sql),
        };
        assert_eq!(
            execute_data(&mut link, peer, execute("SELECT FROM")).unwrap_err(),
            data::Failure::Invalid
        );
        assert!(matches!(
            execute_data(
                &mut link,
                peer,
                Operation::Define {
                    definition: item_definition()
                }
            ),
            Ok(Outcome::Defined {})
        ));
        let query = r#"SELECT id FROM "example.item" ORDER BY id"#;
        let Outcome::Reset {
            watch,
            version,
            items,
            ..
        } = execute_data(
            &mut link,
            peer,
            Operation::Watch {
                statement: statement(query),
            },
        )
        .unwrap()
        else {
            panic!("expected initial Reset")
        };
        assert!(items.is_empty());
        let end = until(GUARD).unwrap();
        let next = link
            .submit(
                peer,
                Operation::Next {
                    watch,
                    after: Some(version),
                },
            )
            .unwrap();
        while !link.parked(next) {
            wait_data(&link, end);
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
        }
        assert!(link.take_completion().is_none());
        let fail = r#"INSERT OR FAIL INTO "example.item" VALUES
            ('item_00000000000000000001'), ('item_00000000000000000001')"#;
        assert_eq!(
            execute_data(&mut link, peer, execute(fail)).unwrap_err(),
            data::Failure::Conflict
        );
        let end = until(GUARD).unwrap();
        let batch = link
            .submit(
                peer,
                Operation::ExecuteBatch {
                    statements: vec![
                        statement(
                            r#"INSERT INTO "example.item" VALUES ('item_00000000000000000001')"#,
                        ),
                        statement(
                            r#"INSERT INTO "example.item" VALUES ('item_00000000000000000002')"#,
                        ),
                    ],
                },
            )
            .unwrap();
        let mut batch_seen = false;
        let mut next_seen = false;
        while !(batch_seen && next_seen) {
            link.turn(Instant::now(), |_| Ok(data::Dispatch::Live))
                .unwrap();
            if let Some(completion) = link.take_completion() {
                let outcome = completion.result.unwrap();
                if completion.receipt == batch {
                    assert!(!batch_seen);
                    assert!(matches!(outcome, Outcome::Batch { results } if results.len() == 2));
                    batch_seen = true;
                } else {
                    assert_eq!(completion.receipt, next);
                    assert!(!next_seen);
                    match outcome {
                        Outcome::Patch {
                            watch: token,
                            from,
                            put,
                            ..
                        } => {
                            assert_eq!((token, from), (watch, version));
                            assert_eq!(
                                put.into_iter().map(|item| item.row.0).collect::<Vec<_>>(),
                                [
                                    vec![Cell::Text {
                                        value: "item_00000000000000000001".into()
                                    }],
                                    vec![Cell::Text {
                                        value: "item_00000000000000000002".into()
                                    }],
                                ]
                            );
                        }
                        _ => panic!("expected committed watch update"),
                    }
                    next_seen = true;
                }
            }
            if !(batch_seen && next_seen) {
                wait_data(&link, end);
            }
        }
        let other = other_definition();
        assert_eq!(
            execute_data(&mut link, peer, Operation::Define { definition: other }).unwrap(),
            Outcome::Defined {}
        );
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
        drop(link);

        let (mut client, stream, worker, _) = open(&project);
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service).unwrap();
        let Outcome::Executed { result } = execute_data(&mut link, peer, execute(query)).unwrap()
        else {
            panic!("expected query results")
        };
        let fallback = r#"SELECT lower(id) AS id FROM "example.item" ORDER BY id"#;
        let Outcome::Reset { items, .. } = execute_data(
            &mut link,
            peer,
            Operation::Watch {
                statement: statement(fallback),
            },
        )
        .unwrap() else {
            panic!("expected fresh snapshot")
        };
        assert_eq!(
            js::cells(&items.into_iter().map(|item| item.row).collect::<Vec<_>>()),
            js::cells(&result.rows)
        );
        assert_eq!(result.rows.len(), 2);
        send(&mut client, &Request::Close {});
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();
    }

    #[test]
    fn catalog_exchanges_preserve_identity_and_continue_after_rejection() {
        let project = Project::new();
        let (mut client, _data, worker, database) = open(&project);
        let request = enroll(1, 1);
        let Request::Enroll { secret, .. } = &request else {
            unreachable!()
        };
        let mut line = protocol::json(&request);
        assert!(!line.contains("title"));
        assert!(!line.contains("description"));
        assert!(!format!("{request:?}").contains(secret.as_ref()));
        line.extend(std::iter::repeat_n(' ', RECORD_LIMIT - line.len() - 1));
        client.get_mut().write_all(line.as_bytes()).unwrap();
        client.get_mut().write_all(b"\n").unwrap();
        let Reply::Accepted {
            sequence,
            service,
            title,
            description,
        } = receive_reply(&mut client)
        else {
            panic!("expected acceptance");
        };
        assert_eq!(sequence, seq(1));
        assert_eq!(service.name.as_ref(), "example");
        assert_eq!(title.as_ref(), "example");
        assert_eq!(description.as_ref(), "");
        let accepted = |sequence, title, description| Reply::Accepted {
            sequence: seq(sequence),
            service: service.clone(),
            title,
            description,
        };
        let credential = wire::Credential {
            service: service.clone(),
            secret: secret.clone(),
        };
        let description = wire::Description::try_from("preserved".to_owned()).unwrap();
        let mut retry = enroll(2, 1);
        if let Request::Enroll {
            description: field, ..
        } = &mut retry
        {
            *field = Some(description.clone());
        }
        send(&mut client, &retry);
        assert_eq!(
            receive_reply(&mut client),
            accepted(2, title, description.clone())
        );
        let title = wire::Title::try_from(String::new()).unwrap();
        let auth = |sequence, credential, title| Request::Auth {
            sequence: seq(sequence),
            credential,
            title,
            description: None,
        };
        send(
            &mut client,
            &auth(3, credential.clone(), Some(title.clone())),
        );
        assert_eq!(
            receive_reply(&mut client),
            accepted(3, title.clone(), description.clone())
        );
        let mut wrong_secret = credential.clone();
        wrong_secret.secret = wire::EnrollmentSecret::try_from(format!("{:064}", 2)).unwrap();
        let mut wrong_id = credential.clone();
        wrong_id.service.id =
            wire::ServiceId::try_from("00000000-0000-4000-8000-000000000000".to_owned()).unwrap();
        for (request, sequence, kind) in [
            (auth(4, wrong_secret, None), 4, CatalogRejection::Credential),
            (auth(5, wrong_id, None), 5, CatalogRejection::Credential),
            (enroll(6, 2), 6, CatalogRejection::Conflict),
        ] {
            send(&mut client, &request);
            assert_eq!(
                receive_reply(&mut client),
                Reply::Rejected {
                    sequence: seq(sequence),
                    kind
                }
            );
        }
        send(&mut client, &auth(7, credential.clone(), None));
        assert_eq!(
            receive_reply(&mut client),
            accepted(7, title.clone(), description.clone())
        );
        send(&mut client, &Request::Close {});
        client.get_mut().shutdown(Shutdown::Write).unwrap();
        assert_eq!(receive_reply(&mut client), Reply::Closed {});
        finish(&mut client, worker).unwrap();

        let (mut client, _data, worker, reopened) = open(&project);
        assert_eq!(database, reopened);
        send(&mut client, &auth(1, credential, None));
        assert_eq!(receive_reply(&mut client), accepted(1, title, description));
        client.get_mut().shutdown(Shutdown::Write).unwrap();
        finish(&mut client, worker).unwrap();
        project.session_lock();
    }

    #[test]
    fn catalog_rejects_bad_frames_and_out_of_phase_requests() {
        let project = Project::new();
        let record = protocol::json(&enroll(2, 1));
        let duplicate_open = protocol::json(&Request::Open {
            project: project.target(),
        });
        let auth = format!(
            "{{\"type\":\"auth\",\"sequence\":2,\"credential\":{{\"service\":{{\"id\":\"00000000-0000-4000-8000-000000000000\",\"name\":\"example\"}},\"secret\":\"{:064}\"}}",
            1
        );
        for invalid in [
            format!("{record}\n{record}\n"),
            format!("{record}\n{{"),
            format!("{duplicate_open}\n"),
            format!("{record},\n"),
            format!("{},\"title\":null}}\n", record.trim_end_matches('}')),
            format!("{auth},\"description\":null}}\n"),
            format!(
                "{},\"title\":\"{}\"}}\n",
                record.trim_end_matches('}'),
                "x".repeat(257)
            ),
            format!("{},\"force\":true}}\n", record.trim_end_matches('}')),
            format!("{},\"sequence\":3}}\n", record.trim_end_matches('}')),
            record.replace("\"sequence\":2", "\"sequence\":0") + "\n",
            record.replace("\"sequence\":2", "\"sequence\":\"2\"") + "\n",
            record.replace("\"sequence\":2", "\"sequence\":18446744073709551616") + "\n",
            " ".repeat(RECORD_LIMIT),
        ] {
            let (mut client, _data, worker, _) = open(&project);
            client.get_mut().write_all(invalid.as_bytes()).unwrap();
            assert_eq!(
                finish(&mut client, worker).unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
        }
        for stale in [1, 2] {
            let (mut client, _data, worker, _) = open(&project);
            send(&mut client, &enroll(2, 2));
            assert!(matches!(receive_reply(&mut client), Reply::Accepted { .. }));
            send(&mut client, &enroll(stale, 2));
            assert_eq!(
                finish(&mut client, worker).unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
        }
    }

    #[test]
    fn catalog_storage_failure_closes_without_a_reply() {
        let project = Project::new();
        let (mut client, _data, worker, _) = open(&project);
        let database = rusqlite::Connection::open(project.state().join("db")).unwrap();
        database
            .execute_batch("DELETE FROM koapp_database")
            .unwrap();
        drop(database);
        send(&mut client, &enroll(1, 1));
        let error = finish(&mut client, worker).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(error.to_string(), "dashboard storage operation failed");
        project.session_lock();
        File::open(project.state()).unwrap().try_lock().unwrap();
    }

    pub(super) fn fill_output(stream: &UnixStream) {
        stream.set_nonblocking(true).unwrap();
        let end = until(GUARD).unwrap();
        let mut queue = Queue::new(vec![b'x'; RECORD_LIMIT]);
        loop {
            remaining(end).unwrap();
            flush(stream, &mut queue).unwrap();
            if !queue.is_empty() {
                break;
            }
            queue = Queue::new(vec![b'x'; RECORD_LIMIT]);
        }
        loop {
            remaining(end).unwrap();
            match sock::send(stream.as_fd(), b"x") {
                Ok(1) => (),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                result => panic!("unexpected socket write: {result:?}"),
            }
        }
    }

    #[test]
    fn reply_times_out_when_the_peer_does_not_read() {
        let (stream, _peer) = UnixStream::pair().unwrap();
        fill_output(&stream);
        let end = until(Duration::from_millis(40)).unwrap();
        assert_eq!(
            reply(&stream, &Reply::Closed {}, end).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
    }

    #[test]
    fn blocked_catalog_reply_rejects_input_before_flushing() {
        for eof in [false, true] {
            let (stream, mut peer) = UnixStream::pair().unwrap();
            fill_output(&stream);
            peer.set_write_timeout(Some(GUARD)).unwrap();
            let end = until(GUARD).unwrap();
            let worker = std::thread::spawn(move || {
                reply(
                    &stream,
                    &Reply::Rejected {
                        sequence: seq(1),
                        kind: CatalogRejection::Credential,
                    },
                    end,
                )
            });
            if eof {
                peer.shutdown(Shutdown::Write).unwrap();
                assert!(!worker.join().unwrap().unwrap());
            } else {
                peer.write_all(b"{\"type\":\"close\"}\n").unwrap();
                assert_eq!(
                    worker.join().unwrap().unwrap_err().kind(),
                    io::ErrorKind::InvalidData
                );
            }
        }
    }

    #[test]
    fn spawned_worker_inherits_session_lock_until_exit() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = std::path::Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::create_dir(&root).unwrap();
        let executable = root.join("worker");
        fs::write(
            &executable,
            "#!/bin/sh\n: <&4 || exit 1\n: <&5 || exit 1\nprintf x >&3\nIFS= read -r line <&3\nexit 0\n",
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        for eof in [false, true] {
            let (grant, _input, _output) = grant_fixture(&root);
            let link = start_program(&executable, &grant, &root, Queue::default()).unwrap();
            let end = until(GUARD).unwrap();
            assert_eq!(
                fd::wait(
                    link.as_fd(),
                    Want::Read,
                    None,
                    Some(remaining(end).unwrap())
                )
                .unwrap(),
                Waited::Ready
            );
            let mut hello = [0];
            assert_eq!(read(&link.stream, &mut hello).unwrap(), 1);
            assert_eq!(hello, [b'x']);
            grant.stop().unwrap();
            let lock = File::open(root.join("session.lock")).unwrap();
            assert!(matches!(lock.try_lock(), Err(fs::TryLockError::WouldBlock)));
            let signals = Signals::install(&[Signal::Child]).unwrap();
            if eof {
                link.stream.shutdown(Shutdown::Write).unwrap();
            } else {
                sock::send(link.as_fd(), b"close\n").unwrap();
            }
            let mut pending = Vec::new();
            while link.child.peek_exit().unwrap().is_none() {
                fd::wait(
                    signals.fd(),
                    Want::Read,
                    None,
                    Some(remaining(end).unwrap()),
                )
                .unwrap();
                signals.take(&mut pending).unwrap();
                pending.clear();
            }
            assert_eq!(link.child.reap().unwrap(), Exit::Exited(0));
            wait_for_session_lock(|| lock.try_lock().map_err(io::Error::from));
        }
        fs::remove_dir_all(&root).unwrap();
    }

    /// The broker prints the error of `advance` in the terminal of `koapp start`.
    #[test]
    fn a_database_of_another_version_is_named_to_the_supervisor() {
        let project = Project::new();
        project.open().close().unwrap();
        rusqlite::Connection::open(project.state().join("db"))
            .unwrap()
            .execute_batch("PRAGMA user_version=3")
            .unwrap();
        let (mut client, _data, worker) =
            start_worker(project.session_lock(), Duration::from_secs(2));
        client
            .set_read_timeout(Some(Duration::from_secs(8)))
            .unwrap();
        let mut request = protocol::json(&Request::Open {
            project: project.target(),
        });
        request.push('\n');
        client.write_all(request.as_bytes()).unwrap();
        let mut reply = String::new();
        BufReader::new(client).read_line(&mut reply).unwrap();
        assert_eq!(reply, "{\"type\":\"incompatible\"}\n");
        let error = worker.join().unwrap().unwrap_err();
        assert_eq!(error.to_string(), INCOMPATIBLE);

        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = std::path::Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::create_dir(&root).unwrap();
        let executable = root.join("worker");
        fs::write(
            &executable,
            format!(
                "#!/bin/sh\nprintf '%s\\n' '{}' >&3\nIFS= read -r line <&3\n",
                reply.trim()
            ),
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        let (grant, _input, _output) = grant_fixture(&root);
        let mut link = start_program(&executable, &grant, &root, Queue::default()).unwrap();
        let end = until(Duration::from_secs(8)).unwrap();
        let error = loop {
            match link.advance(true) {
                Ok(ready) => assert!(!ready),
                Err(error) => break error,
            }
            fd::wait(
                link.as_fd(),
                Want::Read,
                None,
                Some(remaining(end).unwrap()),
            )
            .unwrap();
        };
        assert_eq!(error.to_string(), INCOMPATIBLE);
        grant.stop().unwrap();
        let signals = Signals::install(&[Signal::Child]).unwrap();
        link.stream.shutdown(Shutdown::Write).unwrap();
        let mut pending = Vec::new();
        while link.child.peek_exit().unwrap().is_none() {
            fd::wait(
                signals.fd(),
                Want::Read,
                None,
                Some(remaining(end).unwrap()),
            )
            .unwrap();
            signals.take(&mut pending).unwrap();
            pending.clear();
        }
        link.child.reap().unwrap();
        fs::remove_dir_all(&root).unwrap();
    }

    /// A private table that no READ callback shows, and a defined table in its place.
    #[test]
    fn each_entry_point_refuses_a_private_table_behind_using() {
        use wire::data::{Operation, Outcome, Statement};

        let project = Project::new();
        let (mut client, stream, _worker, _) = open(&project);
        send(&mut client, &enroll(1, 1));
        let Reply::Accepted { service, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        stream.set_nonblocking(true).unwrap();
        let mut link = data::DataLink::new(stream).unwrap();
        let peer = link.open_peer(service.clone()).unwrap();
        let define = |link: &mut data::DataLink, peer| {
            let definition = item_definition();
            execute_data(link, peer, Operation::Define { definition }).unwrap();
        };
        define(&mut link, peer);
        send(
            &mut client,
            &Request::Enroll {
                sequence: seq(2),
                name: wire::ServiceName::try_from("other".to_owned()).unwrap(),
                secret: wire::EnrollmentSecret::try_from("2".repeat(64)).unwrap(),
                title: None,
                description: None,
            },
        );
        let Reply::Accepted { service: other, .. } = receive_reply(&mut client) else {
            panic!("expected acceptance")
        };
        let other = link.open_peer(other).unwrap();
        define(&mut link, other);
        let statement = |sql: &str| Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        let one = |sql: &str| Operation::Execute {
            statement: statement(sql),
        };
        let batch = |sql: &[&str]| Operation::ExecuteBatch {
            statements: sql.iter().map(|sql| statement(sql)).collect(),
        };
        let number = |n: u8| vec![vec![js::Js::Number(n.into())]];
        let rows = |link: &mut data::DataLink, sql: &str| {
            let Outcome::Executed { result } = execute_data(link, peer, one(sql)).unwrap() else {
                panic!("expected rows")
            };
            js::cells(&result.rows)
        };
        let items = r#"SELECT count(*) FROM "example.item""#;

        let private = "SELECT hex(digest) AS id FROM (SELECT 'n' AS digest)
            FULL JOIN koapp_services USING (digest)";
        let allowed = r#"SELECT count(*) AS n FROM "example.item" NATURAL JOIN "other.item""#;
        let private_writes = [
            r#"INSERT INTO "example.item" (id) SELECT 'item_00000000000000000009'
               FROM (SELECT 'n' AS digest) FULL JOIN koapp_services USING (digest)
               WHERE hex(digest) = '6E'"#,
            r#"UPDATE "example.item" SET id = 'item_00000000000000000008'
               FROM (SELECT digest FROM (SELECT 'n' AS digest)
               FULL JOIN koapp_services USING (digest)) AS s"#,
        ];
        let allowed_writes = [
            r#"INSERT INTO "example.item" (id) SELECT 'item_00000000000000000002'
               FROM (SELECT 'n' AS id) FULL JOIN "other.item" USING (id) WHERE id = 'n'"#,
            r#"UPDATE "example.item" SET id = 'item_00000000000000000003'
               FROM (SELECT id AS found FROM (SELECT 'n' AS id)
               FULL JOIN "other.item" USING (id)) AS s
               WHERE "example.item".id = 'item_00000000000000000002'"#,
        ];
        let insert = |table: &str, n: u8| {
            format!(r#"INSERT INTO "{table}.item" (id) VALUES ('item_0000000000000000000{n}')"#)
        };

        assert_eq!(
            execute_data(&mut link, peer, one(private)).unwrap_err(),
            data::Failure::Refused
        );
        assert_eq!(rows(&mut link, allowed), number(0));
        let watch = |sql| Operation::Watch {
            statement: statement(sql),
        };
        assert_eq!(
            execute_data(&mut link, peer, watch(private)).unwrap_err(),
            data::Failure::Refused
        );
        {
            let mut db =
                crate::storage::hooks::Connection::open(project.state().join("db")).unwrap();
            let tx = db.transaction().unwrap();
            let compiled = crate::storage::sql::compiled(&tx);
            let context = crate::storage::sql::QueryContext::reading(&tx, &compiled).unwrap();
            let query = crate::storage::sql::Statement {
                sql: private.to_owned(),
                params: Vec::new(),
            };
            let refused = context.watch_rows(&query, &mut |_| std::ops::ControlFlow::Break(()));
            assert!(refused.is_err());
        }
        let Outcome::Reset {
            watch,
            mut version,
            items: first,
            ..
        } = execute_data(&mut link, peer, watch(allowed)).unwrap()
        else {
            panic!("expected Reset")
        };
        assert_eq!(
            js::cells(&first.into_iter().map(|item| item.row).collect::<Vec<_>>()),
            number(0)
        );
        let mut refreshed = |link: &mut data::DataLink, count: u8| {
            let next = Operation::Next {
                watch,
                after: Some(version),
            };
            // The SQLite plan sends the whole result again.
            let outcome = execute_data(link, peer, next).unwrap();
            let Outcome::Reset {
                version: to, items, ..
            } = outcome
            else {
                panic!("expected Reset for {count}: {outcome:?}")
            };
            version = to;
            let rows = items.into_iter().map(|item| item.row);
            assert_eq!(js::cells(&rows.collect::<Vec<_>>()), number(count));
        };

        // The watch is open, so these writes run with capture.
        let first = insert("example", 1);
        for statements in [[private, first.as_str()], [first.as_str(), private]] {
            assert_eq!(
                execute_data(&mut link, peer, batch(&statements)).unwrap_err(),
                data::Failure::Refused
            );
            assert_eq!(rows(&mut link, items), number(0));
        }
        let other = insert("other", 1);
        let Outcome::Batch { results } =
            execute_data(&mut link, peer, batch(&[&first, &other, allowed])).unwrap()
        else {
            panic!("expected a batch")
        };
        assert_eq!(js::cells(&results.last().unwrap().rows), number(1));
        refreshed(&mut link, 1);
        for sql in private_writes {
            assert_eq!(
                execute_data(&mut link, peer, one(sql)).unwrap_err(),
                data::Failure::Refused
            );
            assert_eq!(rows(&mut link, items), number(1));
        }
        for sql in allowed_writes {
            execute_data(&mut link, peer, one(sql)).unwrap();
        }
        assert_eq!(rows(&mut link, items), number(2));
        assert_eq!(
            rows(
                &mut link,
                r#"SELECT count(*) FROM "example.item" WHERE id LIKE '%3'"#
            ),
            number(1)
        );

        let key = seq(20);
        let in_tx = |link: &mut data::DataLink, sql: &str| {
            let op = data::TxOp::Execute {
                actor: service.clone(),
                command: crate::storage::worker::data::Command::Statement(statement(sql)),
            };
            execute_tx(link, key, op, data::Dispatch::Live)
        };
        let control =
            |link: &mut data::DataLink, op| execute_tx(link, key, op, data::Dispatch::Live);
        let fourth = insert("example", 4);
        for sql in [private].into_iter().chain(private_writes) {
            control(&mut link, data::TxOp::Begin { read_only: false }).unwrap();
            in_tx(&mut link, &fourth).unwrap();
            assert_eq!(in_tx(&mut link, sql).unwrap_err(), data::Failure::Refused);
            assert_eq!(
                control(&mut link, data::TxOp::Commit).unwrap_err(),
                data::Failure::Refused
            );
            assert_eq!(rows(&mut link, items), number(2));
        }
        control(&mut link, data::TxOp::Begin { read_only: false }).unwrap();
        in_tx(&mut link, &insert("other", 3)).unwrap();
        for sql in allowed_writes {
            let sql = sql.replace("000000000002", "000000000005");
            let sql = sql.replace(
                "= 'item_00000000000000000003'",
                "= 'item_00000000000000000006'",
            );
            in_tx(&mut link, &sql).unwrap();
        }
        let data::TxResult::Executed {
            outcome: Outcome::Executed { result },
        } = in_tx(&mut link, allowed).unwrap()
        else {
            panic!("expected rows")
        };
        assert_eq!(js::cells(&result.rows), number(2));
        in_tx(&mut link, &insert("other", 5)).unwrap();
        control(&mut link, data::TxOp::Commit).unwrap();
        assert_eq!(rows(&mut link, items), number(3));
        refreshed(&mut link, 2);
    }
}
