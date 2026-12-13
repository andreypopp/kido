#![cfg(test)]

use std::io::{PipeReader, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use ko_pane_wire::frame::{
    self, CellPx, Dead, Dim, FromPane, History, Init, Kind, Limits, Medium, ProgramState,
    ProgressReport, ProgressState, PromptStep, Req, ScreenFormat, ScreenRows, Scrollback, Size,
    ToPane,
};
use ko_pane_wire::ring::{Marker, Pos, Reader, RecordKind};
use ko_sys::fd;
use ko_sys::pid::{Exit, Pid, Waited};
use ko_sys::retry::retry;
use ko_sys::signal::Signal;
use ko_sys::spawn;
use ko_vt::{Extent, Format, Terminal};

const PANE: &str = env!("CARGO_BIN_EXE_ko-pane");
const DEADLINE: Duration = Duration::from_secs(20);

fn size(cols: u16, rows: u16) -> Size {
    Size {
        cols: Dim::new(cols).unwrap(),
        rows: Dim::new(rows).unwrap(),
        cell_px: Some(CellPx::DEFAULT),
    }
}

fn limits() -> Limits {
    Limits {
        scrollback: Scrollback::Bounded {
            max_bytes: std::num::NonZeroUsize::new(32 * 1024 * 1024),
            max_lines: None,
        },
        apc_max_bytes: 65 * 1024 * 1024,
        kitty_images_max_bytes: 32 * 1024 * 1024,
        continuation_max_bytes: 65 * 1024 * 1024,
    }
}

fn init(argv: &[&str], cwd: &str) -> Vec<u8> {
    let argv: Vec<Vec<u8>> = argv.iter().map(|arg| arg.as_bytes().to_vec()).collect();
    let env = [b"TERM=xterm-ghostty".to_vec()];
    let init = Init {
        resume_token: None,
        webview_supported: false,
        size: size(80, 24),
        limits: limits(),
        media: Vec::<Medium>::new().into(),
        cwd: Path::new(cwd).into(),
        argv: argv.into(),
        env: env[..].into(),
        id: "pane_1".into(),
    };
    let mut out = Vec::new();
    frame::encode(&ToPane::Init(&init), &mut out).unwrap();
    out
}

fn encoded(frame: &ToPane<'_>) -> Vec<u8> {
    let mut out = Vec::new();
    frame::encode(frame, &mut out).unwrap();
    out
}

#[derive(Debug, Default)]
struct Seen {
    offset: u64,
    snapshot: Vec<u8>,
    resizes: Vec<Size>,
    deaths: Vec<Dead>,
    output: Vec<u8>,
}

struct Harness {
    control: UnixStream,
    reader: Reader,
    pane: Pid,
    cursor: Pos,
    buffer: Vec<u8>,
    seen: Seen,
    stderr: PipeReader,
}

impl Harness {
    fn start(capacity: u64) -> Harness {
        Harness::start_with(capacity, Path::new(PANE), &[])
    }

    fn start_with(capacity: u64, program: &Path, args: &[&str]) -> Harness {
        let reader = Reader::create(capacity).unwrap();
        let (control, theirs) = UnixStream::pair().unwrap();
        let (stderr, errors) = std::io::pipe().unwrap();
        let pane = spawn::program(
            program,
            args,
            &[
                (theirs.as_fd(), 0),
                (theirs.as_fd(), 1),
                (errors.as_fd(), 2),
                (reader.fd(), 3),
            ],
            spawn::Env::Inherit,
            None,
        )
        .unwrap();
        control.set_read_timeout(Some(DEADLINE)).unwrap();
        control.set_write_timeout(Some(DEADLINE)).unwrap();
        Harness {
            control,
            cursor: reader.tail(),
            reader,
            pane,
            buffer: Vec::new(),
            seen: Seen::default(),
            stderr,
        }
    }

    fn send(&mut self, bytes: &[u8]) {
        self.control.write_all(bytes).unwrap();
    }

    fn receive(&mut self) -> Vec<u8> {
        let started = Instant::now();
        loop {
            if let Some(size) = frame::frame_size(&self.buffer).unwrap() {
                return self.buffer.drain(..size).collect();
            }
            assert!(started.elapsed() < DEADLINE, "no frame from the pane");
            let mut chunk = [0u8; 65536];
            let count = retry(|| self.control.read(&mut chunk)).unwrap();
            assert!(count > 0, "the pane closed its control socket");
            self.buffer.extend_from_slice(&chunk[..count]);
        }
    }

    fn drain(&mut self) {
        loop {
            let head = self.reader.head();
            while self.cursor < head {
                let record = self.reader.record(self.cursor).unwrap();
                match record.kind {
                    RecordKind::Bytes => {
                        assert_eq!(record.offset.get(), self.seen.offset);
                        self.seen.offset += record.len;
                        self.seen
                            .output
                            .extend_from_slice(self.reader.payload(self.cursor).unwrap());
                    }
                    RecordKind::Marker => {
                        assert_eq!(record.offset.get(), self.seen.offset);
                        match self.reader.marker(self.cursor).unwrap() {
                            Marker::Resize(size) => self.seen.resizes.push(size),
                            Marker::Dead(dead) => self.seen.deaths.push(dead),
                        }
                    }
                    RecordKind::Slice => {
                        assert_eq!(record.offset.get(), self.seen.offset);
                        let payload = self.reader.payload(self.cursor).unwrap();
                        self.seen.snapshot.extend_from_slice(&payload[2..]);
                    }
                    RecordKind::Pad => {}
                }
                self.cursor = record.next;
            }
            self.reader.advance(head, self.cursor).unwrap();
            if self.reader.head() == head {
                return;
            }
        }
    }

    fn exited(&mut self) -> Waited {
        let started = Instant::now();
        loop {
            match self.pane.try_wait().unwrap() {
                Waited::Running => {
                    assert!(started.elapsed() < DEADLINE, "the pane did not exit");
                    std::thread::sleep(Duration::from_millis(2));
                }
                waited => return waited,
            }
        }
    }

    fn finish(mut self) -> Waited {
        self.send(&encoded(&ToPane::Exit));
        self.exited()
    }

    fn errors(&mut self) -> String {
        fd::set_nonblocking(self.stderr.as_fd()).unwrap();
        let mut text = String::new();
        let _ = self.stderr.read_to_string(&mut text);
        text
    }
}

#[test]
fn a_recorded_stream_arrives_as_frames_records_and_a_snapshot_across_a_full_ring() {
    let script = "stty -echo; read gate; printf '\\033]2;ko test\\007\\033]7;file://localhost/tmp\\007\\033]133;A\\007\
        \\033]133;C;cmdline_url=echo\\007\\033]133;D;7\\007\\033]7501;state=working:app=ko\\007\
        \\033[?2026h'; i=0; while [ $i -lt 200 ]; do \
        printf '\\033]8;;https://example.org\\033\\\\line %s\\033]8;;\\033\\\\\\r\\n' $i; \
        i=$((i+1)); done";
    let mut pane = Harness::start(4096);
    pane.send(&init(&["/bin/sh", "-c", script], "/"));
    let (mut ready, mut titles, mut pwds, mut fulls, mut done) = (None, 0, 0, 0, false);
    let mut death = None;
    let (mut prompts, mut records, mut foregrounds) = (Vec::new(), Vec::new(), Vec::new());
    while !done {
        let bytes = pane.receive();
        pane.drain();
        match frame::decode(&bytes).unwrap().unwrap() {
            FromPane::Ready(child) => ready = Some(Pid::new(child).unwrap()),
            FromPane::Head(_) => {}
            FromPane::Prompt(prompt) => {
                prompts.push((prompt.step, prompt.exit, prompt.command.to_vec()));
            }
            FromPane::Record(record) => {
                records.push((record.state, record.app.to_vec()));
            }
            FromPane::Foreground(foreground) => {
                if foregrounds.is_empty() {
                    pane.send(&encoded(&ToPane::Text(b"\r")));
                }
                foregrounds.push(foreground.name.to_vec());
            }
            FromPane::Full(_) => {
                fulls += 1;
                let tail = pane.cursor;
                pane.send(&encoded(&ToPane::Tail(tail)));
            }
            FromPane::Title(title) => {
                titles += 1;
                assert_eq!(title, b"ko test");
            }
            FromPane::Pwd(cwd) => {
                pwds += 1;
                assert_eq!(cwd, b"file://localhost/tmp");
            }
            FromPane::Dead(dead) => {
                death = Some(dead);
                assert_eq!(dead.cause, frame::DeathCause::Exit(Exit::Exited(0)));
                assert!(dead.at.nanos() > 0);
                assert!(ready.unwrap().alive(), "the held zombie keeps its pid");
                pane.send(&encoded(&ToPane::Resize(size(40, 20))));
                pane.send(&encoded(&ToPane::Snapshot {
                    req: Req::of_serial(1),
                    history: History::None,
                }));
            }
            FromPane::SnapshotDone(req) => {
                assert_eq!(req, Req::of_serial(1));
                done = true;
            }
            other => panic!("unexpected frame {other:?}"),
        }
    }
    pane.drain();
    assert!(ready.is_some() && fulls > 0, "{ready:?} {fulls}");
    assert_eq!((titles, pwds), (1, 1));
    assert_eq!(
        prompts,
        [
            (PromptStep::Start, None, Vec::new()),
            (PromptStep::OutputStart, None, b"echo".to_vec()),
            (PromptStep::End, Some(7), Vec::new()),
        ]
    );
    assert_eq!(records, [(ProgramState::Working, b"ko".to_vec())]);
    assert_eq!(foregrounds.first(), Some(&b"sh".to_vec()));
    assert!(pane.seen.offset > 8000, "{}", pane.seen.offset);
    assert_eq!(pane.seen.resizes, [size(40, 20)]);
    assert_eq!(pane.seen.deaths, [death.unwrap()]);
    for mark in [
        &b"\x1b]7501;state=working:app=ko\x07"[..],
        b"\x1b]133;D;7\x07",
        b"\x1b]133;C;cmdline_url=echo\x07",
    ] {
        assert!(
            pane.seen
                .output
                .windows(mark.len())
                .any(|window| window == mark),
            "{}",
            String::from_utf8_lossy(mark)
        );
    }
    let snapshot = Terminal::decode(&mut &pane.seen.snapshot[..], Extent::Screen).unwrap();
    assert!(!snapshot.mode(2026).unwrap());
    let text = String::from_utf8(snapshot.dump(Format::Plain).unwrap()).unwrap();
    let rows: Vec<&str> = text.lines().map(str::trim_end).collect();
    let expected: Vec<String> = (181..200).map(|line| format!("line {line}")).collect();
    assert_eq!(rows, expected);

    for serial in 2..=10 {
        let request = Req::of_serial(serial);
        pane.send(&encoded(&ToPane::Screen {
            req: request,
            format: ScreenFormat::Ansi,
            rows: ScreenRows::Full,
        }));
    }
    for _ in 0..20 {
        pane.pane.signal(Signal::Child).unwrap();
        std::thread::sleep(Duration::from_micros(500));
    }
    let (mut screens, mut screen_bytes) = (0, 0);
    while screens < 9 {
        let bytes = pane.receive();
        match frame::decode(&bytes).unwrap().unwrap() {
            FromPane::Screen { last, text, .. } => {
                screen_bytes += text.len();
                screens += usize::from(last);
            }
            FromPane::Head(_) | FromPane::Full(_) | FromPane::Foreground(_) => {}
            other => panic!("unexpected frame {other:?}"),
        }
    }
    assert!(screen_bytes > 50000, "{screen_bytes}");
    let child = ready.unwrap();
    assert_eq!(pane.finish(), Waited::Ended(Exit::Exited(0)));
    assert!(!child.alive(), "the pane reaps the program at exit");
}

#[test]
fn a_setup_failure_names_the_failing_call_and_its_error() {
    let script = "ulimit -n 7 && exec \"$0\"";
    let mut pane = Harness::start_with(4096, Path::new("/bin/sh"), &["-c", script, PANE]);
    pane.send(&init(&["/bin/sh"], "/"));
    let bytes = pane.receive();
    let FromPane::Error(message) = frame::decode(&bytes).unwrap().unwrap() else {
        panic!("not an error frame");
    };
    assert_eq!(
        String::from_utf8_lossy(message),
        "openpty: Too many open files (os error 24)"
    );
    drop(std::mem::replace(
        &mut pane.control,
        UnixStream::pair().unwrap().0,
    ));
    assert_eq!(pane.exited(), Waited::Ended(Exit::Exited(2)));
    assert_eq!(
        pane.errors(),
        "pane control failed: openpty: Too many open files (os error 24)\n"
    );
}

#[test]
fn a_program_that_cannot_start_reports_its_setup_error() {
    let mut pane = Harness::start(4096);
    pane.send(&init(&["/no/such/program"], "/"));
    let dead = loop {
        let bytes = pane.receive();
        match frame::decode(&bytes).unwrap().unwrap() {
            FromPane::Dead(dead) => break dead,
            FromPane::Head(_) => {}
            other => panic!("unexpected frame {other:?}"),
        }
    };
    let frame::DeathCause::Failed(failed) = dead.cause else {
        panic!("not a start failure");
    };
    assert_eq!(
        failed.to_string(),
        "exec: No such file or directory (os error 2)"
    );
    pane.drain();
    assert_eq!(pane.seen.deaths, [dead]);
    assert_eq!(pane.finish(), Waited::Ended(Exit::Exited(0)));
}

fn raw(kind: Kind, body: &[u8]) -> Vec<u8> {
    let mut out = u32::try_from(body.len() + 1)
        .unwrap()
        .to_le_bytes()
        .to_vec();
    out.push(kind as u8);
    out.extend_from_slice(body);
    out
}

#[test]
fn a_grid_over_the_dimension_limit_is_refused_and_the_limit_itself_is_accepted() {
    let mut pane = Harness::start(4096);
    pane.send(&init(&["/bin/sh", "-c", "sleep 30"], "/"));
    let ready = pane.receive();
    assert!(matches!(
        frame::decode(&ready).unwrap(),
        Some(FromPane::Ready(_))
    ));
    pane.send(&encoded(&ToPane::Resize(size(4096, 24))));
    pane.send(&raw(Kind::Resize, &[0x01, 0x10, 24, 0, 8, 0, 16, 0]));
    let error = loop {
        let bytes = pane.receive();
        match frame::decode(&bytes).unwrap().unwrap() {
            FromPane::Error(message) => break String::from_utf8_lossy(message).into_owned(),
            FromPane::Head(_) | FromPane::Foreground(_) => {}
            other => panic!("unexpected frame {other:?}"),
        }
    };
    assert_eq!(error, "invalid control frame");
    pane.drain();
    assert_eq!(pane.seen.resizes, [size(4096, 24)]);
    assert_eq!(pane.exited(), Waited::Ended(Exit::Exited(2)));
    assert_eq!(
        pane.errors(),
        "pane control failed: invalid control frame\n"
    );
}

impl Harness {
    fn pump_until(&mut self, done: impl Fn(&Seen) -> bool) {
        while !done(&self.seen) {
            let bytes = self.receive();
            self.drain();
            if let Some(FromPane::Full(_)) = frame::decode(&bytes).unwrap() {
                let tail = self.cursor;
                self.send(&encoded(&ToPane::Tail(tail)));
            }
        }
    }
}

#[test]
fn a_control_frame_is_handled_while_the_program_keeps_the_pty_readable() {
    let mut pane = Harness::start(1 << 16);
    pane.send(&init(&["/usr/bin/yes"], "/"));
    pane.pump_until(|seen| seen.offset > 1 << 20);
    pane.send(&encoded(&ToPane::Resize(size(40, 20))));
    pane.pump_until(|seen| !seen.resizes.is_empty());
    assert_eq!(pane.seen.resizes, [size(40, 20)]);
    pane.pump_until(|seen| seen.offset > 2 << 20);
    assert_eq!(pane.finish(), Waited::Ended(Exit::Exited(0)));
}

#[test]
fn reports_and_the_foreground_arrive_as_frames_after_the_record_that_carried_them() {
    let script = "stty -echo; read gate; printf '\\033[?1049h\\033]9;4;1;50\\007\\033]9;hello\\007\\007\\033]777;notify;T;B\\007\\033]9;4;0\\007\\033]133;C\\007'; \
        exec /usr/bin/awk 'BEGIN{printf \"LATE\"; system(\"sleep 5\")}'";
    let mut pane = Harness::start(1 << 16);
    pane.send(&init(&["/bin/sh", "-c", script], "/"));
    let (mut alternate, mut bells, mut notices, mut progress) =
        (Vec::new(), 0, Vec::new(), Vec::new());
    let mut foregrounds = Vec::new();
    while foregrounds.last() != Some(&b"awk".to_vec()) || progress.len() < 2 {
        let bytes = pane.receive();
        pane.drain();
        let carried = |pane: &Harness, sequence: &[u8]| {
            pane.seen
                .output
                .windows(sequence.len())
                .any(|window| window == sequence)
        };
        match frame::decode(&bytes).unwrap().unwrap() {
            FromPane::Alternate(on) => {
                assert!(carried(&pane, b"\x1b[?1049h"));
                alternate.push(on);
            }
            FromPane::Bell => {
                assert!(carried(&pane, b"hello\x07\x07"));
                bells += 1;
            }
            FromPane::Notify { title, body } => {
                assert!(carried(&pane, b"\x1b]777;notify;T;B\x07"));
                notices.push((title.to_vec(), body.to_vec()));
            }
            FromPane::Progress(report) => {
                let sequence: &[u8] = if progress.is_empty() {
                    b"\x1b]9;4;1;50\x07"
                } else {
                    b"\x1b]9;4;0\x07"
                };
                assert!(carried(&pane, sequence));
                progress.push(report);
            }
            FromPane::Foreground(foreground) => {
                if foregrounds.is_empty() {
                    pane.send(&encoded(&ToPane::Text(b"\r")));
                }
                foregrounds.push(foreground.name.to_vec());
            }
            FromPane::Ready(_) | FromPane::Head(_) | FromPane::Prompt(_) => {}
            other => panic!("unexpected frame {other:?}"),
        }
    }
    assert_eq!(alternate, [true]);
    assert_eq!(bells, 1);
    assert_eq!(
        notices,
        [
            (Vec::new(), b"hello".to_vec()),
            (b"T".to_vec(), b"B".to_vec())
        ]
    );
    assert_eq!(
        progress,
        [
            Some(ProgressReport {
                state: ProgressState::Set,
                progress: Some(50)
            }),
            None
        ]
    );
    assert_eq!(foregrounds.first(), Some(&b"sh".to_vec()));
    assert_eq!(pane.finish(), Waited::Ended(Exit::Exited(0)));
}

#[test]
fn output_inside_the_throttle_window_then_silence_gets_one_trailing_foreground_check() {
    let script =
        "stty -echo; read gate; exec /usr/bin/awk 'BEGIN{printf \"X\"; system(\"sleep 5\")}'";
    let mut pane = Harness::start(1 << 16);
    pane.send(&init(&["/bin/sh", "-c", script], "/"));
    let mut foregrounds = Vec::new();
    while foregrounds.last() != Some(&b"awk".to_vec()) {
        let bytes = pane.receive();
        pane.drain();
        match frame::decode(&bytes).unwrap().unwrap() {
            FromPane::Foreground(foreground) => {
                if foregrounds.is_empty() {
                    pane.send(&encoded(&ToPane::Text(b"\r")));
                }
                foregrounds.push(foreground.name.to_vec());
            }
            FromPane::Ready(_) | FromPane::Head(_) => {}
            other => panic!("unexpected frame {other:?}"),
        }
    }
    assert_eq!(foregrounds.first(), Some(&b"sh".to_vec()));
    assert!(foregrounds.len() <= 2, "{foregrounds:?}");
    assert_eq!(pane.finish(), Waited::Ended(Exit::Exited(0)));
}

#[test]
fn a_history_clear_is_a_record_in_the_stream_between_the_bytes_it_follows_and_precedes() {
    let mut pane = Harness::start(1 << 16);
    pane.send(&init(
        &[
            "/bin/sh",
            "-c",
            "stty -echo; printf AB; read gate; printf CD; sleep 5",
        ],
        "/",
    ));
    pane.pump_until(|seen| seen.output == b"AB");
    pane.send(&encoded(&ToPane::ClearHistory));
    pane.pump_until(|seen| seen.output == b"AB\x1b[3J");
    pane.send(&encoded(&ToPane::Text(b"\r")));
    pane.pump_until(|seen| seen.output.ends_with(b"CD"));
    assert_eq!(pane.seen.output, b"AB\x1b[3JCD");
    assert_eq!(pane.seen.offset, 8);
}

impl Harness {
    fn wait_for_unread_bytes(&mut self, wanted: u64) {
        let started = Instant::now();
        loop {
            let (mut at, head, mut held) = (self.cursor, self.reader.head(), 0);
            while at < head {
                let record = self.reader.record(at).unwrap();
                held += record.len;
                at = record.next;
            }
            if held == wanted {
                return;
            }
            assert!(
                started.elapsed() < DEADLINE,
                "the program output did not arrive"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

#[test]
fn a_history_clear_that_finds_the_ring_full_reaches_it_after_the_reader_frees_room() {
    let script = "stty -echo; for n in 1000 1000 1000; do printf \"%${n}s\" x; read gate; done; \
        printf '%1015s' x; sleep 5";
    let mut pane = Harness::start(4096);
    pane.send(&init(&["/bin/sh", "-c", script], "/"));
    for held in [1000, 2000, 3000] {
        pane.wait_for_unread_bytes(held);
        pane.send(&encoded(&ToPane::Text(b"\r")));
    }
    pane.wait_for_unread_bytes(4015);
    pane.send(&encoded(&ToPane::ClearHistory));
    pane.pump_until(|seen| seen.output.ends_with(b"\x1b[3J"));
    assert_eq!(pane.seen.output.len(), 4019);
}
