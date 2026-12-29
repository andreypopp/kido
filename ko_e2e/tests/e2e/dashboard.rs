use std::fs;
use std::os::fd::AsFd;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use ko_wire::ids::{Instance, SessionId};
use serde_json::{Value, json};

use crate::harness::{Dir, Server, ko, poll, quote, start, start_with, text_of, which};

fn admission(node: &Path, gate: &Path) -> Vec<PathBuf> {
    vec![
        env!("CARGO_BIN_EXE_ko-fake").into(),
        "dashboard-admit".into(),
        ko(),
        node.into(),
        gate.into(),
    ]
}

fn gate() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../webview/app/dashboard-gate.ts")
}

fn lock_file(s: &Server) -> PathBuf {
    let layout = s.ko(&["layout"], "").json();
    session_lock(&instance(s), &layout["layout"]["sessions"][0]["id"])
}

fn instance(s: &Server) -> Instance {
    let version = s.ko(&["api", "/version"], "").json();
    serde_json::from_value(version["instance"].clone()).unwrap()
}

fn session_lock(instance: &Instance, session: &Value) -> PathBuf {
    let session: SessionId = serde_json::from_value(session.clone()).unwrap();
    PathBuf::from(format!(
        "/tmp/koapp-{}/{instance}-{session}.lock",
        ko_sys::sock::uid()
    ))
}

#[test]
fn dashboard_terminal_consent_and_external_grant() {
    let s = start(&[]);
    let project = s.scratch.join("project");
    fs::create_dir(&project).unwrap();
    let state = s.dir.canonicalize().unwrap();
    let node = which("node").expect("dashboard admission needs Node 24");
    let launch = |argv: Vec<PathBuf>| {
        s.new_pane(json!({
            "cwd":project, "close":"keep",
            "env":[{"name":"XDG_STATE_HOME", "value":state}],
            "command":{"type":"argv", "argv":argv}
        }))
    };
    let shell = |script: &str| {
        let mut argv = vec!["/bin/sh".into(), "-c".into(), script.into(), "sh".into()];
        argv.extend(admission(&node, &gate()));
        launch(argv)
    };
    let noncanonical = shell(r#"stty -icanon && exec "$@""#);
    s.screen_has(&noncanonical, "dashboard-refused:permission denied");
    for answer in ["\n", "o\x04"] {
        let pane = launch(admission(&node, &gate()));
        s.screen_has(&pane, "[o] Once");
        s.text(&pane, answer);
        s.screen_has(&pane, "dashboard-cancelled");
    }
    let oversized = shell(r#""$@"; IFS= read -r line; printf 'NEXT=<%s>\n' "$line""#);
    s.screen_has(&oversized, "[o] Once");
    s.text(&oversized, &format!("{}suffix\nnext\n", "x".repeat(128)));
    s.screen_has(&oversized, "dashboard-cancelled");
    s.screen_has(&oversized, "NEXT=<next>");

    let external = s.scratch.join("external");
    fs::create_dir(&external).unwrap();
    let driver = s.scratch.join("other-root.sh");
    fs::write(
        &driver,
        format!(
            "cd {} || exit 1\nexec {} {}\n",
            quote(text_of(&external)),
            quote(text_of(&node)),
            quote(text_of(&gate()))
        ),
    )
    .unwrap();
    let wrong = launch(admission(Path::new("/bin/sh"), &driver));
    s.screen_has(&wrong, "[o] Once");
    s.text(&wrong, "o\n");
    s.screen_has(&wrong, "dashboard-refused:invalid data");

    fs::create_dir(project.join(".koapp")).unwrap();
    symlink(&external, project.join(".koapp/services")).unwrap();
    let reliable = fs::metadata(&project)
        .unwrap()
        .created()
        .is_ok_and(|birth| birth > std::time::UNIX_EPOCH);
    let pane = launch(admission(&node, &gate()));
    if reliable {
        s.screen_has(&pane, "[a] Always");
        s.text(&pane, "a\n");
    } else {
        s.screen_has(&pane, "Always is unavailable");
        s.text(&pane, "o\n");
    }
    s.screen_has(&pane, "Its modules and future edits");
    s.text(&pane, "o\n");
    s.screen_has(
        &pane,
        &format!(
            "dashboard-external:{}",
            external.canonicalize().unwrap().display()
        ),
    );
    let reopened = launch(admission(&node, &gate()));
    if !reliable {
        s.screen_has(&reopened, "[o] Once");
        s.text(&reopened, "o\n");
    }
    s.screen_has(&reopened, "Its modules and future edits");
    s.text(&reopened, "\n");
    s.screen_has(&reopened, "dashboard-cancelled");
    fs::remove_file(lock_file(&s)).unwrap();
}

fn dashboard_args() -> Vec<PathBuf> {
    let launcher = Path::new(env!("CARGO_MANIFEST_DIR")).join("../webview/app/bin/koapp");
    vec![launcher, "dashboard".into()]
}

fn dashboard_pane(
    s: &Server,
    project: &Path,
    session: Option<&Value>,
    args: Vec<PathBuf>,
) -> Value {
    let run = r#"
        "$@"; printf 'DASHBOARD-DONE-1=%s\n' "$?"
        if IFS= read -r line && [ "$line" = 'again' ]; then
            printf '\033[2J\033[HDASHBOARD-AGAIN\n'
            "$@"; printf 'DASHBOARD-DONE-2=%s\n' "$?"
        fi
        exec cat
    "#;
    let argv: Vec<_> = ["/bin/sh", "-c", run, "sh"]
        .into_iter()
        .map(PathBuf::from)
        .chain(args)
        .collect();
    crate::panes::post(
        s,
        None,
        "/panes",
        &json!({"session": session, "cwd": project, "command":{"type":"argv", "argv":argv}}),
    )
}

#[test]
fn dashboard_live_launch_lifetime_and_no_replay() {
    let node = which("node").expect("dashboard needs Node 24 or later");
    let scratch = Dir::new("ko-dash-path-");
    let project = scratch.join("live-project");
    let fake_bin = project.join("node_modules/.bin");
    fs::create_dir_all(&fake_bin).unwrap();
    let fake = fake_bin.join("node");
    fs::write(&fake, "#!/bin/sh\n: > path-node-ran\nexit 1\n").unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o700)).unwrap();
    let path = format!(
        "{}:{}:{}:/usr/bin:/bin",
        fake_bin.display(),
        ko().canonicalize().unwrap().parent().unwrap().display(),
        node.canonicalize().unwrap().parent().unwrap().display()
    );
    let mut s = start_with(Path::new("/bin/sh"), &[("PATH", &path)], &[]);
    let instance = instance(&s);
    let initial = dashboard_pane(&s, &project, None, dashboard_args());
    let cancelled = initial["pane"].as_str().unwrap();
    let session = &initial["session"];
    s.screen_has(cancelled, "[o] Once");
    s.text(cancelled, "\n");
    s.screen_has(cancelled, "DASHBOARD-DONE-1");
    assert_eq!(s.row(cancelled)["surface"]["webview"], Value::Null);
    assert!(!project.join(".koapp").exists());
    assert!(!project.join("path-node-ran").exists());

    let apps = project.join(".koapp/apps");
    fs::create_dir_all(apps.join("todo")).unwrap();
    let single = apps.join("todo.ts");
    let single_source = "document.body.textContent = 'DASHBOARD_SINGLE_APP';";
    fs::write(&single, single_source).unwrap();
    fs::write(
        apps.join("todo/page.ts"),
        "document.body.textContent = 'DASHBOARD_DIRECTORY_APP';",
    )
    .unwrap();
    fs::write(
        apps.join("todo/app.json"),
        r#"{"name":"Todo list","description":"Real project app"}"#,
    )
    .unwrap();

    let made = dashboard_pane(&s, &project, Some(session), dashboard_args());
    let owner = made["pane"].as_str().unwrap();
    s.delete(&format!("/panes/{cancelled}")).ok();
    let lock = session_lock(&instance, session);
    let mut client = s.ws("/client");
    client.send(&json!({
        "type":"hello","program":"ko","device":"dashboard","remote":false,"webview":"inspect",
        "focused":false,"sizing":{"type":"disabled"}
    }));
    let welcome = client.welcome();
    let headers = s.client_headers(welcome["client"].as_str().unwrap());
    let enter = |s: &Server, pane: &str| {
        s.screen_has(pane, "[o] Once");
        s.text(pane, "o\n");
        s.wait_row(pane, "dashboard document and serve stream", |row| {
            let view = &row["surface"]["webview"];
            view["page"]["path"] == "/" && view["serving"] == true
        });
        let (status, body) = s.exchange("GET", &format!("/panes/{pane}/webview/"), &headers, b"");
        assert_eq!(status, 200);
        let html = String::from_utf8(body).unwrap();
        assert!(html.contains("<title>Dashboard</title>"));
        html.split_once("const __APP_BUILD__ = \"")
            .unwrap()
            .1
            .split_once('"')
            .unwrap()
            .0
            .to_owned()
    };
    let rpc = |s: &Server, pane: &str, build: &str, name: &str, args: &[u8]| {
        let mut headers = headers.clone();
        headers.push(("X-App-Build".into(), build.into()));
        headers.push(("Content-Type".into(), "application/json".into()));
        s.send_request(
            "POST",
            &format!("/panes/{pane}/webview/@rpc/{name}"),
            &headers,
            args,
        )
    };
    let rpc_status = |s: &Server, pane: &str, build: &str, name: &str, args: &[u8]| {
        let mut reply = rpc(s, pane, build, name, args);
        s.read_head(&mut reply, &mut Vec::new()).status
    };
    let app = |s: &Server, pane: &str, marker: &str| {
        s.wait_row(pane, "child app serves its document", |row| {
            row["surface"]["serving"] == true
        });
        let (status, body) = s.exchange("GET", &format!("/panes/{pane}/webview/"), &headers, b"");
        assert_eq!(status, 200);
        assert!(String::from_utf8(body).unwrap().contains(marker));
    };
    let build = enter(&s, owner);
    let storage = project.join(".koapp");
    assert!(storage.join("db").is_file());
    assert_eq!(
        fs::metadata(storage.join("db"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert!(matches!(
        fs::File::open(&storage).unwrap().try_lock(),
        Err(fs::TryLockError::WouldBlock)
    ));
    let competing = dashboard_pane(&s, &project, None, dashboard_args());
    assert_ne!(competing["session"], *session);
    let other = competing["pane"].as_str().unwrap();
    s.screen_has(other, "[o] Once");
    s.text(other, "o\n");
    s.screen_has(other, "DASHBOARD-DONE-1=1");
    assert_eq!(s.row(other)["surface"]["webview"], Value::Null);
    let other_lock = session_lock(&instance, &competing["session"]);
    fs::File::open(&other_lock).unwrap().try_lock().unwrap();
    s.delete(&format!("/panes/{other}")).ok();
    fs::remove_file(other_lock).unwrap();
    let before = s.doc()["layout"].clone();
    let (status, body) = s.read_reply(rpc(&s, owner, &build, "dashboard/snapshot", b"[]"));
    assert_eq!(status, 200);
    let inventory: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        inventory["apps"],
        json!([
            {"id":"todo","kind":"directory","name":"Todo list","description":"Real project app"},
            {"id":"todo.ts","kind":"file","name":"todo","description":""}
        ])
    );
    assert_eq!(inventory["services"]["kind"], "unavailable");
    assert_eq!(inventory["issues"], json!([]));
    assert_eq!(s.rows().len(), 1);
    assert_eq!(rpc_status(&s, owner, &build, "dashboard/open", br#"{"call":"55555555-5555-5555-5555-555555555555","args":[{"type":"text/plain","size":1}],"uploads":[0]}"#), 400);
    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["unknown"]"#),
        500
    );
    fs::remove_file(&single).unwrap();
    fs::create_dir(&single).unwrap();
    fs::write(single.join("page.ts"), single_source).unwrap();
    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["todo.ts"]"#),
        500
    );
    assert_eq!(s.doc()["layout"], before);
    fs::remove_dir_all(&single).unwrap();
    fs::write(&single, single_source).unwrap();

    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["todo.ts"]"#),
        204
    );
    let child = s
        .rows()
        .into_iter()
        .find(|row| row["parent"] == owner)
        .unwrap();
    let child = child["id"].as_str().unwrap();
    let layout = &s.doc()["layout"]["sessions"];
    assert_eq!(layout[0]["id"], *session);
    assert_eq!(layout[0]["windows"].as_array().unwrap().len(), 2);
    assert_eq!(layout[0]["windows"][1]["name"], "todo");
    app(&s, child, "DASHBOARD_SINGLE_APP");
    assert_eq!(s.row(owner)["surface"]["webview"]["page"]["path"], "/");
    assert_eq!(rpc_status(&s, owner, &build, "@stop", b""), 404);
    assert_eq!(rpc_status(&s, owner, &build, "@stop-build", b""), 204);
    s.screen_has(owner, "DASHBOARD-DONE-1=0");
    fs::File::open(&storage).unwrap().try_lock().unwrap();
    assert_eq!(s.row(owner)["surface"]["webview"], Value::Null);
    app(&s, child, "DASHBOARD_SINGLE_APP");

    s.text(owner, "again\n");
    s.screen_has(owner, "DASHBOARD-AGAIN");
    let reused = enter(&s, owner);
    assert_ne!(reused, build);
    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["todo"]"#),
        409
    );
    assert_eq!(rpc_status(&s, owner, &build, "@stop-build", b""), 409);
    assert_eq!(
        rpc_status(&s, owner, &build, "@stop-build?previous=1", b""),
        409
    );
    assert_eq!(
        rpc_status(&s, owner, &reused, "dashboard/snapshot", b"[]"),
        200
    );
    assert_eq!(rpc_status(&s, owner, &reused, "@stop-build", b""), 204);
    s.screen_has(owner, "DASHBOARD-DONE-2=0");

    let next = dashboard_pane(&s, &project, Some(session), dashboard_args());
    let next_owner = next["pane"].as_str().unwrap();
    let next_build = enter(&s, next_owner);
    assert_eq!(
        rpc_status(
            &s,
            next_owner,
            &next_build,
            "dashboard/open",
            br#"["todo"]"#
        ),
        204
    );
    let retained = s
        .rows()
        .into_iter()
        .find(|row| row["parent"] == next_owner)
        .unwrap();
    let retained = retained["id"].as_str().unwrap();
    app(&s, retained, "DASHBOARD_DIRECTORY_APP");
    s.delete(&format!("/panes/{owner}")).ok();
    s.ko(&["api", &format!("/panes/{child}")], "")
        .http_error(404);

    let saved_owner = |session: &str| {
        let saved = s.dir.join("sessions").join(session).join("layout.json");
        poll(
            "saved layout lists only the owner as a plain terminal",
            || {
                fs::read(&saved)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                    .is_some_and(|doc| {
                        doc["panes"].as_array().is_some_and(|panes| {
                            panes.len() == 1
                                && panes[0]["id"] == next_owner
                                && panes[0]["body"] == json!({"type":"terminal"})
                        })
                    })
            },
        );
    };
    saved_owner(session.as_str().unwrap());
    let moved = s.edit(|layout| {
        let sessions = layout["sessions"].as_array_mut().unwrap();
        let windows = sessions[0]["windows"].as_array_mut().unwrap();
        let index = windows
            .iter()
            .position(|window| window["id"] == next["window"])
            .unwrap();
        let window = windows.remove(index);
        sessions.push(json!({"name":"moved owner", "windows":[window]}));
    });
    let destination = moved["layout"]["sessions"][1]["id"].as_str().unwrap();
    s.screen_has(next_owner, "DASHBOARD-DONE-1");
    assert_eq!(s.row(next_owner)["surface"]["webview"], Value::Null);
    assert_ne!(
        rpc_status(
            &s,
            next_owner,
            &next_build,
            "dashboard/open",
            br#"["todo"]"#
        ),
        204
    );
    app(&s, retained, "DASHBOARD_DIRECTORY_APP");
    fs::File::open(&storage).unwrap().try_lock().unwrap();
    assert!(storage.join("db").is_file());
    saved_owner(destination);
    s.text(next_owner, "again\n");
    s.screen_has(next_owner, "DASHBOARD-AGAIN");
    let recovered = enter(&s, next_owner);
    assert_ne!(recovered, next_build);
    assert_eq!(
        rpc_status(&s, next_owner, &recovered, "@stop-build", b""),
        204
    );
    s.screen_has(next_owner, "DASHBOARD-DONE-2=0");
    fs::File::open(&storage).unwrap().try_lock().unwrap();
    fs::remove_file(session_lock(&instance, &Value::from(destination))).unwrap();

    drop(client);
    s.ko(&["kill-server"], "").ok();
    fs::remove_file(lock).unwrap();
    s.start_again(&[]);
    let (_client, _) = s.app_client(json!({"session":destination}), true, (80, 24));
    s.text(next_owner, "printf 'RESTORED=%s\\n' shell\n");
    s.screen_has(next_owner, "RESTORED=shell");
    assert_eq!(s.row(next_owner)["surface"]["webview"], Value::Null);
    assert!(
        !s.rows()
            .iter()
            .any(|row| row["id"] == retained || row["parent"] == next_owner)
    );
}

#[test]
fn dashboard_storage_failures_do_not_leave_locks_or_a_webview() {
    let s = start(&[]);
    let node = which("node").expect("dashboard needs Node 24 or later");
    let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let broker = checkout.join("build/koapp/bin/koapp-broker");
    let instance = instance(&s);
    let host = s.scratch.join("host.cjs");
    fs::write(
        &host,
        r#"
const fs = require('node:fs');
const b = Buffer.alloc(1);
let line = '';
while (fs.readSync(3, b, 0, 1, null) && b[0] !== 10) line += b.toString();
const init = JSON.parse(line);
if (init.type !== 'init' || !fs.existsSync('.koapp/db')) process.exit(8);
console.log('HOST-SAW-DATABASE');
if (process.cwd().endsWith('/replace')) {
    fs.renameSync('.koapp', '.old');
    fs.mkdirSync('.koapp', {mode: 0o700});
    fs.writeFileSync('.koapp/db', 'substitute', {mode: 0o600});
    process.exit(0);
}
process.exit(9);
"#,
    )
    .unwrap();
    for case in ["corrupt", "unsafe", "init", "replace"] {
        let project = s.scratch.join(case);
        let state = project.join(".koapp");
        fs::create_dir_all(&state).unwrap();
        let database = state.join("db");
        if case == "corrupt" {
            fs::write(&database, b"corrupt").unwrap();
            fs::set_permissions(&database, fs::Permissions::from_mode(0o600)).unwrap();
        } else if case == "unsafe" {
            symlink(&host, &database).unwrap();
        }
        let args = if matches!(case, "init" | "replace") {
            vec![
                broker.clone(),
                ko(),
                node.clone(),
                gate().canonicalize().unwrap(),
                host.clone(),
            ]
        } else {
            dashboard_args()
        };
        let made = dashboard_pane(&s, &project, None, args);
        let pane = made["pane"].as_str().unwrap();
        s.screen_has(pane, "[o] Once");
        s.text(pane, "o\n");
        s.screen_has(pane, "DASHBOARD-DONE-1=1");
        assert_eq!(s.row(pane)["surface"]["webview"], Value::Null);
        if matches!(case, "init" | "replace") {
            s.screen_has(pane, "HOST-SAW-DATABASE");
        }
        match case {
            "corrupt" => assert_eq!(fs::read(&database).unwrap(), b"corrupt"),
            "unsafe" => assert_eq!(fs::read_link(&database).unwrap(), host),
            "replace" => {
                assert_eq!(fs::read(&database).unwrap(), b"substitute");
                fs::File::open(project.join(".old"))
                    .unwrap()
                    .try_lock()
                    .unwrap();
            }
            _ => (),
        }
        fs::File::open(&state).unwrap().try_lock().unwrap();
        let lock = session_lock(&instance, &made["session"]);
        fs::File::open(&lock).unwrap().try_lock().unwrap();
        s.delete(&format!("/panes/{pane}")).ok();
        fs::remove_file(lock).unwrap();
    }
}

#[test]
fn dashboard_restore_opens_a_shell_and_refuses_page_admission_in_fallback_cwd() {
    let mut s = start(&[]);
    let project = s.scratch.join("project");
    fs::create_dir(&project).unwrap();
    let node = which("node").expect("dashboard admission needs Node 24");
    let mut terminal = vec![
        "/bin/sh".into(),
        "-c".into(),
        r#""$@" && exec cat"#.into(),
        "sh".into(),
    ];
    terminal.extend(admission(&node, &gate()));
    let made = crate::panes::post(
        &s,
        None,
        "/panes",
        &json!({"cwd":project, "command":{"type":"argv", "argv":terminal}}),
    );
    let pane = made["pane"].as_str().unwrap();
    let session = made["session"].as_str().unwrap();
    s.screen_has(pane, "[o] Once");
    s.text(pane, "o\n");
    s.screen_has(pane, "dashboard-approved");
    assert!(!project.join(".koapp").exists());
    let flag = s.scratch.join("started");
    let cwd = s.scratch.join("restored-cwd");
    let result = s.scratch.join("result");
    let script = r#"
        if [ ! -f "$1" ]; then : > "$1"; exec cat; fi
        pwd -P > "$2"; shift 2
        exec "$@"
    "#;
    let mut page = vec![
        "/bin/sh".into(),
        "-c".into(),
        script.into(),
        "sh".into(),
        flag.clone(),
        cwd.clone(),
    ];
    page.extend(admission(&node, &gate()));
    page.push(result.clone());
    s.new_pane(json!({"cwd":project, "command":{"type":"page", "argv":page}}));
    let file = s.dir.join("sessions").join(session).join("layout.json");
    poll("both live panes saved", || {
        flag.is_file()
            && fs::read(&file)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .is_some_and(|saved| saved["panes"].as_array().unwrap().len() == 2)
    });
    let lock = lock_file(&s);
    s.ko(&["kill-server"], "").ok();
    fs::remove_file(lock).unwrap();
    fs::remove_dir(&project).unwrap();
    s.start_again(&[]);
    let (_client, _) = s.app_client(json!({"session":session}), true, (80, 24));
    s.text(pane, "printf 'RESTORED=%s\\n' shell\n");
    s.screen_has(pane, "RESTORED=shell");
    poll("restored page admission result", || {
        fs::read_to_string(&result).is_ok_and(|text| text.ends_with('\n'))
    });
    let fallback = std::env::current_dir().unwrap();
    assert_eq!(
        fs::read_to_string(cwd).unwrap(),
        format!("{}\n", fallback.display())
    );
    let not_tty = ko_sys::tty::is_foreground(std::io::pipe().unwrap().0.as_fd()).unwrap_err();
    assert_eq!(
        fs::read_to_string(result).unwrap(),
        format!("dashboard-refused:{not_tty}\n")
    );
}
