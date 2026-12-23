use std::collections::VecDeque;
use std::fmt;
use std::fs::Permissions;
use std::io::{self, BufRead, BufReader, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_json::value::RawValue;

use ko_sys::event::{self, Events, Interest, Poll, Token};
use ko_sys::fd::{self, Queue};
use ko_sys::signal::{Signal, Signals};
use ko_wire::api::Route;
use ko_wire::ids::{ClientId, PaneId};
use ko_wire::protocol::binary::{self, Kind};
use ko_wire::protocol::page_view::{
    InspectClose, InspectEvent, InspectReady, MAX_INSPECT_MESSAGE, PageViewListing, SessionKind,
};
use ko_wire::protocol::{self, CloseCode, CloseReason, EXEC_CHUNK, ErrorKind};

use crate::api::{self, ReplyError};
use crate::bounded;
use crate::wire::{self, Caller, Link, Next};
use wip::{Message, Wip};

mod wip;

pub use wip::Call;

const MAX_ASK: usize = 4 << 20;
const MAX_UNREAD: usize = 1000;
const MAX_UNREAD_BYTES: usize = 4 << 20;
const STALL: Duration = Duration::from_secs(5);
const GRACE: Duration = Duration::from_secs(30);

/// One command to a session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ask {
    pub seconds: u32,
    pub command: Command,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Command {
    Send {
        #[serde(default)]
        call: Option<Call>,
        #[serde(default)]
        until: Option<String>,
    },
    Console,
    Eval {
        body: String,
    },
}

impl Ask {
    fn within(&self) -> Duration {
        Duration::from_secs(self.seconds.into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Failure {
    Fault { method: String, message: String },
    Thrown { text: String },
    Moved,
    NoReply { seconds: u32, paused: bool },
    NoEvent { method: String, seconds: u32 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Answer {
    View {
        view: PageViewListing,
        ready: InspectReady,
    },
    Line {
        text: String,
    },
    Dropped {
        events: u64,
    },
    Skipped {
        reason: String,
    },
    Done,
    Failed {
        failure: Failure,
    },
}

impl Answer {
    fn ends(&self) -> bool {
        match self {
            Answer::Done | Answer::Failed { .. } => true,
            Answer::View { .. }
            | Answer::Line { .. }
            | Answer::Dropped { .. }
            | Answer::Skipped { .. } => false,
        }
    }
}

/// Gives a command to the holder behind `stream`. The last answer is Done or Failed.
pub fn ask(
    stream: &UnixStream,
    ask: &Ask,
    say: &mut dyn FnMut(Answer) -> io::Result<()>,
) -> io::Result<()> {
    stream.set_read_timeout(ask.within().checked_add(GRACE))?;
    stream.set_write_timeout(Some(GRACE))?;
    let mut writer = stream;
    writeln!(writer, "{}", protocol::json(ask))?;
    for line in BufReader::new(stream).lines() {
        let answer: Answer = protocol::decode(line?.as_bytes()).map_err(io::Error::other)?;
        let ends = answer.ends();
        say(answer)?;
        if ends {
            return Ok(());
        }
    }
    Err(io::Error::other("the debug session ended"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum End {
    Done,
    Idle,
    Signal,
    Closed(Option<InspectClose>),
}

#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Failed(String),
    Inspected(String),
    Closed(Option<InspectClose>),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Error {
        Error::Io(error)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Failed(message) | Error::Inspected(message) => out.write_str(message),
            Error::Io(error) => error.fmt(out),
            Error::Closed(_) => out.write_str("the session closed"),
        }
    }
}

#[derive(Debug)]
pub struct Session {
    link: Link,
    pieces: Vec<u8>,
    pub view: PageViewListing,
    pub ready: InspectReady,
}

fn closed(link: &Link) -> Option<InspectClose> {
    link.close_frame()
        .and_then(|(code, reason)| InspectClose::from_frame(*code, reason))
}

impl Session {
    pub fn open(
        dir: &Path,
        caller: Option<Caller>,
        pane: PaneId,
        client: Option<ClientId>,
        session: SessionKind,
    ) -> Result<Session, Error> {
        let route = Route::InspectPage {
            pane,
            client,
            session: Some(session),
            ask: None,
        };
        let mut link = api::open(dir, caller, &route).map_err(|error| match error {
            ReplyError::Refused(error) if error.kind == ErrorKind::Inspected => {
                Error::Inspected(error.message)
            }
            error => Error::Failed(api::describe(dir, error)),
        })?;
        let mut event = || match link.receive()? {
            Next::Text(text) => protocol::decode::<InspectEvent>(text.as_bytes())
                .map_err(|error| Error::Failed(error.to_string())),
            Next::Closed | Next::Gone | Next::Shutdown => Err(Error::Closed(closed(&link))),
            Next::Binary(_) | Next::Wait => {
                Err(Error::Failed("the session did not start".to_owned()))
            }
        };
        let (InspectEvent::View(view), InspectEvent::Ready(ready)) = (event()?, event()?) else {
            return Err(Error::Failed("the session started out of order".to_owned()));
        };
        Ok(Session {
            link,
            pieces: Vec::new(),
            view,
            ready,
        })
    }

    fn send(&mut self, text: &str) -> io::Result<()> {
        let mut rest = text.as_bytes();
        loop {
            let (piece, after) = rest.split_at(rest.len().min(EXEC_CHUNK));
            rest = after;
            let more = !rest.is_empty();
            let bytes = Kind::Inspect { more }
                .encode(piece)
                .map_err(|error| io::Error::other(error.to_string()))?;
            self.link
                .message(tungstenite::Message::Binary(bytes.into()))?;
            if !more {
                return Ok(());
            }
        }
    }

    fn take(&mut self, piece: &[u8]) -> Result<Option<Vec<u8>>, Error> {
        let Ok((Kind::Inspect { more }, data)) = binary::decode(piece) else {
            return Err(Error::Failed("a piece does not decode".to_owned()));
        };
        if !bounded::append(&mut self.pieces, data, MAX_INSPECT_MESSAGE) {
            let (code, reason) = InspectClose::TooLarge.frame();
            let _ = self.link.close(
                code,
                CloseReason::try_from(reason.to_owned()).unwrap_or(CloseReason::EMPTY),
            );
            let _ = self.link.flush_blocking();
            return Err(Error::Closed(Some(InspectClose::TooLarge)));
        }
        Ok((!more).then(|| std::mem::take(&mut self.pieces)))
    }
}

#[derive(Debug)]
enum Step {
    Evaluate,
    EvaluateInPause,
    Await,
    Value,
}

#[derive(Debug)]
enum Work {
    /// Ends when it waits for nothing.
    Send {
        reply: Option<(i32, String)>,
        until: Option<String>,
    },
    Console {
        disable: i32,
        enable: i32,
        restore: bool,
        replays: bool,
    },
    Eval {
        id: i32,
        step: Step,
    },
}

impl Work {
    fn awaits(&self, id: i32) -> bool {
        match self {
            Work::Send { reply, .. } => reply.as_ref().is_some_and(|(own, _)| *own == id),
            Work::Console {
                disable, enable, ..
            } => *disable == id || *enable == id,
            Work::Eval { id: own, .. } => *own == id,
        }
    }
}

#[derive(Debug)]
enum Stage {
    Reading(Vec<u8>),
    New(Ask),
    Working {
        work: Work,
        seconds: u32,
        deadline: Instant,
    },
    Answered,
}

#[derive(Debug)]
struct Peer {
    stream: UnixStream,
    token: Token,
    out: Queue,
    /// The accept of a peer that still sends its command, then the last move of waiting output.
    since: Option<Instant>,
    stage: Stage,
}

impl Peer {
    /// False when the peer has its answer or takes no output.
    fn flush(&mut self, now: Instant) -> bool {
        let before = self.out.written();
        if self.out.flush(self.stream.as_fd()).is_err() {
            return false;
        }
        if !matches!(self.stage, Stage::Reading(_)) {
            if self.out.is_empty() {
                self.since = None;
                return !matches!(self.stage, Stage::Answered);
            }
            if self.since.is_none() || self.out.written() != before {
                self.since = Some(now);
            }
        }
        self.stalls().is_none_or(|due| due > now)
    }

    fn stalls(&self) -> Option<Instant> {
        self.since?.checked_add(STALL)
    }

    /// False when the peer is gone.
    fn listen(&mut self) -> bool {
        let mut bytes = vec![0; 1 << 16];
        loop {
            let count = match fd::read(self.stream.as_fd(), &mut bytes) {
                Ok(0) => return false,
                Ok(count) => count,
                Err(error) => return error.kind() == io::ErrorKind::WouldBlock,
            };
            let Stage::Reading(input) = &mut self.stage else {
                return false;
            };
            if !bounded::append(input, bytes.get(..count).unwrap_or_default(), MAX_ASK) {
                return false;
            }
            if let Some(text) = input.strip_suffix(b"\n") {
                let Ok(ask) = protocol::decode(text) else {
                    return false;
                };
                self.stage = Stage::New(ask);
                self.since = None;
            }
        }
    }
}

#[derive(Debug)]
struct Event {
    method: String,
    text: String,
}

#[derive(Debug, Default)]
struct Unread {
    events: VecDeque<Event>,
    bytes: usize,
    dropped: u64,
}

impl Unread {
    fn push(&mut self, event: Event) {
        self.bytes = self.bytes.saturating_add(event.text.len());
        self.events.push_back(event);
        while self.events.len() > MAX_UNREAD || self.bytes > MAX_UNREAD_BYTES {
            let Some(old) = self.events.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(old.text.len());
            self.dropped = self.dropped.saturating_add(1);
        }
    }

    fn has(&self, method: &str) -> bool {
        self.events.iter().any(|event| event.method == method)
    }

    fn drain(&mut self) -> Vec<Answer> {
        let Unread {
            events, dropped, ..
        } = std::mem::take(self);
        (dropped > 0)
            .then_some(Answer::Dropped { events: dropped })
            .into_iter()
            .chain(
                events
                    .into_iter()
                    .map(|event| Answer::Line { text: event.text }),
            )
            .collect()
    }
}

#[derive(Debug, Deserialize)]
struct Logged<'a> {
    #[serde(borrow)]
    message: &'a RawValue,
}

#[derive(Debug, Deserialize)]
struct Added<'a> {
    #[serde(borrow)]
    params: Logged<'a>,
}

#[derive(Debug, Deserialize)]
struct Fault {
    message: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Remote<'a> {
    #[serde(borrow)]
    value: Option<&'a RawValue>,
    object_id: Option<String>,
    class_name: Option<String>,
    #[serde(borrow)]
    description: Option<&'a RawValue>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Evaluated<'a> {
    #[serde(borrow)]
    result: Remote<'a>,
    #[serde(default)]
    was_thrown: bool,
}

/// What an evaluation's reply asks for next.
#[derive(Debug)]
enum Then {
    Call(Step, Call),
    End(Vec<Answer>),
}

fn failed(failure: Failure) -> Vec<Answer> {
    vec![Answer::Failed { failure }]
}

fn fault(method: &str, error: &str) -> Answer {
    Answer::Failed {
        failure: Failure::Fault {
            method: method.to_owned(),
            message: serde_json::from_str(error)
                .map_or_else(|_| error.to_owned(), |fault: Fault| fault.message),
        },
    }
}

fn evaluated(step: &Step, result: &str) -> Then {
    let Evaluated { result, was_thrown } = match serde_json::from_str(result) {
        Ok(evaluated) => evaluated,
        Err(error) => {
            return Then::End(vec![fault("Runtime.evaluate", &error.to_string())]);
        }
    };
    if was_thrown {
        return Then::End(failed(Failure::Thrown {
            text: result.description.or(result.value).map_or_else(
                || "undefined".to_owned(),
                |raw| serde_json::from_str(raw.get()).unwrap_or_else(|_| raw.get().to_owned()),
            ),
        }));
    }
    let promise = matches!(step, Step::Evaluate) || result.class_name.as_deref() == Some("Promise");
    match (step, result.object_id) {
        (Step::Evaluate | Step::EvaluateInPause, Some(id)) if promise => Then::Call(
            Step::Await,
            Call::new(
                "Runtime.awaitPromise",
                Some(json!({"promiseObjectId": id, "returnByValue": true})),
            ),
        ),
        (Step::EvaluateInPause, Some(id)) => Then::Call(
            Step::Value,
            Call::new(
                "Runtime.callFunctionOn",
                Some(
                    json!({"objectId": id, "functionDeclaration": "function () { return this; }", "returnByValue": true}),
                ),
            ),
        ),
        _ => Then::End(vec![
            Answer::Line {
                text: result.value.map_or("null", RawValue::get).to_owned(),
            },
            Answer::Done,
        ]),
    }
}

/// The socket of a holder. Its file goes with it.
#[derive(Debug)]
pub struct Listener {
    path: PathBuf,
    socket: UnixListener,
}

impl Listener {
    pub fn bind(path: PathBuf) -> io::Result<Listener> {
        // A connect between bind and listen is refused, and the socket then looks stale.
        let new = path.with_extension("new");
        let _ = std::fs::remove_file(&new);
        let socket = UnixListener::bind(&new)?;
        std::fs::set_permissions(&new, Permissions::from_mode(0o600))?;
        std::fs::rename(&new, &path)?;
        Ok(Listener { path, socket })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Serves commands on `listener` until the session or the idle limit ends.
#[derive(Debug)]
pub struct Holder<'a> {
    pub listener: Listener,
    pub signals: &'a Signals,
    pub idle: Duration,
}

#[derive(Debug)]
pub enum Task<'a> {
    Once(Ask),
    Hold(Holder<'a>),
}

#[derive(Debug)]
enum Mode {
    Once(Stage),
    Hold { unread: Unread, peers: Vec<Peer> },
}

impl Mode {
    fn stages(&mut self) -> impl Iterator<Item = &mut Stage> {
        let (once, peers) = match self {
            Mode::Once(stage) => (Some(stage), &mut [][..]),
            Mode::Hold { peers, .. } => (None, &mut peers[..]),
        };
        once.into_iter()
            .chain(peers.iter_mut().map(|peer| &mut peer.stage))
    }

    fn working(&mut self, mut matching: impl FnMut(&Work) -> bool) -> Option<usize> {
        self.stages()
            .position(|stage| matches!(stage, Stage::Working { work, .. } if matching(work)))
    }

    fn take_new(&mut self) -> Option<(usize, Ask)> {
        let (at, stage) = self
            .stages()
            .enumerate()
            .find(|(_, stage)| matches!(stage, Stage::New(_)))?;
        match std::mem::replace(stage, Stage::Answered) {
            Stage::New(ask) => Some((at, ask)),
            Stage::Reading(_) | Stage::Working { .. } | Stage::Answered => None,
        }
    }

    fn drain(&mut self) -> Vec<Answer> {
        match self {
            Mode::Once(_) => Vec::new(),
            Mode::Hold { unread, .. } => unread.drain(),
        }
    }
}

struct Engine<'a> {
    session: Session,
    wip: Wip,
    mode: Mode,
    say: &'a mut dyn FnMut(Answer) -> io::Result<()>,
}

impl Engine<'_> {
    fn tell(&mut self, at: usize, answers: Vec<Answer>) -> io::Result<()> {
        for answer in answers {
            let ends = answer.ends();
            match &mut self.mode {
                Mode::Once(_) => (self.say)(answer)?,
                Mode::Hold { peers, .. } => {
                    if let Some(peer) = peers.get_mut(at) {
                        peer.out.extend(protocol::json(&answer).as_bytes());
                        peer.out.extend(b"\n");
                    }
                }
            }
            if ends && let Some(stage) = self.mode.stages().nth(at) {
                *stage = Stage::Answered;
            }
        }
        Ok(())
    }

    fn request(&mut self, call: Call) -> io::Result<i32> {
        let (id, text) = self
            .wip
            .call(call)
            .ok_or_else(|| io::Error::other("the page has no inspector target"))?;
        self.session.send(&text)?;
        Ok(id)
    }

    fn start(&mut self, at: usize, ask: Ask, now: Instant) -> io::Result<()> {
        let deadline = now.checked_add(ask.within()).unwrap_or(now);
        let work = match ask.command {
            Command::Send { call, until } => {
                let reply = match call {
                    Some(call) => {
                        let method = call.method().to_owned();
                        Some((self.request(call)?, method))
                    }
                    None => None,
                };
                let until = until.filter(|method| match &self.mode {
                    Mode::Once(_) => true,
                    Mode::Hold { unread, .. } => !unread.has(method),
                });
                Work::Send { reply, until }
            }
            Command::Console => Work::Console {
                restore: self.wip.console(),
                disable: self.request(Call::new("Console.disable", None))?,
                enable: self.request(Call::new("Console.enable", None))?,
                replays: false,
            },
            Command::Eval { body } => {
                // A promise that rejects before awaitPromise attaches to it is an error in the page's
                // console, unless it has a handler.
                let (step, expression) = if self.wip.paused() {
                    (
                        Step::EvaluateInPause,
                        format!("(function () {{\n{body}\n}})()"),
                    )
                } else {
                    (
                        Step::Evaluate,
                        format!(
                            "((p) => (p.catch(() => {{}}), p))((async function () {{\n{body}\n}})())"
                        ),
                    )
                };
                Work::Eval {
                    id: self.request(Call::new(
                        "Runtime.evaluate",
                        Some(json!({ "expression": expression })),
                    ))?,
                    step,
                }
            }
        };
        if let Some(stage) = self.mode.stages().nth(at) {
            *stage = Stage::Working {
                work,
                seconds: ask.seconds,
                deadline,
            };
        }
        self.finish_sends()
    }

    fn finish_sends(&mut self) -> io::Result<()> {
        while let Some(at) = self.mode.working(|work| {
            matches!(
                work,
                Work::Send {
                    reply: None,
                    until: None
                }
            )
        }) {
            let mut answers = self.mode.drain();
            answers.push(Answer::Done);
            self.tell(at, answers)?;
        }
        Ok(())
    }

    fn event(&mut self, method: String, text: String) -> io::Result<()> {
        if method == "Console.messageAdded"
            && let Some(at) = self
                .mode
                .working(|work| matches!(work, Work::Console { replays: true, .. }))
        {
            return match serde_json::from_str::<Added>(&text) {
                Ok(added) => self.tell(
                    at,
                    vec![Answer::Line {
                        text: added.params.message.get().to_owned(),
                    }],
                ),
                Err(error) => (self.say)(Answer::Skipped {
                    reason: error.to_string(),
                }),
            };
        }
        if matches!(self.mode, Mode::Once(_)) {
            return Ok(());
        }
        (self.say)(Answer::Line { text: text.clone() })?;
        for stage in self.mode.stages() {
            if let Stage::Working {
                work: Work::Send { until, .. },
                ..
            } = stage
                && until.as_ref() == Some(&method)
            {
                *until = None;
            }
        }
        if let Mode::Hold { unread, .. } = &mut self.mode {
            unread.push(Event { method, text });
        }
        self.finish_sends()
    }

    fn reply(&mut self, id: i32, result: Result<String, String>) -> io::Result<()> {
        let Some(at) = self.mode.working(|work| work.awaits(id)) else {
            return Ok(());
        };
        let Some(Stage::Working { work, .. }) = self.mode.stages().nth(at) else {
            return Ok(());
        };
        match work {
            Work::Send { reply, .. } => {
                let method = reply.take().map(|(_, method)| method).unwrap_or_default();
                let mut answers = self.mode.drain();
                match result {
                    Ok(result) => answers.push(Answer::Line {
                        text: format!("{{\"result\":{result}}}"),
                    }),
                    Err(error) => answers.extend([
                        Answer::Line {
                            text: format!("{{\"error\":{error}}}"),
                        },
                        fault(&method, &error),
                    ]),
                }
                self.tell(at, answers)?;
                self.finish_sends()
            }
            Work::Console {
                disable,
                restore,
                replays,
                ..
            } => match result {
                Err(error) => self.tell(at, vec![fault("Console.enable", &error)]),
                Ok(_) if *disable == id => {
                    *replays = true;
                    Ok(())
                }
                Ok(_) => {
                    if !*restore {
                        self.request(Call::new("Console.disable", None))?;
                    }
                    self.tell(at, vec![Answer::Done])
                }
            },
            Work::Eval { step, .. } => match result.map(|result| evaluated(step, &result)) {
                Err(error) => self.tell(at, vec![fault("Runtime.evaluate", &error)]),
                Ok(Then::End(answers)) => self.tell(at, answers),
                Ok(Then::Call(step, call)) => {
                    let id = self.request(call)?;
                    if let Some(Stage::Working { work, .. }) = self.mode.stages().nth(at) {
                        *work = Work::Eval { id, step };
                    }
                    Ok(())
                }
            },
        }
    }

    fn moved(&mut self) -> io::Result<()> {
        while let Some(at) = self.mode.working(|work| match work {
            Work::Send { reply, .. } => reply.is_some(),
            Work::Console { .. } | Work::Eval { .. } => true,
        }) {
            self.tell(at, failed(Failure::Moved))?;
        }
        Ok(())
    }

    fn expire(&mut self, now: Instant) -> io::Result<()> {
        loop {
            let Some((at, failure, drains)) =
                self.mode
                    .stages()
                    .enumerate()
                    .find_map(|(at, stage)| match stage {
                        Stage::Working {
                            work,
                            seconds,
                            deadline,
                        } if *deadline <= now => {
                            let seconds = *seconds;
                            let silent = Failure::NoReply {
                                seconds,
                                paused: self.wip.paused(),
                            };
                            Some(match work {
                                Work::Send {
                                    reply: None,
                                    until: Some(method),
                                } => (
                                    at,
                                    Failure::NoEvent {
                                        method: method.clone(),
                                        seconds,
                                    },
                                    true,
                                ),
                                Work::Send { .. } => (at, silent, true),
                                Work::Console { .. } | Work::Eval { .. } => (at, silent, false),
                            })
                        }
                        _ => None,
                    })
            else {
                return Ok(());
            };
            let mut answers = if drains {
                self.mode.drain()
            } else {
                Vec::new()
            };
            answers.push(Answer::Failed { failure });
            self.tell(at, answers)?;
        }
    }

    fn receive(&mut self, poll: &mut Poll, now: Instant) -> Result<Option<End>, Error> {
        self.session.link.begin_turn();
        loop {
            match self.session.link.next(poll, now)? {
                Next::Wait => return Ok(None),
                Next::Text(_) => {
                    return Err(Error::Failed("a text after ready".to_owned()));
                }
                Next::Binary(piece) => {
                    let Some(text) = self.session.take(&piece)? else {
                        continue;
                    };
                    match self.wip.receive(&text) {
                        Ok(None) => {}
                        Ok(Some(Message::Moved)) => self.moved()?,
                        Ok(Some(Message::Event { method, text })) => self.event(method, text)?,
                        Ok(Some(Message::Reply { id, result })) => self.reply(id, result)?,
                        Err(error) => (self.say)(Answer::Skipped {
                            reason: error.to_string(),
                        })?,
                    }
                }
                Next::Closed | Next::Gone | Next::Shutdown => {
                    return Ok(Some(End::Closed(closed(&self.session.link))));
                }
            }
        }
    }

    fn accept(&mut self, listener: &UnixListener, poll: &mut Poll, now: Instant) -> io::Result<()> {
        let Mode::Hold { peers, .. } = &mut self.mode else {
            return Ok(());
        };
        loop {
            let stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            };
            stream.set_nonblocking(true)?;
            let view = protocol::json(&Answer::View {
                view: self.session.view.clone(),
                ready: self.session.ready.clone(),
            });
            peers.push(Peer {
                token: poll.watch(stream.as_fd(), Interest::Read),
                stream,
                out: Queue::new(format!("{view}\n").into_bytes()),
                since: Some(now),
                stage: Stage::Reading(Vec::new()),
            });
        }
    }

    fn keep_peers(&mut self, poll: &mut Poll, mut keeps: impl FnMut(&mut Peer, &mut Poll) -> bool) {
        if let Mode::Hold { peers, .. } = &mut self.mode {
            peers.retain_mut(|peer| {
                let kept = keeps(peer, poll);
                if !kept {
                    poll.unwatch(peer.token);
                }
                kept
            });
        }
    }
}

pub fn run(
    session: Session,
    task: Task<'_>,
    say: &mut dyn FnMut(Answer) -> io::Result<()>,
) -> Result<End, Error> {
    let mut poll = Poll::new();
    let (mode, holder) = match task {
        Task::Once(ask) => (Mode::Once(Stage::New(ask)), None),
        Task::Hold(holder) => {
            holder.listener.socket.set_nonblocking(true)?;
            let listens = poll.watch(holder.listener.socket.as_fd(), Interest::Read);
            let signalled = poll.watch(holder.signals.fd(), Interest::Read);
            (
                Mode::Hold {
                    unread: Unread::default(),
                    peers: Vec::new(),
                },
                Some((holder, listens, signalled)),
            )
        }
    };
    let mut engine = Engine {
        session,
        wip: Wip::new(),
        mode,
        say,
    };
    engine.session.link.watch(&mut poll)?;
    let end = turns(&mut engine, &mut poll, holder);
    if !matches!(end, Ok(End::Closed(_)) | Err(_)) {
        let _ = engine
            .session
            .link
            .close(CloseCode::NORMAL, CloseReason::EMPTY);
        let _ = engine.session.link.flush_blocking();
    }
    end
}

fn turns(
    engine: &mut Engine<'_>,
    poll: &mut Poll,
    holder: Option<(Holder<'_>, Token, Token)>,
) -> Result<End, Error> {
    let timer = poll.timer();
    let mut events = Events::default();
    let mut signals = Vec::new();
    let mut used = Instant::now();
    let mut detached = Some(used);
    loop {
        let now = Instant::now();
        if let Some(end) = engine.receive(poll, now)? {
            return Ok(end);
        }
        while engine.wip.attached() {
            let Some((at, ask)) = engine.mode.take_new() else {
                break;
            };
            engine.start(at, ask, now)?;
        }
        engine.expire(now)?;
        detached = (!engine.wip.attached()).then(|| detached.unwrap_or(now));
        let attach = detached.and_then(|since| since.checked_add(wire::READ_TIMEOUT));
        if attach.is_some_and(|due| due <= now) {
            return Err(Error::Failed("the page has no inspector target".to_owned()));
        }
        engine.keep_peers(poll, |peer, poll| {
            let kept = peer.flush(now);
            if kept {
                poll.interest(peer.token, Interest::of(true, !peer.out.is_empty()));
            }
            kept
        });
        engine.session.link.settle(poll)?;
        if wire::silent(engine.session.link.received(), now, wire::WATCHDOG) {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "the server went silent").into());
        }
        let mut due = vec![
            engine.session.link.received().checked_add(wire::WATCHDOG),
            attach,
        ];
        due.extend(engine.mode.stages().map(|stage| match stage {
            Stage::Working { deadline, .. } => Some(*deadline),
            Stage::Reading(_) | Stage::New(_) | Stage::Answered => None,
        }));
        match (&engine.mode, &holder) {
            (Mode::Once(Stage::Answered), _) => return Ok(End::Done),
            (Mode::Hold { peers, .. }, Some((holder, ..))) => {
                if !peers.is_empty() {
                    used = now;
                }
                let idle = used.checked_add(holder.idle);
                if idle.is_some_and(|idle| idle <= now) {
                    return Ok(End::Idle);
                }
                due.push(idle);
                due.extend(peers.iter().map(Peer::stalls));
            }
            (Mode::Once(_) | Mode::Hold { .. }, _) => {}
        }
        match due.into_iter().flatten().min() {
            Some(due) => poll.start(timer, due.saturating_duration_since(now), None)?,
            None => poll.stop(timer),
        }
        poll.turn(event::Mode::Wait, &mut events)?;
        if let Some((holder, listens, signalled)) = &holder {
            if events.ready().iter().any(|ready| ready.token == *signalled) {
                holder.signals.take(&mut signals)?;
                if signals
                    .iter()
                    .any(|signal| matches!(signal, Signal::Term | Signal::Int | Signal::Hup))
                {
                    return Ok(End::Signal);
                }
            }
            if events.ready().iter().any(|ready| ready.token == *listens) {
                engine.accept(&holder.listener.socket, poll, Instant::now())?;
            }
        }
        engine.keep_peers(poll, |peer, _| {
            let readable = events
                .ready()
                .iter()
                .any(|ready| ready.token == peer.token && ready.read);
            !readable || peer.listen()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unread_events_are_bounded_and_the_oldest_go_first() {
        let event = |number: usize, size: usize| Event {
            method: format!("E.{number}"),
            text: "x".repeat(size),
        };
        let mut unread = Unread::default();
        for number in 0..MAX_UNREAD + 2 {
            unread.push(event(number, 1));
        }
        assert!(!unread.has("E.1"));
        assert!(unread.has("E.2"));
        let answers = unread.drain();
        assert_eq!(answers.first(), Some(&Answer::Dropped { events: 2 }));
        assert_eq!(answers.len(), MAX_UNREAD + 1);
        assert_eq!(unread.drain(), []);
        for number in 0..5 {
            unread.push(event(number, 1 << 20));
        }
        assert_eq!(unread.drain().first(), Some(&Answer::Dropped { events: 1 }));
    }

    #[test]
    fn a_peer_that_takes_no_output_is_dropped_and_one_that_reads_is_not() {
        let working = Stage::Working {
            work: Work::Send {
                reply: None,
                until: None,
            },
            seconds: 1,
            deadline: Instant::now(),
        };
        for stage in [working, Stage::Answered] {
            let (stream, mut other) = UnixStream::pair().unwrap();
            stream.set_nonblocking(true).unwrap();
            other.set_nonblocking(true).unwrap();
            let mut poll = Poll::new();
            let mut peer = Peer {
                token: poll.watch(stream.as_fd(), Interest::Read),
                stream,
                out: Queue::new(vec![b'x'; 8 << 20]),
                since: None,
                stage,
            };
            let now = Instant::now();
            let later = |seconds| now + Duration::from_secs(seconds);
            assert!(peer.flush(now));
            assert!(peer.flush(later(4)));
            // Linux frees send space only when a whole socket buffer is read.
            let drained = io::Read::read_to_end(&mut other, &mut Vec::new());
            assert_eq!(drained.unwrap_err().kind(), io::ErrorKind::WouldBlock);
            assert!(peer.flush(later(6)), "it took output");
            assert!(peer.flush(later(10)));
            assert!(!peer.flush(later(11)));
        }
    }

    #[test]
    fn a_peer_has_a_limit_from_its_accept_to_the_end_of_its_command() {
        let (stream, mut other) = UnixStream::pair().unwrap();
        stream.set_nonblocking(true).unwrap();
        let mut poll = Poll::new();
        let now = Instant::now();
        let later = |seconds| now + Duration::from_secs(seconds);
        let mut peer = Peer {
            token: poll.watch(stream.as_fd(), Interest::Read),
            stream,
            out: Queue::new(b"view".to_vec()),
            since: Some(now),
            stage: Stage::Reading(Vec::new()),
        };
        other.write_all(b"{\"seconds\":9,").unwrap();
        assert!(peer.listen());
        assert!(peer.flush(later(4)));
        assert_eq!(peer.stalls(), Some(later(5)));
        assert!(!peer.flush(later(5)));
        other
            .write_all(b"\"command\":{\"type\":\"console\"}}\n")
            .unwrap();
        assert!(peer.listen());
        assert!(peer.flush(later(6)));
        assert_eq!(peer.stalls(), None);
    }

    #[test]
    fn a_value_keeps_the_text_of_the_page() {
        let value = |result: &str| match evaluated(&Step::Await, result) {
            Then::End(answers) => answers,
            Then::Call(..) => panic!("the evaluation goes on"),
        };
        for raw in [r#""cut \ud83d""#, "1e2", r#"{"b": 1, "a": 2}"#] {
            assert_eq!(
                value(&format!(r#"{{"result":{{"type":"x","value":{raw}}}}}"#)),
                [
                    Answer::Line {
                        text: raw.to_owned()
                    },
                    Answer::Done
                ]
            );
        }
        assert_eq!(
            value(r#"{"result":{"description":"Error: boom"},"wasThrown":true}"#),
            failed(Failure::Thrown {
                text: "Error: boom".to_owned()
            })
        );
    }
}
