use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use ko_sys::pid::Exit;
use ko_sys::signal::Signal;
use serde_json::{Value, json};

use crate::harness::{
    Child, DEADLINE, End, Message, Run, Server, Ws, code, ko, ko_command, poll, run_ko, start,
};
use crate::page_views::{
    Client, INSPECT, MORE, PICTURE, client, close_with, dial_answer, entry, page_view, paged,
    piece, ready,
};

const CHUNK: usize = 65536;
const ODD: &str = r#"{"method":"Test.cut","params":"cut \ud83d"}"#;

/// A page that follows the rules of WebKit's inspector: a second Console.enable replays nothing, a
/// breakpoint stops only after setBreakpointsActive, also inside an evaluate, whose reply then waits, a
/// paused page settles no pending promise, a step that pauses again sends no Debugger.resumed, a
/// reload keeps the target, and a new target has no domain enabled. An id is a signed 32-bit integer, and a larger one is clamped.
struct Page {
    ws: Ws,
    target: &'static str,
    kept: Vec<Value>,
    console: bool,
    paused: bool,
    line: u64,
    held: Vec<Value>,
    armed: Armed,
}

#[derive(Default)]
struct Armed {
    page: bool,
    enabled: bool,
    active: bool,
    set: bool,
}

const PROMISES: [&str; 6] = ["throw", "hit", "big", "undefined", "pending", "title"];
const OBJECT: usize = 9;
const FRAME: &str = r#"{"ordinal":0,"injectedScriptId":1}"#;

fn logged(text: &str) -> Value {
    json!({"message": {
        "source": "console-api", "level": "log", "text": text, "type": "log",
        "url": "http://127.0.0.1:49172/app.js", "line": 2, "column": 12, "repeatCount": 1,
    }})
}

fn object_id(at: usize) -> String {
    format!(r#"{{"injectedScriptId":1,"id":{at}}}"#)
}

fn thrown(class: &str, message: &str) -> Value {
    json!({"result": {
        "type": "object", "subtype": "error", "className": class, "objectId": object_id(OBJECT),
        "description": format!("{class}: {message}"),
    }, "wasThrown": true})
}

fn settled(name: &str) -> Value {
    let result = match name {
        "throw" => return thrown("Error", "boom"),
        "undefined" => json!({"type": "undefined"}),
        "big" => json!({"type": "string", "value": "b".repeat(3 * CHUNK)}),
        _ => json!({"type": "string", "value": "Kido"}),
    };
    json!({"result": result, "wasThrown": false})
}

fn clamped(id: &Value) -> Value {
    json!(id.as_i64().unwrap().min(i32::MAX.into()))
}

impl Page {
    fn raw(&mut self, message: &Value) {
        let text = message.to_string();
        let mut pieces = text.as_bytes().chunks(CHUNK).peekable();
        while let Some(data) = pieces.next() {
            let more = if pieces.peek().is_some() { MORE } else { 0 };
            let bytes = [&[INSPECT | more], data].concat();
            // A look leaves when it has its answer; the next read sees the end.
            let _ = self.ws.socket.send(tungstenite::Message::binary(bytes));
        }
    }

    fn inner(&mut self, message: &Value) {
        self.inner_text(&message.to_string());
    }

    fn inner_text(&mut self, message: &str) {
        self.raw(
            &json!({"method": "Target.dispatchMessageFromTarget", "params": {
                "targetId": self.target, "message": message,
            }}),
        );
    }

    fn event(&mut self, method: &str, params: Value) {
        let mut event = json!({"method": method});
        if !params.is_null() {
            event["params"] = params;
        }
        self.inner(&event);
    }

    fn refuse(&mut self, id: &Value, code: i32, message: &str) {
        self.inner(&json!({"error": {
            "code": code, "message": message, "data": [{"code": code, "message": message}],
        }, "id": id}));
    }

    fn log(&mut self, text: &str) {
        let message = logged(text);
        self.kept.push(message.clone());
        if self.console {
            self.event("Console.messageAdded", message);
        }
    }

    fn pause(&mut self, line: u64) {
        self.paused = true;
        self.line = line;
        self.event(
            "Debugger.paused",
            json!({"reason": "Breakpoint", "callFrames": [
                {"callFrameId": FRAME, "functionName": "bump", "location": {"scriptId": "2", "lineNumber": line}},
                {"callFrameId": FRAME.replace('0', "1"), "functionName": "outer", "location": {"scriptId": "2", "lineNumber": 12}},
            ]}),
        );
    }

    fn evaluate(&mut self, id: &Value, script: &str) {
        let object = |class: &str, at: usize| json!({"type": "object", "className": class, "description": class, "objectId": object_id(at)});
        let result = if script.contains("syntax(") {
            thrown("SyntaxError", "Unexpected token")
        } else if script.contains("(async function") || script.contains("Promise.") {
            let at = PROMISES.iter().position(|name| script.contains(name));
            json!({"result": object("Promise", at.unwrap_or(PROMISES.len() - 1)), "wasThrown": false})
        } else if script.contains("object") {
            json!({"result": object("Object", OBJECT), "wasThrown": false})
        } else {
            json!({"result": {"type": "string", "value": "paused title"}, "wasThrown": false})
        };
        let reply = json!({"result": result, "id": id});
        if script.contains("throw") && !script.contains(".catch(") {
            self.log("Unhandled Promise Rejection: Error: boom");
        }
        if script.contains("log(") {
            self.log("from the script");
        }
        if script.contains("hit(") {
            let Armed {
                enabled,
                active,
                set,
                ..
            } = self.armed;
            assert!(enabled && active && set, "no breakpoint stops the page");
            self.held.push(reply);
            return self.pause(4);
        }
        self.inner(&reply);
    }

    fn answer(&mut self, outer: &Value) {
        assert_eq!(outer["method"], "Target.sendMessageToTarget");
        self.raw(&json!({"id": clamped(&outer["id"]), "result": {}}));
        assert_eq!(outer["params"]["targetId"], self.target);
        let call: Value =
            serde_json::from_str(outer["params"]["message"].as_str().unwrap()).unwrap();
        let (id, params) = (clamped(&call["id"]), &call["params"]);
        assert!(
            id.as_i64().unwrap() >= 1 << 30,
            "an id of the page's own front end"
        );
        let mut result = json!({});
        match call["method"].as_str().unwrap() {
            "Debugger.evaluateOnCallFrame" | "Debugger.stepOver" if !self.paused => {
                return self.refuse(&id, -32000, "Must be paused");
            }
            "Debugger.resume" if !self.paused => {
                return self.refuse(&id, -32000, "Must be paused or waiting to pause");
            }
            "Debugger.enable" if self.armed.enabled => {
                return self.refuse(&id, -32000, "Debugger domain already enabled");
            }
            "Console.enable" => {
                if !std::mem::replace(&mut self.console, true) {
                    for message in self.kept.clone() {
                        self.event("Console.messageAdded", message);
                    }
                }
            }
            "Console.disable" => self.console = false,
            "Runtime.evaluate" => {
                return self.evaluate(&id, params["expression"].as_str().unwrap());
            }
            "Runtime.awaitPromise" => {
                assert_eq!(params["returnByValue"], true);
                let (_, name) = PROMISES
                    .iter()
                    .enumerate()
                    .find(|(at, _)| params["promiseObjectId"] == object_id(*at))
                    .expect("the object is a promise");
                result = settled(name);
                if self.paused && *name == "pending" {
                    return self.held.push(json!({"result": result, "id": id}));
                }
            }
            "Runtime.callFunctionOn" => {
                assert_eq!(params["objectId"], object_id(OBJECT));
                assert_eq!(params["returnByValue"], true);
                result =
                    json!({"result": {"type": "object", "value": {"a": 1}}, "wasThrown": false});
            }
            "Debugger.evaluateOnCallFrame" => {
                assert_eq!(params["callFrameId"], FRAME);
                result =
                    json!({"result": {"type": "string", "value": "1:1:0"}, "wasThrown": false});
            }
            "Debugger.stepOver" => {
                self.inner(&json!({"id": id, "result": {}}));
                return self.pause(self.line + 1);
            }
            "Debugger.resume" => {
                self.inner(&json!({"id": id, "result": {}}));
                self.paused = false;
                self.event("Debugger.resumed", Value::Null);
                for reply in std::mem::take(&mut self.held) {
                    self.inner(&reply);
                }
                return;
            }
            "Page.reload" => {
                self.inner(&json!({"id": id, "result": {}}));
                self.kept.clear();
                if self.armed.page {
                    self.event("Page.frameNavigated", json!({"frame": {"id": "0.1"}}));
                }
                if self.armed.enabled {
                    self.event("Debugger.globalObjectCleared", Value::Null);
                }
                if self.armed.page {
                    self.event("Page.loadEventFired", json!({"timestamp": 1}));
                }
                return;
            }
            "Test.navigates" => {
                let old = self.target;
                self.raw(&json!({"method": "Target.targetCreated", "params": {"targetInfo": {"targetId": "page-9", "type": "page", "isProvisional": true}}}));
                self.raw(&json!({"method": "Target.didCommitProvisionalTarget", "params": {"oldTargetId": old, "newTargetId": "page-9"}}));
                self.raw(&json!({"method": "Target.targetDestroyed", "params": {"targetId": old}}));
                self.target = "page-9";
                self.console = false;
                self.armed = Armed::default();
                return;
            }
            "Test.odd" => {
                self.inner_text("{");
                self.inner_text(ODD);
            }
            "Test.big" => result = json!("b".repeat(2 << 20)),
            "Test.userResumes" => {
                return close_with(&mut self.ws, 1000, "resumed");
            }
            "Debugger.enable" => self.armed.enabled = true,
            "Page.enable" => self.armed.page = true,
            "Debugger.setBreakpointsActive" => self.armed.active = params["active"] == true,
            "Debugger.setBreakpointByUrl" => {
                assert!(params["url"].is_string() && params["lineNumber"].is_u64());
                self.armed.set = true;
                result = json!({"breakpointId": "http://127.0.0.1:49172/app.js:4:0", "locations": [
                    {"scriptId": "2", "lineNumber": 4, "columnNumber": 2},
                ]});
            }
            method => {
                let domain = method.split('.').next().unwrap();
                return self.refuse(&id, -32601, &format!("'{domain}' domain was not found"));
            }
        }
        self.inner(&json!({"id": id, "result": result}));
    }

    fn run(mut self) {
        self.raw(&json!({"method": "Target.targetCreated", "params": {"targetInfo": {"targetId": "page-7", "type": "page"}}}));
        let mut text = Vec::new();
        self.ws.within(DEADLINE * 6);
        while let Ok(message) = self.ws.next() {
            let Message::Binary(bytes) = message else {
                panic!("a text from the caller");
            };
            text.extend_from_slice(&bytes[1..]);
            if bytes[0] & MORE == 0 {
                let outer = serde_json::from_slice(&std::mem::take(&mut text)).unwrap();
                self.answer(&outer);
            }
        }
    }
}

struct Stop<'a>(&'a AtomicBool);

impl Drop for Stop<'_> {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Runs `test` while each client answers its asks with a page.
fn inspected(s: &Server, apps: Vec<Client>, test: impl FnOnce()) {
    let stop = AtomicBool::new(false);
    thread::scope(|scope| {
        let stopped = &stop;
        for mut app in apps {
            scope.spawn(move || {
                while !stopped.load(Ordering::SeqCst) {
                    app.ws.within(Duration::from_millis(50));
                    let text = match app.ws.next() {
                        Ok(Message::Text(text)) => text,
                        Ok(Message::Binary(_)) => panic!("a binary on the client link"),
                        Err(End::Timeout) => continue,
                        Err(End::Closed) => return,
                    };
                    let event: Value = serde_json::from_str(&text).unwrap();
                    if event["type"] != "page_ask" {
                        continue;
                    }
                    let mut ws = dial_answer(s, &app.id, &event);
                    ws.send(&ready(json!({"type": "loaded"})));
                    if event["kind"] == "picture" {
                        piece(&mut ws, PICTURE | MORE, b"\x89PNG");
                        piece(&mut ws, PICTURE, b" bytes");
                        ws.closed("a finished picture");
                        continue;
                    }
                    scope.spawn(|| {
                        Page {
                            ws,
                            target: "page-7",
                            kept: ["early", "late"].map(logged).to_vec(),
                            console: false,
                            paused: false,
                            line: 0,
                            held: Vec::new(),
                            armed: Armed::default(),
                        }
                        .run();
                    });
                }
            });
        }
        let _stop = Stop(&stop);
        test();
    });
}

fn failed(run: &Run) -> &str {
    assert_eq!(code(run), 1, "{run:?}");
    run.stderr.lines().last().unwrap()
}

fn lines(run: &Run) -> Vec<Value> {
    assert_eq!(code(run), 0, "{run:?}");
    run.stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[derive(Debug)]
struct Started {
    child: Child,
    out: PathBuf,
    err: PathBuf,
}

fn environment(s: &Server, args: &[&str]) -> (Vec<Vec<u8>>, Vec<String>) {
    let (mut env, argv) = ko_command(s, None, &[&["page"], args].concat());
    env.push(format!("XDG_RUNTIME_DIR={}", s.scratch.display()).into_bytes());
    (env, argv)
}

fn page(s: &Server, args: &[&str]) -> Run {
    let (env, argv) = environment(s, args);
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    run_ko(&s.scratch, &env, &argv, "")
}

fn sockets(s: &Server) -> Vec<PathBuf> {
    std::fs::read_dir(s.scratch.join("ko-page"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect()
}

fn spawned(s: &Server, name: &str, args: &[&str]) -> Started {
    let (env, argv) = environment(s, args);
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let (out, err) = (
        s.scratch.join(format!("{name}-out")),
        s.scratch.join(format!("{name}-err")),
    );
    let (stdout, stderr) = (File::create(&out).unwrap(), File::create(&err).unwrap());
    let null = File::open("/dev/null").unwrap();
    let child = Child::spawn(
        &ko(),
        &argv,
        &env,
        &[(null.as_fd(), 0), (stdout.as_fd(), 1), (stderr.as_fd(), 2)],
    );
    Started { child, out, err }
}

fn debug(s: &Server, name: &str, pane: &str, args: &[&str]) -> Started {
    let debug = spawned(s, name, &[&["debug", pane], args].concat());
    poll("the debug session is ready", || {
        std::fs::read_to_string(&debug.err)
            .unwrap()
            .contains(" on ")
    });
    debug
}

const VIEW: &str = "on mac, shown, 1180x764, dark";

#[test]
fn looks_print_the_view_the_value_the_console_and_the_picture() {
    let s = start(&[]);
    let pane = paged(&s);
    let blank = s.pane("exec cat");
    let ko = |args: &[&str]| page(&s, args);
    assert_eq!(
        failed(&ko(&["eval", &pane, "return 1"])),
        "ko page eval: no attached client can show a page (attached: none)"
    );
    assert_eq!(code(&ko(&["eval", "tab_1", "x"])), 124);
    assert_eq!(code(&ko(&["send", &pane, "{\"id\":1}"])), 124);
    let mut app = client(&s, "inspect", "mac", Some(&pane), true);
    app.report(&s, &pane, page_view("loaded"));
    let id = app.id.clone();
    let _phone = client(&s, "show", "far", None, false);
    inspected(&s, vec![app], || {
        let eval = |script: &str| ko(&["eval", &pane, script]);
        let title = eval("return document.title");
        assert_eq!(title.stderr, format!("{id} {VIEW}\n"));
        assert_eq!(lines(&title), [json!("Kido")]);
        assert_eq!(lines(&eval("return big")), [json!("b".repeat(3 * CHUNK))]);
        assert_eq!(lines(&eval("undefined")), [Value::Null]);
        assert_eq!(failed(&eval("throw 1")), "ko page eval: Error: boom");
        assert_eq!(
            failed(&eval("syntax(")),
            "ko page eval: SyntaxError: Unexpected token"
        );
        let console = lines(&ko(&["console", &pane]));
        assert_eq!(
            console.iter().map(|line| &line["text"]).collect::<Vec<_>>(),
            ["early", "late"]
        );

        let file = s.scratch.join("page.png");
        let picture = ko(&["picture", &pane, file.to_str().unwrap(), "--client", &id]);
        assert_eq!(
            (code(&picture), picture.stderr.as_str()),
            (0, format!("{id} {VIEW}\n").as_str())
        );
        assert_eq!(std::fs::read(&file).unwrap(), b"\x89PNG bytes");
        assert_eq!(
            failed(&ko(&["picture", &blank, file.to_str().unwrap()])),
            format!("ko page picture: {blank} has no page")
        );

        let table = ko(&["list", &pane]).ok();
        let rows: Vec<Vec<&str>> = table
            .lines()
            .map(|line| line.split_whitespace().collect())
            .collect();
        assert_eq!(
            rows[1],
            [
                pane.as_str(),
                &id,
                "kido",
                "mac",
                "yes",
                "shown",
                "1180x764",
                "-"
            ]
        );
        assert_eq!(rows[2][3..8], ["far", "no", "hidden,", "not", "loaded"]);
    });
}

#[test]
fn a_debug_session_serves_separate_commands_in_and_out_of_a_pause() {
    let s = start(&[]);
    let pane = paged(&s);
    let mut app = client(&s, "inspect", "mac", Some(&pane), true);
    app.report(&s, &pane, page_view("loaded"));
    let id = app.id.clone();
    let send = |args: &[&str]| page(&s, &[&["send", &pane], args].concat());
    let methods = |run: &Run| -> Vec<String> {
        lines(run)
            .iter()
            .map(|line| line["method"].as_str().unwrap_or("reply").to_owned())
            .collect()
    };
    let enable = r#"{"method":"Debugger.enable"}"#;
    let mut early = spawned(&s, "early", &["send", &pane, enable, "--client", &id]);
    poll("the early send looks for a session", || {
        s.scratch.join("ko-page").exists()
    });
    assert!(entry(&s, &pane, &id).get("session").is_none());
    let mut unanswered = spawned(&s, "unanswered", &["debug", &pane]);
    app.ws.event("page_ask");
    unanswered.child.signal(Signal::Term).unwrap();
    assert_eq!(
        unanswered.child.wait(DEADLINE),
        Some(Exit::Signaled(Signal::Term.number()))
    );
    poll("the view is free", || {
        entry(&s, &pane, &id).get("session").is_none()
    });
    let mut held = spawned(&s, "debug", &["debug", &pane]);
    poll("the server has the session", || {
        entry(&s, &pane, &id).get("session").is_some()
    });
    let mut waiting = [
        spawned(&s, "eval", &["eval", &pane, "return document.title"]),
        spawned(&s, "console", &["console", &pane]),
    ];
    let inspected_by = format!("{id}'s view of {pane} is inspected by a caller outside a pane");
    assert_eq!(
        failed(&page(&s, &["eval", &pane, "return 1", "--for", "1"])),
        format!("ko page eval: {inspected_by}")
    );
    for look in &mut waiting {
        assert_eq!(look.child.wait(Duration::ZERO), None, "{look:?}");
    }
    inspected(&s, vec![app], || {
        for look in &mut waiting {
            assert_eq!(look.child.wait(DEADLINE), Some(Exit::Exited(0)), "{look:?}");
            assert_eq!(
                std::fs::read_to_string(&look.err).unwrap(),
                format!("{id} {VIEW}\n")
            );
        }
        let [title, messages] = waiting.map(|look| std::fs::read_to_string(look.out).unwrap());
        assert_eq!(title, "\"Kido\"\n");
        assert_eq!(messages.lines().count(), 2, "{messages}");
        assert_eq!(held.child.wait(Duration::ZERO), None, "the session is held");
        assert_eq!(early.child.wait(DEADLINE), Some(Exit::Exited(0)));
        assert_eq!(
            [&early.err, &early.out].map(|file| std::fs::read_to_string(file).unwrap()),
            [format!("{id} {VIEW}\n"), "{\"result\":{}}\n".to_owned()]
        );
        let missing = send(&[r#"{"method":"No.such"}"#]);
        assert_eq!(
            failed(&missing),
            "ko page send: No.such: 'No' domain was not found"
        );
        assert!(missing.stdout.starts_with("{\"error\":"), "{missing:?}");

        let console = |expected: &[&str]| {
            let run = page(&s, &["console", &pane]);
            let texts: Vec<Value> = lines(&run)
                .iter()
                .map(|line| line["text"].clone())
                .collect();
            assert_eq!(texts, expected);
        };
        console(&["early", "late"]);
        assert_eq!(
            methods(&send(&[r#"{"method":"Console.enable"}"#])),
            ["Console.messageAdded", "Console.messageAdded", "reply"]
        );
        console(&["early", "late"]);
        assert_eq!(methods(&send(&[])), Vec::<String>::new());
        let eval = |script: &str| page(&s, &["eval", &pane, script, "--for", "1"]);
        assert_eq!(failed(&eval("throw 1")), "ko page eval: Error: boom");
        console(&["early", "late"]);
        assert_eq!(lines(&eval("log(1)")), [json!("Kido")]);
        assert_eq!(methods(&send(&[])), ["Console.messageAdded"]);

        for step in [
            r#"{"method":"Debugger.setBreakpointsActive","params":{"active":true}}"#,
            r#"{"method":"Debugger.setBreakpointByUrl","params":{"url":"http://127.0.0.1:49172/app.js","lineNumber":4}}"#,
        ] {
            assert_eq!(methods(&send(&[step])), ["reply"]);
        }
        let waits = "ko page eval: no answer in 1 s: the page is paused at a breakpoint, and a promise can wait until it resumes";
        assert_eq!(failed(&eval("hit()")), waits);
        assert_eq!(
            lines(&eval("return document.title")),
            [json!("paused title")]
        );
        assert_eq!(lines(&eval("return object")), [json!({"a": 1})]);
        assert_eq!(
            lines(&eval("return Promise.resolve(document.title)")),
            [json!("Kido")]
        );
        assert_eq!(failed(&eval("return Promise.race([pending])")), waits);
        let paused = send(&["--until", "Debugger.paused"]);
        assert_eq!(methods(&paused), ["Debugger.paused"]);
        assert_eq!(
            lines(&paused)[0]["params"]["callFrames"][1]["functionName"],
            "outer"
        );
        assert_eq!(
            lines(&send(&[
                &json!({"method": "Debugger.evaluateOnCallFrame", "params": {"callFrameId": FRAME, "expression": "x"}}).to_string()
            ])),
            [
                json!({"result": {"result": {"type": "string", "value": "1:1:0"}, "wasThrown": false}})
            ]
        );
        let file = s.scratch.join("paused.png");
        page(&s, &["picture", &pane, file.to_str().unwrap()]);
        assert_eq!(std::fs::read(&file).unwrap(), b"\x89PNG bytes");

        let step = send(&[
            r#"{"method":"Debugger.stepOver"}"#,
            "--until",
            "Debugger.paused",
        ]);
        assert_eq!(methods(&step), ["reply", "Debugger.paused"]);
        assert!(step.stdout.contains("\"lineNumber\":5"), "{step:?}");
        assert_eq!(
            methods(&send(&[
                r#"{"method":"Debugger.resume"}"#,
                "--until",
                "Debugger.resumed"
            ])),
            ["reply", "Debugger.resumed"]
        );
        assert_eq!(
            failed(&send(&["--until", "Debugger.paused", "--for", "1"])),
            "ko page send: no Debugger.paused in 1 s"
        );

        assert_eq!(
            failed(&send(&[r#"{"method":"Debugger.stepOver"}"#])),
            "ko page send: Debugger.stepOver: Must be paused"
        );
        assert_eq!(methods(&send(&[r#"{"method":"Page.enable"}"#])), ["reply"]);
        let reload = send(&[
            r#"{"method":"Page.reload"}"#,
            "--until",
            "Page.loadEventFired",
        ]);
        let mut seen = methods(&reload);
        seen.sort();
        assert_eq!(
            seen,
            [
                "Debugger.globalObjectCleared",
                "Page.frameNavigated",
                "Page.loadEventFired",
                "reply"
            ]
        );
        console(&[]);
        assert_eq!(
            failed(&send(&[r#"{"method":"Test.navigates"}"#])),
            "ko page send: the page moved to another process; run the command again"
        );
        assert_eq!(lines(&eval("return document.title")), [json!("Kido")]);

        let socket = sockets(&s).remove(0);
        let mut slow = UnixStream::connect(&socket).unwrap();
        slow.write_all(b"{\"seconds\":10,\"command\":{\"type\":\"send\",\"call\":{\"method\":\"Test.big\"}}}\n")
            .unwrap();
        let mut view = [0; 1];
        slow.read_exact(&mut view).unwrap();
        let odd = send(&[r#"{"method":"Test.odd"}"#]);
        assert_eq!(
            (code(&odd), odd.stdout),
            (0, format!("{ODD}\n{{\"result\":{{}}}}\n"))
        );
        assert!(
            std::fs::read_to_string(&held.err)
                .unwrap()
                .contains("skipped an inspector message that does not decode")
        );
        drop(slow);

        let second = page(&s, &["debug", &pane]);
        assert_eq!(failed(&second), format!("ko page debug: {inspected_by}"));
        held.child.signal(Signal::Term).unwrap();
        assert_eq!(held.child.wait(DEADLINE), Some(Exit::Exited(0)));
        poll("the stopped session leaves the view", || {
            entry(&s, &pane, &id).get("session").is_none()
        });
        assert_eq!(
            failed(&send(&["--for", "1"])),
            format!("ko page send: no debug session for {pane}; start ko page debug")
        );
        let log = std::fs::read_to_string(&held.out).unwrap();
        let mut counts = BTreeMap::new();
        for line in log.lines().filter(|line| *line != ODD) {
            let line: Value = serde_json::from_str(line).unwrap();
            *counts
                .entry(line["method"].as_str().unwrap().to_owned())
                .or_insert(0) += 1;
        }
        assert_eq!(
            counts,
            BTreeMap::from([
                ("Console.messageAdded".to_owned(), 3),
                ("Debugger.globalObjectCleared".to_owned(), 1),
                ("Debugger.paused".to_owned(), 2),
                ("Debugger.resumed".to_owned(), 1),
                ("Page.frameNavigated".to_owned(), 1),
                ("Page.loadEventFired".to_owned(), 1),
            ])
        );

        let mut look = s
            .dial_ws(&format!("/page_views/{pane}/inspect"), None, 101)
            .unwrap();
        look.event("ready");
        // Only a refused debug looks for a holder, and that removes the socket of a dead one.
        drop(UnixListener::bind(&socket).unwrap());
        let mut later = spawned(&s, "later", &["debug", &pane]);
        poll("the look's view refuses the debug session", || {
            !socket.exists()
        });
        assert_eq!(later.child.wait(Duration::ZERO), None, "{later:?}");
        drop(look);
        poll("the debug session is ready after the look", || {
            std::fs::read_to_string(&later.err).unwrap() == format!("{id} {VIEW}\n")
        });
        assert_eq!(methods(&send(&[enable])), ["reply"]);
        later.child.signal(Signal::Term).unwrap();
        assert_eq!(later.child.wait(DEADLINE), Some(Exit::Exited(0)));
    });
}

#[test]
fn debug_sessions_of_two_views_need_a_name_and_each_ends_with_its_reason() {
    let s = start(&[]);
    let pane = paged(&s);
    let apps: Vec<Client> = ["mac", "mini"]
        .into_iter()
        .map(|device| {
            let mut app = client(&s, "inspect", device, Some(&pane), true);
            app.report(&s, &pane, page_view("loaded"));
            app
        })
        .collect();
    let ids: Vec<String> = apps.iter().map(|app| app.id.clone()).collect();
    inspected(&s, apps, || {
        let unnamed = page(&s, &["debug", &pane]);
        assert!(failed(&unnamed).contains("has 2 loaded page views; name one: "));
        let mut idle = debug(&s, "idle", &pane, &["--client", &ids[0], "--idle", "2"]);
        let mut resumed = debug(&s, "resumed", &pane, &["--client", &ids[1]]);
        let modes: Vec<u32> = sockets(&s)
            .iter()
            .map(|path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777)
            .collect();
        assert_eq!(modes, [0o600, 0o600]);
        let send = |args: &[&str]| page(&s, &[&["send", &pane], args].concat());
        assert_eq!(
            failed(&send(&[])),
            format!(
                "ko page send: {pane} has 2 debug sessions; name one with --client: {}, {}",
                ids[0], ids[1]
            )
        );
        send(&["--client", &ids[1], r#"{"method":"Test.userResumes"}"#]);
        assert_eq!(resumed.child.wait(DEADLINE), Some(Exit::Exited(1)));
        assert_eq!(
            std::fs::read_to_string(&resumed.err)
                .unwrap()
                .lines()
                .last(),
            Some(format!("ko page debug: the user resumed {pane}'s page").as_str())
        );
        assert_eq!(idle.child.wait(DEADLINE), Some(Exit::Exited(0)));
        assert_eq!(
            std::fs::read_to_string(&idle.err).unwrap().lines().last(),
            Some("ko page debug: ended after 2 s with no command")
        );
        assert_eq!(sockets(&s), Vec::<PathBuf>::new());
        poll("both sessions are over", || {
            ids.iter()
                .all(|id| entry(&s, &pane, id).get("session").is_none())
        });
    });
}
