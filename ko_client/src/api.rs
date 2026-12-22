use crate::endpoint::Resolved;
use crate::wire::stream::Stream;
use std::fmt;
use std::io;
use std::os::fd::BorrowedFd;
use std::path::Path;
use std::time::{Duration, Instant};

use ko_sys::event::{Events, Interest, Mode, Poll, Wake};
use ko_wire::api::Route;
use ko_wire::http::Response;
use ko_wire::local::{self, Dir};
use ko_wire::protocol::{
    self, ErrorKind, ExecClient, ExecServer, Snapshot, Text, Version,
    binary::{self, Kind},
};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::connect;
use crate::edit::Edit;
use crate::layout::{self, Document, Edited};
use crate::wire::{self, Caller, Link, Next};

#[derive(Debug)]
pub enum ReplyError {
    Server(Failure),
    Refused(protocol::Error),
}

pub fn describe(dir: &Path, failure: ReplyError) -> String {
    match failure {
        ReplyError::Refused(error) => error.message,
        ReplyError::Server(Failure::NoServer) => format!("no server at {}", dir.display()),
        ReplyError::Server(Failure::Failed(message)) => message,
    }
}

pub fn put_runtime(
    dir: &Path,
    caller: Option<Caller>,
    name: ko_config::values::RuntimeName,
    runtime: &ko_config::runtime::Runtime,
) -> Result<ko_wire::protocol::RuntimeInfo, ReplyError> {
    call(
        dir,
        &Route::PutRuntime { name },
        caller,
        Some(runtime),
        wire::READ_TIMEOUT,
    )
}

pub(crate) fn call<T: Serialize + DeserializeOwned>(
    dir: &Path,
    route: &Route,
    caller: Option<Caller>,
    body: Option<&impl Serialize>,
    within: Duration,
) -> Result<T, ReplyError> {
    let (method, path) = route.to_request();
    let body = body.map(|body| protocol::json(body)).unwrap_or_default();
    let response = exchange(dir, caller, (method, &path), body.as_bytes(), within)
        .map_err(ReplyError::Server)?;
    if response.status / 100 != 2 {
        return Err(response_error(&response));
    }
    protocol::decode(&response.body)
        .map_err(|error| ReplyError::Server(Failure::Failed(error.to_string())))
}

pub fn response_error(response: &Response) -> ReplyError {
    match protocol::decode::<protocol::Error>(&response.body) {
        Ok(error) => ReplyError::Refused(error),
        Err(_) => ReplyError::Server(Failure::Failed(
            String::from_utf8_lossy(&response.body).into_owned(),
        )),
    }
}

pub fn version(
    socket: &Resolved,
    within: Duration,
    cancel: Option<&Wake>,
) -> io::Result<(Option<ErrorKind>, Version)> {
    let (method, target) = Route::Version {}.to_request();
    let response = wire::exchange(
        socket,
        (None, None),
        (method, &target),
        &[],
        b"",
        (wire::Limit::Idle(within), cancel),
        ko_wire::http::MAX_BODY,
    )?;
    version_response(&response)
}

pub(crate) fn version_response(response: &Response) -> io::Result<(Option<ErrorKind>, Version)> {
    if response.status == 502 {
        return Err(io::ErrorKind::ConnectionRefused.into());
    }
    if response.status != 200 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "GET /version answered {} {}",
                response.status, response.reason
            ),
        ));
    }
    let server = protocol::decode::<Version>(&response.body)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let mismatch = protocol::check_version(Some(&server.protocol), Some(&server.vt))
        .err()
        .map(|error| error.kind);
    Ok((mismatch, server))
}

#[derive(Debug)]
pub enum Failure {
    NoServer,
    Failed(String),
}

#[derive(Debug)]
pub enum Error {
    Websocket,
    NotWebsocket,
    Server(Failure),
}

fn socket(dir: &Path, caller: Option<&Caller>) -> Result<Resolved, Failure> {
    if let Err(error) = dir.symlink_metadata()
        && connect::absent(&error)
    {
        return Err(Failure::NoServer);
    }
    let mode = if caller.is_some() {
        Dir::Own
    } else {
        Dir::Existing
    };
    local::socket(mode, dir)
        .map(Resolved::Unix)
        .map_err(Failure::Failed)
}

pub(crate) fn exchange(
    dir: &Path,
    caller: Option<Caller>,
    (method, path): (&str, &ko_wire::protocol::RequestTarget),
    body: &[u8],
    within: Duration,
) -> Result<Response, Failure> {
    wire::exchange(
        &socket(dir, caller.as_ref())?,
        (None, caller),
        (method, path),
        &[],
        body,
        (wire::Limit::Idle(within), None),
        wire::MAX_REPLY,
    )
    .map_err(failure)
}

fn failure(error: std::io::Error) -> Failure {
    if connect::absent(&error) {
        Failure::NoServer
    } else {
        Failure::Failed(error.to_string())
    }
}

pub fn request(
    dir: &Path,
    caller: Option<Caller>,
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<Response, Error> {
    request_within(dir, caller, method, path, body, wire::READ_TIMEOUT)
}

pub fn request_within(
    dir: &Path,
    caller: Option<Caller>,
    method: &str,
    path: &str,
    body: &[u8],
    within: Duration,
) -> Result<Response, Error> {
    let route = Route::of_request(method, path).ok();
    if route.is_some_and(|route| route.websocket()) {
        return Err(Error::Websocket);
    }
    let path = ko_wire::protocol::RequestTarget::try_from(path.to_owned())
        .map_err(|message| Error::Server(Failure::Failed(message.into())))?;
    exchange(dir, caller, (method, &path), body, within).map_err(Error::Server)
}

pub fn probe<T: Serialize + DeserializeOwned>(
    dir: &Path,
    caller: Option<Caller>,
    route: &Route,
    deadline: Instant,
) -> Option<T> {
    let socket = socket(dir, caller.as_ref()).ok()?;
    let (method, path) = route.to_request();
    let response = wire::exchange(
        &socket,
        (None, caller),
        (method, &path),
        &[],
        b"",
        (wire::Limit::Deadline(deadline), None),
        ko_wire::http::MAX_BODY,
    )
    .ok()?;
    (response.status == 200)
        .then(|| protocol::decode(&response.body).ok())
        .flatten()
}

pub fn stream(
    dir: &Path,
    caller: Option<Caller>,
    route: &Route,
) -> Result<Result<Link, Response>, Error> {
    let limit = route.upgrade().ok_or(Error::NotWebsocket)?;
    let stream = socket(dir, caller.as_ref())
        .and_then(|endpoint| {
            Stream::open(&endpoint, wire::Limit::Idle(wire::READ_TIMEOUT), None).map_err(failure)
        })
        .map_err(Error::Server)?;
    Link::handshake(
        stream,
        (None, caller),
        route,
        None,
        wire::READ_TIMEOUT,
        limit,
    )
    .map_err(|error| Error::Server(failure(error)))
}

pub(crate) fn open(dir: &Path, caller: Option<Caller>, route: &Route) -> Result<Link, ReplyError> {
    match stream(dir, caller, route) {
        Ok(Ok(link)) => Ok(link),
        Ok(Err(response)) => Err(response_error(&response)),
        Err(Error::Server(failure)) => Err(ReplyError::Server(failure)),
        Err(Error::Websocket | Error::NotWebsocket) => Err(ReplyError::Server(Failure::Failed(
            "not a WebSocket route".to_owned(),
        ))),
    }
}

pub fn patch_pane(
    socket: &Resolved,
    caller: Caller,
    body: &protocol::PanePatch,
) -> Result<(), Failure> {
    let route = Route::PatchPane { id: caller.pane };
    wire::request_within(
        socket,
        (None, Some(caller)),
        &route,
        protocol::json(body).as_bytes(),
        (None, Duration::from_secs(1)),
    )
    .map(drop)
    .map_err(|error| Failure::Failed(error.to_string()))
}

pub fn get(dir: &Path, caller: Option<Caller>, route: &Route) -> Result<Response, Failure> {
    let (method, path) = route.to_request();
    exchange(dir, caller, (method, &path), b"", wire::READ_TIMEOUT)
}

pub fn replace_layout(
    dir: &Path,
    caller: Option<Caller>,
    document: &Document,
) -> Result<Snapshot, Failure> {
    layout::replace(
        &socket(dir, caller.as_ref())?,
        (None, caller),
        document,
        None,
    )
    .map_err(Failure::Failed)
}

pub fn edit_layout(dir: &Path, caller: Option<Caller>, edit: &Edit) -> Result<Edited, Failure> {
    layout::edit(&socket(dir, caller.as_ref())?, (None, caller), edit)
        .map_err(|error| Failure::Failed(error.to_string()))
}

const LINE_MAX: usize = 1 << 20;

#[derive(Debug)]
pub enum StreamError {
    Io(io::Error),
    Binary,
    LineTooLong,
}

impl fmt::Display for StreamError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StreamError::Io(error) => error.fmt(out),
            StreamError::Binary => out.write_str("binary message"),
            StreamError::LineTooLong => out.write_str("a line of standard input is too long"),
        }
    }
}

impl From<io::Error> for StreamError {
    fn from(error: io::Error) -> StreamError {
        StreamError::Io(error)
    }
}

fn send_lines(
    link: &mut Link,
    route: &Route,
    pending: &mut Vec<u8>,
    end: bool,
) -> Result<(), StreamError> {
    loop {
        let (len, drain) = match pending.iter().position(|byte| *byte == b'\n') {
            Some(at) => (at, at.saturating_add(1)),
            None if end && !pending.is_empty() => (pending.len(), pending.len()),
            None if pending.len() > LINE_MAX => return Err(StreamError::LineTooLong),
            None => return Ok(()),
        };
        if len > LINE_MAX {
            return Err(StreamError::LineTooLong);
        }
        let line: Vec<u8> = pending.drain(..drain).take(len).collect();
        if line.is_empty() {
            continue;
        }
        if matches!(route, Route::Exec { .. }) {
            match protocol::decode::<ExecClient>(&line).map_err(io::Error::other)? {
                ExecClient::Stdin { data: Text(bytes) } => {
                    let message = Kind::Stdin
                        .encode(&bytes)
                        .map_err(|error| io::Error::other(error.to_string()))?;
                    link.message(tungstenite::Message::Binary(message.into()))?;
                }
                ExecClient::Control(control) => link.send(protocol::json(&control))?,
            }
        } else {
            link.send(String::from_utf8_lossy(&line).into_owned())?;
        }
    }
}

pub fn forward(
    mut link: Link,
    route: &Route,
    stdin: BorrowedFd<'_>,
    mut print: impl FnMut(&str) -> io::Result<()>,
) -> Result<Option<(u16, String)>, StreamError> {
    let mut poll = Poll::new();
    link.watch(&mut poll)?;
    let mut input = Some(poll.watch(stdin, Interest::Read));
    let watchdog = poll.timer();
    let (mut events, mut pending, mut chunk) = (Events::default(), Vec::new(), vec![0u8; 1 << 16]);
    loop {
        link.begin_turn();
        loop {
            match link.next(&mut poll, Instant::now())? {
                Next::Text(text) => print(text.as_str())?,
                Next::Shutdown | Next::Closed | Next::Gone => {
                    return Ok(link
                        .close_frame()
                        .cloned()
                        .map(|(code, reason)| (code.into(), reason)));
                }
                Next::Binary(bytes) if matches!(route, Route::Exec { .. }) => {
                    let message = match binary::decode(&bytes) {
                        Ok((Kind::Stdout, bytes)) => ExecServer::Stdout {
                            data: Text(bytes.to_vec()),
                        },
                        Ok((Kind::Stderr, bytes)) => ExecServer::Stderr {
                            data: Text(bytes.to_vec()),
                        },
                        _ => return Err(StreamError::Binary),
                    };
                    print(&protocol::json(&message))?;
                }
                Next::Binary(_) => return Err(StreamError::Binary),
                Next::Wait => break,
            }
        }
        link.settle(&mut poll)?;
        let now = Instant::now();
        if wire::silent(link.received(), now, wire::WATCHDOG) {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "the server went silent").into());
        }
        if !poll.is_active(watchdog) {
            poll.start(
                watchdog,
                wire::WATCHDOG.saturating_sub(now.saturating_duration_since(link.received())),
                None,
            )?;
        }
        poll.turn(Mode::Wait, &mut events)?;
        if !events
            .ready()
            .iter()
            .any(|ready| Some(ready.token) == input && ready.read)
        {
            continue;
        }
        match ko_sys::fd::read(stdin, &mut chunk) {
            Ok(0) => {
                if let Some(token) = input.take() {
                    poll.unwatch(token);
                }
                send_lines(&mut link, route, &mut pending, true)?;
            }
            Ok(count) => {
                let bytes = chunk.get(..count).ok_or(StreamError::LineTooLong)?;
                if !crate::bounded::append(&mut pending, bytes, LINE_MAX + chunk.len()) {
                    return Err(StreamError::LineTooLong);
                }
                send_lines(&mut link, route, &mut pending, false)?;
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(error.into()),
        }
    }
}
