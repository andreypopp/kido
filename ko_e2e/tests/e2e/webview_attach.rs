use std::collections::{BTreeMap, BTreeSet};
use std::os::fd::AsFd;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::{fs, io};

use ko_wire::ids::PaneToken;
use ko_wire::protocol::webview::{AttachStub, ServeStatus};
use ko_wire::protocol::{self, Snapshot, Surface};
use serde_json::{Value, json};

use crate::harness::{
    Child, DEADLINE, Run, Server, code, ko, ko_command, poll, quote, run_ko, start, text_of,
};

#[derive(Debug)]
struct Fake {
    root: PathBuf,
    program: PathBuf,
}

impl Fake {
    fn new(s: &Server) -> Self {
        let root = s.scratch.join("app");
        fs::create_dir(&root).unwrap();
        let program = root.join("ko-app-host");
        symlink(env!("CARGO_BIN_EXE_ko-fake"), &program).unwrap();
        Self { root, program }
    }

    fn env(&self) -> [(&str, &str); 4] {
        [
            ("XDG_RUNTIME_DIR", text_of(&self.root)),
            ("KO_ATTACH_MARK", "pane-only"),
            ("KO_HOST_MARK", "named"),
            ("SHELL", "/bin/sh"),
        ]
    }

    fn window(&self, key: &str) -> Value {
        let env: Vec<_> = self
            .env()
            .into_iter()
            .map(|(name, value)| json!({"name":name,"value":value}))
            .collect();
        json!({"tree":{"pane":{"new":{
            "cwd": self.root,
            "env": env,
            "command": {"type":"page","argv":[ko(),"webview","attach","--key",key,"--host-env","KO_HOST_MARK","--program",self.program,"--","wait"]}
        }}}})
    }

    fn hosts(&self) -> Vec<Value> {
        fs::read_dir(self.root.join("ko-app"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.is_file()
                    && path
                        .file_name()
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .starts_with("host-")
            })
            .map(|path| serde_json::from_slice(&fs::read(path).unwrap()).unwrap())
            .collect()
    }

    fn trees(&self, host: &Value) -> PathBuf {
        self.root
            .join("ko-app")
            .join(host["pid"].as_u64().unwrap().to_string())
    }

    fn command(
        &self,
        s: &Server,
        pane: Option<&str>,
        key: &str,
        program: &Path,
        script: &[&str],
    ) -> (Vec<Vec<u8>>, Vec<String>) {
        let (mut env, argv) = ko_command(
            s,
            pane,
            &[
                "webview",
                "attach",
                "--key",
                key,
                "--program",
                text_of(program),
            ],
        );
        for (name, value) in self.env() {
            env.retain(|pair| !pair.starts_with(format!("{name}=").as_bytes()));
            env.push(format!("{name}={value}").into_bytes());
        }
        let mut argv = argv;
        argv.push("--".into());
        argv.extend(script.iter().map(|arg| (*arg).to_owned()));
        (env, argv)
    }

    fn run(
        &self,
        s: &Server,
        pane: Option<&str>,
        key: &str,
        program: &Path,
        script: &[&str],
    ) -> Run {
        let (env, argv) = self.command(s, pane, key, program, script);
        run_ko(
            &s.scratch,
            &env,
            &argv.iter().map(String::as_str).collect::<Vec<_>>(),
            "",
        )
    }
}

fn pane_ids(snapshot: Value, session: usize) -> Vec<String> {
    let snapshot: Snapshot = serde_json::from_value(snapshot).unwrap();
    snapshot
        .layout
        .open_sessions()
        .nth(session)
        .unwrap()
        .panes()
        .into_iter()
        .map(|pane| pane.to_string())
        .collect()
}

fn tree(s: &Server, pane: &str) -> String {
    s.wait_row(pane, "page serve stream", |row| {
        row["surface"]["serving"] == true
    });
    let (_client, welcome) = s.client(None);
    let (status, body) = s.exchange(
        "GET",
        &format!("/panes/{pane}/webview/"),
        &s.client_headers(welcome["client"].as_str().unwrap()),
        b"",
    );
    assert_eq!(status, 200);
    String::from_utf8(body).unwrap()
}

#[test]
fn webview_attach_shares_one_host_in_a_session() {
    let s = start(&[]);
    let fake = Fake::new(&s);
    let panes = pane_ids(
        s.edit(|layout| {
            layout["sessions"] = json!([{"name":"shared", "windows": vec![fake.window("k"); 4]}]);
        }),
        0,
    );
    let replies: BTreeMap<_, _> = panes.iter().map(|pane| (pane, tree(&s, pane))).collect();
    let hosts = fake.hosts();
    assert_eq!(hosts.len(), 1);
    let host = &hosts[0];
    assert_eq!(host["argv"][0], text_of(&fake.program));
    assert_eq!(host["argv"].as_array().unwrap().len(), 2);
    let socket = host["argv"][1]
        .as_str()
        .unwrap()
        .strip_prefix("--ko-host=")
        .unwrap();
    assert_eq!(
        Path::new(socket).parent(),
        Some(fake.root.join("ko-app").as_path())
    );
    for key in ["KO_PANE", "KO_PANE_TOKEN", "KO_SOCKET", "KO_ATTACH_MARK"] {
        assert_eq!(host["env"].get(key), None, "{key}");
    }
    assert_eq!(host["env"]["KO_HOST_MARK"], "named");
    let events = fake.trees(host);
    let mut seen = BTreeSet::new();
    let mut first = None;
    for n in 1..=4 {
        let AttachStub::Attach {
            args,
            cwd,
            env,
            pid,
        } = protocol::decode(&fs::read(events.join(format!("attach-{n}.json"))).unwrap()).unwrap()
        else {
            panic!("expected attach record")
        };
        assert_eq!(args, ["wait"]);
        assert_eq!(Path::new(&cwd), fake.root.canonicalize().unwrap());
        assert_eq!(env["KO_ATTACH_MARK"], "pane-only");
        let pane = &env["KO_PANE"];
        assert_eq!(s.row(pane)["pid"], pid);
        let token = &env["KO_PANE_TOKEN"];
        let _: PaneToken = token.parse().unwrap();
        let (mut env, argv) = ko_command(&s, None, &["api", "/layout"]);
        env.extend([
            format!("KO_SOCKET={}", s.dir.join("socket").display()).into_bytes(),
            format!("KO_PANE={pane}").into_bytes(),
            format!("KO_PANE_TOKEN={token}").into_bytes(),
        ]);
        run_ko(
            &s.scratch,
            &env,
            &argv.iter().map(String::as_str).collect::<Vec<_>>(),
            "",
        )
        .ok();
        seen.insert(pane.clone());
        if n == 1 {
            first = Some(pane.clone());
        }
        assert_eq!(replies[&pane], format!("tree {n}"));
        poll("page surface and support relayed", || {
            fs::read_to_string(events.join(format!("status-{n}"))).is_ok_and(|text| {
                matches!(
                    text.lines()
                        .map(|line| protocol::decode::<AttachStub>(line.as_bytes()).ok())
                        .collect::<Vec<_>>()
                        .as_slice(),
                    [
                        Some(AttachStub::Status(ServeStatus::Surface {
                            surface: Surface::Page { .. }
                        })),
                        Some(AttachStub::Status(ServeStatus::Supported {
                            supported: false
                        })),
                        ..
                    ]
                )
            })
        });
    }
    assert_eq!(seen, panes.iter().cloned().collect());
    let other = pane_ids(
        s.edit(|layout| {
            layout["sessions"]
                .as_array_mut()
                .unwrap()
                .push(json!({"name":"other", "windows":[fake.window("k")]}));
        }),
        1,
    );
    assert_eq!(tree(&s, &other[0]), "tree 1");
    assert_eq!(fake.hosts().len(), 2);
    let same_session = pane_ids(
        s.edit(|layout| {
            layout["sessions"][0]["windows"]
                .as_array_mut()
                .unwrap()
                .push(fake.window("other"));
        }),
        0,
    );
    assert_eq!(tree(&s, same_session.last().unwrap()), "tree 1");
    assert_eq!(fake.hosts().len(), 3);
    let first = first.unwrap();
    s.delete(&format!("/panes/{first}")).ok();
    poll("first tree ended", || events.join("ended-1").exists());
    let sibling = panes.iter().find(|pane| **pane != first).unwrap();
    assert_eq!(tree(&s, sibling), replies[&sibling]);
}

#[test]
fn webview_attach_retries_before_admission() {
    let s = start(&[]);
    let fake = Fake::new(&s);
    let pane = s.token_pane("exec cat");
    let run = fake.run(
        &s,
        Some(&pane),
        "drop",
        &fake.program,
        &["drop", "output:admitted", "exit:0:"],
    );
    assert_eq!(run.ok(), "admitted");
    assert_eq!(fake.hosts().len(), 2);
}

#[test]
fn webview_attach_relays_exit_restart_and_death() {
    let s = start(&[]);
    let fake = Fake::new(&s);
    assert_eq!(
        fake.run(&s, None, "no-pane", &fake.program, &[]).error(6),
        "ko webview attach: requires a pane identity\n"
    );
    let pane = s.token_pane("exec cat");
    let run = fake.run(
        &s,
        Some(&pane),
        "exit",
        &fake.program,
        &["output:hi", "exit:3:bye"],
    );
    assert_eq!(code(&run), 3);
    assert_eq!(run.stdout, "hi");
    assert_eq!(run.stderr, "bye\n");
    let pane = s.token_pane("exec cat");
    let (mut env, argv) = fake.command(&s, Some(&pane), "restart", &fake.program, &["restart:a,b"]);
    env.push(b"OLD=1".to_vec());
    assert_eq!(
        run_ko(
            &s.scratch,
            &env,
            &argv.iter().map(String::as_str).collect::<Vec<_>>(),
            "",
        )
        .ok(),
        "ARGS:a b\nMARK:restarted\nOLD:None\n"
    );
    let pane = s.token_pane("exec cat");
    let death = fake
        .run(&s, Some(&pane), "die", &fake.program, &["die"])
        .error(1);
    assert!(
        death.starts_with("ko webview attach: the shared program ended without an exit record:"),
        "{death}"
    );
    assert!(death.ends_with("fake host died\n"), "{death}");
    let bad = fake
        .run(&s, Some(&pane), "missing", Path::new("/nonexistent"), &[])
        .error(1);
    assert!(bad.contains("was not found on the login PATH"), "{bad}");

    let pane = s.token_pane("exec cat");
    let run = fake.run(
        &s,
        Some(&pane),
        "drain-exit",
        &fake.program,
        &["drain-exit"],
    );
    assert_eq!(
        code(&run),
        4,
        "{}",
        run.stderr.chars().take(100).collect::<String>()
    );
    assert_eq!(run.stdout, "");
    assert_eq!(run.stderr, format!("{}\n", "x".repeat(16 * 1024)));
}

#[test]
fn webview_attach_stdin_ends_a_page_before_the_host_sends_its_socket() {
    let s = start(&[]);
    let fake = Fake::new(&s);
    let token = s.scratch.join("page-token");
    let pane = s.new_pane(json!({"command":{"type":"page","argv":["/bin/sh","-c",
        format!("printf '%s' \"$KO_PANE_TOKEN\" > {}; exec cat", quote(text_of(&token)))
    ]}}));
    poll("page token ready", || {
        fs::read_to_string(&token).is_ok_and(|value| !value.is_empty())
    });
    let (mut env, argv) = fake.command(&s, None, "hold-socket", &fake.program, &["hold-socket"]);
    env.extend([
        format!("KO_SOCKET={}", s.dir.join("socket").display()).into_bytes(),
        format!("KO_PANE={pane}").into_bytes(),
        format!("KO_PANE_TOKEN={}", fs::read_to_string(&token).unwrap()).into_bytes(),
    ]);
    let (input, keep) = io::pipe().unwrap();
    let output = fs::File::create(s.scratch.join("stub-stderr")).unwrap();
    let mut stub = Child::spawn(
        &ko(),
        &argv.iter().map(String::as_str).collect::<Vec<_>>(),
        &env,
        &[(input.as_fd(), 0), (output.as_fd(), 2)],
    );
    let mut events = None;
    poll(
        "host has the attach record but has not sent the socket",
        || {
            let Ok(entries) = fs::read_dir(fake.root.join("ko-app")) else {
                return false;
            };
            events = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .find(|path| path.join("attach-1.json").is_file());
            events.is_some()
        },
    );
    s.delete(&format!("/panes/{pane}")).ok();
    drop(keep);
    assert_eq!(
        stub.wait(DEADLINE),
        Some(ko_sys::pid::Exit::Exited(0)),
        "{:?}",
        fs::read_to_string(s.scratch.join("stub-stderr"))
    );
    poll("tree ended without sending a socket", || {
        events.as_ref().unwrap().join("ended-1").is_file()
    });
}

#[test]
fn webview_attach_enters_and_leaves_a_terminal_pane() {
    let s = start(&[]);
    let fake = Fake::new(&s);
    let pane = s.shell_pane();
    let env = fake
        .env()
        .map(|(key, value)| format!("{key}={}", quote(value)))
        .join(" ");
    s.text(
        &pane,
        &format!(
            "{env} {} webview attach --key terminal --program {} -- show:/p wait\n",
            quote(text_of(&ko())),
            quote(text_of(&fake.program))
        ),
    );
    s.wait_row(&pane, "terminal page shown", |row| {
        row["surface"]["webview"]["page"]["path"] == "/p"
    });
    let events = fake.trees(&fake.hosts()[0]);
    s.text(&pane, "\x03");
    s.wait_row(&pane, "terminal page left", |row| {
        row["surface"]["webview"]["page"].is_null()
    });
    poll("terminal tree ended", || events.join("ended-1").exists());
}
