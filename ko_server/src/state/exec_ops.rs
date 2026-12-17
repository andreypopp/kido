use std::collections::{BTreeMap, VecDeque};

use ko_sys::pid::Exit;
use ko_sys::signal::Signal;

use super::*;
use crate::conn::{Close, Handling};
use crate::pane_kind::{self, Kind};
use crate::runtime::exec::admission::{Admit, Limiter, Permit, Queue, Refusal};
use crate::runtime::exec::{
    Chunk, Launch, Mode, Purpose, Request, Running, Session, Source, SshHop, Stage, Stream, Target,
    spawn,
};
use crate::runtime::{Ending, RuntimeKey, Wait, Who};
use ko_wire::exec_wire::{Command, Start, ToKo};
use ko_wire::protocol::{
    DROP_IDLE, EXEC_CHUNK, Ended, ExecClient, ExecClientControl, ExecRequest, ExecServerControl,
    LinkState, Text, binary,
};

const TERMINAL_JSON: usize = 1024;
const FRAMING: usize =
    crate::ws::FRAME_HEADER + binary::STDIO_HEADER + crate::ws::FRAME_HEADER + TERMINAL_JSON;
const READS_PER_TURN: usize = 16;
const UPLOAD_REPLY: usize = 16 << 10;
const CHANGED: &str = "the ssh session in this pane changed";
const UPLOAD_CANCELLED: &str = "upload cancelled";
fn drop_hop(pane: &Pane, ssh: Option<u32>) -> Result<Option<SshHop>, protocol::Error> {
    let refused = |message: String| protocol::Error::new(protocol::ErrorKind::Refused, message);
    match (pane_kind::of_pane(pane), ssh) {
        (Kind::Host { .. } | Kind::Runtime { .. }, None) => Ok(None),
        (Kind::Host { .. } | Kind::Runtime { .. }, Some(_)) => Err(refused(CHANGED.to_owned())),
        (Kind::Ssh { destination, .. }, None) => Err(refused(format!(
            "the pane runs ko ssh to {destination}; confirm the target"
        ))),
        (Kind::Ssh { foreground, .. }, Some(pid)) if foreground != pid => {
            Err(refused(CHANGED.to_owned()))
        }
        (
            Kind::Ssh {
                destination,
                foreground,
                ..
            },
            Some(_),
        ) => pane_kind::ssh_args(pane)
            .and_then(|args| {
                args.iter()
                    .map(|arg| arg.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            })
            .map(|args| Some(SshHop { foreground, args }))
            .ok_or_else(|| {
                refused(format!(
                    "ko ssh did not record how it connects to {destination}"
                ))
            }),
    }
}

fn invalid_upload(panes: &Panes, runtime: &Target, purpose: &Purpose) -> bool {
    let Purpose::Drop {
        ssh, pane, visit, ..
    } = purpose
    else {
        return false;
    };
    !panes.find(*pane).is_some_and(|pane| {
        pane.dead().is_none()
            && pane.visit_conn() == *visit
            && &pane
                .runtime()
                .cloned()
                .map_or(Target::Host, Target::Runtime)
                == runtime
            && ssh.as_ref().is_none_or(|hop| {
                pane.telemetry()
                    .foreground
                    .as_ref()
                    .is_some_and(|foreground| foreground.pid == hop.foreground)
                    && pane_kind::ssh_args(pane).is_some_and(|args| {
                        args.iter()
                            .map(serde_json::Value::as_str)
                            .eq(hop.args.iter().map(|arg| Some(arg.as_str())))
                    })
            })
    })
}

#[derive(Debug)]
pub(super) struct Execs {
    limiters: BTreeMap<Target, Limiter<Token>>,
    pending: Option<VecDeque<(Target, Permit<Token>)>>,
    scratch: Vec<u8>,
}

impl Execs {
    pub(super) fn new() -> Execs {
        Execs {
            limiters: BTreeMap::new(),
            pending: None,
            scratch: vec![0; EXEC_CHUNK],
        }
    }

    fn limiter(&mut self, key: &Target) -> &mut Limiter<Token> {
        self.limiters
            .entry(key.clone())
            .or_insert_with(Limiter::new)
    }
}

#[derive(Debug)]
enum ExecOutput<'a> {
    WebSocket {
        wire: Wire<'a>,
    },
    Captured {
        stdout: &'a mut Vec<u8>,
        stderr: &'a mut Vec<u8>,
    },
}

impl ExecOutput<'_> {
    fn room(&self) -> usize {
        match self {
            Self::WebSocket { wire } => fit(wire.out.room()),
            Self::Captured { .. } => EXEC_CHUNK,
        }
    }

    fn forward(&mut self, stream: Stream, data: Vec<u8>) -> Result<(), String> {
        match self {
            Self::WebSocket { wire } => {
                let kind = match stream {
                    Stream::Stdout => binary::Kind::Stdout,
                    Stream::Stderr => binary::Kind::Stderr,
                };
                let message = kind.encode(&data).map_err(|error| error.to_string())?;
                wire.ws.binary_send(wire.out, message.into());
            }
            Self::Captured { stdout, stderr } => {
                let target = match stream {
                    Stream::Stdout => stdout,
                    Stream::Stderr => stderr,
                };
                if target.len().saturating_add(data.len()) > UPLOAD_REPLY {
                    return Err("ko drop output exceeds 16 KiB".to_owned());
                }
                target.extend(data);
            }
        }
        Ok(())
    }
}

fn fit(room: usize) -> usize {
    room.saturating_sub(FRAMING).min(EXEC_CHUNK)
}

fn terminal_text(control: &ExecServerControl) -> String {
    let text = protocol::json(control);
    if text.len() > TERMINAL_JSON
        && let ExecServerControl::Error { message } = control
    {
        let prefix = message.floor_char_boundary(TERMINAL_JSON / 8);
        protocol::json(&ExecServerControl::Error {
            message: format!("{}…", &message[..prefix]),
        })
    } else {
        text
    }
}

impl State {
    fn exec_send(&mut self, index: usize, message: &ExecServerControl) {
        if let Some((Role::Exec(_), wire)) = self.conns.get_mut(index).and_then(Conn::role_mut) {
            wire.ws.send(wire.out, terminal_text(message));
        }
    }

    pub(super) fn exec_fail(&mut self, poll: &mut Poll, index: usize, message: String) {
        let remaining =
            self.conns
                .get(index)
                .and_then(Conn::exec)
                .and_then(|session| match &session.purpose {
                    Purpose::Drop { remaining, .. } => Some(*remaining),
                    Purpose::Command => None,
                });
        if let Some(remaining) = remaining {
            self.exec_release(poll, index);
            let conn = &mut self.conns[index];
            poll.stop(conn.timer);
            conn.phase = Phase::Closing(Close::body(remaining));
            router::uploaded(conn, Err(std::io::Error::other(message)));
        } else {
            self.exec_send(index, &ExecServerControl::Error { message });
            if let Some((_, wire)) = self.conns.get_mut(index).and_then(Conn::role_mut) {
                wire.ws.abort(wire.out, "error");
            }
            self.exec_release(poll, index);
        }
    }

    fn exec_exit(&mut self, poll: &mut Poll, index: usize, ended: Ended) {
        let result = self
            .conns
            .get_mut(index)
            .and_then(Conn::exec_mut)
            .and_then(|session| match &mut session.purpose {
                Purpose::Command => None,
                Purpose::Drop {
                    stdout,
                    stderr,
                    remaining,
                    ..
                } => Some((
                    if ended == (Ended::Status { status: 0 }) && *remaining == 0 {
                        protocol::decode::<protocol::Dropped>(stdout).map_err(std::io::Error::other)
                    } else {
                        let message = String::from_utf8_lossy(stderr).trim().to_owned();
                        Err(std::io::Error::other(match ended {
                            _ if !message.is_empty() => message,
                            Ended::Status { status } => format!("ko drop exited {status}"),
                            Ended::Signal { .. } => "ko drop ended by a signal".to_owned(),
                        }))
                    },
                    *remaining,
                )),
            });
        if let Some((result, remaining)) = result {
            self.exec_release(poll, index);
            let conn = &mut self.conns[index];
            poll.stop(conn.timer);
            conn.phase = if result.is_ok() {
                Phase::Head
            } else {
                Phase::Closing(Close::body(remaining))
            };
            router::uploaded(conn, result);
            self.serve(poll, index);
        } else {
            self.exec_send(index, &ExecServerControl::Exit { ended });
            if let Some((_, wire)) = self.conns.get_mut(index).and_then(Conn::role_mut) {
                wire.ws.finish(wire.out);
            }
            self.exec_release(poll, index);
        }
    }

    fn exec_release(&mut self, poll: &mut Poll, index: usize) {
        let Some(token) = self.token(index) else {
            return;
        };
        let Some(session) = self.conns.get_mut(index).and_then(Conn::exec_mut) else {
            return;
        };
        let key = session.runtime.clone();
        let stage = std::mem::replace(&mut session.stage, Stage::Ended);
        self.exec_release_stage(poll, token, &key, stage);
    }

    fn exec_release_stage(&mut self, poll: &mut Poll, token: Token, key: &Target, stage: Stage) {
        match stage {
            Stage::Open | Stage::Ended => {}
            Stage::Queued { timer, .. } => {
                if let Some(timer) = timer {
                    poll.free(timer);
                }
                let limiter = self.execs.limiter(key);
                for queue in [Queue::Waiting, Queue::Parked] {
                    if let Some(index) = limiter
                        .queue(queue)
                        .iter()
                        .position(|ticket| *ticket == token)
                    {
                        limiter.cancel(queue, index);
                        break;
                    }
                }
                self.runtimes.forget_wait(poll, token);
            }
            Stage::Running(running) => {
                let Running {
                    mut helper, permit, ..
                } = *running;
                helper.release(poll);
                if helper.reap().is_none() {
                    self.leaving
                        .hand_over(poll, helper.pid(), self.config.stop_escalation);
                }
                let admitted = self.execs.limiter(key).release(permit);
                self.exec_start(poll, key, admitted);
            }
        }
        if let Target::Runtime(key) = key {
            self.touch_runtime(poll, key);
        }
        self.runtimes_changed(poll);
    }

    pub(super) fn exec_gone(&mut self, poll: &mut Poll, token: Token, session: Session) {
        self.exec_release_stage(poll, token, &session.runtime, session.stage);
    }

    pub(crate) fn begin_upload(
        &mut self,
        poll: &mut Poll,
        index: usize,
        pane: PaneId,
        name: ko_wire::api::DropName,
        ssh: Option<u32>,
        length: usize,
    ) -> Result<(), protocol::Error> {
        let target = self.live(pane)?;
        let ssh = drop_hop(target, ssh)?;
        let runtime = target
            .runtime()
            .cloned()
            .map_or(Target::Host, Target::Runtime);
        let visit = target.visit_conn();
        let mut args = vec![
            "drop".to_owned(),
            format!("--name={}", name.as_str()),
            format!("--size={length}"),
        ];
        match (&ssh, &runtime) {
            (Some(hop), _) => {
                args.push("--".to_owned());
                args.extend(hop.args.iter().cloned());
            }
            (None, Target::Host) => {
                let base = self.config.dir.to_str().ok_or_else(|| {
                    protocol::Error::new(
                        protocol::ErrorKind::Invalid,
                        "state directory is not UTF-8",
                    )
                })?;
                args.push(format!("--base={base}"));
            }
            (None, Target::Runtime(_)) => {}
        }
        let session = Session {
            runtime,
            purpose: Purpose::Drop {
                ssh,
                pane,
                visit,
                remaining: length,
                stdout: Vec::new(),
                stderr: Vec::new(),
            },
            stage: Stage::Open,
            backlog: std::collections::VecDeque::new(),
        };
        self.conns[index].phase = Phase::Handling(Handling::Exec(Box::new(session)));
        let _ = poll.start(self.conns[index].timer, DROP_IDLE, None);
        self.exec_begin(
            poll,
            index,
            Request {
                command: Command::Ko { args },
                cwd: None,
                env: BTreeMap::new(),
                stdin: true,
            },
        );
        Ok(())
    }

    pub(super) fn read_upload(&mut self, poll: &mut Poll, index: usize) {
        loop {
            self.conns[index].feed_upload(poll);
            let Some(conn) = self.conns.get_mut(index) else {
                return;
            };
            if !conn.exec().is_some_and(Session::reads) || !conn.read(poll) {
                break;
            }
        }
    }

    pub(super) fn cancel_uploads(&mut self, poll: &mut Poll) {
        let (queued, running): (Vec<_>, Vec<_>) = self
            .conns
            .iter()
            .enumerate()
            .filter_map(|(index, conn)| {
                let session = conn.exec()?;
                invalid_upload(&self.panes, &session.runtime, &session.purpose)
                    .then_some((index, matches!(session.stage, Stage::Queued { .. })))
            })
            .partition(|&(_, queued)| queued);
        for (index, _) in queued.into_iter().chain(running) {
            self.exec_fail(poll, index, UPLOAD_CANCELLED.to_owned());
        }
    }

    pub(super) fn exec_text(&mut self, poll: &mut Poll, index: usize, text: &[u8]) {
        match protocol::decode::<ExecClientControl>(text) {
            Ok(message) => self.exec_message(poll, index, ExecClient::Control(message)),
            Err(_) => self.exec_fail(poll, index, "invalid message".to_owned()),
        }
    }

    pub(super) fn exec_binary(&mut self, poll: &mut Poll, index: usize, bytes: &[u8]) {
        match binary::decode(bytes) {
            Ok((binary::Kind::Stdin, data)) => self.exec_message(
                poll,
                index,
                ExecClient::Stdin {
                    data: Text(data.to_vec()),
                },
            ),
            Err(binary::Error::TooLarge(binary::Kind::Stdin)) => {
                self.exec_fail(poll, index, "stdin data exceeds 64 KiB".to_owned())
            }
            _ => self.exec_fail(poll, index, "invalid message".to_owned()),
        }
    }

    fn exec_message(&mut self, poll: &mut Poll, index: usize, message: ExecClient) {
        let handled: Result<Option<ExecRequest>, &'static str> = {
            let Some(session) = self.conns.get_mut(index).and_then(Conn::exec_mut) else {
                return;
            };
            match (&mut session.stage, message) {
                (Stage::Open, ExecClient::Control(ExecClientControl::Exec(request))) => {
                    Ok(Some(request))
                }
                (Stage::Open, _) => Err("the first message must be exec"),
                (
                    Stage::Queued { .. } | Stage::Running(_),
                    ExecClient::Control(ExecClientControl::Exec(_)),
                ) => Err("exec was already sent"),
                (Stage::Queued { .. }, message) => {
                    session.backlog.push_back(message);
                    Ok(None)
                }
                (Stage::Running(running), ExecClient::Stdin { data }) => {
                    if !running.request.stdin {
                        Err("the session was opened without stdin")
                    } else {
                        running.helper.send(poll, &ToKo::Stdin(&data.0));
                        running.fed = true;
                        Ok(None)
                    }
                }
                (Stage::Running(running), ExecClient::Control(ExecClientControl::Eof {})) => {
                    if running.request.stdin {
                        running.helper.send(poll, &ToKo::Eof);
                        running.fed = true;
                    }
                    Ok(None)
                }
                (
                    Stage::Running(running),
                    ExecClient::Control(ExecClientControl::Signal { signal }),
                ) => {
                    running.helper.send(poll, &ToKo::Signal(signal));
                    Ok(None)
                }
                (Stage::Ended, _) => Ok(None),
            }
        };
        match handled {
            Ok(None) => {}
            Err(message) => self.exec_fail(poll, index, message.to_owned()),
            Ok(Some(request)) => match request.invalid() {
                Some(message) => self.exec_fail(poll, index, message.to_owned()),
                None => self.exec_begin(poll, index, request.into()),
            },
        }
    }

    fn exec_begin(&mut self, poll: &mut Poll, index: usize, request: Request) {
        let Some(session) = self.conns.get_mut(index).and_then(Conn::exec_mut) else {
            return;
        };
        let key = session.runtime.clone();
        session.stage = Stage::Queued {
            request,
            timer: None,
        };
        if let Target::Runtime(key) = &key
            && let Err(error) = self.start_runtime(poll, key)
        {
            return self.exec_fail(poll, index, error.message);
        }
        self.exec_proceed(poll, index, &key);
        self.runtimes_changed(poll);
    }

    fn exec_proceed(&mut self, poll: &mut Poll, index: usize, key: &Target) {
        let Target::Runtime(runtime) = key else {
            return self.exec_join(poll, index, key);
        };
        match self.runtimes.state(runtime) {
            LinkState::Up => self.exec_join(poll, index, key),
            LinkState::Failed { message } => self.exec_fail(poll, index, message),
            LinkState::Down => self.exec_fail(poll, index, format!("runtime {runtime} is down")),
            LinkState::Starting => {
                if let Some(conn) = self.token(index) {
                    self.runtimes.wait(
                        runtime,
                        Wait {
                            conn,
                            who: Who::Exec,
                        },
                    );
                }
            }
        }
    }

    pub(super) fn exec_linked(
        &mut self,
        poll: &mut Poll,
        conn: Token,
        key: &RuntimeKey,
        state: LinkState,
    ) {
        let Some(index) = self.index(conn) else {
            return;
        };
        let target = Target::Runtime(key.clone());
        match state {
            LinkState::Up => self.exec_join(poll, index, &target),
            LinkState::Failed { message } => self.exec_fail(poll, index, message),
            LinkState::Down => self.exec_fail(poll, index, format!("runtime {key} went down")),
            LinkState::Starting => self.exec_proceed(poll, index, &target),
        }
    }

    fn exec_wait_timer(&mut self, poll: &mut Poll, index: usize) {
        let timer = poll.timer();
        let _ = poll.start(timer, self.config.runtimes.exec_wait, None);
        if let Some(Session {
            stage: Stage::Queued { timer: slot, .. },
            ..
        }) = self.conns.get_mut(index).and_then(Conn::exec_mut)
        {
            *slot = Some(timer);
        }
    }

    fn exec_join(&mut self, poll: &mut Poll, index: usize, key: &Target) {
        let Some(conn) = self.conns.get(index) else {
            return;
        };
        if !conn.out.is_open()
            || !matches!(conn.exec(), Some(Session { runtime, stage: Stage::Queued { timer: None, .. }, .. }) if runtime == key)
        {
            return;
        }
        match self.execs.limiter(key).join(conn.token) {
            Admit::Run(permit) => self.exec_start(poll, key, vec![permit]),
            Admit::Wait => self.exec_wait_timer(poll, index),
        }
    }

    fn exec_start(&mut self, poll: &mut Poll, key: &Target, admitted: Vec<Permit<Token>>) {
        let admitted = admitted.into_iter().map(|permit| (key.clone(), permit));
        if let Some(pending) = &mut self.execs.pending {
            pending.extend(admitted);
            return;
        }
        self.execs.pending = Some(admitted.collect());
        while let Some((key, permit)) = self.execs.pending.as_mut().and_then(VecDeque::pop_front) {
            if let Err(permit) = self.exec_spawn(poll, &key, permit) {
                let admitted = self.execs.limiter(&key).release(permit);
                self.exec_start(poll, &key, admitted);
            }
        }
        self.execs.pending = None;
    }

    fn exec_spawn(
        &mut self,
        poll: &mut Poll,
        key: &Target,
        permit: Permit<Token>,
    ) -> Result<(), Permit<Token>> {
        let Some(index) = self.index(permit.ticket()) else {
            return Err(permit);
        };
        let conn = &mut self.conns[index];
        if !conn.out.is_open() {
            return Err(permit);
        }
        let Some(session) = conn.exec_mut() else {
            return Err(permit);
        };
        let Stage::Queued { request, timer } = &mut session.stage else {
            return Err(permit);
        };
        if &session.runtime != key {
            return Err(permit);
        }
        if invalid_upload(&self.panes, key, &session.purpose) {
            self.exec_fail(poll, index, UPLOAD_CANCELLED.to_owned());
            return Err(permit);
        }
        if let Some(timer) = timer.take() {
            poll.free(timer);
        }
        let request = request.clone();
        let launch = match key {
            Target::Runtime(key) => self
                .runtimes
                .settings(key)
                .map_err(|e| e.message)
                .and_then(|runtime| self.runtimes.exec_launch(key, &runtime, &request)),
            Target::Host => Ok((
                Launch::new(
                    self.config.exe.clone(),
                    vec!["enter".to_owned(), "--exec".to_owned()],
                    &self.config.env,
                ),
                Start {
                    command: request.command.clone(),
                    cwd: request.cwd.clone(),
                    env: Vec::new(),
                    escalation_ms: u64::try_from(self.config.stop_escalation.as_millis())
                        .unwrap_or(u64::MAX),
                },
            )),
        };
        let helper = launch.and_then(|(launch, start)| {
            let mut helper =
                spawn(poll, &launch, Mode::Session).map_err(|error| error.to_string())?;
            helper.send(poll, &ToKo::Start(start));
            Ok(helper)
        });
        match helper {
            Ok(mut helper) => {
                if !request.stdin || matches!(session.purpose, Purpose::Drop { remaining: 0, .. }) {
                    helper.send(poll, &ToKo::Eof);
                }
                session.stage = Stage::Running(Box::new(Running {
                    helper,
                    request,
                    permit,
                    output: false,
                    fed: false,
                }));
                let backlog = std::mem::take(&mut session.backlog);
                for message in backlog {
                    self.exec_message(poll, index, message);
                }
                if matches!(self.conns[index].phase, Phase::Ws(_)) {
                    self.read_ws(poll, index);
                } else {
                    self.conns[index].feed_upload(poll);
                    self.pump_exec(poll, index);
                }
                Ok(())
            }
            Err(message) => {
                self.exec_fail(poll, index, message);
                Err(permit)
            }
        }
    }

    pub(super) fn pump_exec(&mut self, poll: &mut Poll, index: usize) {
        let ended = (|| -> Result<Option<Exit>, String> {
            let State { conns, execs, .. } = self;
            let Some(Conn { phase, out, .. }) = conns.get_mut(index) else {
                return Ok(None);
            };
            let (running, runtime, mut output) = match phase {
                Phase::Ws(link) => match &mut link.role {
                    Role::Exec(Session {
                        stage: Stage::Running(running),
                        runtime,
                        ..
                    }) => (
                        running,
                        runtime,
                        ExecOutput::WebSocket {
                            wire: Wire {
                                ws: &mut link.ws,
                                out,
                            },
                        },
                    ),
                    _ => return Ok(None),
                },
                Phase::Handling(Handling::Exec(session)) => match &mut **session {
                    Session {
                        stage: Stage::Running(running),
                        purpose: Purpose::Drop { stdout, stderr, .. },
                        runtime,
                        ..
                    } => (running, runtime, ExecOutput::Captured { stdout, stderr }),
                    _ => return Ok(None),
                },
                _ => return Ok(None),
            };
            running.helper.reap();
            for _ in 0..READS_PER_TURN {
                let mut moved = false;
                let wanted = output.room();
                if let Some((stream, data)) = running.helper.output(poll, wanted) {
                    running.output |= stream == Stream::Stdout;
                    output.forward(stream, data)?;
                    moved = true;
                }
                let wanted = output.room();
                if let Chunk::Data(count) =
                    running
                        .helper
                        .read(poll, Stream::Stderr, &mut execs.scratch, wanted)
                {
                    output.forward(
                        Stream::Stderr,
                        execs.scratch.get(..count).unwrap_or_default().to_vec(),
                    )?;
                    moved = true;
                }
                if !moved || running.helper.broken().is_some() {
                    break;
                }
            }
            running.helper.reading(poll, output.room() > 0);
            if let Some(invalid) = running.helper.broken() {
                Err(match runtime {
                    Target::Runtime(key) => {
                        format!("ko in runtime {key} sent invalid output: {invalid}")
                    }
                    Target::Host => format!("ko sent invalid output: {invalid}"),
                })
            } else if running.helper.drained() {
                Ok(running.helper.exit())
            } else {
                Ok(None)
            }
        })();
        match ended {
            Err(message) => self.exec_fail(poll, index, message),
            Ok(Some(exit)) => self.exec_finished(poll, index, exit),
            Ok(None) => {}
        }
    }

    fn exec_finished(&mut self, poll: &mut Poll, index: usize, exit: Exit) {
        let Some(session) = self.conns.get_mut(index).and_then(Conn::exec_mut) else {
            return;
        };
        let Stage::Running(running) = &session.stage else {
            return;
        };
        if let Some(ended) = running.helper.ended() {
            return self.exec_exit(poll, index, ended);
        }
        let key = session.runtime.clone();
        let ending = match &key {
            Target::Runtime(runtime) => self
                .runtimes
                .settings(runtime)
                .map_or(Ending::Exit, |settings| {
                    crate::runtime::ending(&settings, exit, running.helper.tail())
                }),
            Target::Host => Ending::Exit,
        };
        let message = match ending {
            Ending::Exit => return self.exec_exit(poll, index, Ended::from(exit)),
            Ending::Error(message) => message,
            Ending::Refused(message) => {
                let Stage::Running(mut running) =
                    std::mem::replace(&mut session.stage, Stage::Ended)
                else {
                    return;
                };
                let refusal = self.execs.limiter(&key).refused(
                    running.permit,
                    matches!(session.purpose, Purpose::Command),
                    running.output,
                    running.fed,
                );
                let (parked, admitted) = match refusal {
                    Refusal::Final(permit) => {
                        running.permit = permit;
                        session.stage = Stage::Running(running);
                        if let Target::Runtime(runtime) = &key {
                            self.runtimes.suspect(poll, runtime);
                        }
                        return self.exec_fail(poll, index, message);
                    }
                    Refusal::Now(permit) => (false, Some(permit)),
                    Refusal::Later(permit) => (true, permit),
                };
                running.helper.release(poll);
                session.stage = Stage::Queued {
                    request: running.request,
                    timer: None,
                };
                if parked {
                    self.exec_wait_timer(poll, index);
                }
                if let Some(permit) = admitted {
                    self.exec_start(poll, &key, vec![permit]);
                }
                return;
            }
        };
        if let Target::Runtime(runtime) = &key {
            self.runtimes.suspect(poll, runtime);
        }
        self.exec_fail(poll, index, message);
    }

    pub(super) fn exec_ready(&mut self, poll: &mut Poll, ready: Ready) -> bool {
        let found = self
            .conns
            .iter()
            .enumerate()
            .find_map(|(index, conn)| match conn.exec() {
                Some(Session {
                    stage: Stage::Running(running),
                    ..
                }) => running
                    .helper
                    .owns(ready.token)
                    .map(|source| (index, source)),
                _ => None,
            });
        let Some((index, source)) = found else {
            return false;
        };
        match source {
            Source::Output => self.pump_exec(poll, index),
            Source::Stdin => {
                if let Some(Session {
                    stage: Stage::Running(running),
                    ..
                }) = self.conns.get_mut(index).and_then(Conn::exec_mut)
                {
                    running.helper.flush_stdin(poll);
                }
                if matches!(self.conns[index].phase, Phase::Ws(_)) {
                    self.read_ws(poll, index);
                } else {
                    self.read_upload(poll, index);
                }
            }
        }
        true
    }

    pub(super) fn exec_due(&mut self, poll: &mut Poll, timer: Timer) -> bool {
        let waiting = self
            .conns
            .iter()
            .enumerate()
            .find_map(|(index, conn)| match conn.exec() {
                Some(Session {
                    stage:
                        Stage::Queued {
                            timer: Some(due), ..
                        },
                    runtime,
                    ..
                }) if *due == timer => Some((index, runtime.clone())),
                _ => None,
            });
        let Some((index, key)) = waiting else {
            return false;
        };
        let wait = self.config.runtimes.exec_wait.as_millis();
        self.exec_fail(
            poll,
            index,
            match key {
                Target::Host => format!("no host exec slot within {wait} ms"),
                Target::Runtime(key) => format!("no exec slot of runtime {key} within {wait} ms"),
            },
        );
        true
    }

    pub(super) fn exec_reap(&mut self, poll: &mut Poll) {
        let running: Vec<_> = self
            .conns
            .iter()
            .enumerate()
            .filter_map(|(index, conn)| {
                matches!(
                    conn.exec(),
                    Some(Session {
                        stage: Stage::Running(_),
                        ..
                    })
                )
                .then_some(index)
            })
            .collect();
        for index in running {
            self.pump_exec(poll, index);
        }
    }

    pub(super) fn exec_shutdown(&mut self) {
        for conn in &self.conns {
            if let Some(Session {
                stage: Stage::Running(running),
                ..
            }) = conn.exec()
            {
                running.helper.signal(Signal::Term);
            }
        }
    }

    pub(crate) fn kill_helpers(&mut self) {
        self.leaving.kill_all();
    }

    pub(super) fn exec_down(&mut self, poll: &mut Poll, key: &RuntimeKey) {
        let (queued, running): (Vec<_>, Vec<_>) = self
            .conns
            .iter()
            .enumerate()
            .filter_map(|(index, conn)| conn.runs_exec(key).then_some(index))
            .partition(|&index| {
                matches!(
                    self.conns[index].exec(),
                    Some(Session {
                        stage: Stage::Queued { .. },
                        ..
                    })
                )
            });
        for index in queued.into_iter().chain(running) {
            self.exec_fail(poll, index, format!("runtime {key} went down"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queued_drops(name: &str) -> (State, Poll, [std::os::unix::net::UnixStream; 2]) {
        use std::os::unix::net::UnixStream;
        use std::path::PathBuf;

        let mut poll = Poll::new();
        let dir = crate::server::tests::scratch(name);
        let mut config = crate::config::scratch(&dir, PathBuf::from("/nonexistent/ko-pane"));
        config.exe = PathBuf::from("/usr/bin/true");
        let mut state = State::new(
            config,
            ko_wire::ids::Instance::mint().unwrap(),
            ko_wire::ids::IdSpace::mint().unwrap(),
            &mut poll,
            std::time::Duration::from_secs(60),
        );
        state
            .execs
            .limiters
            .insert(Target::Host, Limiter::for_test(1));
        let peers = std::array::from_fn(|index| {
            let (peer, stream) = UnixStream::pair().unwrap();
            state.accept(&mut poll, crate::server::Verified::admit(stream).unwrap());
            state.conns[index].phase = Phase::Handling(Handling::Exec(Box::new(Session {
                runtime: Target::Host,
                purpose: Purpose::Command,
                stage: Stage::Open,
                backlog: Default::default(),
            })));
            state.exec_begin(
                &mut poll,
                index,
                Request {
                    command: Command::Ko { args: Vec::new() },
                    cwd: None,
                    env: BTreeMap::new(),
                    stdin: true,
                },
            );
            state.conns[index].exec_mut().unwrap().purpose = Purpose::Drop {
                ssh: None,
                pane: "pane_1".parse().unwrap(),
                visit: None,
                remaining: 1,
                stdout: Vec::new(),
                stderr: Vec::new(),
            };
            peer
        });
        let Stage::Running(running) = &mut state.conns[0].exec_mut().unwrap().stage else {
            panic!("expected a running helper");
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while running.helper.reap().is_none() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        assert!(matches!(
            state.conns[1].exec().unwrap().stage,
            Stage::Queued { .. }
        ));
        state.config.exe = PathBuf::from("/nonexistent/ko");
        std::fs::remove_dir_all(dir).unwrap();
        (state, poll, peers)
    }

    #[test]
    fn queued_drops_do_not_launch_when_both_outputs_are_shut() {
        let (mut state, mut poll, _peers) = queued_drops("shut-drops");
        for conn in &mut state.conns {
            conn.out.shut();
        }
        state.exec_release(&mut poll, 0);
        assert!(
            matches!(state.conns[1].phase, Phase::Handling(Handling::Exec(_))),
            "shut waiter got a launch error"
        );
    }

    #[test]
    fn queued_drops_are_cancelled_before_running_drops() {
        let (mut state, mut poll, [_, peer]) = queued_drops("cancel-drops");
        state.cancel_uploads(&mut poll);
        assert_eq!(state.execs.limiter(&Target::Host).completed(), 1);
        assert_upload_cancelled(&mut state, peer);
    }

    #[test]
    fn an_invalid_queued_drop_does_not_launch_before_the_cancel_pass() {
        let (mut state, mut poll, [_, peer]) = queued_drops("promote-invalid-drop");
        state.exec_release(&mut poll, 0);
        assert_eq!(state.execs.limiter(&Target::Host).completed(), 2);
        assert_upload_cancelled(&mut state, peer);
    }

    fn assert_upload_cancelled(state: &mut State, mut peer: std::os::unix::net::UnixStream) {
        use std::io::Read;

        state.conns[1].out.flush();
        state.conns[1].out.shut();
        peer.set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        let mut response = String::new();
        peer.read_to_string(&mut response).unwrap();
        let (_, body) = response.split_once("\r\n\r\n").unwrap();
        assert_eq!(
            protocol::decode::<protocol::Error>(body.as_bytes())
                .unwrap()
                .message,
            "upload cancelled"
        );
    }

    #[test]
    fn a_message_always_fits_the_room_it_was_sized_for() {
        assert_eq!(fit(0), 0);
        assert_eq!(fit(FRAMING), 0);
        assert_eq!(fit(1 << 30), EXEC_CHUNK);
        for room in [4096, 65_536, 262_144] {
            let raw = fit(room);
            let mut wire = Vec::new();
            let payload = binary::Kind::Stdout.encode(&vec![0; raw]).unwrap();
            tungstenite::protocol::frame::Frame::message(
                payload,
                tungstenite::protocol::frame::coding::OpCode::Data(
                    tungstenite::protocol::frame::coding::Data::Binary,
                ),
                true,
            )
            .format(&mut wire)
            .unwrap();
            let data_len = wire.len();
            for end in [
                ExecServerControl::Exit {
                    ended: Ended::Status { status: i32::MIN },
                },
                ExecServerControl::Error {
                    message: "command failed".repeat(30),
                },
                ExecServerControl::Error {
                    message: "\0".repeat(1024),
                },
            ] {
                wire.truncate(data_len);
                tungstenite::protocol::frame::Frame::message(
                    terminal_text(&end).into_bytes(),
                    tungstenite::protocol::frame::coding::OpCode::Data(
                        tungstenite::protocol::frame::coding::Data::Text,
                    ),
                    true,
                )
                .format(&mut wire)
                .unwrap();
                assert!(
                    wire.len() <= room,
                    "{room}: {} wire bytes with {end:?}",
                    wire.len()
                );
            }
        }
    }
}
