use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use ko_sys::pid::{Exit, Pid, signal_descendant};
use ko_sys::signal::Signal;
use ko_sys::sock::peer_pid;
use ko_wire::ids::{Instance, SessionId};
use serde_json::{Value, json};

use crate::harness::{
    Child, Dir, HEAVY, Headers, Server, Steady, Ws, chunk, ko, poll, poll_detailed, poll_for,
    quote, start, start_in, start_with, test_env, text_of, which,
};

/// The `bin/koapp` of an installed tree, which the dashboard tests then test.
fn installed_koapp() -> Option<PathBuf> {
    std::env::var_os("KO_E2E_KOAPP").map(PathBuf::from)
}

fn koapp() -> PathBuf {
    installed_koapp()
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../webview/app/bin/koapp"))
}

fn checkout_only() -> bool {
    let installed = installed_koapp().is_some();
    if installed {
        eprintln!("skipped: the test needs the checkout, and KO_E2E_KOAPP is set");
    }
    installed
}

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

// The dashboard remembers a yes only for a directory that has a creation time.
fn remembers(project: &Path) -> bool {
    fs::metadata(project)
        .unwrap()
        .created()
        .is_ok_and(|birth| birth > std::time::UNIX_EPOCH)
}

fn yes(s: &Server, pane: &str) {
    s.screen_has(pane, "[y] Yes");
    s.text(pane, "y\n");
}

#[test]
fn dashboard_terminal_consent_and_external_services() {
    if checkout_only() {
        return;
    }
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
    for answer in ["\n", "y\x04"] {
        let pane = launch(admission(&node, &gate()));
        s.screen_has(&pane, "[y] Yes");
        s.text(&pane, answer);
        s.screen_has(&pane, "dashboard-cancelled");
    }
    let oversized = shell(r#""$@"; IFS= read -r line; printf 'NEXT=<%s>\n' "$line""#);
    s.screen_has(&oversized, "[y] Yes");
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
    yes(&s, &wrong);
    s.screen_has(&wrong, "dashboard-refused:invalid data");

    fs::create_dir(project.join(".koapp")).unwrap();
    symlink(&external, project.join(".koapp/services")).unwrap();
    let granted = |pane: &str, target: &Path| {
        s.screen_has(
            pane,
            &format!(
                "dashboard-external:{}",
                target.canonicalize().unwrap().display()
            ),
        );
    };
    let pane = launch(admission(&node, &gate()));
    yes(&s, &pane);
    granted(&pane, &external);
    let again = |target: &Path| {
        let pane = launch(admission(&node, &gate()));
        if !remembers(&project) {
            yes(&s, &pane);
        }
        granted(&pane, target);
        if remembers(&project) {
            assert!(!s.screen(&pane).contains("[y] Yes"));
        }
    };
    again(&external);
    let moved = s.scratch.join("moved");
    fs::create_dir(&moved).unwrap();
    fs::remove_file(project.join(".koapp/services")).unwrap();
    symlink(&moved, project.join(".koapp/services")).unwrap();
    again(&moved);
    fs::remove_file(lock_file(&s)).unwrap();
}

fn live_feed((status, body): (u16, Vec<u8>)) -> Vec<Value> {
    assert_eq!(status, 200);
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["kind"], "live");
    value["rows"].as_array().unwrap().clone()
}

/// The event stream of one page document, behind the page proxy.
struct PageStream {
    stream: Steady,
    raw: Vec<u8>,
    text: String,
    records: Vec<Value>,
}

impl PageStream {
    fn read(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        loop {
            if let Some(at) = self.records.iter().position(&wanted) {
                return self.records.remove(at);
            }
            while let Some((used, bytes)) = chunk(&self.raw) {
                assert!(!bytes.is_empty(), "the page stream ended");
                self.text.push_str(std::str::from_utf8(bytes).unwrap());
                self.raw.drain(..used);
            }
            while let Some(end) = self.text.find("\n\n") {
                let data = self.text[..end]
                    .lines()
                    .find_map(|line| line.strip_prefix("data: "))
                    .unwrap();
                self.records.push(serde_json::from_str(data).unwrap());
                self.text.drain(..end + 2);
            }
            if self.records.iter().any(&wanted) {
                continue;
            }
            let mut part = [0; 65536];
            let count = self.stream.read(&mut part).unwrap();
            assert!(count > 0, "the page stream closed");
            self.raw.extend_from_slice(&part[..count]);
        }
    }
}

fn dashboard_args() -> Vec<PathBuf> {
    vec![koapp(), "dashboard".into()]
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
        &json!({"session": session, "cwd": project, "command":{"type":"argv", "argv":argv},
            "env":[{"name":"XDG_STATE_HOME", "value": format!("{}/", text_of(&s.dir.canonicalize().unwrap()))}]}),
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
    let mut path = format!(
        "{}:{}:/usr/bin:/bin",
        ko().canonicalize().unwrap().parent().unwrap().display(),
        node.canonicalize().unwrap().parent().unwrap().display()
    );
    // An installed koapp takes node from PATH, and refuses one of the project.
    if installed_koapp().is_none() {
        path = format!("{}:{path}", fake_bin.display());
    }
    let mut s = start_with(Path::new("/bin/sh"), &[("PATH", &path)], &[]);
    let instance = instance(&s);
    let initial = dashboard_pane(&s, &project, None, dashboard_args());
    let cancelled = initial["pane"].as_str().unwrap();
    let session = &initial["session"];
    s.screen_has(cancelled, "[y] Yes");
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
    let enter = |s: &Server, pane: &str, asks: bool| {
        if asks {
            yes(s, pane);
        }
        s.wait_row(pane, "dashboard document and serve stream", |row| {
            let view = &row["surface"]["webview"];
            view["page"]["path"] == "/" && view["serving"] == true
        });
        if !asks {
            assert!(!s.screen(pane).contains("Trust this directory?"));
        }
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
    let build = enter(&s, owner, true);
    let asks_again = !remembers(&project);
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
    if asks_again {
        yes(&s, other);
    }
    s.screen_has(other, "DASHBOARD-DONE-1=1");
    if !asks_again {
        assert!(!s.screen(other).contains("Trust this directory?"));
    }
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
            {"id":"todo","kind":"directory","name":"Todo list","description":"Real project app",
             "record":"app/602fae580f5863abfb31bf356decfdc7","title":"Todo list"},
            {"id":"todo.ts","kind":"file","name":"todo","description":"",
             "record":"app/4af47f090ec1d1720d8551ea1d33d296","title":"todo"}
        ])
    );
    assert_eq!(inventory["services"]["kind"], "connecting");
    let feed =
        |build: &str| live_feed(s.read_reply(rpc(&s, owner, build, "dashboard/services", b"[]")));
    assert!(feed(&build).is_empty());
    let services = storage.join("services");
    fs::create_dir(&services).unwrap();
    let tasks = services.join("tasks.ts");
    let broken = services.join("broken.ts");
    let close = project.join("tasks-closed");
    let source = r#"
        import { service } from 'ko:app/data';
        import { existsSync, writeFileSync } from 'node:fs';
        import { env } from 'node:process';
        import { setTimeout as delay } from 'node:timers/promises';
        export default service('tasks', { title: 'Tasks', async start(self, signal) {
          if ('KO_SOCKET' in env || 'KO_PANE' in env || 'KO_PANE_TOKEN' in env) {
            writeFileSync('unexpected-owner-credentials', 'present');
            throw new Error('Unexpected owner credentials.');
          }
          const deadline = performance.now() + 5000;
          while (!existsSync('tasks-ready')) {
            if (performance.now() >= deadline) throw new Error('Gate timed out.');
            await delay(10, undefined, { signal });
          }
          void (async () => {
            for (;;) {
              const rows = await self.listServices();
              const seen = JSON.stringify([rows, await self.search('')]);
              if (seen.includes(['PRIVATE', 'SERVICE'].join(' '))) writeFileSync('failure-leaked', 'leaked');
              if (rows.some(row => row.id === self.identity.id && row.name === 'tasks' && row.ready)) break;
              await delay(10, undefined, { signal });
            }
            writeFileSync('tasks-listed', 'listed');
          })().catch(() => {});
          return () => writeFileSync('tasks-closed', 'closed');
        } });
    "#;
    fs::write(&broken, "throw new Error('PRIVATE SERVICE DETAIL');").unwrap();
    fs::write(&tasks, source).unwrap();
    poll_detailed(
        "authenticated service and safe load failure",
        (Duration::from_secs(5), Duration::from_millis(50)),
        || {
            assert!(!project.join("unexpected-owner-credentials").exists());
            let rows = feed(&build);
            if rows
                .iter()
                .any(|row| row["name"] == "tasks" && row["kind"] == "connected")
                && rows.iter().any(|row| {
                    row["kind"] == "failed"
                        && row["path"] == ".koapp/services/broken.ts"
                        && row["error"] == "PRIVATE SERVICE DETAIL"
                        && row["stack"]
                            .as_str()
                            .is_some_and(|stack| stack.contains(".koapp/services/broken.ts:1:"))
                })
            {
                Ok(())
            } else {
                Err(format!(": {rows:?}"))
            }
        },
    );
    fs::write(project.join("tasks-ready"), "ready").unwrap();
    let ready = |build: &str, title: &str| {
        let mut found = Value::Null;
        poll("service becomes ready", || {
            found = feed(build)
                .into_iter()
                .find(|row| row["kind"] == "ready" && row["title"] == title)
                .unwrap_or(Value::Null);
            !found.is_null()
        });
        found
    };
    let first = ready(&build, "Tasks");
    poll("service lists itself alongside readiness", || {
        project.join("tasks-listed").exists()
    });
    assert!(!project.join("failure-leaked").exists());
    fs::write(
        &broken,
        "import { service } from 'ko:app/data'; export default service('fixed');",
    )
    .unwrap();
    poll("fixed module clears the load failure", || {
        let rows = feed(&build);
        rows.iter().all(|row| row["kind"] == "ready")
            && rows.iter().any(|row| row["name"] == "fixed")
    });
    fs::remove_file(&broken).unwrap();
    poll("removed module leaves the feed", || {
        feed(&build) == [first.clone()]
    });
    fs::write(
        &tasks,
        source.replace("title: 'Tasks'", "title: 'Updated tasks'"),
    )
    .unwrap();
    let edited = ready(&build, "Updated tasks");
    assert_eq!(edited["id"], first["id"]);
    assert_ne!(edited["key"], first["key"]);
    assert_eq!(fs::read_to_string(&close).unwrap(), "closed");
    fs::remove_file(&close).unwrap();
    fs::remove_file(&tasks).unwrap();
    poll("deleted module closes and leaves the feed", || {
        close.is_file() && feed(&build).is_empty()
    });
    fs::remove_file(&close).unwrap();
    fs::write(&tasks, source).unwrap();
    let restored = ready(&build, "Tasks");
    assert_eq!(restored["id"], first["id"]);
    assert_ne!(restored["key"], edited["key"]);
    assert_eq!(inventory["issues"], json!([]));
    assert_eq!(s.rows().len(), 1);
    assert_eq!(rpc_status(&s, owner, &build, "dashboard/open", br#"{"call":"55555555-5555-5555-5555-555555555555","args":[{"type":"text/plain","size":1}],"uploads":[0]}"#), 400);
    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["unknown","tab"]"#),
        500
    );
    fs::remove_file(&single).unwrap();
    fs::create_dir(&single).unwrap();
    fs::write(single.join("page.ts"), single_source).unwrap();
    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["todo.ts","tab"]"#),
        500
    );
    assert_eq!(s.doc()["layout"], before);
    fs::remove_dir_all(&single).unwrap();
    fs::write(&single, single_source).unwrap();

    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["todo.ts","tab"]"#),
        200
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
    assert_eq!(fs::read_to_string(&close).unwrap(), "closed");
    fs::File::open(&storage).unwrap().try_lock().unwrap();
    assert_eq!(s.row(owner)["surface"]["webview"], Value::Null);
    app(&s, child, "DASHBOARD_SINGLE_APP");

    s.text(owner, "again\n");
    s.screen_has(owner, "DASHBOARD-AGAIN");
    let reused = enter(&s, owner, asks_again);
    assert_ne!(reused, build);
    let restarted = ready(&reused, "Tasks");
    assert_eq!(restarted["id"], restored["id"]);
    assert_ne!(restarted["key"], restored["key"]);
    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/open", br#"["todo","tab"]"#),
        409
    );
    assert_eq!(
        rpc_status(&s, owner, &build, "dashboard/services", b"[]"),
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
    let next_build = enter(&s, next_owner, asks_again);
    assert_eq!(
        rpc_status(
            &s,
            next_owner,
            &next_build,
            "dashboard/open",
            br#"["todo","tab"]"#
        ),
        200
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
            br#"["todo","tab"]"#
        ),
        200
    );
    app(&s, retained, "DASHBOARD_DIRECTORY_APP");
    fs::File::open(&storage).unwrap().try_lock().unwrap();
    assert!(storage.join("db").is_file());
    saved_owner(destination);
    s.text(next_owner, "again\n");
    s.screen_has(next_owner, "DASHBOARD-AGAIN");
    let recovered = enter(&s, next_owner, asks_again);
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
fn dashboard_tools_use_live_pane_credentials_and_preserve_catalog() {
    if checkout_only() {
        return;
    }
    let node = which("node").expect("dashboard needs Node 24 or later");
    let path = format!(
        "{}:{}:/usr/bin:/bin",
        ko().parent().unwrap().display(),
        node.canonicalize().unwrap().parent().unwrap().display()
    );
    let s = start_with(Path::new("/bin/sh"), &[("PATH", &path)], &[]);
    let instance = instance(&s);
    let project = s.scratch.join("project");
    let apps = project.join(".koapp/apps");
    fs::create_dir_all(&apps).unwrap();
    for app in ["notes.ts", "later.ts"] {
        fs::write(apps.join(app), "document.body.textContent = 'notes';").unwrap();
    }
    let wrapper = s.scratch.join("ko");
    let blocked = s.scratch.join("post-blocked");
    let release = crate::runtime::fifo(&s.scratch, "release-post");
    fs::write(&wrapper, format!(
        "#!/bin/sh\nif [ \"$#\" -eq 6 ] && [ \"$*\" = 'api -X POST --input - /panes' ]; then\n  : > {}\n  IFS= read -r release < {} || exit 1\n  [ \"$release\" = go ] || exit 1\nfi\nexec {} \"$@\"\n",
        quote(text_of(&blocked)), quote(text_of(&release)), quote(text_of(&ko().canonicalize().unwrap()))
    )).unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let made = dashboard_pane(
        &s,
        &project,
        None,
        vec![
            checkout.join("build/koapp/bin/koapp-broker"),
            wrapper,
            node.canonicalize().unwrap(),
            gate().canonicalize().unwrap(),
            checkout.join("webview/app/dashboard-host.ts"),
        ],
    );
    let owner = made["pane"].as_str().unwrap();
    let session = &made["session"];
    let lock = session_lock(&instance, session);
    let socket = lock.with_extension("sock");
    let mut client = s.ws("/client");
    client.send(&json!({
        "type":"hello","program":"ko","device":"dashboard-tools","remote":false,"webview":"inspect",
        "focused":false,"sizing":{"type":"disabled"}
    }));
    let welcome = client.welcome();
    let headers = s.client_headers(welcome["client"].as_str().unwrap());
    let enter = |asks: bool| {
        if asks {
            s.screen_has(owner, "[y] Yes");
            assert!(!socket.exists());
            s.text(owner, "y\n");
        }
        s.wait_row(owner, "dashboard document and serve stream", |row| {
            let view = &row["surface"]["webview"];
            view["page"]["path"] == "/" && view["serving"] == true
        });
        assert!(socket.exists());
        if !asks {
            assert!(!s.screen(owner).contains("Trust this directory?"));
        }
    };
    let peer = |label: &str| {
        let file = s.scratch.join(label);
        let script = format!(
            r#"umask 077; printf '%s' "$KO_PANE_TOKEN" > {}; printf 'PEER-READY\n'; exec cat"#,
            quote(text_of(&file))
        );
        let made = crate::panes::post(
            &s,
            None,
            "/panes",
            &json!({"session":session,"command":{"type":"argv","argv":["/bin/sh","-c",script]}}),
        );
        s.screen_has(made["pane"].as_str().unwrap(), "PEER-READY");
        let token = fs::read_to_string(&file).unwrap();
        fs::remove_file(file).unwrap();
        (made, token)
    };
    let (a_pane, a_token) = peer("peer-a");
    let (b_pane, b_token) = peer("peer-b");
    enter(true);
    let connect = || {
        let stream = UnixStream::connect(&socket).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        BufReader::new(stream)
    };
    let call = |peer: &mut BufReader<UnixStream>, request: Value| -> Value {
        let kind = request["type"].as_str().unwrap();
        writeln!(peer.get_mut(), "{request}")
            .unwrap_or_else(|error| panic!("send {kind}: {error}"));
        let mut line = String::new();
        assert_ne!(peer.read_line(&mut line).unwrap(), 0, "read {kind}");
        serde_json::from_str(&line).unwrap()
    };
    let hello = |pane: &Value, token: &str| json!({"type":"hello","version":1,"instance": instance,"session":session,"pane":pane["pane"],"token":token});
    let mut a = connect();
    let first = call(&mut a, hello(&a_pane, &a_token));
    assert_eq!(first["type"], "welcome");
    let database = &first["database"];
    let mut pinned = hello(&b_pane, &b_token);
    pinned["database"] = database.clone();
    let mut b = connect();
    let second = call(&mut b, pinned.clone());
    assert_eq!(second["database"], *database);
    assert_ne!(first["connection"], second["connection"]);
    for (field, value, kind) in [
        ("pane", json!(owner), "credential"),
        ("token", json!("0".repeat(32)), "credential"),
        ("session", json!("session_18446744073709551615"), "refused"),
        (
            "database",
            json!("01234567-89ab-4cde-8fab-0123456789ab"),
            "refused",
        ),
    ] {
        let mut wrong = pinned.clone();
        wrong[field] = value;
        let reply = call(&mut connect(), wrong);
        assert_eq!(reply["type"], "refused");
        assert_eq!(reply["kind"], kind);
    }
    let denied = call(
        &mut connect(),
        json!({"type":"host_hello","version":1,"grant":"0".repeat(64)}),
    );
    assert_eq!(denied["kind"], "credential");
    let secret = "1".repeat(64);
    let enrolled = call(
        &mut a,
        json!({"type":"enroll","id":1,"name":"notes","secret":secret,"description":"Details"}),
    );
    assert_eq!(enrolled["type"], "enrolled");
    let service = &enrolled["service"];
    let mut other = connect();
    assert_eq!(call(&mut other, pinned.clone())["type"], "welcome");
    let conflict = call(
        &mut other,
        json!({"type":"enroll","id":1,"name":"notes","secret":"2".repeat(64)}),
    );
    assert_eq!(conflict["kind"], "conflict");
    assert_eq!(other.read_line(&mut String::new()).unwrap(), 0);
    let mut other = connect();
    assert_eq!(call(&mut other, pinned.clone())["type"], "welcome");
    let bad = call(
        &mut other,
        json!({"type":"auth","id":1,"credential":{"service":service,"secret":"2".repeat(64)}}),
    );
    assert_eq!(bad["kind"], "credential");
    let auth = |id| json!({"type":"auth","id":id,"credential":{"service":service,"secret":secret}});
    assert_eq!(call(&mut a, auth(2))["service"], *service);
    let list = |peer: &mut BufReader<UnixStream>, id| {
        call(peer, json!({"type":"list_services","id":id}))["rows"]
            .as_array()
            .unwrap()
            .clone()
    };
    let rows = list(&mut a, 3);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["ready"], false);
    assert_eq!(rows[0]["title"], "notes");
    assert_eq!(
        call(&mut a, json!({"type":"ready","id":4}))["type"],
        "ready"
    );
    let mut update = auth(1);
    update["title"] = json!("Notebook");
    assert_eq!(call(&mut b, update)["service"], *service);
    let rows = list(&mut b, 2);
    assert_eq!(rows.len(), 2);
    for row in &rows {
        assert_eq!(row["id"], service["id"]);
        assert_eq!(row["title"], "Notebook");
        assert_eq!(row["description"], "Details");
        assert_eq!(row["ready"], row["connection"] == first["connection"]);
    }
    s.edit(|layout| {
        let sessions = layout["sessions"].as_array_mut().unwrap();
        let windows = sessions[0]["windows"].as_array_mut().unwrap();
        let index = windows
            .iter()
            .position(|window| window["id"] == a_pane["window"])
            .unwrap();
        let window = windows.remove(index);
        sessions.push(json!({"name":"moved peer","windows":[window]}));
    });
    s.edit(|layout| {
        let sessions = layout["sessions"].as_array_mut().unwrap();
        let mut other = sessions.pop().unwrap();
        let window = other["windows"].as_array_mut().unwrap().pop().unwrap();
        sessions[0]["windows"].as_array_mut().unwrap().push(window);
    });
    assert_eq!(a.read_line(&mut String::new()).unwrap(), 0);
    let rows = list(&mut b, 3);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["connection"], second["connection"]);
    // The broker refuses the pane until its observer has seen the move back.
    poll("the moved pane is a member again", || {
        call(&mut connect(), hello(&a_pane, &a_token))["type"] == "welcome"
    });

    let (status, html) = s.exchange("GET", &format!("/panes/{owner}/webview/"), &headers, b"");
    assert_eq!(status, 200);
    let html = String::from_utf8(html).unwrap();
    let build = html
        .split_once("const __APP_BUILD__ = \"")
        .unwrap()
        .1
        .split_once('"')
        .unwrap()
        .0;
    let mut rpc_headers = headers.clone();
    rpc_headers.push(("X-App-Build".into(), build.into()));
    rpc_headers.push(("Content-Type".into(), "application/json".into()));
    let rpc = |name, body: &[u8]| {
        s.send_request(
            "POST",
            &format!("/panes/{owner}/webview/@rpc/{name}"),
            &rpc_headers,
            body,
        )
    };
    let mut opening = rpc("dashboard/open", br#"["notes.ts","tab"]"#);
    poll("dashboard launch reached its POST gate", || {
        blocked.is_file()
    });
    let (fresh_pane, fresh_token) = peer("peer-during-post");
    let mut fresh = connect();
    let reply = call(&mut fresh, hello(&fresh_pane, &fresh_token));
    assert_eq!(reply["type"], "welcome");
    assert_eq!(reply["database"], *database);
    let mut update = auth(1);
    update["title"] = json!("During launch");
    assert_eq!(call(&mut fresh, update)["service"], *service);
    let rows = list(&mut b, 4);
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert_eq!(row["id"], service["id"]);
        assert_eq!(row["title"], "During launch");
    }
    crate::runtime::release(&s.scratch, &release, "go");
    assert_eq!(s.read_head(&mut opening, &mut Vec::new()).status, 200);
    let services = project.join(".koapp/services");
    fs::create_dir(&services).unwrap();
    fs::write(
        services.join("hosted.ts"),
        r#"
        import { service } from 'ko:app/data';
        export default service('hosted');
    "#,
    )
    .unwrap();
    let feed = || live_feed(s.read_reply(rpc("dashboard/services", b"[]")));
    poll("hosted service appears next to the pane peers", || {
        let rows = feed();
        rows.len() == 3
            && rows
                .iter()
                .any(|row| row["name"] == "hosted" && row["kind"] == "ready")
    });
    let stall = services.join("stall.ts");
    let witness_path = s.scratch.join("stall-witness");
    let witness = UnixListener::bind(&witness_path).unwrap();
    witness.set_nonblocking(true).unwrap();
    fs::write(
        &stall,
        format!(
            r#"
        import {{ writeFileSync }} from 'node:fs';
        import {{ createConnection }} from 'node:net';
        import {{ once }} from 'node:events';
        import {{ service }} from 'ko:app/data';
        export default service('stall', {{ async start() {{
          const socket = createConnection({});
          await once(socket, 'connect');
          writeFileSync('stall-entered', 'entered');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
          writeFileSync('stall-returned', 'returned');
          socket.destroy();
        }} }});
    "#,
            json!(witness_path)
        ),
    )
    .unwrap();
    poll("service enters its synchronous stall", || {
        project.join("stall-entered").is_file()
    });
    let (mut stalled_host, _) = witness.accept().unwrap();
    fs::remove_file(stall).unwrap();
    let failure =
        json!({"kind":"failed", "path":".koapp/services", "error":"Service host stopped."});
    poll_for(
        "heartbeat timeout revokes only the service host",
        (Duration::from_secs(12), Duration::from_millis(100)),
        || {
            let rows = feed();
            rows.len() == 3
                && rows.contains(&failure)
                && rows.iter().any(|row| row["key"] == second["connection"])
                && rows.iter().any(|row| row["key"] == reply["connection"])
        },
    );
    let rows = list(&mut b, 5);
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["name"] == "notes"));
    fs::remove_file(&blocked).unwrap();
    let mut opening = rpc("dashboard/open", br#"["later.ts","tab"]"#);
    poll(
        "dashboard can launch an app after service host loss",
        || blocked.is_file(),
    );
    crate::runtime::release(&s.scratch, &release, "go");
    assert_eq!(s.read_head(&mut opening, &mut Vec::new()).status, 200);
    stalled_host.set_nonblocking(false).unwrap();
    stalled_host
        .set_read_timeout(Some(Duration::from_secs(11)))
        .unwrap();
    assert_eq!(stalled_host.read(&mut [0]).unwrap(), 0);
    assert!(!project.join("stall-returned").exists());
    assert!(feed().contains(&failure));
    let mut stopping = rpc("@stop-build", b"");
    assert_eq!(s.read_head(&mut stopping, &mut Vec::new()).status, 204);
    poll_detailed(
        "dashboard exits after the stalled service host stops",
        (Duration::from_secs(21), Duration::from_millis(50)),
        || {
            let screen = s.screen(owner);
            screen
                .contains("DASHBOARD-DONE-1=0")
                .then_some(())
                .ok_or_else(|| format!(": {screen}"))
        },
    );
    assert!(!socket.exists());
    assert_eq!(b.read_line(&mut String::new()).unwrap(), 0);
    assert_eq!(fresh.read_line(&mut String::new()).unwrap(), 0);
    s.text(owner, "again\n");
    enter(!remembers(&project));
    let mut restarted = connect();
    assert_eq!(call(&mut restarted, pinned)["database"], *database);
    assert_eq!(call(&mut restarted, auth(1))["service"], *service);
    assert!(
        list(&mut restarted, 2)
            .iter()
            .any(|row| row["name"] == "notes" && row["title"] == "During launch")
    );
    s.delete(&format!("/panes/{owner}")).ok();
    assert_eq!(restarted.read_line(&mut String::new()).unwrap(), 0);
    poll("dashboard tools socket removed after owner loss", || {
        !socket.exists()
    });
    drop(client);
    poll("dashboard session lock released", || {
        fs::File::open(&lock).unwrap().try_lock().is_ok()
    });
    fs::remove_file(lock).unwrap();
}

fn tools_peer(
    s: &Server,
    socket: &Path,
    instance: &Instance,
    session: &Value,
    label: &str,
) -> (Value, BufReader<UnixStream>) {
    let token = s.scratch.join(label);
    let script = format!(
        r#"umask 077; printf '%s' "$KO_PANE_TOKEN" > {}; printf 'PEER-READY\n'; exec cat"#,
        quote(text_of(&token))
    );
    let pane = crate::panes::post(
        s,
        None,
        "/panes",
        &json!({"session":session,"command":{"type":"argv","argv":["/bin/sh","-c",script]}}),
    );
    s.screen_has(pane["pane"].as_str().unwrap(), "PEER-READY");
    let secret = fs::read_to_string(&token).unwrap();
    fs::remove_file(token).unwrap();
    let stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut peer = BufReader::new(stream);
    let hello = json!({"type":"hello","version":1,"instance":instance,"session":session,"pane":pane["pane"],"token":secret});
    writeln!(peer.get_mut(), "{hello}").unwrap();
    assert_eq!(read_record(&mut peer)["type"], "welcome");
    (pane, peer)
}

fn read_record(peer: &mut BufReader<UnixStream>) -> Value {
    let mut line = String::new();
    assert_ne!(peer.read_line(&mut line).unwrap(), 0);
    serde_json::from_str(&line).unwrap()
}

#[test]
fn dashboard_data_survives_parked_next_and_retires_only_the_moved_peer() {
    let node = which("node").expect("dashboard needs Node 24 or later");
    let path = format!(
        "{}:{}:/usr/bin:/bin",
        ko().parent().unwrap().display(),
        node.canonicalize().unwrap().parent().unwrap().display()
    );
    let s = start_with(Path::new("/bin/sh"), &[("PATH", &path)], &[]);
    let instance = instance(&s);
    let project = s.scratch.join("project");
    fs::create_dir(&project).unwrap();
    let made = dashboard_pane(&s, &project, None, dashboard_args());
    let owner = made["pane"].as_str().unwrap();
    let session = &made["session"];
    let lock = session_lock(&instance, session);
    let socket = lock.with_extension("sock");
    let mut client = s.ws("/client");
    client.send(&json!({
        "type":"hello","program":"ko","device":"dashboard-data","remote":false,"webview":"inspect",
        "focused":false,"sizing":{"type":"disabled"}
    }));
    let welcome = client.welcome();
    let mut headers = s.client_headers(welcome["client"].as_str().unwrap());
    yes(&s, owner);
    s.wait_row(owner, "dashboard serve stream", |row| {
        let view = &row["surface"]["webview"];
        view["page"]["path"] == "/" && view["serving"] == true
    });
    let send = |peer: &mut BufReader<UnixStream>, request: Value| {
        writeln!(peer.get_mut(), "{request}").unwrap();
    };
    let read = read_record;
    let call = |peer: &mut BufReader<UnixStream>, request: Value| {
        send(peer, request);
        read(peer)
    };
    let connect = |label| tools_peer(&s, &socket, &instance, session, label);
    let (a_pane, mut a) = connect("data-peer-a");
    let (_, mut b) = connect("data-peer-b");
    let secret = "1".repeat(64);
    let enrolled = call(
        &mut a,
        json!({"type":"enroll","id":1,"name":"notes","secret":secret}),
    );
    assert_eq!(enrolled["type"], "enrolled");
    for (peer, id) in [(&mut a, 2), (&mut b, 1)] {
        let auth = json!({"type":"auth","id":id,"credential":{"service":enrolled["service"],"secret":secret}});
        assert_eq!(call(peer, auth)["type"], "authenticated");
    }
    let op = |id, op| json!({"type":"data","id":id,"op":op});
    let sql = |kind, sql| json!({"type":kind,"statement":{"sql":sql,"params":[]}});
    let define = json!({"type":"define","definition":{"name":"notes","schema":{
        "type":"object","properties":{"id":{"type":"string","pattern":"^notes_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"],"additionalProperties":false
    }}});
    assert_eq!(
        call(&mut a, op(3, define)),
        json!({"type":"data","id":3,"outcome":{"type":"defined"}})
    );
    let query = r#"SELECT id FROM "notes.notes" ORDER BY id"#;
    let watch = call(&mut a, op(4, sql("watch", query)))["outcome"].clone();
    assert_eq!(watch["type"], "reset");
    let next = |id, watch: &Value| {
        op(
            id,
            json!({"type":"next","watch":watch["watch"],"after":watch["version"]}),
        )
    };
    assert_eq!(call(&mut b, next(2, &watch))["kind"], "invalid");
    send(&mut a, next(5, &watch));
    send(&mut a, json!({"type":"ready","id":6}));
    send(&mut a, op(7, sql("execute", query)));
    let mut replies = [read(&mut a), read(&mut a)];
    replies.sort_by_key(|reply| reply["id"].as_u64());
    assert_eq!(replies[0], json!({"type":"ready","id":6}));
    assert_eq!(replies[1]["id"], 7);
    assert_eq!(replies[1]["outcome"]["type"], "executed");
    send(&mut a, json!({"type":"cancel","id":8,"target":5}));
    assert_eq!(read(&mut a), json!({"type":"cancel_ack","id":8}));
    let cancelled = read(&mut a);
    assert_eq!(cancelled["id"], 5);
    assert_eq!(cancelled["kind"], "cancelled");

    let sibling = call(&mut b, op(3, sql("watch", query)))["outcome"].clone();
    assert_eq!(sibling["type"], "reset");
    send(&mut a, next(9, &watch));
    assert_eq!(call(&mut a, op(10, sql("execute", query)))["id"], 10);
    s.edit(|layout| {
        let sessions = layout["sessions"].as_array_mut().unwrap();
        let windows = sessions[0]["windows"].as_array_mut().unwrap();
        let index = windows
            .iter()
            .position(|window| window["id"] == a_pane["window"])
            .unwrap();
        let window = windows.remove(index);
        sessions.push(json!({"name":"moved peer","windows":[window]}));
    });
    assert_eq!(a.read_line(&mut String::new()).unwrap(), 0);
    send(&mut b, next(4, &sibling));
    assert_eq!(call(&mut b, op(5, sql("execute", query)))["id"], 5);

    let (status, html) = s.exchange("GET", &format!("/panes/{owner}/webview/"), &headers, b"");
    assert_eq!(status, 200);
    let html = String::from_utf8(html).unwrap();
    let build = html
        .split_once("const __APP_BUILD__ = \"")
        .unwrap()
        .1
        .split_once('"')
        .unwrap()
        .0;
    headers.push(("X-App-Build".into(), build.into()));
    headers.push(("Content-Type".into(), "application/json".into()));
    let mut stopping = s.send_request(
        "POST",
        &format!("/panes/{owner}/webview/@rpc/@stop-build"),
        &headers,
        b"",
    );
    assert_eq!(s.read_head(&mut stopping, &mut Vec::new()).status, 204);
    s.screen_has(owner, "DASHBOARD-DONE-1=0");
    assert_eq!(b.read_line(&mut String::new()).unwrap(), 0);
    assert!(!socket.exists());
    fs::File::open(&lock).unwrap().try_lock().unwrap();
    fs::remove_file(lock).unwrap();
}

#[test]
fn dashboard_storage_failures_do_not_leave_locks_or_a_webview() {
    if checkout_only() {
        return;
    }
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
        yes(&s, pane);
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
    if checkout_only() {
        return;
    }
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
    yes(&s, pane);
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

fn hosted_dashboard_server() -> Server {
    let node = which("node").expect("dashboard needs Node 24 or later");
    let path = format!(
        "{}:{}:/usr/bin:/bin",
        ko().canonicalize().unwrap().parent().unwrap().display(),
        node.canonicalize().unwrap().parent().unwrap().display()
    );
    let dir = Dir::new("ko-hosted-");
    let state = dir.canonicalize().unwrap();
    start_in(
        dir,
        Path::new("/bin/sh"),
        &[("PATH", &path), ("XDG_STATE_HOME", text_of(&state))],
        &[],
    )
}

#[derive(Debug)]
struct HostedDashboard<'a> {
    server: &'a Server,
    _client: Ws,
    owner: String,
    session: Value,
    lock: PathBuf,
    base: String,
    headers: Headers,
}

impl<'a> HostedDashboard<'a> {
    fn start(server: &'a Server, project: &Path) -> Self {
        Self::start_in_session(server, project, None)
    }

    fn start_in_session(server: &'a Server, project: &Path, session: Option<&Value>) -> Self {
        Self::start_with_args(server, project, session, dashboard_args())
    }

    fn start_with_args(
        server: &'a Server,
        project: &Path,
        session: Option<&Value>,
        args: Vec<PathBuf>,
    ) -> Self {
        let made = dashboard_pane(server, project, session, args);
        let owner = made["pane"].as_str().unwrap();
        let lock = session_lock(&instance(server), &made["session"]);
        let mut client = server.ws("/client");
        client.send(&json!({
            "type":"hello","program":"ko","device":"dashboard-hosted-tools","remote":false,
            "webview":"inspect","focused":false,"sizing":{"type":"disabled"}
        }));
        let welcome = client.welcome();
        let mut headers = server.client_headers(welcome["client"].as_str().unwrap());
        // A trusted project is not asked again.
        let mut asks = false;
        poll("the trust question or the dashboard", || {
            asks = server.screen(owner).contains("[y] Yes");
            asks || server.row(owner)["surface"]["webview"]["serving"] == true
        });
        if asks {
            yes(server, owner);
        }
        server.wait_row(owner, "dashboard document and serve stream", |row| {
            let view = &row["surface"]["webview"];
            view["page"]["path"] == "/" && view["serving"] == true
        });
        let base = format!("/panes/{owner}/webview/");
        let (status, body) = server.exchange("GET", &base, &headers, b"");
        assert_eq!(status, 200);
        let html = String::from_utf8(body).unwrap();
        let build = html
            .split_once("const __APP_BUILD__ = \"")
            .unwrap()
            .1
            .split_once('"')
            .unwrap()
            .0;
        headers.push(("X-App-Build".into(), build.into()));
        headers.push(("Content-Type".into(), "application/json".into()));
        Self {
            server,
            _client: client,
            owner: owner.into(),
            session: made["session"].clone(),
            lock,
            base,
            headers,
        }
    }

    fn services(&self) -> Vec<Value> {
        live_feed(self.server.exchange(
            "POST",
            &format!("{}@rpc/dashboard/services", self.base),
            &self.headers,
            b"[]",
        ))
    }

    fn stop(self) {
        let mut stop = self.server.send_request(
            "POST",
            &format!("{}@rpc/@stop-build", self.base),
            &self.headers,
            b"",
        );
        assert_eq!(
            self.server.read_head(&mut stop, &mut Vec::new()).status,
            204
        );
        self.server.screen_has(&self.owner, "DASHBOARD-DONE-1=0");
        assert!(!self.lock.with_extension("sock").exists());
        fs::remove_file(self.lock).unwrap();
        self.server.delete(&format!("/panes/{}", self.owner)).ok();
    }
}

const KOA_WAIT: (Duration, Duration) = (Duration::from_secs(60), Duration::from_millis(100));

#[test]
fn dashboard_data_is_there_for_koa_in_the_same_session() {
    if checkout_only() {
        return;
    }
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    fs::write(
        services.join("sales.ts"),
        include_str!("dashboard_fixtures/sales.ts"),
    )
    .unwrap();
    let koa = Path::new(env!("CARGO_MANIFEST_DIR")).join("../koa");
    let script = r#"node --experimental-import-text testdata/dashboard-pane.ts; printf 'KOA-DONE=%s\n' "$?"; exec cat"#;
    let made = crate::panes::post(
        &s,
        None,
        "/panes",
        &json!({"cwd": koa, "command":{"type":"argv", "argv":["/bin/sh", "-c", script]}}),
    );
    let pane = made["pane"].as_str().unwrap();
    let screen = |wanted: &str| {
        poll_for(wanted, KOA_WAIT, || {
            let screen = s.screen(pane);
            assert!(
                !screen.contains("KOA-DONE=") || screen.contains("KOA-DONE=0"),
                "{screen}"
            );
            screen.contains(wanted)
        });
    };
    screen("KOA-WAITS");
    let serve = || {
        let dashboard = HostedDashboard::start_in_session(&s, &project, Some(&made["session"]));
        poll_for("the sales service", KOA_WAIT, || {
            dashboard
                .services()
                .iter()
                .any(|row| row["kind"] == "ready" && row["title"] == "Sales")
        });
        s.text(pane, "go\n");
        dashboard
    };
    let dashboard = serve();
    screen("KOA-RESTARTS");
    dashboard.stop();
    let dashboard = serve();
    screen("KOA-DONE=0");
    let (status, body) = s.exchange(
        "POST",
        &format!("{}@rpc/dashboard/tables", dashboard.base),
        &dashboard.headers,
        b"[]",
    );
    assert_eq!(status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!([{"service":"sales","name":"Order"}])
    );
    dashboard.stop();
}

#[test]
fn dashboard_storage_cleans_up_after_a_killed_broker() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    fs::write(
        services.join("ledger.ts"),
        r#"
        import { writeFileSync } from "node:fs";
        import { service, str, table } from "ko:app/data";
        export default service("ledger", { tables: [table("entry", { note: str() })], async start(self) {
          const insert = `INSERT INTO "ledger.entry" (note) VALUES ($1)`;
          await self.execute(insert, ["committed"]);
          void self.transact(async tx => {
            await tx.execute(insert, ["open"]);
            writeFileSync("transaction-open", "");
            await new Promise(() => {});
          }).catch(() => {});
        } });
    "#,
    )
    .unwrap();
    let dashboard = HostedDashboard::start(&s, &project);
    poll("service has an open transaction", || {
        project.join("transaction-open").exists()
    });
    let socket = dashboard.lock.with_extension("sock");
    let peer = UnixStream::connect(&socket).unwrap();
    let broker = peer_pid(peer.as_fd()).unwrap().unwrap();
    signal_descendant(s.child.pid(), broker, Signal::Kill).unwrap();
    poll("tools socket removed after the broker was killed", || {
        !socket.exists()
    });
    poll("session lock released after the broker was killed", || {
        fs::File::open(&dashboard.lock).unwrap().try_lock().is_ok()
    });
    fs::remove_file(&dashboard.lock).unwrap();
    let read = r#"
        const { DatabaseSync } = require("node:sqlite");
        const rows = new DatabaseSync(process.argv[1]).prepare('SELECT note FROM "ledger.entry"').all();
        process.stdout.write(JSON.stringify(rows));
    "#;
    let output = Command::new(which("node").unwrap())
        .args(["-e", read, text_of(&project.join(".koapp/db"))])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        r#"[{"note":"committed"}]"#
    );
}

#[test]
fn dashboard_failed_transactions_leave_the_connection_of_the_caller_usable() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    fs::write(
        services.join("clerk.ts"),
        r#"
        import { obj, service, str, tool } from "ko:app/data";
        export default service("clerk", { tools: { bad: tool({ description: "Fail in SQL.", input: obj({}), output: str(),
          run: (_args, ctx) => ctx.transact(async tx => { await tx.execute("SELECT * FROM missing"); return "no"; }) }) } });
    "#,
    )
    .unwrap();
    fs::write(
        services.join("ledger.ts"),
        r#"
        import assert from "node:assert/strict";
        import { writeFileSync } from "node:fs";
        import { setTimeout as delay } from "node:timers/promises";
        import { service, str, table, type RunningService } from "ko:app/data";
        async function run(self: RunningService) {
          while ((await self.listServices()).filter(row => row.ready).length < 2) await delay(10);
          const insert = `INSERT INTO "ledger.entry" (note) VALUES ($1)`;
          const check = async () => {
            await assert.rejects(self.execute(`SELECT nope FROM "ledger.entry"`),
              { kind: "invalid", message: `no such column: nope (line 1, column 8, near "nope")` });
            // A nested tool: it ran, so the call failed. The text of its SQL is not for the caller.
            await assert.rejects(self.transact(tx => tx.call("clerk.bad", {})),
              { kind: "failed", message: "A statement in the transaction failed." });
            // The caller catches the error of the nested tool: transact() still fails with it.
            await assert.rejects(self.transact(async tx => {
              await tx.execute(insert, ["nested"]);
              await assert.rejects(tx.call("clerk.bad", {}), { kind: "failed" });
            }), { kind: "failed" });
            let first: unknown;
            await assert.rejects(self.transact(async tx => {
              try { await tx.call("clerk.bad", {}); } catch (error) { first = error; throw error; }
            }), error => error === first);
            await assert.rejects(self.transact(async tx => {
              const stop = new AbortController();
              const pending = tx.execute(insert, ["aborted"], { signal: stop.signal });
              stop.abort();
              await assert.rejects(pending, { name: "AbortError" });
            }));
            await self.transact(async tx => { await tx.execute(insert, ["after"]); });
            return (await self.execute(`SELECT note FROM "ledger.entry"`)).rows;
          };
          return check();
        }
        export default service("ledger", { tables: [table("entry", { note: str() })], start(self) {
          void run(self).then(rows => writeFileSync("done", JSON.stringify(rows)),
            error => writeFileSync("done", String(error.stack)));
        } });
    "#,
    )
    .unwrap();
    let dashboard = HostedDashboard::start(&s, &project);
    poll("the failed transactions", || {
        fs::read_to_string(project.join("done")).is_ok_and(|report| !report.is_empty())
    });
    assert_eq!(
        fs::read_to_string(project.join("done")).unwrap(),
        r#"[{"note":"after"}]"#
    );
    // The author of clerk.bad finds the reason in its log, once for each of the three calls.
    let path = project.join(".koapp/logs/services.log");
    let entry = r#"error clerk.ts clerk  Tool "bad": no such table: missing"#;
    // The host writes the log after it answers the call.
    poll("the three errors in the log", || {
        fs::read_to_string(&path).is_ok_and(|log| log.matches(entry).count() >= 3)
    });
    let log = fs::read_to_string(&path).unwrap();
    assert_eq!(log.matches(entry).count(), 3, "{log}");
    assert_eq!(log.matches(r#"Tool "bad""#).count(), 3, "{log}");
    assert!(log.contains(".koapp/services/clerk.ts:4:"), "{log}");
    dashboard.stop();
}

#[test]
fn dashboard_concurrent_requests_wait_in_the_service() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    fs::write(
        services.join("ledger.ts"),
        r#"
        import { writeFileSync } from "node:fs";
        import { service, str, table, type RunningService } from "ko:app/data";
        function work(ledger: RunningService) {
          const insert = `INSERT INTO "ledger.entry" (note) VALUES ($1)`;
          const count = `SELECT count(*) AS n FROM "ledger.entry"`;
          const run = async () => {
            await Promise.all(Array.from({ length: 400 }, (_, i) =>
              ledger.execute(i % 2 ? count : insert, i % 2 ? [] : ["one"])));
            await ledger.executeBatch(Array.from({ length: 200 }, () => ({ sql: insert, params: ["batch"] })));
            await Promise.all(Array.from({ length: 100 }, () => ledger.transact(async tx => {
              await Promise.all([tx.execute(insert, ["a"]), tx.execute(insert, ["b"])]);
            })));
            return (await ledger.execute(count)).rows;
          };
          void run().then(rows => writeFileSync("done", JSON.stringify(rows)),
            error => writeFileSync("done", String(error.stack)));
        }
        export default service("ledger", { tables: [table("entry", { note: str() })], start: work });
    "#,
    )
    .unwrap();
    let dashboard = HostedDashboard::start(&s, &project);
    poll("the concurrent requests", || {
        fs::read_to_string(project.join("done")).is_ok_and(|report| !report.is_empty())
    });
    assert_eq!(
        fs::read_to_string(project.join("done")).unwrap(),
        r#"[{"n":600}]"#
    );
    dashboard.stop();
}

#[test]
fn dashboard_service_host_does_not_outlive_a_killed_broker() {
    // The loop and the child end by themselves too, so that a failed test leaves no process.
    for (case, main_thread, limit) in [
        ("idle", "", 3),
        (
            "endless loop",
            "for (const end = Date.now() + 20_000; Date.now() < end;);",
            8,
        ),
    ] {
        let s = hosted_dashboard_server();
        let project = s.scratch.join("project");
        let services = project.join(".koapp/services");
        fs::create_dir_all(&services).unwrap();
        fs::write(
            services.join("parent.ts"),
            format!(
                r#"
                import {{ spawn }} from "node:child_process";
                import {{ renameSync, writeFileSync }} from "node:fs";
                import {{ service }} from "ko:app/data";
                export default service("parent", {{ start() {{
                  const child = spawn("/usr/bin/perl", ["-e",
                    'pipe(my $read, my $write) or die; alarm 20; sysread($read, my $byte, 1)'], {{ stdio: "ignore" }});
                  writeFileSync("pids-new", JSON.stringify([process.pid, child.pid]));
                  renameSync("pids-new", "pids");
                  {main_thread}
                }} }});
            "#
            ),
        )
        .unwrap();
        let dashboard = HostedDashboard::start(&s, &project);
        let pids = project.join("pids");
        poll("service has started its child", || pids.exists());
        let pids: Vec<i64> = serde_json::from_slice(&fs::read(pids).unwrap()).unwrap();
        let pids: Vec<Pid> = pids.into_iter().map(|pid| Pid::new(pid).unwrap()).collect();
        assert_eq!(pids.len(), 2);
        assert!(pids.iter().all(|pid| !pid.has_ended()), "{case}");
        let peer = UnixStream::connect(dashboard.lock.with_extension("sock")).unwrap();
        let broker = peer_pid(peer.as_fd()).unwrap().unwrap();
        signal_descendant(s.child.pid(), broker, Signal::Kill).unwrap();
        poll_for(
            &format!("service host and its child end after the broker ({case})"),
            (Duration::from_secs(limit), Duration::from_millis(20)),
            || pids.iter().all(|pid| pid.has_ended()),
        );
        poll("session lock released after the broker was killed", || {
            fs::File::open(&dashboard.lock).unwrap().try_lock().is_ok()
        });
        fs::remove_file(&dashboard.lock).unwrap();
    }
}

#[test]
fn dashboard_hosted_tool_calls_across_connections_and_reload() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    fs::write(
        project.join(".koapp/j-gates.ts"),
        include_str!("dashboard_fixtures/j-gates.ts"),
    )
    .unwrap();
    fs::write(
        services.join("caller.ts"),
        include_str!("dashboard_fixtures/j-caller.ts"),
    )
    .unwrap();
    let source = include_str!("dashboard_fixtures/j-provider.ts");
    let provider = services.join("provider.ts");
    fs::write(&provider, source).unwrap();

    let dashboard = HostedDashboard::start(&s, &project);

    let marker = |name| s.scratch.join(format!("j-{name}"));
    let release = |name| fs::write(marker(name), "").unwrap();
    let check_errors = || {
        for name in ["caller-error", "provider-error"] {
            if let Ok(error) = fs::read_to_string(marker(name)) {
                panic!("{name}: {error}");
            }
        }
    };
    let wait = |name| {
        poll(name, || {
            check_errors();
            marker(name).is_file()
        });
    };
    let row = |generation: &str, kind: &str| {
        let mut provider = Value::Null;
        poll_detailed(
            "caller and provider registered",
            (Duration::from_secs(5), Duration::from_millis(50)),
            || {
                check_errors();
                let mut feed = dashboard.services();
                assert!(!feed.iter().any(|row| row["kind"] == "failed"), "{feed:?}");
                // The host adds this row when a start() takes a second, and this one waits.
                feed.retain(|row| row["kind"] != "starting");
                provider = feed
                    .iter()
                    .find(|row| {
                        row["name"] == "provider"
                            && row["title"] == generation
                            && row["kind"] == kind
                            && row["tools"]
                                == json!(["provider.bad", "provider.hold", "provider.route"])
                    })
                    .cloned()
                    .unwrap_or(Value::Null);
                if feed.len() == 2
                    && !provider.is_null()
                    && feed.iter().any(|row| {
                        row["name"] == "caller"
                            && row["kind"] == "ready"
                            && row["tools"] == json!(["caller.identify"])
                    })
                {
                    Ok(())
                } else {
                    Err(format!(": {feed:?}"))
                }
            },
        );
        provider
    };

    let first = row("first", "connected");
    release("probe");
    wait("probe-done");
    release("first-ready");
    assert_eq!(row("first", "ready")["key"], first["key"]);
    release("exercise");
    wait("cancel-entered");
    release("cancel");
    wait("cancel-done");

    wait("reload-entered");
    let edit = |source: &str| {
        let replacement = project.join("replacement.ts");
        fs::write(&replacement, source).unwrap();
        fs::rename(replacement, &provider).unwrap();
    };
    edit("throw new Error('offline');");
    wait("reload-done");
    poll("provider connection retired", || {
        check_errors();
        let feed = dashboard.services();
        feed.iter().all(|row| row["name"] != "provider")
            && feed
                .iter()
                .any(|row| row["kind"] == "failed" && row["error"] == "offline")
    });
    release("probe-reloaded");
    wait("probe-reloaded-done");
    edit(&source.replace("'first';", "'second';"));
    poll("the fixed provider clears the failure", || {
        dashboard
            .services()
            .iter()
            .all(|row| row["kind"] != "failed")
    });
    let second = row("second", "connected");
    assert_eq!(first["id"], second["id"]);
    assert_ne!(first["key"], second["key"]);
    release("second-ready");
    assert_eq!(row("second", "ready")["key"], second["key"]);
    release("exercise-reloaded");
    wait("done");

    dashboard.stop();
}

/// A shell pane of the session which runs command lines in the project.
fn session_shell<'a>(
    s: &'a Server,
    session: &Value,
    project: &'a Path,
) -> impl Fn(&str) -> (bool, String) + 'a {
    let shell = crate::panes::post(
        s,
        None,
        "/panes",
        &json!({"session": session, "cwd": project,
            "command":{"type":"argv", "argv":["/bin/sh", "-c", "while IFS= read -r line; do eval \"$line\"; done"]},
            "env":[{"name":"XDG_STATE_HOME", "value": s.dir.canonicalize().unwrap()}]}),
    );
    let shell = shell["pane"].as_str().unwrap().to_owned();
    let step = std::cell::Cell::new(0);
    move |line: &str| {
        step.set(step.get() + 1);
        let out = project.join(format!("out-{}", step.get()));
        let done = project.join(format!("done-{}", step.get()));
        s.text(
            &shell,
            &format!(
                "{{ {line}; }} >'{}' 2>&1; echo $? >'{done}.tmp'; mv '{done}.tmp' '{done}'\n",
                out.display(),
                done = done.display(),
            ),
        );
        poll(line, || done.exists());
        (
            fs::read_to_string(done).unwrap() == "0\n",
            fs::read_to_string(out).unwrap(),
        )
    }
}

/// A shell pane of the session which runs `koapp` with the given arguments.
fn koapp_shell<'a>(
    s: &'a Server,
    session: &Value,
    project: &'a Path,
) -> impl Fn(&str) -> (bool, String) + 'a {
    let shell = session_shell(s, session, project);
    let launcher = dashboard_args().remove(0);
    move |args: &str| shell(&format!("'{}' {args}", launcher.display()))
}

#[test]
fn dashboard_edits_of_a_service_file_replace_its_tool_contracts() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    let shop = services.join("shop.ts");
    let edit = |version: &str, column: &str, tools: &str| {
        let replacement = project.join("replacement.ts");
        let source = format!(
            r#"import {{ int, obj, service, str, table, tool }} from "ko:app/data";
export default service("shop", {{ title: "{version}", tables: [table("item", {{ note: {column} }})], tools: {{ {tools} }} }});
"#
        );
        fs::write(&replacement, source).unwrap();
        fs::rename(replacement, &shop).unwrap();
    };
    let add = |input: &str, output: &str, run: &str| {
        format!(
            r#"add: tool({{ description: "Add.", input: obj({input}), output: {output}, run: args => {run} }}),"#
        )
    };
    let gone = r#"gone: tool({ description: "Gone.", input: obj({}), output: str(), run: () => "gone" }),"#;
    let fresh = r#"fresh: tool({ description: "Fresh.", input: obj({}), output: str(), run: () => "fresh" }),"#;
    edit(
        "v1",
        "str()",
        &(add("{ note: str() }", "str()", "args.note") + gone),
    );

    let mut dashboard = HostedDashboard::start(&s, &project);
    let row = |dashboard: &HostedDashboard, what: &str, wanted: &dyn Fn(&Value) -> bool| {
        let mut found = Value::Null;
        poll_detailed(
            what,
            (Duration::from_secs(5), Duration::from_millis(50)),
            || {
                let feed = dashboard.services();
                match feed.iter().find(|row| wanted(row)) {
                    Some(row) => {
                        found = row.clone();
                        Ok(())
                    }
                    None => Err(format!(": {feed:?}")),
                }
            },
        );
        found
    };
    let ready = |dashboard: &HostedDashboard, version: &str| {
        row(dashboard, version, &|row| {
            row["kind"] == "ready" && row["title"] == version
        });
    };
    ready(&dashboard, "v1");

    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let tools = || -> Vec<String> {
        let (ok, out) = koapp("search shop.");
        assert!(ok, "{out}");
        out.lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|item| item["kind"] == "tool")
            .map(|item| item["name"].as_str().unwrap().to_owned())
            .collect()
    };
    let contract = || -> Value {
        let (ok, out) = koapp("describe shop.add");
        assert!(ok, "{out}");
        serde_json::from_str(&out).unwrap()
    };
    assert_eq!(tools(), ["shop.add", "shop.gone"]);

    edit(
        "v2",
        "str()",
        &(add("{ text: str() }", "int()", "args.text.length") + fresh),
    );
    ready(&dashboard, "v2");
    assert_eq!(tools(), ["shop.add", "shop.fresh"]);
    let second = contract();
    assert_eq!(second["input"]["required"], json!(["text"]), "{second}");
    assert_eq!(second["output"]["type"], "integer", "{second}");
    assert_eq!(
        koapp(r#"call shop.add '{"text":"abc"}'"#),
        (true, "3\n".into())
    );
    let (ok, out) = koapp(r#"call shop.add '{"note":"abc"}'"#);
    assert!(
        !ok && out.contains("at /text: missing") && out.contains("The tool did not run."),
        "{out}"
    );
    let (ok, out) = koapp("call shop.gone '{}'");
    assert!(!ok && out.contains("not available"), "{out}");

    let session = dashboard.session.clone();
    dashboard.stop();
    edit(
        "v3",
        "str()",
        &add("{ count: int() }", "str()", "`${args.count}`"),
    );
    dashboard = HostedDashboard::start_in_session(&s, &project, Some(&session));
    ready(&dashboard, "v3");
    assert_eq!(tools(), ["shop.add"]);
    assert_eq!(contract()["input"]["required"], json!(["count"]));
    assert_eq!(
        koapp(r#"call shop.add '{"count":7}'"#),
        (true, "\"7\"\n".into())
    );

    edit("v4", "str()", "");
    ready(&dashboard, "v4");
    assert_eq!(tools(), Vec::<String>::new());

    edit("v5", "int()", "");
    let failed = row(&dashboard, "the changed column", &|row| {
        row["kind"] == "failed"
    });
    let error = failed["error"].as_str().unwrap();
    assert!(
        error.starts_with(r#"Table "item": table "shop.item" exists: "#) && error.contains("note"),
        "{error}"
    );
    let log = fs::read_to_string(project.join(".koapp/logs/services.log")).unwrap();
    assert!(log.contains(error), "{log}");
    dashboard.stop();
}

#[test]
fn dashboard_migrates_the_tables_of_a_changed_service() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    let apps = project.join(".koapp/apps");
    fs::create_dir_all(&services).unwrap();
    fs::create_dir_all(&apps).unwrap();
    let todo = |tables: &str| {
        let replacement = project.join("replacement.ts");
        let source = format!(
            r#"import {{ int, service, str, table }} from "ko:app/data";
export default service("todo", {{ tables: [{tables}] }});
"#
        );
        fs::write(&replacement, source).unwrap();
        fs::rename(replacement, services.join("todo.ts")).unwrap();
    };
    todo(r#"table("Todo", { title: str() }), table("Old", { note: str() })"#);
    fs::write(
        services.join("sales.ts"),
        include_str!("dashboard_fixtures/sales.ts"),
    )
    .unwrap();
    fs::write(
        apps.join("list.ts"),
        "import { watch } from 'ko:app/data'; document.body.onclick = () => { void watch; };",
    )
    .unwrap();
    let dashboard = HostedDashboard::start(&s, &project);
    let ready = |name: &str| {
        poll(name, || {
            dashboard
                .services()
                .iter()
                .any(|row| row["name"] == name && row["kind"] == "ready")
        });
    };
    ready("todo");
    ready("sales");

    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let (ok, out) = koapp(
        r#"query 'INSERT INTO "todo.Todo" (id, title) VALUES ($1, $2), ($3, $4)' '"todo_00000000000000000001"' '"Paint"' '"todo_00000000000000000002"' '"Sand"'"#,
    );
    assert!(ok, "{out}");

    let mut opening = s.send_request(
        "POST",
        &format!("{}@rpc/dashboard/open", dashboard.base),
        &dashboard.headers,
        br#"["list.ts","tab"]"#,
    );
    assert_eq!(s.read_head(&mut opening, &mut Vec::new()).status, 200);
    let child = s
        .rows()
        .into_iter()
        .find(|row| row["parent"] == dashboard.owner)
        .unwrap();
    let pane = child["id"].as_str().unwrap();
    s.wait_row(pane, "private app document", |row| {
        row["surface"]["serving"] == true
    });
    let base = format!("/panes/{pane}/webview/");
    let mut headers: Headers = dashboard
        .headers
        .iter()
        .filter(|(name, _)| name != "X-App-Build" && name != "Content-Type")
        .cloned()
        .collect();
    let (status, html) = s.exchange("GET", &base, &headers, b"");
    assert_eq!(status, 200);
    let html = String::from_utf8(html).unwrap();
    let field = |name: &str| {
        html.split_once(&format!("const {name} = \""))
            .unwrap()
            .1
            .split_once('"')
            .unwrap()
            .0
            .to_owned()
    };
    let (build, owner) = (field("__APP_BUILD__"), field("__APP_TOOLS_OWNER__"));
    headers.push(("Origin".into(), format!("ko://{pane}")));
    let target = format!("{base}@rpc/@tools?o={owner}&b={build}");
    let mut stream = s.send_request("GET", &target, &headers, b"");
    let mut buffer = Vec::new();
    let head = s.read_head(&mut stream, &mut buffer);
    assert_eq!(head.status, 200);
    let mut events = PageStream {
        stream,
        raw: buffer.split_off(head.size),
        text: String::new(),
        records: Vec::new(),
    };
    events.read(|record| record.get("watches").is_some());
    headers.extend([
        ("X-App-Build".into(), build),
        ("X-App-Tools-Owner".into(), owner),
        ("Content-Type".into(), "application/json".into()),
    ]);
    let watch = json!([{"id":1,"lane":"data","op":{"type":"watch",
        "statement":{"sql":"SELECT * FROM \"todo.Todo\" ORDER BY title", "params":[]}}}]);
    let (status, _) = s.exchange(
        "POST",
        &format!("{base}@rpc/@tools"),
        &headers,
        watch.to_string().as_bytes(),
    );
    assert_eq!(status, 200);
    let watch = events.read(|record| record["id"] == 1)["reply"].clone();
    assert_eq!(watch["columns"], json!(["id", "title"]), "{watch}");

    todo(r#"table("Todo", { title: str(), priority: int() })"#);
    let mut error = String::new();
    poll("the refused definition", || {
        let rows = dashboard.services();
        let failed = rows.iter().find(|row| row["kind"] == "failed");
        failed.is_some_and(|row| {
            error = row["error"].as_str().unwrap().to_owned();
            true
        })
    });
    eprintln!("failure row: {error}");
    assert!(
        error.contains("Write the SQL and run koapp migrate"),
        "{error}"
    );
    ready("sales");

    let count = |sql: &str| {
        let (ok, out) = koapp(&format!("query '{sql}'"));
        assert!(ok, "{out}");
        out
    };
    let old = count(r#"SELECT * FROM "todo.Todo" ORDER BY title"#);
    fs::write(
        project.join("wrong.sql"),
        r#"INSERT INTO new."todo.Todo" (id, title) SELECT id, title FROM "todo.Todo""#,
    )
    .unwrap();
    fs::write(
        project.join("right.sql"),
        r#"INSERT INTO new."todo.Todo" (id, title, priority) SELECT id, title, 2 FROM "todo.Todo""#,
    )
    .unwrap();
    let (ok, out) = koapp("migrate wrong.sql");
    assert!(!ok && out.contains("todo.Todo.priority"), "{out}");
    assert_eq!(count(r#"SELECT * FROM "todo.Todo" ORDER BY title"#), old);
    let (ok, out) = koapp("migrate right.sql --check");
    assert!(
        ok && out.starts_with("Check only: nothing was changed.")
            && out.contains("todo.Todo: 2 rows, 2 copied\n")
            && !out.contains("Backup:"),
        "{out}"
    );
    assert_eq!(count(r#"SELECT * FROM "todo.Todo" ORDER BY title"#), old);

    let (ok, out) = koapp("migrate right.sql");
    assert!(
        ok && out.starts_with("todo.Todo: 2 rows, 2 copied\nBackup: "),
        "{out}"
    );
    // A patch, or a reset: the page shows the new column without a reload.
    loop {
        let record = events.read(|record| record["watch"] == watch["watch"]);
        let update = &record["update"];
        if update["columns"] == json!(["id", "priority", "title"]) {
            assert_eq!(update["items"].as_array().unwrap().len(), 2, "{update}");
            break;
        }
    }
    ready("todo");

    let (ok, out) = koapp("migrate --drop todo.Old");
    assert!(
        ok && out.starts_with("todo.Old: dropped, 0 rows\n"),
        "{out}"
    );
    let (ok, out) = koapp(r#"query 'SELECT * FROM "todo.Old"'"#);
    assert!(!ok && out.contains("no such table"), "{out}");
    ready("todo");

    // The service starts by itself and makes `todo.Task`, empty, before the migration.
    todo(r#"table("Task", { title: str(), priority: int() })"#);
    poll("the new table", || {
        koapp(r#"query 'SELECT * FROM "todo.Task"'"#).0
    });
    fs::write(
        project.join("task.sql"),
        r#"INSERT INTO new."todo.Task" (id, title, priority)
SELECT 'task_' || substr(id, 6), title, priority FROM "todo.Todo""#,
    )
    .unwrap();
    let (ok, out) = koapp("migrate task.sql --drop todo.Todo");
    assert!(
        ok && out.starts_with("todo.Task: new, 2 rows\ntodo.Todo: dropped, 2 rows\nBackup: "),
        "{out}"
    );
    ready("todo");
    s.delete(&format!("/panes/{pane}")).ok();
    dashboard.stop();
}

#[test]
fn dashboard_restores_a_backup_as_the_readme_says() {
    let restore = include_str!("../../../webview/app/README.md")
        .split("```sh\n")
        .skip(1)
        .map(|rest| rest.split_once("```").unwrap().0)
        .find(|block| block.contains(".koapp/backups/NAME.sqlite"))
        .unwrap();
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    let todo = |fields: &str| {
        let replacement = project.join("replacement.ts");
        let source = format!(
            r#"import {{ int, service, str, table }} from "ko:app/data";
export default service("todo", {{ tables: [table("Todo", {{ {fields} }})] }});
"#
        );
        fs::write(&replacement, source).unwrap();
        fs::rename(replacement, services.join("todo.ts")).unwrap();
    };
    let ready = |dashboard: &HostedDashboard| {
        poll("todo", || {
            dashboard
                .services()
                .iter()
                .any(|row| row["name"] == "todo" && row["kind"] == "ready")
        });
    };
    todo("title: str()");
    let dashboard = HostedDashboard::start(&s, &project);
    ready(&dashboard);
    let shell = session_shell(&s, &dashboard.session, &project);
    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let run = |args: &str| {
        let (ok, out) = koapp(args);
        assert!(ok, "{out}");
        out
    };
    let all = r#"query 'SELECT * FROM "todo.Todo" ORDER BY id'"#;
    run(
        r#"query 'INSERT INTO "todo.Todo" (id, title) VALUES ($1, $2), ($3, $4)' '"todo_00000000000000000001"' '"Paint"' '"todo_00000000000000000002"' '"Sand"'"#,
    );
    let old = run(all);

    todo("title: str(), priority: int()");
    fs::write(
        project.join("priority.sql"),
        r#"INSERT INTO new."todo.Todo" (id, title, priority) SELECT id, title, 2 FROM "todo.Todo""#,
    )
    .unwrap();
    let migrated = run("migrate priority.sql");
    let backup = Path::new(
        migrated
            .lines()
            .find_map(|line| line.strip_prefix("Backup: "))
            .unwrap(),
    );
    let name = backup.file_stem().unwrap().to_str().unwrap();
    ready(&dashboard);
    run(
        r#"query 'INSERT INTO "todo.Todo" (id, title, priority) VALUES ($1, $2, 1)' '"todo_00000000000000000003"' '"Later"'"#,
    );

    let session = dashboard.session.clone();
    todo("title: str()");
    // The request of Control-D in the page, then the wait for the end.
    dashboard.stop();
    for line in restore.replace("NAME", name).lines() {
        let (ok, out) = shell(line);
        assert!(ok, "{line}: {out}");
    }
    let dashboard = HostedDashboard::start_in_session(&s, &project, Some(&session));
    ready(&dashboard);
    assert_eq!(run(all), old);
    run(
        r#"query 'INSERT INTO "todo.Todo" (id, title) VALUES ($1, $2)' '"todo_00000000000000000004"' '"New"'"#,
    );
    assert_eq!(run(all).lines().count(), 3);
    dashboard.stop();
}

#[test]
fn dashboard_page_tools_use_the_native_proxy_and_live_services() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    let apps = project.join(".koapp/apps");
    fs::create_dir_all(&services).unwrap();
    fs::create_dir_all(&apps).unwrap();
    fs::write(
        services.join("calendar.ts"),
        include_str!("dashboard_fixtures/calendar.ts"),
    )
    .unwrap();
    fs::write(
        services.join("todo.ts"),
        include_str!("dashboard_fixtures/todo.ts"),
    )
    .unwrap();
    fs::write(
        services.join("sales.ts"),
        include_str!("dashboard_fixtures/sales.ts"),
    )
    .unwrap();
    fs::create_dir_all(project.join("files")).unwrap();
    fs::write(project.join("files/a"), "one").unwrap();
    fs::write(
        services.join("files.ts"),
        include_str!("dashboard_fixtures/files.ts"),
    )
    .unwrap();
    fs::write(
        apps.join("notes.ts"),
        r#"
        import { client, execute } from 'ko:app/data';
        import type service from '../services/todo.ts';
        const todo = client<typeof service>('todo');
        document.body.onclick = async () => {
          await todo.add({ title: 'From the page' });
          await execute('SELECT 1');
        };
    "#,
    )
    .unwrap();
    let dashboard = HostedDashboard::start(&s, &project);
    poll("calendar and todo are ready", || {
        let rows = dashboard.services();
        ["calendar", "todo", "sales"].iter().all(|name| {
            rows.iter()
                .any(|row| row["name"] == *name && row["kind"] == "ready")
        })
    });
    let mut opening = s.send_request(
        "POST",
        &format!("{}@rpc/dashboard/open", dashboard.base),
        &dashboard.headers,
        br#"["notes.ts","tab"]"#,
    );
    assert_eq!(s.read_head(&mut opening, &mut Vec::new()).status, 200);
    let child = s
        .rows()
        .into_iter()
        .find(|row| row["parent"] == dashboard.owner)
        .unwrap();
    let pane = child["id"].as_str().unwrap();
    s.wait_row(pane, "private app document", |row| {
        row["surface"]["serving"] == true
    });
    let base = format!("/panes/{pane}/webview/");
    let client_headers: Headers = dashboard
        .headers
        .iter()
        .filter(|(name, _)| name != "X-App-Build" && name != "Content-Type")
        .cloned()
        .collect();
    let document = || {
        let (status, body) = s.exchange("GET", &base, &client_headers, b"");
        assert_eq!(status, 200);
        String::from_utf8(body).unwrap()
    };
    let field = |html: &str, name: &str| {
        html.split_once(&format!("const {name} = \""))
            .unwrap()
            .1
            .split_once('"')
            .unwrap()
            .0
            .to_owned()
    };
    let html = document();
    assert!(!html.contains("KO_PANE_TOKEN"));
    let build = field(&html, "__APP_BUILD__");
    let owner = field(&html, "__APP_TOOLS_OWNER__");
    let other = field(&document(), "__APP_TOOLS_OWNER__");
    assert_ne!(owner, other);
    let open = |owner: &str| {
        let mut headers = client_headers.clone();
        headers.push(("Origin".into(), format!("ko://{pane}")));
        let build = field(&document(), "__APP_BUILD__");
        let target = format!("{base}@rpc/@tools?o={owner}&b={build}");
        let mut stream = s.send_request("GET", &target, &headers, b"");
        let mut buffer = Vec::new();
        let head = s.read_head(&mut stream, &mut buffer);
        assert_eq!(head.status, 200);
        let mut events = PageStream {
            stream,
            raw: buffer.split_off(head.size),
            text: String::new(),
            records: Vec::new(),
        };
        events.read(|record| record.get("watches").is_some());
        std::cell::RefCell::new(events)
    };
    let events = open(&owner);
    let others = open(&other);
    let rpc = |id: u32, from: &str, build: &str, mut body: Value| {
        let mut headers = client_headers.clone();
        headers.extend([
            ("X-App-Build".into(), build.to_owned()),
            ("X-App-Tools-Owner".into(), from.to_owned()),
            ("Content-Type".into(), "application/json".into()),
            ("Origin".into(), format!("ko://{pane}")),
        ]);
        body["id"] = json!(id);
        let (status, body) = s.exchange(
            "POST",
            &format!("{base}@rpc/@tools"),
            &headers,
            json!([body]).to_string().as_bytes(),
        );
        let body = serde_json::from_slice::<Value>(&body).unwrap();
        if status != 200 || !body.is_null() {
            return (status, body);
        }
        let stream = if from == owner { &events } else { &others };
        let mut record = stream.borrow_mut().read(|record| record["id"] == id);
        let fields = record.as_object_mut().unwrap();
        fields.remove("id");
        (status, fields.remove("reply").unwrap_or(record))
    };
    let call = json!({"lane":"invoke","op":{"type":"call","name":"todo.add","args":"{\"title\":\"Page row\"}"}});
    assert_eq!(rpc(1, &owner, "stale", call.clone()).0, 409);
    let called = rpc(1, &owner, &build, call);
    assert_eq!(called.1["type"], "called", "{called:?}");
    let todo: Value = serde_json::from_str(called.1["result"].as_str().unwrap()).unwrap();
    let rows = dashboard.services();
    let page_services = rows
        .iter()
        .filter(|row| {
            row["name"]
                .as_str()
                .is_some_and(|name| name.starts_with("page:"))
        })
        .collect::<Vec<_>>();
    assert_eq!(page_services.len(), 1, "{rows:?}");
    assert_eq!(page_services[0]["kind"], "connected");
    assert_eq!(todo["createdBy"], page_services[0]["id"]);
    // SQL of a page writes a table with a source through its service.
    let write = |id: u32, text: &str| {
        let sql = format!("UPDATE \"files.File\" SET text = '{text}'");
        rpc(
            id,
            &owner,
            &build,
            json!({"lane":"data","op":{"type":"execute","statement":{"sql":sql, "params":[]}}}),
        )
        .1
    };
    let mut id = 100;
    poll("the table takes writes", || {
        id += 1;
        write(id, "two")["type"] == "executed"
    });
    let written = || fs::read_to_string(project.join("files/a")).unwrap();
    assert_eq!(written(), "two");
    let thrown = write(99, "refused");
    assert_eq!(thrown["error"], "refused", "{thrown}");
    assert!(thrown.to_string().contains("the disk says no"), "{thrown}");
    assert_eq!(written(), "two");
    let watch = rpc(2, &owner, &build, json!({"lane":"data","op":{"type":"watch","statement":{"sql":"SELECT id, done FROM \"todo.Todo\" ORDER BY id", "params":[]}}})).1;
    assert_eq!(watch["type"], "reset");
    assert_eq!(
        watch["items"][0]["row"][1],
        json!({"type":"bool","value":false})
    );
    let unwatch = json!({"lane":"data","op":{"type":"unwatch","watch":watch["watch"]}});
    assert_eq!(
        rpc(1, &other, &build, unwatch.clone()).1["error"],
        "refused"
    );
    let begun = rpc(
        3,
        &owner,
        &build,
        json!({"lane":"transaction","op":{"type":"begin"}}),
    )
    .1;
    assert_eq!(begun["type"], "begun");
    let update = rpc(4, &owner, &build, json!({"lane":"data","tx":begun["tx"],"op":{"type":"execute","statement":{"sql":"UPDATE \"todo.Todo\" SET done = TRUE", "params":[]}}})).1;
    assert_eq!(update["type"], "executed");
    assert_eq!(
        rpc(
            5,
            &owner,
            &build,
            json!({"lane":"transaction","op":{"type":"commit","tx":begun["tx"]}})
        )
        .1["type"],
        "committed"
    );
    // The server pushes each change of the watch.
    let next = || {
        let record = events
            .borrow_mut()
            .read(|record| record["watch"] == watch["watch"]);
        record["update"].clone()
    };
    // A patch, or the reset of a plan which took over since the first rows. Such a reset can also
    // come before the change, with the old rows.
    let row = |changed: &Value| match changed["type"].as_str() {
        Some("patch") => changed["put"][0]["row"].clone(),
        Some("reset") => changed["items"][0]["row"].clone(),
        other => panic!("{other:?}: {changed}"),
    };
    while row(&next())[1] != json!({"type":"bool","value":true}) {}
    let result = rpc(6, &owner, &build, json!({"lane":"data","op":{"type":"execute","statement":{"sql":"SELECT done FROM \"todo.Todo\"", "params":[]}}})).1;
    assert_eq!(
        result["result"]["rows"][0][0],
        json!({"type":"bool","value":true})
    );
    let wrong = rpc(12, &owner, &build, json!({"lane":"data","op":{"type":"execute","statement":{"sql":"SELECT nope FROM \"todo.Todo\"", "params":[]}}})).1;
    assert_eq!(
        wrong,
        json!({"error":"invalid","message":"no such column: nope (line 1, column 8, near \"nope\")"})
    );
    let foreign = rpc(13, &owner, &build, json!({"lane":"data","op":{"type":"execute","statement":{"sql":"INSERT INTO \"todo.Todo\" (id, title, done, \"createdBy\") VALUES ('event_00000000000000000001', 'a', FALSE, 'b')", "params":[]}}})).1;
    assert_eq!(
        foreign,
        json!({"error":"conflict","message":"todo.Todo.id: expected an id of \"todo\" (todo_ and 20 characters), got one with the prefix \"event\""})
    );
    // The plan need not be live yet after a reset, so change the row until a patch comes.
    let end = Instant::now() + Duration::from_secs(30);
    let mut id = 100;
    loop {
        let mut patched = false;
        for done in ["FALSE", "TRUE"] {
            let sql = format!("UPDATE \"todo.Todo\" SET done = {done}");
            let op = json!({"type":"execute","statement":{"sql":sql,"params":[]}});
            let updated = rpc(id, &owner, &build, json!({"lane":"data","op":op})).1;
            assert_eq!(updated["type"], "executed", "{updated}");
            let want = json!({"type":"bool","value":done == "TRUE"});
            patched = loop {
                let changed = next();
                if row(&changed)[1] == want {
                    break changed["type"] == "patch";
                }
            };
            id += 1;
        }
        if patched {
            break;
        }
        assert!(Instant::now() < end, "no patch");
    }
    let nested = json!({"lane":"invoke","op":{"type":"call","name":"todo.add","args":"{\"title\":\"Dated row\",\"dueTo\":\"2031-06-07T08:09:10Z\"}"}});
    assert_eq!(rpc(9, &owner, &build, nested).1["type"], "called");
    let nested_patch = next();
    assert_eq!(nested_patch["type"], "patch", "{nested_patch}");
    assert_eq!(nested_patch["put"].as_array().unwrap().len(), 1);
    assert_eq!(rpc(11, &owner, &build, unwatch).1["type"], "unwatched");
    let select = json!({"sql":"SELECT tags, address FROM \"sales.Order\"", "params":[]});
    let lists = json!([
        {"type":"json","value":"[\"vip\"]"},
        {"type":"json","value":"{\"city\":\"Bern\"}"}
    ]);
    let read = rpc(
        15,
        &owner,
        &build,
        json!({"lane":"data","op":{"type":"execute","statement":select}}),
    )
    .1;
    assert_eq!(read["result"]["rows"], json!([lists]));
    let listed = rpc(
        16,
        &owner,
        &build,
        json!({"lane":"data","op":{"type":"watch","statement":select}}),
    )
    .1;
    assert_eq!(listed["items"][0]["row"], lists, "{listed}");
    let begun = rpc(
        17,
        &owner,
        &build,
        json!({"lane":"transaction","op":{"type":"begin"}}),
    )
    .1;
    let change = json!({"type":"execute","statement":{"sql":"UPDATE \"sales.Order\" SET tags = $1 RETURNING tags", "params":[{"type":"text","value":"[\"old\"]"}]}});
    let changed = rpc(
        18,
        &owner,
        &build,
        json!({"lane":"data","tx":begun["tx"],"op":change}),
    )
    .1;
    let old = json!({"type":"json","value":"[\"old\"]"});
    assert_eq!(changed["result"]["rows"][0][0], old, "{changed}");
    let commit = json!({"lane":"transaction","op":{"type":"commit","tx":begun["tx"]}});
    assert_eq!(rpc(19, &owner, &build, commit).1["type"], "committed");
    // A reset with the old rows can come before the change.
    loop {
        let record = events
            .borrow_mut()
            .read(|record| record["watch"] == listed["watch"]);
        if row(&record["update"])[0] == old {
            break;
        }
    }
    let missing = json!({"lane":"invoke","op":{"type":"call","name":"todo.complete","args":"{\"id\":\"todo_00000000000000000001\"}"}});
    assert_eq!(
        rpc(14, &owner, &build, missing).1,
        json!({"type":"failed","kind":"failed","message":"Todo item not found."})
    );
    // The watch reloads the page, and its new data connection serves calls.
    let source = fs::read_to_string(apps.join("notes.ts")).unwrap();
    fs::write(apps.join("notes.ts"), source + "document.title = 'AGAIN';").unwrap();
    let mut html = String::new();
    poll_detailed(
        "the edited page",
        (WATCH, Duration::from_millis(50)),
        || {
            html = document();
            if html.contains("AGAIN") {
                Ok(())
            } else {
                Err(String::new())
            }
        },
    );
    let build = field(&html, "__APP_BUILD__");
    let owner = field(&html, "__APP_TOOLS_OWNER__");
    let events = open(&owner);
    let mut headers = client_headers.clone();
    headers.extend([
        ("X-App-Build".into(), build.clone()),
        ("X-App-Tools-Owner".into(), owner.clone()),
        ("Content-Type".into(), "application/json".into()),
        ("Origin".into(), format!("ko://{pane}")),
    ]);
    // `open` reads the stream of its own build.
    let call = json!([{"id":1,"lane":"invoke","op":{"type":"call","name":"todo.add","args":"{\"title\":\"After reload\"}"}}]);
    let (status, _) = s.exchange(
        "POST",
        &format!("{base}@rpc/@tools"),
        &headers,
        call.to_string().as_bytes(),
    );
    assert_eq!(status, 200);
    let record = events.borrow_mut().read(|record| record["id"] == 1);
    assert_eq!(record["reply"]["type"], "called", "{record}");
    s.delete(&format!("/panes/{pane}")).ok();
    dashboard.stop();
}

/// The environment of a child which starts WebKit.
fn browser_env(s: &Server) -> Vec<Vec<u8>> {
    let mut env = test_env(&s.dir);
    // The child has a private HOME, which has no browsers.
    if std::env::var_os("PLAYWRIGHT_BROWSERS_PATH").is_none() {
        let cache = if cfg!(target_os = "macos") {
            "Library/Caches/ms-playwright"
        } else {
            ".cache/ms-playwright"
        };
        let browsers = Path::new(&std::env::var_os("HOME").unwrap()).join(cache);
        env.push(format!("PLAYWRIGHT_BROWSERS_PATH={}", browsers.display()).into_bytes());
    }
    env
}

/// The processes whose command line has `part`, with their parents.
fn processes(part: &str) -> Vec<(i64, i64)> {
    let output = Command::new("ps")
        .args(["-axww", "-o", "pid=,ppid=,command="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| line.contains(part))
        .map(|line| {
            let mut words = line.split_whitespace();
            let mut number = || words.next().unwrap().parse().unwrap();
            (number(), number())
        })
        .collect()
}

#[test]
fn dashboard_shows_apps_in_frames() {
    if std::env::var_os("CI").is_some() {
        eprintln!("skipped: CI installs no WebKit");
        return;
    }
    let _heavy = HEAVY.lock().unwrap_or_else(|e| e.into_inner());
    let s = hosted_dashboard_server();
    let project = s.scratch.join("frames-project");
    let apps = project.join(".koapp/apps");
    let services = project.join(".koapp/services");
    fs::create_dir_all(apps.join("board")).unwrap();
    fs::create_dir_all(&services).unwrap();
    fs::write(
        services.join("contacts.ts"),
        include_str!("../../../website/shots/dashboard/planner/.koapp/services/contacts.ts"),
    )
    .unwrap();
    let watch = r#"
        const list = document.querySelector("ul")!;
        for await (const rows of watch<{ email: string }>(`SELECT email FROM "contacts.Contact" ORDER BY email`)) {
          list.replaceChildren(...rows.map(row => {
            const item = document.createElement("li");
            item.textContent = row.email;
            return item;
          }));
        }
    "#;
    let page = |title: &str| {
        format!(
            "import {{ watch }} from 'ko:app/data';\ndocument.body.innerHTML = '<h1>{title}</h1><input><ul></ul><div style=\"height:3000px\"></div>';\n{watch}"
        )
    };
    fs::write(apps.join("list.ts"), page("PAGE-ONE")).unwrap();
    fs::write(apps.join("zeta.ts"), page("ZETA")).unwrap();
    fs::write(apps.join("m1.ts"), page("M1")).unwrap();
    fs::write(
        apps.join("board/page.ts"),
        format!(
            "import {{ greeting, quit }} from './greet.ts';\n{}\n",
            page("Board").replacen(
                "const list",
                "const out = document.body.appendChild(document.createElement('p'));\nvoid greeting().then(text => out.textContent = text);\nconst again = document.body.appendChild(document.createElement('button'));\nagain.textContent = 'Again';\nagain.onclick = () => void greeting().then(text => out.textContent = 'again ' + text);\nconst stop = document.body.appendChild(document.createElement('button'));\nstop.textContent = 'Quit';\nstop.onclick = () => void quit();\nconst list",
                1
            )
        ),
    )
    .unwrap();
    let greet = |text: &str| {
        format!(
            "'use server';\nexport async function greeting() {{ return '{text}'; }}\nexport async function quit() {{ process.exit(1); }}\n"
        )
    };
    fs::write(apps.join("board/greet.ts"), greet("GREETING-ONE")).unwrap();
    let dashboard = HostedDashboard::start(&s, &project);
    poll("the service is ready", || {
        dashboard
            .services()
            .iter()
            .any(|row| row["name"] == "contacts" && row["kind"] == "ready")
    });
    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let add = |name: &str| {
        let contact = json!({"name": name, "email": format!("{name}@example.com")});
        let (ok, reply) = koapp(&format!("call contacts.add '{contact}'"));
        assert!(ok, "{reply}");
    };
    add("ada");

    let tests = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut headers = dashboard.headers.clone();
    headers.retain(|(name, _)| name != "X-App-Build" && name != "Content-Type");
    let input = json!({
        "koa": tests.join("../koa"),
        "socket": s.dir.join("socket"),
        "headers": headers,
        "pane": dashboard.owner,
    })
    .to_string();
    let (out, errors) = (s.scratch.join("frames.out"), s.scratch.join("frames.err"));
    let (stdout, stderr) = (
        fs::File::create(&out).unwrap(),
        fs::File::create(&errors).unwrap(),
    );
    let (stdin, mut answers) = std::io::pipe().unwrap();
    let script = tests.join("tests/e2e/dashboard_fixtures/frames.mjs");
    let mut pages = Child::spawn(
        &which("node").unwrap(),
        &[text_of(&script), &input],
        &browser_env(&s),
        &[(stdin.as_fd(), 0), (stdout.as_fd(), 1), (stderr.as_fd(), 2)],
    );
    drop(stdin);
    let failure = || fs::read_to_string(&errors).unwrap();
    let mut done = 0;
    let mut step = |name: &str, pages: &mut Child| {
        done += 1;
        let line = format!("STEP {name}");
        poll_for(
            &line,
            (Duration::from_secs(60), Duration::from_millis(20)),
            || {
                let found = fs::read_to_string(&out).unwrap().lines().nth(done - 1) == Some(&line);
                assert!(
                    found || pages.wait(Duration::ZERO).is_none(),
                    "{}",
                    failure()
                );
                found
            },
        );
    };
    let mut answer = || answers.write_all(b"ok\n").unwrap();
    let floats = || {
        s.doc()["layout"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|session| session["floats"].as_array().into_iter().flatten())
            .map(|float| float["pane"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let running = format!("cli.ts run {}/", apps.canonicalize().unwrap().display());

    step("grace", &mut pages);
    add("grace");
    answer();
    step("linus", &mut pages);
    add("linus");
    answer();
    step("edit-page", &mut pages);
    fs::write(apps.join("list.ts"), page("PAGE-TWO")).unwrap();
    answer();
    step("edit-server", &mut pages);
    fs::write(apps.join("board/greet.ts"), greet("GREETING-TWO")).unwrap();
    answer();
    step("margaret", &mut pages);
    add("margaret");
    answer();
    let tabs = || {
        s.doc()["layout"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|session| session["windows"].as_array().unwrap())
            .map(|window| {
                (
                    window["tree"].clone(),
                    window["cols"].clone(),
                    window["rows"].clone(),
                )
            })
            .collect::<Vec<_>>()
    };
    step("undocking", &mut pages);
    let before = tabs();
    answer();
    step("undocked", &mut pages);
    // No other window has the pane, and the dashboard's has its size.
    assert_eq!(tabs(), before);
    let floated = floats();
    assert_eq!(floated.len(), 1, "{floated:?}");
    assert_eq!(s.row(&floated[0])["parent"], dashboard.owner.as_str());
    s.wait_row(&floated[0], "the float has the app's title", |row| {
        row["title"] == "list" || row["status"]["title"] == "list"
    });
    answer();
    step("alan", &mut pages);
    add("alan");
    answer();
    step("close", &mut pages);
    s.delete(&format!("/panes/{}", floated[0])).ok();
    answer();
    step("bob", &mut pages);
    add("bob");
    answer();
    step("down", &mut pages);
    add("carol");
    fs::write(apps.join("m1.ts"), page("M1-TWO")).unwrap();
    answer();
    step("stop", &mut pages);
    // Each app which a frame showed.
    assert_eq!(processes(&running).len(), 4);
    dashboard.stop();
    poll("no app of a frame lives", || processes(&running).is_empty());
    answer();
    let exit = pages.wait(Duration::from_secs(30));
    assert_eq!(exit, Some(Exit::Exited(0)), "{}", failure());

    // A killed host: its apps end by themselves.
    let dashboard = HostedDashboard::start(&s, &project);
    let (status, value) = dashboard.open("list.ts", "frame");
    assert_eq!(status, 200, "{value}");
    assert_eq!(processes(&running).len(), 1);
    let socket = dashboard.lock.with_extension("sock");
    let peer = UnixStream::connect(&socket).unwrap();
    let broker = peer_pid(peer.as_fd()).unwrap().unwrap();
    let hosts: Vec<_> = processes("dashboard-host.ts")
        .into_iter()
        .filter(|&(_, parent)| parent == i64::from(broker.get()))
        .collect();
    assert_eq!(hosts.len(), 1);
    signal_descendant(s.child.pid(), Pid::new(hosts[0].0).unwrap(), Signal::Kill).unwrap();
    poll("no app of a killed host lives", || {
        processes(&running).is_empty()
    });
    poll("the dashboard ends", || {
        fs::File::open(&dashboard.lock).unwrap().try_lock().is_ok()
    });
    fs::remove_file(&dashboard.lock).unwrap();
}

// The pages of the planner app, as a person uses them, in WebKit.
#[test]
fn dashboard_planner_pages_add_and_show_rows_in_webkit() {
    if checkout_only() {
        return;
    }
    if std::env::var_os("CI").is_some() {
        eprintln!("skipped: CI installs no WebKit");
        return;
    }
    let _heavy = HEAVY.lock().unwrap_or_else(|e| e.into_inner());
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    macro_rules! planner {
        ($($file:literal),*) => {
            [$(($file, include_str!(concat!(
                "../../../website/shots/dashboard/planner/.koapp/", $file
            )))),*]
        };
    }
    for (file, source) in planner!(
        "apps/calendar.ts",
        "apps/contacts.ts",
        "apps/todos.ts",
        "services/calendar.ts",
        "services/contacts.ts",
        "services/todo.ts"
    ) {
        let path = project.join(".koapp").join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, source).unwrap();
    }
    let dashboard = HostedDashboard::start(&s, &project);
    poll("the services of the planner are ready", || {
        let rows = dashboard.services();
        ["calendar", "contacts", "todo"].iter().all(|name| {
            rows.iter()
                .any(|row| row["name"] == *name && row["kind"] == "ready")
        })
    });
    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let add = |name: &str, email: &str| {
        let contact = json!({"name": name, "email": email});
        let (ok, reply) = koapp(&format!("call contacts.add '{contact}'"));
        assert!(ok, "{reply}");
    };
    add("Ada", "ada@example.com");
    let panes = ["todos", "calendar", "contacts"].map(|name| {
        let pane = dashboard.launched(&format!("{name}.ts"), "tab");
        s.wait_row(&pane, "the app document", |row| {
            row["surface"]["serving"] == true
        });
        (name, pane)
    });

    let tests = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut headers = dashboard.headers.clone();
    headers.retain(|(name, _)| name != "X-App-Build" && name != "Content-Type");
    let input = json!({
        "koa": tests.join("../koa"),
        "socket": s.dir.join("socket"),
        "headers": headers,
        "panes": panes.iter().cloned().collect::<std::collections::HashMap<_, _>>(),
    })
    .to_string();
    let env = browser_env(&s);
    let (out, errors) = (s.scratch.join("pages.out"), s.scratch.join("pages.err"));
    let (stdout, stderr) = (
        fs::File::create(&out).unwrap(),
        fs::File::create(&errors).unwrap(),
    );
    let script = tests.join("tests/e2e/dashboard_fixtures/planner-pages.mjs");
    let mut pages = Child::spawn(
        &which("node").unwrap(),
        &[text_of(&script), &input],
        &env,
        &[(stdout.as_fd(), 1), (stderr.as_fd(), 2)],
    );
    let failure = || fs::read_to_string(&errors).unwrap();
    poll_for(
        "the contacts page",
        (Duration::from_secs(70), Duration::from_millis(20)),
        || {
            let open = fs::read_to_string(&out).unwrap().contains("CONTACTS-OPEN");
            assert!(
                open || pages.wait(Duration::ZERO).is_none(),
                "{}",
                failure()
            );
            open
        },
    );
    add("Grace", "grace@example.com");
    let exit = pages.wait(Duration::from_secs(30));
    assert_eq!(exit, Some(Exit::Exited(0)), "{}", failure());
    for (_, pane) in panes {
        s.delete(&format!("/panes/{pane}")).ok();
    }
    dashboard.stop();
}

#[test]
fn dashboard_hosted_nested_transactions() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    for (name, source) in [
        (
            "calendar.ts",
            include_str!("dashboard_fixtures/calendar.ts"),
        ),
        ("todo.ts", include_str!("dashboard_fixtures/todo.ts")),
    ] {
        fs::write(services.join(name), source).unwrap();
    }
    let marker = project.join("dashboard-parity.json");
    assert!(!marker.exists());
    let dashboard = HostedDashboard::start(&s, &project);

    let wait_for_catalog = |expected: &[(&str, Value)]| {
        let mut catalog = Vec::new();
        poll_detailed(
            "ready services with the expected registered tools",
            (Duration::from_secs(5), Duration::from_millis(50)),
            || {
                catalog = dashboard.services();
                assert!(
                    !catalog.iter().any(|row| row["kind"] == "failed"),
                    "{catalog:?}"
                );
                if catalog.len() == expected.len()
                    && expected.iter().all(|(name, tools)| {
                        catalog.iter().any(|row| {
                            row["name"] == *name && row["kind"] == "ready" && row["tools"] == *tools
                        })
                    })
                {
                    Ok(())
                } else {
                    Err(format!(": {catalog:?}"))
                }
            },
        );
        catalog
    };
    let mut expected = vec![
        ("calendar", json!(["calendar.list", "calendar.schedule"])),
        ("todo", json!(["todo.add", "todo.complete", "todo.list"])),
    ];
    let initial = wait_for_catalog(&expected);

    let (_, mut observer) = tools_peer(
        &s,
        &dashboard.lock.with_extension("sock"),
        &instance(&s),
        &dashboard.session,
        "dashboard-observer",
    );
    let enroll = json!({"type":"enroll","id":1,"name":"observer","secret":"2".repeat(64)});
    writeln!(observer.get_mut(), "{enroll}").unwrap();
    let enrolled = read_record(&mut observer);
    assert_eq!(enrolled["type"], "enrolled");
    let credential = json!({"service":enrolled["service"],"secret":"2".repeat(64)});
    let auth = json!({"type":"auth","id":2,"credential":credential});
    writeln!(observer.get_mut(), "{auth}").unwrap();
    assert_eq!(read_record(&mut observer)["type"], "authenticated");
    writeln!(observer.get_mut(), "{}", json!({"type":"ready","id":5})).unwrap();
    assert_eq!(read_record(&mut observer)["type"], "ready");
    let query = r#"SELECT todo.id, todo.title, event.title AS event FROM "todo.Todo" AS todo JOIN "calendar.Event" AS event ON todo."eventId" = event.id ORDER BY todo.id, event.id"#;
    let op = json!({"type":"watch","statement":{"sql":query,"params":[]}});
    let request = json!({"type":"data","id":6,"op":op});
    writeln!(observer.get_mut(), "{request}").unwrap();
    let reply = read_record(&mut observer);
    let watch = reply["outcome"].clone();
    assert_eq!(watch["type"], "reset", "{reply}");
    let next = json!({"type":"data","id":7,"op":{"type":"next","watch":watch["watch"],"after":watch["version"]}});
    writeln!(observer.get_mut(), "{next}").unwrap();
    observer
        .get_ref()
        .set_read_timeout(Some(Duration::from_secs(25)))
        .unwrap();

    let temporary = project.join("planner.ts");
    fs::write(&temporary, include_str!("dashboard_fixtures/planner.ts")).unwrap();
    fs::rename(temporary, services.join("planner.ts")).unwrap();

    let patch = read_record(&mut observer)["outcome"].clone();
    assert_eq!(patch["type"], "patch", "{patch}");
    assert_eq!(
        patch["put"][0]["row"][1],
        json!({"type":"text","value":"Dated todo"})
    );

    poll_for(
        "dashboard transaction parity report",
        (Duration::from_secs(25), Duration::from_millis(50)),
        || marker.is_file(),
    );
    let report: Value = serde_json::from_slice(&fs::read(marker).unwrap()).unwrap();
    assert_eq!(report["ok"], true, "planner stage: {}", report["stage"]);

    expected.extend([("observer", json!([])), ("planner", json!([]))]);
    let live = wait_for_catalog(&expected);
    let id = |rows: &[Value], name: &str| {
        let value = &rows.iter().find(|row| row["name"] == name).unwrap()["id"];
        assert!(value.as_str().is_some_and(|id| !id.is_empty()));
        value.clone()
    };
    let planner_id = id(&live, "planner");
    let todo_service_id = id(&live, "todo");
    let calendar_id = id(&live, "calendar");
    assert_eq!(todo_service_id, id(&initial, "todo"));
    assert_eq!(calendar_id, id(&initial, "calendar"));
    assert_ne!(planner_id, todo_service_id);
    assert_ne!(planner_id, calendar_id);
    assert_ne!(todo_service_id, calendar_id);

    let explicit = &report["explicitRollback"];
    let committed = &report["committed"];
    let sql = &report["sqlRollback"];
    let mut ids = [
        &explicit["nestedTodoId"],
        &explicit["nestedEventId"],
        &committed["todoId"],
        &committed["eventId"],
        &sql["scheduledEventId"],
    ]
    .map(|value| value.as_str().filter(|id| !id.is_empty()).unwrap());
    ids.sort_unstable();
    assert!(ids.windows(2).all(|pair| pair[0] != pair[1]), "{ids:?}");
    assert_eq!(
        *explicit,
        json!({"nestedTodoId":explicit["nestedTodoId"],"nestedEventId":explicit["nestedEventId"],"todos":0,"events":0})
    );
    assert_eq!(
        *committed,
        json!({
            "todoId":committed["todoId"],"eventId":committed["eventId"],"title":"Dated todo",
            "dueTo":"2031-06-07T08:09:10.000000Z","startsAt":"2031-06-07T08:09:10.000000Z",
            "todoCreatedBy":planner_id,"eventCreatedBy":todo_service_id,
            "plannerId":planner_id,"todoServiceId":todo_service_id,"done":true,"undatedEventId":null
        })
    );
    assert_eq!(
        *sql,
        json!({"scheduledEventId":sql["scheduledEventId"],"todos":2,"events":1,"kind":"conflict"})
    );
    dashboard.stop();
}

#[test]
fn dashboard_services_view_reads_the_output_of_a_service() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    fs::write(
        services.join("printer.ts"),
        r#"
        import { service } from "ko:app/data";
        export default service("printing", { start() {
          console.log("one\ntwo");
          console.error("broken");
        } });
    "#,
    )
    .unwrap();
    let dashboard = HostedDashboard::start(&s, &project);
    let entries = |target: &str| {
        let (status, body) = s.exchange(
            "POST",
            &format!("{}@rpc/dashboard/logs", dashboard.base),
            &dashboard.headers,
            format!("[{target}]").as_bytes(),
        );
        assert_eq!(status, 200);
        serde_json::from_slice::<Vec<Value>>(&body)
            .unwrap()
            .iter()
            .map(|entry| format!("{} {} {}", entry["level"], entry["file"], entry["text"]))
            .collect::<Vec<_>>()
    };
    let by_name = r#"{"name":"printing"}"#;
    poll("the service is ready", || entries(by_name).len() == 4);
    let expected = [
        r#""info" "printer.ts" "start""#,
        r#""info" "printer.ts" "one\ntwo""#,
        r#""error" "printer.ts" "broken""#,
        r#""info" "printer.ts" "ready""#,
    ];
    assert_eq!(entries(by_name), expected);
    assert_eq!(entries(r#"{"file":"printer.ts"}"#), expected);
    assert!(entries(r#"{"name":"other"}"#).is_empty());
    assert_eq!(
        fs::read_to_string(project.join(".koapp/.gitignore")).unwrap(),
        "/db\n/db-wal\n/db-shm\n/logs/\n/backups/\n"
    );
    dashboard.stop();
}

impl HostedDashboard<'_> {
    fn open(&self, id: &str, place: &str) -> (u16, Value) {
        let (status, body) = self.server.exchange(
            "POST",
            &format!("{}@rpc/dashboard/open", self.base),
            &self.headers,
            json!([id, place]).to_string().as_bytes(),
        );
        (status, serde_json::from_slice(&body).unwrap())
    }

    fn launched(&self, id: &str, place: &str) -> String {
        let (status, value) = self.open(id, place);
        assert_eq!(status, 200, "{value}");
        value["pane"].as_str().unwrap().to_owned()
    }
}

/// The tiled leaves of each window, left to right, with their sizes.
fn tiled(s: &Server) -> Vec<Vec<(String, u64, u64)>> {
    fn leaves(node: &Value, into: &mut Vec<(String, u64, u64)>) {
        match node {
            Value::Object(map) => match map.get("pane").and_then(Value::as_str) {
                Some(pane) => into.push((
                    pane.to_owned(),
                    map["cols"].as_u64().unwrap(),
                    map["rows"].as_u64().unwrap(),
                )),
                None => map.values().for_each(|node| leaves(node, into)),
            },
            Value::Array(nodes) => nodes.iter().for_each(|node| leaves(node, into)),
            _ => {}
        }
    }
    s.doc()["layout"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|session| session["windows"].as_array().unwrap())
        .map(|window| {
            let mut found = Vec::new();
            leaves(&window["tree"], &mut found);
            found
        })
        .collect()
}

#[test]
fn dashboard_records_its_apps() {
    let server = hosted_dashboard_server();
    let s = &server;
    let scratch = Dir::new("ko-dash-records-");
    let project = scratch.join("records-project");
    let apps = project.join(".koapp/apps");
    let gate = scratch.join("gate");
    fs::create_dir_all(&apps).unwrap();
    // An app with server code, which runs `start` before it serves.
    let served = |name: &str, start: &str| {
        let dir = apps.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("page.ts"),
            "import { ping } from './s.ts';\nvoid ping();\n",
        )
        .unwrap();
        fs::write(
            dir.join("s.ts"),
            format!("'use server';\n{start}\nexport async function ping() {{}}\n"),
        )
        .unwrap();
    };
    let broken = "process.stderr.write('boom');\nprocess.exit(1);";
    fs::write(apps.join("alpha.ts"), "document.body.textContent = 'A';").unwrap();
    served("broken", broken);
    served("other", broken);
    served(
        "slow",
        &format!(
            "import {{ existsSync }} from 'node:fs';\nwhile (!existsSync({})) await new Promise(done => setTimeout(done, 20));",
            json!(gate)
        ),
    );
    let shell = || {
        [
            "/bin/sh",
            "-c",
            r#"printf '\033]0;SHELL-TITLE\007\033]133;A\007\033]133;C;cmdline_url=the-command\007'; exec "$@""#,
            "sh",
        ]
        .into_iter()
        .map(PathBuf::from)
        .chain(dashboard_args())
        .collect()
    };
    let dashboard = HostedDashboard::start_with_args(s, &project, None, shell());
    let owner = dashboard.owner.clone();
    let title = "records-project: dashboard";
    // The records of the apps, in their order, and the root's state.
    let wait = |what: &str, root: &str, wanted: &[(&str, &str, Value, Value)]| {
        s.wait_row(&owner, what, |row| {
            let all = row["status"]["program_status"]["records"]
                .as_array()
                .unwrap();
            let found: Vec<_> = all
                .iter()
                .filter(|record| record["id"] != "")
                .map(|record| {
                    assert_eq!(record["selectable"], true, "{record}");
                    (
                        record["title"].as_str().unwrap(),
                        record["state"].as_str().unwrap(),
                        record["label"].clone(),
                        record["msg"].clone(),
                    )
                })
                .collect();
            found == wanted
                && all
                    .iter()
                    .any(|record| record["id"] == "" && record["state"] == root)
                && row["status"]["title"] == title
                && row["title"] == title
        });
    };
    let none = Value::Null;
    let idle = |name| (name, "idle", none.clone(), none.clone());
    let failed = |name| (name, "error", none.clone(), json!("boom"));
    wait(
        "a record for each app",
        "idle",
        &[idle("alpha"), idle("broken"), idle("other"), idle("slow")],
    );

    let mut slow = s.send_request(
        "POST",
        &format!("{}@rpc/dashboard/open", dashboard.base),
        &dashboard.headers,
        json!(["slow", "frame"]).to_string().as_bytes(),
    );
    wait(
        "an app which starts",
        "working",
        &[
            idle("alpha"),
            idle("broken"),
            idle("other"),
            ("slow", "working", none.clone(), none.clone()),
        ],
    );
    fs::write(&gate, "").unwrap();
    assert_eq!(s.read_head(&mut slow, &mut Vec::new()).status, 200);
    wait(
        "an app in a frame",
        "idle",
        &[idle("alpha"), idle("broken"), idle("other"), idle("slow")],
    );

    assert_eq!(dashboard.open("broken", "frame").0, 500);
    wait(
        "a failed app",
        "error",
        &[idle("alpha"), failed("broken"), idle("other"), idle("slow")],
    );
    assert_eq!(dashboard.open("other", "frame").0, 500);
    wait(
        "a second failed app",
        "error",
        &[
            idle("alpha"),
            failed("broken"),
            failed("other"),
            idle("slow"),
        ],
    );
    served("broken", "");
    served("other", "");
    for name in ["broken", "other"] {
        let (status, value) = dashboard.open(name, "frame");
        assert_eq!(status, 200, "{value}");
    }
    wait(
        "the apps work again",
        "idle",
        &[idle("alpha"), idle("broken"), idle("other"), idle("slow")],
    );

    let float = dashboard.launched("alpha.ts", "float");
    wait(
        "an undocked app",
        "idle",
        &[
            ("alpha", "idle", json!("Undocked"), none.clone()),
            idle("broken"),
            idle("other"),
            idle("slow"),
        ],
    );
    s.delete(&format!("/panes/{float}")).ok();
    wait(
        "the float is gone",
        "idle",
        &[idle("alpha"), idle("broken"), idle("other"), idle("slow")],
    );

    fs::write(apps.join("new.ts"), "").unwrap();
    fs::write(apps.join("slow/app.json"), r#"{"name":"Slowest"}"#).unwrap();
    fs::remove_file(apps.join("alpha.ts")).unwrap();
    wait(
        "an app added, renamed and removed",
        "idle",
        &[idle("Slowest"), idle("broken"), idle("new"), idle("other")],
    );

    let lock = dashboard.lock.clone();
    let mut stop = s.send_request(
        "POST",
        &format!("{}@rpc/@stop-build", dashboard.base),
        &dashboard.headers,
        b"",
    );
    assert_eq!(s.read_head(&mut stop, &mut Vec::new()).status, 204);
    s.screen_has(&owner, "DASHBOARD-DONE-1=0");
    s.wait_row(&owner, "no record after a clean end", |row| {
        row["status"]["program_status"]["records"] == json!([])
    });
    fs::remove_file(lock).unwrap();
    s.delete(&format!("/panes/{owner}")).ok();

    // A killed host leaves no record.
    served("broken", broken);
    let dashboard = HostedDashboard::start_with_args(s, &project, None, shell());
    let owner = dashboard.owner.clone();
    assert_eq!(dashboard.open("broken", "frame").0, 500);
    s.wait_row(&owner, "the record of a failure", |row| {
        row["status"]["program_status"]["records"]
            .as_array()
            .unwrap()
            .iter()
            .any(|record| record["state"] == "error")
    });
    let peer = UnixStream::connect(dashboard.lock.with_extension("sock")).unwrap();
    let broker = peer_pid(peer.as_fd()).unwrap().unwrap();
    let hosts: Vec<_> = processes("dashboard-host.ts")
        .into_iter()
        .filter(|&(_, parent)| parent == i64::from(broker.get()))
        .collect();
    assert_eq!(hosts.len(), 1);
    signal_descendant(s.child.pid(), Pid::new(hosts[0].0).unwrap(), Signal::Kill).unwrap();
    s.wait_row(&owner, "no record of a killed host", |row| {
        row["status"]["program_status"]["records"] == json!([])
    });
    poll("the dashboard ends", || {
        fs::File::open(&dashboard.lock).unwrap().try_lock().is_ok()
    });
    fs::remove_file(&dashboard.lock).unwrap();
}

#[test]
fn dashboard_app_titles() {
    let server = hosted_dashboard_server();
    let s = &server;
    let scratch = Dir::new("ko-dash-title-");
    let project = scratch.join("title-project");
    let apps = project.join(".koapp/apps");
    fs::create_dir_all(apps.join("todo")).unwrap();
    fs::write(
        apps.join("todo/page.ts"),
        "document.body.textContent = 'APP';",
    )
    .unwrap();
    fs::write(apps.join("todo/app.json"), r#"{"name":"Todo list"}"#).unwrap();
    let shell = [
        "/bin/sh",
        "-c",
        r#"printf '\033]0;SHELL-TITLE\007\033]133;A\007\033]133;C;cmdline_url=the-command\007'; exec "$@""#,
        "sh",
    ]
    .into_iter()
    .map(PathBuf::from)
    .chain(dashboard_args())
    .collect();
    let dashboard = HostedDashboard::start_with_args(s, &project, None, shell);
    let owner = dashboard.owner.as_str();
    let title = |pane: &str, wanted: &str| {
        s.wait_row(pane, wanted, |row| row["title"] == wanted);
    };
    let status_title = |pane: &str, wanted: &str| {
        s.wait_row(pane, wanted, |row| row["status"]["title"] == wanted);
    };
    // The row of a shell shows the title of a record, not the OSC title.
    let shown = |pane: &str, wanted: &str| {
        title(pane, wanted);
        status_title(pane, wanted);
    };
    let gone = |pane: &str| {
        title(pane, "SHELL-TITLE");
        status_title(pane, "the-command");
    };
    shown(owner, "title-project: dashboard");

    let app = dashboard.launched("todo", "tab");
    status_title(&app, "Todo list");
    let page = format!("/panes/{app}/webview/");
    let mut headers = dashboard.headers[..dashboard.headers.len() - 2].to_vec();
    let (status, body) = s.exchange("GET", &page, &headers, b"");
    assert_eq!(status, 200);
    let html = String::from_utf8(body).unwrap();
    let build = html
        .split_once("const __APP_BUILD__ = \"")
        .unwrap()
        .1
        .split_once('"')
        .unwrap()
        .0;
    headers.push(("X-App-Build".into(), build.into()));
    headers.push(("Content-Type".into(), "application/json".into()));
    let sent = headers.clone();
    let report = |text: &str| {
        let mut reply = s.send_request(
            "POST",
            &format!("{page}@rpc/@title"),
            &sent,
            json!(text).to_string().as_bytes(),
        );
        assert_eq!(s.read_head(&mut reply, &mut Vec::new()).status, 204);
    };
    report("Groceries");
    status_title(&app, "Groceries");
    report("Two\u{1b}]0;lines\n  and\u{202e} marks");
    status_title(&app, "Two ]0;lines and marks");
    report("");
    status_title(&app, "Todo list");
    s.delete(&format!("/panes/{app}")).ok();

    let mut stop = s.send_request(
        "POST",
        &format!("{}@rpc/@stop-build", dashboard.base),
        &dashboard.headers,
        b"",
    );
    assert_eq!(s.read_head(&mut stop, &mut Vec::new()).status, 204);
    s.screen_has(owner, "DASHBOARD-DONE-1=0");
    gone(owner);

    let notes = project.join("notes.ts");
    fs::write(&notes, "document.body.textContent = 'NOTES';").unwrap();
    let koapp = koapp();
    let run = r#"trap : INT; printf '\033]0;SHELL-TITLE\007\033]133;A\007\033]133;C;cmdline_url=the-command\007'; "$@"; exec cat"#;
    let terminal = crate::panes::new_pane(
        s,
        &json!({"cwd": project, "command": {"type":"argv", "argv":
            ["/bin/sh", "-c", run, "sh", text_of(&koapp), "run", text_of(&notes)]}}),
    );
    shown(&terminal, "notes");
    s.text(&terminal, "\u{3}");
    gone(&terminal);

    // A restart in place takes the shell's title along: its server part titles the pane, which must
    // not come back as the shell's title.
    let diary = project.join("diary");
    fs::create_dir_all(&diary).unwrap();
    fs::write(
        diary.join("page.ts"),
        "import { word } from './server.ts'; void word();",
    )
    .unwrap();
    let module = "'use server';\nexport async function word() { return 1; }\n";
    fs::write(diary.join("server.ts"), module).unwrap();
    let terminal = crate::panes::new_pane(
        s,
        &json!({"cwd": project, "command": {"type":"argv", "argv":
            ["/bin/sh", "-c", run, "sh", text_of(&koapp), "run", text_of(&diary.join("page.ts")), "--ko-watch"]}}),
    );
    shown(&terminal, "diary");
    let restarted = format!("{module}process.stdout.write('\\x1b]0;RESTARTED\\x07');\n");
    fs::write(diary.join("server.ts"), restarted).unwrap();
    poll_detailed(
        "the restarted server part",
        (WATCH, Duration::from_millis(50)),
        || {
            let row = s.row(&terminal);
            (row["title"] == "RESTARTED")
                .then_some(())
                .ok_or_else(|| format!(": {row}"))
        },
    );
    let page = format!("/panes/{terminal}/webview/");
    headers.truncate(headers.len() - 2);
    // The new server part answers 503 until it takes pages.
    let mut html = String::new();
    poll_detailed(
        "the page of the restarted server part",
        (WATCH, Duration::from_millis(50)),
        || match s.exchange("GET", &page, &headers, b"") {
            (200, body) => {
                html = String::from_utf8(body).unwrap();
                Ok(())
            }
            (503, _) => Err(": 503".into()),
            (status, _) => panic!("{status}"),
        },
    );
    let build = html
        .split_once("const __APP_BUILD__ = \"")
        .unwrap()
        .1
        .split_once('"')
        .unwrap()
        .0;
    headers.push(("X-App-Build".into(), build.into()));
    headers.push(("Content-Type".into(), "application/json".into()));
    let mut reply = s.send_request(
        "POST",
        &format!("{page}@rpc/@title"),
        &headers,
        b"\"Diary\"",
    );
    assert_eq!(s.read_head(&mut reply, &mut Vec::new()).status, 204);
    shown(&terminal, "Diary");
    s.text(&terminal, "\u{3}");
    gone(&terminal);
    fs::remove_file(&dashboard.lock).unwrap();
}

/// Only for a real rebuild or server restart, which took 6-11 s on a loaded host.
const WATCH: Duration = Duration::from_secs(20);

#[test]
fn dashboard_apps_watch_their_files() {
    let server = hosted_dashboard_server();
    let s = &server;
    let scratch = Dir::new("ko-dash-watch-");
    let project = scratch.join("watch-project");
    let apps = project.join(".koapp/apps");
    let notes = apps.join("notes");
    fs::create_dir_all(&notes).unwrap();
    let page = |text: &str| {
        format!(
            "import {{ word }} from './server.ts'; void word(); document.body.textContent = '{text}';"
        )
    };
    let module = |text: &str| {
        format!("'use server';\nexport async function word() {{ return '{text}'; }}\n")
    };
    fs::write(notes.join("page.ts"), page("PAGE-ONE")).unwrap();
    fs::write(notes.join("server.ts"), module("SERVER-ONE")).unwrap();
    fs::write(apps.join("syntax.ts"), "export const = ;").unwrap();
    let dashboard = HostedDashboard::start(s, &project);
    let owner = dashboard.owner.as_str();
    let pane = dashboard.launched("notes", "tab");
    let place = tiled(s);
    let client: Headers = dashboard.headers[..dashboard.headers.len() - 2].to_vec();
    let base = |pane: &str| format!("/panes/{pane}/webview/");
    // The polls of the document cross restarts of the app.
    let document = |pane: &str| {
        let (status, body) = s.exchange_unless_cut("GET", &base(pane), &client, b"")?;
        (status == 200).then(|| String::from_utf8(body).unwrap())
    };
    let shows = |pane: &str, text: &str| {
        let mut html = String::new();
        poll_detailed(
            &format!("{text} in the page"),
            (WATCH, Duration::from_millis(50)),
            || match document(pane) {
                Some(found) if found.contains(text) => {
                    html = found;
                    Ok(())
                }
                _ => Err(String::new()),
            },
        );
        html
    };
    let build = |html: &str| {
        html.split_once("const __APP_BUILD__ = \"")
            .unwrap()
            .1
            .split_once('"')
            .unwrap()
            .0
            .to_owned()
    };
    let post = |html: &str, name: &str, body: Value| {
        let mut headers = client.clone();
        headers.push(("X-App-Build".into(), build(html)));
        headers.push(("Content-Type".into(), "application/json".into()));
        let mut reply = s.send_request(
            "POST",
            &format!("{}@rpc/{name}", base(&pane)),
            &headers,
            body.to_string().as_bytes(),
        );
        let mut buffer = Vec::new();
        let head = s.read_head(&mut reply, &mut buffer);
        (head.status, reply, buffer.split_off(head.size))
    };
    let word = |html: &str, wanted: &str| {
        let (status, mut reply, mut body) = post(html, "server/word", json!([]));
        assert_eq!(status, 200);
        while !String::from_utf8_lossy(&body).contains(wanted) {
            let mut part = [0; 1024];
            let count = reply.read(&mut part).unwrap();
            assert!(count > 0, "{}", String::from_utf8_lossy(&body));
            body.extend_from_slice(&part[..count]);
        }
    };
    s.wait_row(&pane, "the app's name", |row| {
        row["status"]["title"] == "notes"
    });
    let first = shows(&pane, "PAGE-ONE");
    word(&first, "SERVER-ONE");
    assert_eq!(post(&first, "@title", json!("Mine")).0, 204);
    s.wait_row(&pane, "the page's title", |row| {
        row["status"]["title"] == "Mine"
    });

    fs::write(notes.join("page.ts"), page("PAGE-TWO")).unwrap();
    shows(&pane, "PAGE-TWO");
    fs::write(notes.join("server.ts"), module("SERVER-TWO")).unwrap();
    // The server part starts again in the same process, with a new build.
    let mut restarted = String::new();
    poll_detailed(
        "the new server part",
        (WATCH, Duration::from_millis(50)),
        || match document(&pane) {
            Some(html) if html.contains("PAGE-TWO") => {
                let (status, _, body) = post(&html, "server/word", json!([]));
                let body = String::from_utf8_lossy(&body).into_owned();
                if status == 200 && body.contains("SERVER-TWO") {
                    restarted = html;
                    Ok(())
                } else {
                    Err(format!(": {status} {body}"))
                }
            }
            _ => Err(String::new()),
        },
    );
    assert_eq!(tiled(s), place);
    assert_eq!(s.row(&pane)["status"]["title"], "Mine");

    let mut headers = client.clone();
    headers.push(("Origin".into(), format!("ko://{pane}")));
    let mut stream = s.send_request(
        "GET",
        &format!("{}@rpc/@dev?b={}", base(&pane), build(&restarted)),
        &headers,
        b"",
    );
    let mut raw = Vec::new();
    let head = s.read_head(&mut stream, &mut raw);
    assert_eq!(head.status, 200);
    // The reads below each wait for a rebuild.
    stream.set_read_timeout(Some(WATCH)).unwrap();
    raw.drain(..head.size);
    let mut text = String::new();
    let mut until = |wanted: &str| loop {
        while let Some((used, bytes)) = chunk(&raw) {
            text.push_str(std::str::from_utf8(bytes).unwrap());
            raw.drain(..used);
        }
        if let Some(at) = text.find(wanted) {
            text.drain(..at + wanted.len());
            break;
        }
        let mut part = [0; 65536];
        let count = stream.read(&mut part).unwrap();
        assert!(count > 0, "the dev stream closed");
        raw.extend_from_slice(&part[..count]);
    };
    fs::write(notes.join("page.ts"), "export const = ;").unwrap();
    until("\"source\":\"build\"");
    assert!(document(&pane).unwrap().contains("PAGE-TWO"));
    fs::write(notes.join("page.ts"), page("PAGE-THREE")).unwrap();
    until("event: reload");
    assert!(document(&pane).unwrap().contains("PAGE-THREE"));
    assert_eq!(tiled(s), place);

    // A first build which fails serves the error.
    let broken = dashboard.launched("syntax.ts", "tab");
    shows(&broken, "data-koapp-errors");
    fs::write(
        apps.join("syntax.ts"),
        "document.body.textContent = 'MENDED';",
    )
    .unwrap();
    shows(&broken, "MENDED");

    let mut stop = s.send_request(
        "POST",
        &format!("{}@rpc/@stop-build", dashboard.base),
        &dashboard.headers,
        b"",
    );
    assert_eq!(s.read_head(&mut stop, &mut Vec::new()).status, 204);
    s.screen_has(owner, "DASHBOARD-DONE-1=0");
    fs::write(
        apps.join("syntax.ts"),
        "document.body.textContent = 'AFTER';",
    )
    .unwrap();
    shows(&broken, "AFTER");
    fs::remove_file(&dashboard.lock).unwrap();
}

#[test]
fn dashboard_source_fills_a_table_which_only_rows_writes() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    let file = services.join("notes.ts");
    fs::write(&file, include_str!("dashboard_fixtures/notes.ts")).unwrap();

    let dashboard = HostedDashboard::start(&s, &project);
    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let seen = || fs::read_to_string(project.join("seen")).unwrap_or_default();
    let last = |wanted: &str| poll(wanted, || seen().lines().last() == Some(wanted));
    last("2 ba");
    let (ok, out) = koapp(r#"query 'DELETE FROM "notes.Note"'"#);
    assert!(!ok);
    assert!(
        out.contains(r#""notes.Note" gets its rows from its service, so SQL cannot write it"#),
        "{out}"
    );
    fs::write(project.join("large"), "").unwrap();
    last("400 ");
    fs::write(project.join("small"), "").unwrap();
    last("2 ba");
    // The watch can start before the first replace.
    let counts: Vec<_> = seen()
        .lines()
        .map(|line| line.split(' ').next().unwrap().to_owned())
        .skip_while(|count| count == "0")
        .collect();
    assert!(
        counts
            .iter()
            .all(|count| ["2", "12002", "400"].contains(&count.as_str())),
        "{counts:?}"
    );
    fs::remove_file(&file).unwrap();
    poll("the service stops", || dashboard.services().is_empty());
    let (ok, out) = koapp(r#"query 'SELECT id FROM "notes.Note" ORDER BY id'"#);
    assert!(ok, "{out}");
    assert!(out.contains("/a") && out.contains("/b"), "{out}");
    dashboard.stop();
}

#[test]
fn dashboard_sql_writes_a_source_table_through_its_service() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    let files = project.join("files");
    fs::create_dir_all(&services).unwrap();
    fs::create_dir_all(&files).unwrap();
    fs::write(files.join("a"), "one").unwrap();
    let file = services.join("files.ts");
    fs::write(&file, include_str!("dashboard_fixtures/files.ts")).unwrap();
    fs::write(
        services.join("other.ts"),
        r#"import { appendFileSync, existsSync } from "node:fs";
import { service } from "ko:app/data";
export default service("other", { start(self, signal) {
  void (async () => {
    while (!existsSync(new URL("../../go", import.meta.url))) {
      signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await self.execute(`INSERT INTO "files.File" VALUES ('other', 'service')`);
    appendFileSync(new URL("../../went", import.meta.url), "ok");
  })().catch(error => appendFileSync(new URL("../../went", import.meta.url), String(error)));
} });
"#,
    )
    .unwrap();

    let dashboard = HostedDashboard::start(&s, &project);
    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let read = |id: &str| fs::read_to_string(files.join(id)).ok();
    let query = |sql: &str| koapp(&format!(r#"query "{}""#, sql.replace('"', r#"\""#)));
    // The source has to read its rows first.
    let mut returned = String::new();
    poll("the table takes writes", || {
        let (ok, out) = query(r#"INSERT INTO "files.File" VALUES ('b', 'two') RETURNING id, text"#);
        returned = out;
        ok
    });
    assert!(returned.contains("two"), "{returned}");
    assert_eq!(read("b").as_deref(), Some("two"));
    let (ok, out) = query(r#"UPDATE "files.File" SET text = 'three' WHERE id = 'a'"#);
    assert!(ok, "{out}");
    assert_eq!(read("a").as_deref(), Some("three"));
    let (ok, out) = query(r#"DELETE FROM "files.File" WHERE id = 'b'"#);
    assert!(ok, "{out}");
    assert_eq!(read("b"), None);

    let (ok, out) = query(r#"UPDATE "files.File" SET text = 'refused'"#);
    assert!(!ok);
    assert!(out.contains("the disk says no"), "{out}");
    assert_eq!(read("a").as_deref(), Some("three"));
    let (ok, out) = query(r#"SELECT id, text FROM "files.File""#);
    assert!(ok && out.contains("three"), "{out}");
    // The host logs the throw once, under the service of the table.
    let log = || fs::read_to_string(project.join(".koapp/logs/services.log")).unwrap_or_default();
    let thrown = |log: String| {
        log.lines()
            .filter(|line| line.contains(r#"Table "File" write: the disk says no"#))
            .count()
    };
    poll("the log has the throw", || thrown(log()) > 0);
    assert_eq!(thrown(log()), 1, "{}", log());

    fs::write(project.join("go"), "").unwrap();
    let went = || fs::read_to_string(project.join("went")).unwrap_or_default();
    poll("the other service writes", || !went().is_empty());
    assert_eq!(went(), "ok");
    assert_eq!(read("other").as_deref(), Some("service"));

    fs::remove_file(&file).unwrap();
    poll("the service stops", || dashboard.services().len() == 1);
    let (ok, out) = query(r#"DELETE FROM "files.File""#);
    assert!(!ok);
    assert!(
        out.contains(r#""files.File" is read-only now: the service "files" does not run"#),
        "{out}"
    );
    assert_eq!(read("a").as_deref(), Some("three"));
    dashboard.stop();
}

#[test]
fn dashboard_example_notes_keeps_files_and_table_equal() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    let notes = project.join("notes");
    fs::create_dir_all(&services).unwrap();
    fs::create_dir_all(&notes).unwrap();
    // Each step changes another file: a late event of an earlier write could show old text.
    for name in ["a.md", "d.md", "p.md", "u.md"] {
        fs::write(notes.join(name), "one").unwrap();
    }
    fs::write(
        services.join("notes.ts"),
        include_str!("../../../webview/app/examples/notes/notes.ts"),
    )
    .unwrap();

    let dashboard = HostedDashboard::start(&s, &project);
    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let query = |sql: &str| koapp(&format!(r#"query "{}""#, sql.replace('"', r#"\""#)));
    poll("the files are rows", || {
        query(r#"SELECT id FROM "notes.Note""#).1.contains("u.md")
    });
    let (ok, out) = koapp(
        r#"watch --initial 'SELECT id, text FROM "notes.Note" ORDER BY id' >watched 2>&1 & :"#,
    );
    assert!(ok, "{out}");
    let mut expected = Vec::new();
    let mut watched = |lines: &[&str]| {
        expected.extend(lines.iter().map(|line| line.to_string()));
        poll(lines[0], || {
            fs::read_to_string(project.join("watched"))
                .is_ok_and(|text| text.lines().count() >= expected.len())
        });
        let text = fs::read_to_string(project.join("watched")).unwrap();
        assert_eq!(text.lines().collect::<Vec<_>>(), expected);
    };
    watched(&[
        r#"{"added":{"id":"a.md","text":"one"}}"#,
        r#"{"added":{"id":"d.md","text":"one"}}"#,
        r#"{"added":{"id":"p.md","text":"one"}}"#,
        r#"{"added":{"id":"u.md","text":"one"}}"#,
    ]);
    fs::write(notes.join(".save"), "two").unwrap();
    fs::rename(notes.join(".save"), notes.join("a.md")).unwrap();
    watched(&[r#"{"changed":{"id":"a.md","text":"two"},"was":{"text":"one"}}"#]);
    let write = |sql: &str| {
        let (ok, out) = query(sql);
        assert!(ok, "{out}");
    };
    let read = |name: &str| fs::read_to_string(notes.join(name)).ok();
    write(r#"INSERT INTO "notes.Note" VALUES ('b.md', 'new')"#);
    assert_eq!(read("b.md").as_deref(), Some("new"));
    watched(&[r#"{"added":{"id":"b.md","text":"new"}}"#]);
    write(r#"UPDATE "notes.Note" SET text = 'newer' WHERE id = 'u.md'"#);
    assert_eq!(read("u.md").as_deref(), Some("newer"));
    watched(&[r#"{"changed":{"id":"u.md","text":"newer"},"was":{"text":"one"}}"#]);
    write(r#"UPDATE "notes.Note" SET id = 'c.md' WHERE id = 'p.md'"#);
    assert_eq!((read("p.md"), read("c.md").as_deref()), (None, Some("one")));
    watched(&[
        r#"{"added":{"id":"c.md","text":"one"}}"#,
        r#"{"removed":{"id":"p.md","text":"one"}}"#,
    ]);
    write(r#"DELETE FROM "notes.Note" WHERE id = 'd.md'"#);
    assert_eq!(read("d.md"), None);
    watched(&[r#"{"removed":{"id":"d.md","text":"one"}}"#]);
    let (ok, out) = query(r#"INSERT INTO "notes.Note" VALUES ('../out.md', 'out')"#);
    assert!(!ok);
    assert!(
        out.contains("is not a file name which ends in .md"),
        "{out}"
    );
    assert!(!project.join("out.md").exists());
    dashboard.stop();
}

#[test]
fn dashboard_table_functions_give_their_rows_to_queries() {
    let s = hosted_dashboard_server();
    let project = s.scratch.join("project");
    let services = project.join(".koapp/services");
    fs::create_dir_all(&services).unwrap();
    let file = services.join("github.ts");
    fs::write(&file, include_str!("dashboard_fixtures/issues.ts")).unwrap();

    let dashboard = HostedDashboard::start(&s, &project);
    let koapp = koapp_shell(&s, &dashboard.session, &project);
    let query = |sql: &str| koapp(&format!(r#"query "{}""#, sql.replace('"', r#"\""#)));
    poll("the service is ready", || dashboard.services().len() == 1);
    let mut rows = String::new();
    poll("the function answers", || {
        let (ok, out) =
            query(r#"SELECT number, title FROM "github.issues"('open', 2) ORDER BY number"#);
        rows = out;
        ok
    });
    assert!(rows.contains("open 1") && rows.contains("open 2"), "{rows}");
    assert!(!rows.contains("open 3"), "{rows}");

    let (ok, out) = koapp("call github.many '{}'");
    assert!(ok, "{out}");
    assert!(out.contains("29,30,31]"), "{out}");
    let (ok, out) = koapp("call github.held '{}'");
    assert!(ok, "{out}");
    assert!(out.contains("cannot run in a transaction"), "{out}");

    let insert = r#"INSERT INTO "github.Saved" SELECT CAST(number AS TEXT), title FROM "github.issues"('new', 2)"#;
    let mut inserted = String::new();
    poll("the table takes writes", || {
        let (ok, out) = query(insert);
        inserted = out;
        ok || !inserted.contains("still reads its rows")
    });
    let saved = fs::read_to_string(project.join("saved")).unwrap_or_default();
    assert_eq!(saved, "new 1\nnew 2\n", "{inserted}");

    let watch = |sql: &str, to: &str| {
        let sql = sql.replace('"', r#"\""#);
        let (ok, out) = koapp(&format!(r#"watch --initial "{sql}" >{to} 2>&1 & :"#));
        assert!(ok, "{out}");
    };
    let shows = |file: &str, text: &str| {
        poll(text, || {
            fs::read_to_string(project.join(file)).is_ok_and(|all| all.contains(text))
        });
    };
    let calls =
        || fs::read_to_string(project.join("calls")).map_or(0, |calls| calls.lines().count());
    let stale = || {
        let (ok, out) = koapp("call github.stale '{}'");
        assert!(ok, "{out}");
    };
    watch(
        r#"SELECT i.title, s.title AS saved FROM "github.issues"('live', 2) i LEFT JOIN "github.Saved" s ON s.id = CAST(i.number AS TEXT)"#,
        "watched",
    );
    shows("watched", r#""title":"live 1","saved":"new 1""#);
    let (ok, out) = query(r#"UPDATE "github.Saved" SET title = 'seen' WHERE id = '1'"#);
    assert!(ok, "{out}");
    shows("watched", r#""saved":"seen""#);
    assert_eq!(calls(), 1);

    fs::write(project.join("suffix"), " later").unwrap();
    stale();
    shows("watched", "live 1 later");
    fs::write(project.join("suffix"), "throw").unwrap();
    stale();
    poll("the function throws", || calls() == 3);
    let (ok, out) = query(r#"UPDATE "github.Saved" SET title = 'kept' WHERE id = '1'"#);
    assert!(ok, "{out}");
    shows("watched", r#""title":"live 1 later","saved":"kept""#);

    fs::write(project.join("suffix"), " again").unwrap();
    let mut source = fs::read_to_string(&file).unwrap();
    source.push_str("// Starts the service again.\n");
    fs::write(&file, source).unwrap();
    shows("watched", "live 1 again");

    for command in ["search issues", "describe github.issues"] {
        let (ok, out) = koapp(command);
        assert!(ok, "{out}");
        // `describe` prints indented JSON.
        assert!(
            out.replace(' ', "").contains(r#""kind":"function""#),
            "{out}"
        );
    }

    let source = fs::read_to_string(&file).unwrap();
    fs::remove_file(&file).unwrap();
    // Each `koapp watch` which runs is a service too.
    poll("the service stops", || {
        dashboard
            .services()
            .iter()
            .all(|service| service["name"] != "github")
    });
    let (ok, out) = query(r#"SELECT * FROM "github.issues"('open')"#);
    assert!(!ok);
    assert!(
        out.contains(r#""github.issues" is not available: the service "github" is not ready"#),
        "{out}"
    );
    watch(r#"SELECT title FROM "github.issues"('late', 1)"#, "waits");
    fs::write(&file, source).unwrap();
    shows("waits", "late 1 again");
    dashboard.stop();
}
