#![deny(unsafe_code)]

use std::fmt;
use std::fs::OpenOptions;
use std::io::{self, PipeWriter, Write};
use std::net::Shutdown;
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use ko_sys::event::{Events, Interest, Poll, Timer, Token};
use ko_sys::fd::{self, Queue};
use ko_sys::pid::Program;
use ko_sys::sock::SUN_PATH_MAX;
use ko_sys::spawn::{self, Env};
use ko_wire::ids::{Instance, SessionId};
use ko_wire::protocol::{
    self,
    tools::{DatabaseId, HostGrant},
};
use serde::{Deserialize, Serialize};

use crate::admission::{Grant, Target};
use crate::ipc::{RECORD_LIMIT, append_record};

#[derive(Debug)]
pub struct Launch<'a> {
    pub node: &'a Path,
    pub host: &'a Path,
    pub socket: &'a Path,
    pub state_home: &'a Path,
    pub database: &'a DatabaseId,
    pub host_grant: &'a HostGrant,
}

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
enum Request<'a> {
    Init {
        project: Project<'a>,
        binding: Binding<'a>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Binding<'a> {
    socket: &'a Path,
    state_home: &'a Path,
    instance: &'a Instance,
    session: SessionId,
    database: &'a DatabaseId,
    grant: &'a HostGrant,
}

/// A control or format character (Cc or Cf), as `dashboard-host.ts` tests it.
fn unprintable(c: char) -> bool {
    c.is_control()
        || matches!(u32::from(c),
            0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 | 0x180e |
            0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 | 0x2066..=0x206f |
            0xfeff | 0xfff9..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f |
            0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a | 0xe0001 | 0xe0020..=0xe007f)
}

/// One line of text from service code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Line(String);

impl TryFrom<String> for Line {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        if text.is_empty() || text.len() > 1024 || text.chars().any(unprintable) {
            return Err("invalid line");
        }
        Ok(Self(text))
    }
}

impl From<Line> for String {
    fn from(line: Line) -> Self {
        line.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Stack(String);

impl TryFrom<String> for Stack {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        if text.is_empty()
            || text.len() > 4096
            || text.split('\n').count() > 20
            || text.chars().any(|c| c != '\n' && unprintable(c))
        {
            return Err("invalid stack");
        }
        Ok(Self(text))
    }
}

impl From<Stack> for String {
    fn from(stack: Stack) -> Self {
        stack.0
    }
}

/// A row of the Services view which is not a connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Notice {
    Failed {
        path: String,
        error: Line,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stack: Option<Stack>,
    },
    Starting {
        path: String,
        step: Line,
    },
}

impl Notice {
    pub(crate) fn host(error: &'static str) -> Self {
        Self::Failed {
            path: ".koapp/services".into(),
            error: Line(error.into()),
            stack: None,
        }
    }

    fn valid(&self) -> bool {
        let (Self::Failed { path, .. } | Self::Starting { path, .. }) = self;
        let directory = ".koapp/services";
        if path == directory {
            return true;
        }
        let Some(name) = path.strip_prefix(".koapp/services/") else {
            return false;
        };
        !matches!(name, "" | "." | "..")
            && name.encode_utf16().count() <= 512
            && !name.contains('/')
            && !name
                .split(|c: char| !c.is_ascii_hexdigit())
                .any(|run| run.len() >= 32)
            && !name.chars().any(unprintable)
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Reply {
    Started {},
    Report {
        failures: Vec<Notice>,
    },
    /// An uncaught error: the host ends after it.
    Fatal {
        failure: Notice,
    },
    Alive {},
}

impl Request<'_> {
    fn encode(&self) -> io::Result<Queue> {
        let mut bytes = protocol::json(self).into_bytes();
        if bytes.is_empty() || bytes.len() >= RECORD_LIMIT {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        bytes.push(b'\n');
        Ok(Queue::new(bytes))
    }
}

enum Phase {
    Starting { output: Queue, deadline: Instant },
    Active { deadline: Instant },
}

impl fmt::Debug for Phase {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Starting { .. } => "Starting",
            Self::Active { .. } => "Active",
        })
    }
}

struct Link {
    stream: UnixStream,
    watch: Option<(Token, Timer, Instant)>,
    phase: Phase,
    partial: Vec<u8>,
    partial_deadline: Option<Instant>,
    failures: Vec<Notice>,
    /// Stays when the link is detached.
    fatal: Option<Box<Notice>>,
    startup: Duration,
    heartbeat: Duration,
}

impl fmt::Debug for Link {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("Link").finish_non_exhaustive()
    }
}

fn after(now: Instant, timeout: Duration) -> io::Result<Instant> {
    now.checked_add(timeout)
        .ok_or_else(|| io::ErrorKind::InvalidInput.into())
}

impl Link {
    fn new(
        poll: &mut Poll,
        stream: UnixStream,
        output: Queue,
        startup: Duration,
        heartbeat: Duration,
    ) -> io::Result<Self> {
        stream.set_nonblocking(true)?;
        let now = Instant::now();
        let deadline = after(now, startup)?;
        after(now, heartbeat)?;
        let timer = poll.timer();
        if let Err(error) = poll.start(timer, startup, None) {
            poll.free(timer);
            return Err(error);
        }
        let token = poll.watch(stream.as_fd(), Interest::of(true, !output.is_empty()));
        Ok(Self {
            stream,
            watch: Some((token, timer, deadline)),
            phase: Phase::Starting { output, deadline },
            partial: Vec::new(),
            partial_deadline: None,
            failures: Vec::new(),
            fatal: None,
            startup,
            heartbeat,
        })
    }

    fn deadline(&self) -> Instant {
        let deadline = match self.phase {
            Phase::Starting { deadline, .. } | Phase::Active { deadline } => deadline,
        };
        self.partial_deadline
            .map_or(deadline, |partial| deadline.min(partial))
    }

    fn check(&self, now: Instant) -> io::Result<()> {
        if now >= self.deadline() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(())
    }

    fn receive(&mut self, input: &[u8]) -> io::Result<()> {
        for piece in input.split_inclusive(|byte| *byte == b'\n') {
            let now = Instant::now();
            self.check(now)?;
            let Some(line) = append_record(&mut self.partial, piece)? else {
                if self.partial_deadline.is_none() {
                    self.partial_deadline = Some(after(now, self.startup)?);
                }
                continue;
            };
            let reply = protocol::decode(line).map_err(|_| io::ErrorKind::InvalidData)?;
            self.partial.clear();
            self.partial_deadline = None;
            match (&mut self.phase, reply) {
                (Phase::Starting { output, .. }, Reply::Started {}) if output.is_empty() => {
                    self.phase = Phase::Active {
                        deadline: after(now, self.heartbeat)?,
                    };
                }
                (Phase::Active { deadline }, Reply::Alive {}) => {
                    *deadline = after(now, self.heartbeat)?
                }
                (Phase::Active { .. }, Reply::Report { failures })
                    if failures.len() <= 2048 && failures.iter().all(Notice::valid) =>
                {
                    self.failures = failures;
                }
                (Phase::Active { .. }, Reply::Fatal { failure })
                    if matches!(failure, Notice::Failed { .. }) && failure.valid() =>
                {
                    self.fatal = Some(Box::new(failure));
                }
                _ => return Err(io::ErrorKind::InvalidData.into()),
            }
        }
        Ok(())
    }

    fn turn(&mut self, poll: &mut Poll, events: &Events, current: bool) -> io::Result<()> {
        let (token, timer, armed) = self.watch.ok_or(io::ErrorKind::BrokenPipe)?;
        self.check(Instant::now())?;
        if events
            .ready()
            .iter()
            .any(|ready| ready.token == token && ready.read)
        {
            let mut buffer = [0; 8192];
            for _ in 0..4 {
                match fd::read(self.stream.as_fd(), &mut buffer) {
                    Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                    Ok(count) => {
                        self.receive(buffer.get(..count).ok_or(io::ErrorKind::InvalidData)?)?
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) => return Err(error),
                }
            }
        }
        if current
            && (!poll.interest_of(token).writes()
                || events
                    .ready()
                    .iter()
                    .any(|ready| ready.token == token && ready.write))
            && let Phase::Starting { output, .. } = &mut self.phase
        {
            let mut writer = Some(&self.stream);
            output.flush_with(|bytes| {
                let mut stream = writer
                    .take()
                    .ok_or_else(|| io::Error::from(io::ErrorKind::WouldBlock))?;
                match stream.write(bytes) {
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                        Err(io::ErrorKind::WouldBlock.into())
                    }
                    result => result,
                }
            })?;
        }
        let now = Instant::now();
        self.check(now)?;
        let deadline = self.deadline();
        if deadline != armed || !poll.is_active(timer) {
            poll.start(timer, deadline.saturating_duration_since(now), None)?;
            self.watch = Some((token, timer, deadline));
        }
        let writing =
            current && matches!(&self.phase, Phase::Starting { output, .. } if !output.is_empty());
        poll.interest(token, Interest::of(true, writing));
        Ok(())
    }

    /// Reads what an ended host left in the socket.
    fn drain(&mut self) {
        let mut buffer = [0; 8192];
        for _ in 0..32 {
            let Ok(count @ 1..) = fd::read(self.stream.as_fd(), &mut buffer) else {
                break;
            };
            if buffer
                .get(..count)
                .is_none_or(|input| self.receive(input).is_err())
            {
                break;
            }
        }
    }

    fn detach(&mut self, poll: &mut Poll) {
        if let Some((token, timer, _)) = self.watch.take() {
            poll.unwatch(token);
            poll.free(timer);
        }
        if let Phase::Starting { output, .. } = &mut self.phase {
            *output = Queue::default();
        }
        self.partial.clear();
        self.partial_deadline = None;
        self.failures.clear();
    }

    fn close(mut self, poll: &mut Poll) -> UnixStream {
        self.detach(poll);
        let _ = self.stream.shutdown(Shutdown::Write);
        self.stream
    }
}

#[derive(Debug)]
#[must_use = "stop the service host and reap its program"]
pub struct Services {
    child: Program,
    link: Link,
    life: PipeWriter,
}

/// Keep both until the program is reaped. The read side takes a late report, and the end of
/// `life` tells the host that the broker is dead.
#[derive(Debug)]
pub struct Held {
    pub stream: UnixStream,
    pub life: PipeWriter,
}

impl Services {
    pub fn start(
        grant: &mut Grant,
        launch: Launch<'_>,
        startup: Duration,
        heartbeat: Duration,
    ) -> io::Result<Option<Self>> {
        let invalid = io::ErrorKind::InvalidInput;
        if !launch.node.is_absolute()
            || !launch.host.is_absolute()
            || !launch.socket.is_absolute()
            || !launch.state_home.is_absolute()
            || launch.socket.as_os_str().len() > SUN_PATH_MAX
            || [launch.socket, launch.state_home]
                .iter()
                .any(|path| path.as_os_str().as_encoded_bytes().contains(&0))
        {
            return Err(invalid.into());
        }
        let node = launch.node.canonicalize()?;
        let host = launch.host.canonicalize()?;
        let script = host
            .parent()
            .ok_or(invalid)?
            .join("dashboard-services/process.ts");
        let script = script.to_str().ok_or(invalid)?;
        grant.verify()?;
        let Some(lease) = grant.refresh()? else {
            return Ok(None);
        };
        let instance = lease.instance().clone();
        let session = lease.session();
        let output = Request::Init {
            project: Project::Approved {
                target: grant.project(),
                external: grant.external(),
            },
            binding: Binding {
                socket: launch.socket,
                state_home: launch.state_home,
                instance: &instance,
                session,
                database: launch.database,
                grant: launch.host_grant,
            },
        }
        .encode()?;
        let (stream, private) = UnixStream::pair()?;
        // Every spawn closes all descriptors but its targets, so no other child holds `life`.
        let (lifeline, life) = io::pipe()?;
        let null = OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/null")?;
        let cwd = grant.project().root.clone();
        let mut link = Link::new(grant.poll(), stream, output, startup, heartbeat)?;
        let child = match spawn::grouped(
            &node,
            &[script],
            &[
                (null.as_fd(), 0),
                (null.as_fd(), 1),
                (null.as_fd(), 2),
                (private.as_fd(), 3),
                (lifeline.as_fd(), 4),
            ],
            Env::Only(&[]),
            Some(&cwd),
        ) {
            Ok(child) => child,
            Err(error) => {
                link.detach(grant.poll());
                return Err(error);
            }
        };
        Ok(Some(Self { child, link, life }))
    }

    pub fn turn(&mut self, poll: &mut Poll, events: &Events, current: bool) -> io::Result<()> {
        let result = self.child.peek_exit().and_then(|exit| {
            if exit.is_some() {
                self.link.drain();
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            self.link.turn(poll, events, current)
        });
        if result.is_err() {
            self.link.detach(poll);
        }
        result
    }

    pub(crate) fn bootstrapping(&self) -> bool {
        matches!(&self.link.phase, Phase::Starting { output, .. } if !output.is_empty())
    }

    pub(crate) fn exited(&self) -> io::Result<bool> {
        self.child.peek_exit().map(|exit| exit.is_some())
    }

    pub fn failures(&self) -> &[Notice] {
        &self.link.failures
    }

    pub(crate) fn started(&self) -> bool {
        matches!(self.link.phase, Phase::Active { .. })
    }

    pub(crate) fn fatal(&mut self) -> Option<Notice> {
        self.link.fatal.take().map(|fatal| *fatal)
    }

    pub fn stop(self, poll: &mut Poll) -> (Program, Held) {
        let Self { child, link, life } = self;
        let stream = link.close(poll);
        (child, Held { stream, life })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Read;

    use crate::admission::tests::{SIGNAL_TEST, grant_fixture};
    use ko_sys::event::Mode;
    use ko_sys::pid::{Exit, Waited};
    use ko_sys::signal::{Signal, Signals};

    const LIMIT: Duration = Duration::from_secs(5);
    const HEARTBEAT: Duration = Duration::from_secs(10);
    const STARTED: &[u8] = b"{\"type\":\"started\"}\n";
    const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn database() -> DatabaseId {
        DatabaseId::try_from("12345678-1234-4234-8234-123456789abc".to_owned()).unwrap()
    }

    #[test]
    fn init_shape_and_redaction() {
        let target = Target {
            root: "/project".into(),
            device: "29".into(),
            inode: "18446744073709551615".into(),
        };
        let external = Target {
            root: "/external".into(),
            device: "30".into(),
            inode: "1".into(),
        };
        let database = database();
        let grant = HostGrant::try_from(SECRET.to_owned()).unwrap();
        let instance = Instance::mint().unwrap();
        let session = protocol::decode(b"\"session_1\"").unwrap();
        let mut poll = Poll::new();
        for external in [None, Some(&external)] {
            let request = Request::Init {
                project: Project::Approved {
                    target: &target,
                    external,
                },
                binding: Binding {
                    socket: Path::new("/tmp/tools.sock"),
                    state_home: Path::new("/state"),
                    instance: &instance,
                    session,
                    database: &database,
                    grant: &grant,
                },
            };
            let output = request.encode().unwrap();
            let extra = if external.is_some() {
                r#","external":{"root":"/external","device":"30","inode":"1"}"#
            } else {
                ""
            };
            assert_eq!(
                String::from_utf8_lossy(&output.bytes),
                format!(
                    concat!(
                        r#"{{"type":"init","project":{{"type":"approved","root":"/project","device":"29","inode":"18446744073709551615"{}}},"#,
                        r#""binding":{{"socket":"/tmp/tools.sock","stateHome":"/state","instance":"{}","session":"session_1","database":"12345678-1234-4234-8234-123456789abc","grant":"{}"}}}}"#,
                        "\n"
                    ),
                    extra, instance, SECRET
                )
            );
            assert!(!format!("{request:?}").contains(SECRET));
            let (stream, _peer) = UnixStream::pair().unwrap();
            let link = Link::new(&mut poll, stream, output, LIMIT, HEARTBEAT).unwrap();
            assert!(!format!("{link:?}").contains(SECRET));
            link.close(&mut poll);
        }
    }

    fn link_fixture(poll: &mut Poll) -> (Link, UnixStream) {
        let (stream, peer) = UnixStream::pair().unwrap();
        let link = Link::new(poll, stream, Queue::default(), LIMIT, HEARTBEAT).unwrap();
        (link, peer)
    }

    fn wait_for(poll: &mut Poll, events: &mut Events, ready: impl Fn(&Events) -> bool) {
        let bound = poll.timer();
        poll.start(bound, LIMIT, None).unwrap();
        loop {
            poll.turn(Mode::Wait, events).unwrap();
            assert!(!events.due().iter().any(|due| due.timer == bound));
            if ready(events) {
                break;
            }
        }
        poll.free(bound);
    }

    fn step(link: &mut Link, poll: &mut Poll, events: &mut Events) -> io::Result<()> {
        let (token, timer, _) = link.watch.unwrap();
        wait_for(poll, events, |events| {
            events.ready().iter().any(|ready| ready.token == token)
                || events.due().iter().any(|due| due.timer == timer)
        });
        link.turn(poll, events, true)
    }

    fn line(text: &str) -> Line {
        Line::try_from(text.to_owned()).unwrap()
    }

    #[test]
    fn shared_cases_of_the_report_text() {
        #[derive(Serialize, Deserialize)]
        struct Cases {
            accept: Vec<String>,
            reject: Vec<String>,
        }
        let cases: Cases = protocol::decode(include_bytes!(
            "../../webview/app/dashboard-services/report-cases.json"
        ))
        .unwrap();
        for text in cases.accept {
            assert!(Line::try_from(text.clone()).is_ok(), "{text:?}");
            assert!(Stack::try_from(text.clone()).is_ok(), "{text:?}");
        }
        for text in cases.reject {
            assert!(Line::try_from(text.clone()).is_err(), "{text:?}");
            assert!(Stack::try_from(text.clone()).is_err(), "{text:?}");
        }
        let long = "x".repeat(1025);
        assert!(Line::try_from(long).is_err());
        assert!(Line::try_from(String::new()).is_err());
        assert!(Stack::try_from("x".repeat(4096)).is_ok());
        assert!(Stack::try_from("x".repeat(4097)).is_err());
        assert!(Stack::try_from(["x"; 20].join("\n")).is_ok());
        assert!(Stack::try_from(["x"; 21].join("\n")).is_err());
    }

    #[test]
    fn a_fatal_failure_stays_after_the_link_ends() {
        let mut poll = Poll::new();
        let (mut link, mut peer) = link_fixture(&mut poll);
        link.receive(STARTED).unwrap();
        peer.write_all(concat!(
            r#"{"type":"fatal","failure":{"kind":"failed","path":".koapp/services/a.ts","error":"boom","stack":"a\nb"}}"#,
            "\n"
        ).as_bytes()).unwrap();
        drop(peer);
        link.drain();
        link.detach(&mut poll);
        assert_eq!(
            link.fatal.as_deref(),
            Some(&Notice::Failed {
                path: ".koapp/services/a.ts".into(),
                error: line("boom"),
                stack: Some(Stack::try_from("a\nb".to_owned()).unwrap()),
            })
        );
    }

    #[test]
    fn split_coalesced_replies_replace_and_clear_failures() {
        let mut poll = Poll::new();
        let mut events = Events::default();
        let (mut link, mut peer) = link_fixture(&mut poll);
        peer.write_all(b"{\"type\":\"start").unwrap();
        step(&mut link, &mut poll, &mut events).unwrap();
        assert_eq!(link.partial, b"{\"type\":\"start");
        peer.write_all(concat!(
            "ed\"}\n{\"type\":\"alive\"}\n",
            "{\"type\":\"report\",\"failures\":[{\"kind\":\"failed\",\"path\":\".koapp/services/old.ts\",\"error\":\"Service build failed.\"}]}\n",
            "{\"type\":\"report\",\"failures\":[{\"kind\":\"failed\",\"path\":\".koapp/services/new.ts\",\"error\":\"Service could not start or stop.\"}]}\n"
        ).as_bytes()).unwrap();
        step(&mut link, &mut poll, &mut events).unwrap();
        assert_eq!(
            link.failures,
            [Notice::Failed {
                path: ".koapp/services/new.ts".into(),
                error: line("Service could not start or stop."),
                stack: None,
            }]
        );
        peer.write_all(b"{\"type\":\"report\",\"failures\":[]}\n")
            .unwrap();
        step(&mut link, &mut poll, &mut events).unwrap();
        assert_eq!(link.failures, []);
        peer.shutdown(Shutdown::Write).unwrap();
        assert_eq!(
            step(&mut link, &mut poll, &mut events).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
        link.close(&mut poll);
    }

    #[test]
    fn rejects_invalid_and_oversize_service_records() {
        let mut poll = Poll::new();
        for input in [
            b"[]\n".as_slice(), b"{\"type\":\"started\",\"secret\":\"redact\"}\n",
            b"{\"type\":\"alive\"}\n", b"{\"type\":\"report\",\"failures\":[]}\n",
            b"{\"type\":\"started\"}\n{\"type\":\"started\"}\n",
            b"{\"type\":\"started\"}\n{\"type\":\"report\",\"failures\":[{\"kind\":\"live\",\"path\":\"x\",\"error\":\"y\"}]}\n",
            b"{\"type\":\"started\"}\n{\"type\":\"report\",\"failures\":[{\"kind\":\"failed\",\"path\":\"x\",\"error\":\"y\",\"extra\":true}]}\n",
            b"{\"type\":\"started\"}\n{\"type\":\"report\",\"failures\":[{\"kind\":\"failed\",\"path\":\".koapp/services/tasks.ts\",\"error\":\"a\\ud800\"}]}\n",
            b"{\"type\":\"started\"}\n{\"type\":\"fatal\",\"failure\":{\"kind\":\"starting\",\"path\":\".koapp/services\",\"step\":\"Connect\"}}\n",
            b"{\"type\":\"started\"}\n{\"type\":\"report\",\"failures\":[{\"kind\":\"failed\",\"path\":\".koapp/services/a\\u200b.ts\",\"error\":\"Service build failed.\"}]}\n",
            b"{\"type\":\"started\"}\n{\"type\":\"report\",\"failures\":[{\"kind\":\"failed\",\"path\":\".koapp/services/0123456789abcdef0123456789abcdef.ts\",\"error\":\"Service build failed.\"}]}\n",
        ] {
            let (mut link, mut peer) = link_fixture(&mut poll);
            peer.write_all(input).unwrap();
            let error = step(&mut link, &mut poll, &mut Events::default()).unwrap_err();
            assert_eq!(error.to_string(), io::Error::from(io::ErrorKind::InvalidData).to_string());
            link.close(&mut poll);
        }
        let (mut link, _peer) = link_fixture(&mut poll);
        link.receive(STARTED).unwrap();
        let prefix = b"{\"type\":\"report\",\"failures\":[]}".as_slice();
        let suffix = b"\n";
        link.receive(prefix).unwrap();
        link.receive(&vec![b' '; RECORD_LIMIT - prefix.len() - suffix.len()])
            .unwrap();
        link.receive(suffix).unwrap();
        link.receive(prefix).unwrap();
        assert_eq!(
            link.receive(&vec![b' '; RECORD_LIMIT - prefix.len()])
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        link.close(&mut poll);
    }

    #[test]
    fn watchdog_expires_startup_partial_and_heartbeat_without_a_report() {
        let mut poll = Poll::new();
        let mut events = Events::default();
        let short = Duration::from_millis(100);
        for (case, input, startup, heartbeat) in [
            ("startup", b"".as_slice(), short, LIMIT),
            ("partial", b"{\"type\":\"started\"}\n{", short, LIMIT),
            ("heartbeat without report", STARTED, LIMIT, short),
        ] {
            let (stream, _peer) = UnixStream::pair().unwrap();
            let mut link =
                Link::new(&mut poll, stream, Queue::default(), startup, heartbeat).unwrap();
            link.receive(input).unwrap();
            if let Some(deadline) = link.partial_deadline {
                link.receive(b"\"type\"").unwrap();
                assert_eq!(link.partial_deadline, Some(deadline));
            }
            link.turn(&mut poll, &events, true).unwrap();
            assert_eq!(
                step(&mut link, &mut poll, &mut events).unwrap_err().kind(),
                io::ErrorKind::TimedOut,
                "{case}"
            );
            link.close(&mut poll);
        }
    }

    #[test]
    fn stop_releases_watch_and_timer_and_sends_only_eof() {
        let mut poll = Poll::new();
        let mut events = Events::default();
        for started in [false, true] {
            let (mut link, mut peer) = link_fixture(&mut poll);
            if started {
                link.receive(STARTED).unwrap();
            } else {
                let deadline = link.deadline();
                link.phase = Phase::Starting {
                    output: Queue::new(b"pending".to_vec()),
                    deadline,
                };
                link.turn(&mut poll, &events, false).unwrap();
            }
            let (token, timer, _) = link.watch.unwrap();
            let peer_token = poll.watch(peer.as_fd(), Interest::Read);
            let _retained = link.close(&mut poll);
            wait_for(&mut poll, &mut events, |events| {
                events
                    .ready()
                    .iter()
                    .any(|ready| ready.token == peer_token && ready.read)
            });
            assert_eq!(poll.interest_of(token), Interest::Idle);
            assert!(!poll.is_active(timer));
            assert_eq!(peer.read(&mut [0]).unwrap(), 0);
            poll.unwatch(peer_token);
        }
    }

    #[test]
    fn init_waits_for_current_and_retries_only_on_write_readiness() {
        let mut poll = Poll::new();
        let mut events = Events::default();
        let (stream, mut peer) = UnixStream::pair().unwrap();
        peer.set_nonblocking(true).unwrap();
        let mut link = Link::new(
            &mut poll,
            stream,
            Queue::new(b"init\n".to_vec()),
            LIMIT,
            HEARTBEAT,
        )
        .unwrap();
        let (token, _, _) = link.watch.unwrap();
        assert!(poll.interest_of(token).writes());
        link.turn(&mut poll, &events, false).unwrap();
        assert_eq!(poll.interest_of(token), Interest::Read);
        assert_eq!(
            peer.read(&mut [0]).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        let mut filled = 0;
        let mut full = false;
        for _ in 0..128 {
            match (&link.stream).write(&[0; 8192]) {
                Ok(count) => filled += count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    full = true;
                    break;
                }
                Err(error) => panic!("{error}"),
            }
        }
        assert!(full);
        link.turn(&mut poll, &events, true).unwrap();
        assert!(poll.interest_of(token).writes());
        peer.read_exact(&mut vec![0; filled]).unwrap();
        link.turn(&mut poll, &events, true).unwrap();
        assert_eq!(
            peer.read(&mut [0]).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        wait_for(&mut poll, &mut events, |events| {
            events
                .ready()
                .iter()
                .any(|ready| ready.token == token && ready.write)
        });
        link.turn(&mut poll, &events, true).unwrap();
        let mut received = [0; 5];
        peer.read_exact(&mut received).unwrap();
        assert_eq!(&received, b"init\n");
        assert_eq!(poll.interest_of(token), Interest::Read);
        link.close(&mut poll);
    }

    #[test]
    fn stop_retains_read_half_during_full_size_report() {
        let mut poll = Poll::new();
        let mut events = Events::default();
        let (mut link, mut peer) = link_fixture(&mut poll);
        link.receive(STARTED).unwrap();
        let prefix =
            b"{\"type\":\"report\",\"failures\":[{\"kind\":\"failed\",\"path\":\"x\",\"error\":\"";
        let suffix = b"\"}]}\n";
        let mut report = prefix.to_vec();
        report.resize(RECORD_LIMIT - suffix.len(), b'x');
        report.extend_from_slice(suffix);
        peer.write_all(prefix).unwrap();
        let retained = link.close(&mut poll);
        peer.set_nonblocking(true).unwrap();
        let writer = poll.watch(peer.as_fd(), Interest::Read);
        wait_for(&mut poll, &mut events, |events| {
            events
                .ready()
                .iter()
                .any(|ready| ready.token == writer && ready.read)
        });
        assert_eq!(peer.read(&mut [0]).unwrap(), 0);
        let mut output = Queue::new(report[prefix.len()..].to_vec());
        let reader = poll.watch(retained.as_fd(), Interest::Read);
        poll.interest(writer, Interest::Write);
        let bound = poll.timer();
        poll.start(bound, LIMIT, None).unwrap();
        let mut received = Vec::new();
        while received.len() < report.len() {
            poll.turn(Mode::Wait, &mut events).unwrap();
            assert!(!events.due().iter().any(|due| due.timer == bound));
            if events
                .ready()
                .iter()
                .any(|ready| ready.token == writer && ready.write)
            {
                output.flush_with(|bytes| peer.write(bytes)).unwrap();
                if output.is_empty() {
                    poll.unwatch(writer);
                }
            }
            if events
                .ready()
                .iter()
                .any(|ready| ready.token == reader && ready.read)
            {
                let mut chunk = [0; 8192];
                match fd::read(retained.as_fd(), &mut chunk) {
                    Ok(count) => received.extend_from_slice(&chunk[..count]),
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    Err(error) => panic!("{error}"),
                }
            }
        }
        assert_eq!(received, report);
        poll.unwatch(reader);
        poll.free(bound);
    }

    #[test]
    fn grouped_child_loss_with_inherited_socket_and_graceful_stop() {
        const MARKER: &str = "KO_TEST_SERVICE_ENV_FIXTURE";
        let names = [
            "KO_SOCKET",
            "KO_PANE",
            "KO_PANE_TOKEN",
            "OSC7577_TOKEN",
            "NODE_OPTIONS",
            "NODE_PATH",
            "HOME",
        ];
        let _signals = SIGNAL_TEST.lock().unwrap();
        let Some(root) = std::env::var_os(MARKER).map(std::path::PathBuf::from) else {
            let root = Path::new("/tmp")
                .canonicalize()
                .unwrap()
                .join(Instance::mint().unwrap().to_string());
            fs::create_dir(&root).unwrap();
            let env: Vec<_> = names
                .iter()
                .map(|name| format!("{name}=fixture").into_bytes())
                .chain([format!("{MARKER}={}", root.display()).into_bytes()])
                .collect();
            let signals = Signals::install(&[Signal::Child]).unwrap();
            let pid = spawn::program(
                &std::env::current_exe().unwrap(),
                &[
                    "--exact",
                    "services::tests::grouped_child_loss_with_inherited_socket_and_graceful_stop",
                ],
                &[(io::stdout().as_fd(), 1), (io::stderr().as_fd(), 2)],
                Env::Only(&env),
                None,
            )
            .unwrap();
            let mut pending = Vec::new();
            for killed in [false, true] {
                if killed {
                    pid.signal(Signal::Kill).unwrap();
                }
                let deadline = Instant::now() + LIMIT.saturating_mul(2);
                loop {
                    if let Some(exit) = pid.peek_exit().unwrap() {
                        assert_eq!(pid.try_wait().unwrap(), Waited::Ended(exit));
                        let checked = root.join("checked").is_file();
                        fs::remove_dir_all(&root).unwrap();
                        assert_eq!(exit, Exit::Exited(0));
                        assert!(!killed);
                        assert!(checked, "the named fixture did not run");
                        return;
                    }
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    fd::wait(signals.fd(), fd::Want::Read, None, Some(remaining)).unwrap();
                    signals.take(&mut pending).unwrap();
                    pending.clear();
                }
            }
            panic!("the environment fixture did not exit after kill");
        };
        for name in names {
            assert_eq!(std::env::var(name).as_deref(), Ok("fixture"));
        }
        let unset: String = names
            .into_iter()
            .chain([MARKER])
            .map(|name| format!("${{{name}+x}}"))
            .collect();
        let (mut grant, _keep, _observer) = grant_fixture(&root);
        let host = root.join("dashboard-host.ts");
        fs::write(&host, "").unwrap();
        let dir = root.join("dashboard-services");
        fs::create_dir(&dir).unwrap();
        let database = database();
        let host_grant = HostGrant::try_from(SECRET.to_owned()).unwrap();
        let mut events = Events::default();
        for leader_exits in [false, true] {
            let lifetime = if leader_exits {
                "/usr/bin/perl -e 'pipe(my $read, my $write) or die; alarm 10; sysread($read, my $byte, 1)' &\nexit 0"
            } else {
                "IFS= read -r more <&3 && exit 4\nexit 0"
            };
            fs::write(dir.join("process.ts"), format!(
                "[ \"$#\" -eq 0 ] && [ \"$PWD\" = '{}' ] && [ -z \"{unset}\" ] || exit 2\nIFS= read -r init <&3 || exit 3\ncase \"$init\" in *'\"grant\":\"{}\"'*) ;; *) exit 5;; esac\n{lifetime}\n", root.display(), SECRET
            )).unwrap();
            let socket = root.join("tools.sock");
            let mut services = Services::start(
                &mut grant,
                Launch {
                    node: Path::new("/bin/sh"),
                    host: &host,
                    socket: &socket,
                    state_home: &root,
                    database: &database,
                    host_grant: &host_grant,
                },
                LIMIT,
                HEARTBEAT,
            )
            .unwrap()
            .unwrap();
            let (token, timer, _) = services.link.watch.unwrap();
            let poll = grant.poll();
            wait_for(poll, &mut events, |events| {
                events
                    .ready()
                    .iter()
                    .any(|ready| ready.token == token && ready.write)
            });
            services.turn(poll, &events, true).unwrap();
            let bound = poll.timer();
            poll.start(bound, LIMIT, None).unwrap();
            if leader_exits {
                while services.child.peek_exit().unwrap().is_none() {
                    grant.poll().turn(Mode::Wait, &mut events).unwrap();
                    assert!(!events.due().iter().any(|due| due.timer == bound));
                    if services.child.peek_exit().unwrap().is_none() {
                        grant.signals().take(&mut Vec::new()).unwrap();
                    }
                }
                assert_eq!(
                    services.link.stream.read(&mut [0]).unwrap_err().kind(),
                    io::ErrorKind::WouldBlock
                );
                assert_eq!(
                    services
                        .turn(grant.poll(), &events, true)
                        .unwrap_err()
                        .kind(),
                    io::ErrorKind::BrokenPipe
                );
            }
            let poll = grant.poll();
            let (program, mut held) = services.stop(poll);
            let witness = &mut held.stream;
            let witness_token = poll.watch(witness.as_fd(), Interest::Read);
            let pid = program.pid();
            if leader_exits {
                program.signal(Signal::Kill).unwrap();
            }
            loop {
                grant.poll().turn(Mode::Wait, &mut events).unwrap();
                assert!(!events.due().iter().any(|due| due.timer == bound));
                grant.signals().take(&mut Vec::new()).unwrap();
                if program.peek_exit().unwrap().is_some() && matches!(witness.read(&mut [0]), Ok(0))
                {
                    break;
                }
            }
            assert_eq!(program.reap().unwrap(), Exit::Exited(0));
            assert_eq!(pid.try_wait().unwrap(), Waited::NoChild);
            let poll = grant.poll();
            assert_eq!(poll.interest_of(token), Interest::Idle);
            assert!(!poll.is_active(timer));
            poll.unwatch(witness_token);
            poll.free(bound);
        }
        grant.stop().unwrap();
        fs::write(root.join("checked"), "").unwrap();
    }

    #[test]
    fn only_the_broker_keeps_the_lifeline_open() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let root = Path::new("/tmp")
            .canonicalize()
            .unwrap()
            .join(Instance::mint().unwrap().to_string());
        fs::create_dir(&root).unwrap();
        let (mut grant, _keep, _observer) = grant_fixture(&root);
        fs::create_dir(root.join("dashboard-services")).unwrap();
        fs::write(root.join("dashboard-host.ts"), "").unwrap();
        // It waits for the lifeline and not for the end of descriptor 3.
        fs::write(
            root.join("dashboard-services/process.ts"),
            "IFS= read -r more <&4 && exit 4\nexit 0\n",
        )
        .unwrap();
        // A stand-in for the storage child, or for a proof command, that outlives the broker.
        let sibling = || {
            spawn::grouped(
                Path::new("/usr/bin/perl"),
                &[
                    "-e",
                    "pipe(my $read, my $write) or die; alarm 20; sysread($read, my $byte, 1)",
                ],
                &[],
                Env::Only(&[]),
                None,
            )
            .unwrap()
        };
        let before = sibling();
        let services = Services::start(
            &mut grant,
            Launch {
                node: Path::new("/bin/sh"),
                host: &root.join("dashboard-host.ts"),
                socket: &root.join("tools.sock"),
                state_home: &root,
                database: &database(),
                host_grant: &HostGrant::try_from(SECRET.to_owned()).unwrap(),
            },
            LIMIT,
            HEARTBEAT,
        )
        .unwrap()
        .unwrap();
        let after = sibling();
        let (program, Held { stream, life }) = services.stop(grant.poll());
        let mut pending = Vec::new();
        let mut wait = |limit: Duration| {
            let end = Instant::now() + limit;
            while program.peek_exit().unwrap().is_none() {
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return false;
                }
                fd::wait(grant.signals().fd(), fd::Want::Read, None, Some(left)).unwrap();
                grant.signals().take(&mut pending).unwrap();
                pending.clear();
            }
            true
        };
        let stopped_early = wait(Duration::from_millis(100));
        drop(life);
        let ended = wait(LIMIT);
        let siblings = [&before, &after].map(|child| child.peek_exit().unwrap());
        for child in [&program, &before, &after] {
            child.signal(Signal::Kill).unwrap();
        }
        let exit = program.reap().unwrap();
        before.reap().unwrap();
        after.reap().unwrap();
        drop(stream);
        grant.stop().unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(!stopped_early, "a stop must not end the lifeline");
        assert!(ended, "another process holds the lifeline");
        assert_eq!(exit, Exit::Exited(0));
        assert_eq!(siblings, [None, None]);
    }
}
