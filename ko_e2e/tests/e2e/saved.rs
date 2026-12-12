use ko_sys::pid::Exit;
use serde_json::{Value, json};

use crate::harness::{poll, start};
use crate::outer::{Keys, Outer};

#[test]
fn saved_sessions_restart_closed_without_starting_panes() {
    let mut server = start(&[]);
    let pane = crate::panes::post(
        &server,
        None,
        "/panes",
        &json!({"cwd": server.dir.to_str().unwrap()}),
    );
    let session = pane["session"].as_str().unwrap();
    let file = server
        .dir
        .join("sessions")
        .join(session)
        .join("layout.json");
    poll("the saved session", || file.is_file());
    let saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved["session"]["id"], pane["session"]);
    assert_eq!(saved["panes"][0]["id"], pane["pane"]);
    let stopped = server.ko(&["kill-server"], "");
    assert_eq!(stopped.exit, Exit::Exited(0), "{}", stopped.stderr);
    server.start_again(&[]);
    let layout = server.ko(&["layout"], "");
    assert_eq!(layout.exit, Exit::Exited(0), "{}", layout.stderr);
    let layout: Value = serde_json::from_str(&layout.stdout).unwrap();
    assert_eq!(layout["layout"]["sessions"][0]["state"], "closed");
    assert_eq!(layout["layout"]["sessions"][0]["id"], pane["session"]);
    assert!(server.rows().is_empty());
    let (mut first, _) = server.client(None);
    let (mut second, _) = server.client(None);
    first.send(&json!({"type":"select", "request":1, "session":session, "pane":"pane_999"}));
    let selected = first.event("selected");
    assert_eq!(selected["request"], 1);
    assert_eq!(selected["pane"], pane["pane"]);
    second.send(&json!({"type":"select", "request":2, "session":session}));
    let selected = second.event("selected");
    assert_eq!(selected["request"], 2);
    assert_eq!(selected["pane"], pane["pane"]);
    assert_eq!(server.rows().len(), 1);
    let restored = pane["pane"].as_str().unwrap();
    server.text(restored, "printf 'RESTORED-DIR=<%s>\\n' \"$PWD\"\n");
    server.screen_has(
        restored,
        &format!("RESTORED-DIR=<{}>", server.dir.display()),
    );
    let next = crate::panes::post(&server, None, "/panes", &json!({}));
    let number = |value: &Value| {
        value
            .as_str()
            .unwrap()
            .strip_prefix("pane_")
            .unwrap()
            .parse::<u64>()
            .unwrap()
    };
    assert!(number(&next["pane"]) > number(&pane["pane"]));
    server.delete(&format!("/sessions/{session}"));
    poll("the deleted session file to go", || !file.exists());
    let next_file = server
        .dir
        .join("sessions")
        .join(next["session"].as_str().unwrap())
        .join("layout.json");
    poll("the second session file", || next_file.is_file());
    drop(first);
    drop(second);
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    server.start_again(&[]);
    let terminal = Outer::new(&server.dir, Keys::Extended);
    terminal.attach("");
    terminal.wait(
        "the TUI to open the saved session without creating a session",
        || {
            let rows = server.rows();
            rows.len() == 1 && rows[0]["id"] == next["pane"]
        },
    );
    terminal.detach();
}

#[test]
fn saved_opening_guards_fallbacks_and_shutdown_preserve_the_right_sessions() {
    use crate::harness::{quote, write_config};
    use std::os::unix::fs::PermissionsExt;

    let mut server = crate::harness::start_with(
        std::path::Path::new("/bin/sh"),
        &[("KO_RUNTIME_COMMAND_KIND", "1")],
        &[],
    );
    let root = server.dir.to_path_buf();
    let gone = root.join("gone");
    std::fs::create_dir(&gone).unwrap();
    let launches = root.join("page-launches");
    let page_request = json!({"command":{"type":"page","argv":["/bin/sh","-c",format!("printf x >> {}; exec sleep 60", quote(launches.to_str().unwrap()))]}});
    let base = crate::panes::post(
        &server,
        None,
        "/panes",
        &json!({"command":{"type":"shell","command":format!("{}; exec /bin/sh", crate::harness::PRINT_TOKEN)}}),
    );
    let base_id = base["pane"].as_str().unwrap();
    server.screen_has(base_id, "TOKEN<");
    let child = crate::panes::post(&server, None, "/panes", &json!({"parent":base["pane"]}));
    let grandchild = crate::panes::post(&server, None, "/panes", &json!({"parent":child["pane"]}));
    let dead = crate::panes::post(
        &server,
        None,
        "/panes",
        &json!({"session":base["session"],"close":"keep","command":{"type":"shell","command":"exit 0"}}),
    );
    let runtime = server
        .ko_as(
            Some(base_id),
            &["api", "--method", "PUT", "--input", "-", "/runtimes/ad-hoc"],
            r#"{"command":{}}"#,
        )
        .json();
    assert_eq!(
        runtime["source"],
        json!({"type":"session","id":base["session"]})
    );
    let ad_hoc = crate::panes::post(
        &server,
        None,
        "/panes",
        &json!({"session":base["session"],"runtime":"ad-hoc"}),
    );
    let exiting = crate::panes::post(&server, None, "/panes", &json!({}));
    let page = crate::panes::post(&server, None, "/panes", &page_request);
    let missing_cwd = crate::panes::post(
        &server,
        None,
        "/panes",
        &json!({"cwd":gone.to_str().unwrap()}),
    );
    let bad_mode = crate::panes::post(&server, None, "/panes", &json!({}));
    let unfinished = crate::panes::post(&server, None, "/panes", &json!({}));
    let rollback = crate::panes::post(&server, None, "/panes", &page_request);
    let unknown = crate::panes::post(&server, None, "/panes", &json!({}));
    let file = |pane: &Value| {
        root.join("sessions")
            .join(pane["session"].as_str().unwrap())
            .join("layout.json")
    };
    poll("the kept dead pane", || {
        server
            .rows()
            .iter()
            .any(|row| row["id"] == dead["pane"] && !row["dead"].is_null())
    });
    server.edit(|layout| {
        let session = layout["sessions"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|session| session["id"] == base["session"])
            .unwrap();
        let window = session["windows"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|window| window["id"] == base["window"])
            .unwrap();
        window["name"] = json!("projected");
    });
    poll("the save after all excluded panes exist", || {
        std::fs::read(file(&base))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|saved| {
                saved["session"]["windows"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|window| window["id"] == base["window"] && window["name"] == "projected")
            })
    });
    let projected: Value = serde_json::from_slice(&std::fs::read(file(&base)).unwrap()).unwrap();
    assert_eq!(
        projected["panes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pane| pane["id"].clone())
            .collect::<Vec<_>>(),
        vec![base["pane"].clone()]
    );
    assert_eq!(projected["session"]["windows"].as_array().unwrap().len(), 1);
    for excluded in [&child, &grandchild, &dead, &ad_hoc] {
        assert!(server.has_pane(excluded["pane"].as_str().unwrap()));
    }
    poll("all session files", || {
        [
            &base,
            &exiting,
            &page,
            &missing_cwd,
            &bad_mode,
            &unfinished,
            &rollback,
            &unknown,
        ]
        .iter()
        .all(|pane| file(pane).is_file())
    });
    poll("both page creation commands", || {
        std::fs::read(&launches).is_ok_and(|bytes| bytes == b"xx")
    });
    server.text(exiting["pane"].as_str().unwrap(), "exit\n");
    poll("the shell's exit removal", || {
        !server.has_pane(exiting["pane"].as_str().unwrap())
    });
    assert!(file(&exiting).is_file());
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    std::fs::remove_dir(&gone).unwrap();
    std::fs::set_permissions(file(&bad_mode), std::fs::Permissions::from_mode(0o640)).unwrap();
    let mut failed: Value =
        serde_json::from_slice(&std::fs::read(file(&rollback)).unwrap()).unwrap();
    failed["panes"][0]["body"]["command"] = json!({"type":"page","argv":["/no/such/saved-page"]});
    std::fs::write(file(&rollback), serde_json::to_vec(&failed).unwrap()).unwrap();
    let mut missing: Value =
        serde_json::from_slice(&std::fs::read(file(&unknown)).unwrap()).unwrap();
    missing["panes"][0]["runtime"] = json!("missing-saved-runtime");
    std::fs::write(file(&unknown), serde_json::to_vec(&missing).unwrap()).unwrap();
    server.start_again(&[]);
    assert!(server.rows().is_empty());
    assert!(file(&bad_mode).with_file_name("layout.bad").is_file());
    let layout = server.ko(&["layout"], "").json();
    assert!(
        !layout["layout"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|session| session["id"] == bad_mode["session"])
    );
    poll("the quarantine log line", || {
        std::fs::read_to_string(root.join("log"))
            .unwrap()
            .contains(&format!("saved quarantine {}", file(&bad_mode).display()))
    });
    assert_eq!(std::fs::read(&launches).unwrap(), b"xx");
    let (mut client, _) = server.client(None);
    let select = |client: &mut crate::harness::Ws, request: u64, pane: &Value| {
        client.send(&json!({"type":"select","request":request,"session":pane["session"]}));
        let selected = client.event("selected");
        assert_eq!(selected["request"], request);
        selected
    };
    let prior = select(&mut client, 1, &base);
    assert_eq!(prior["pane"], base["pane"]);
    client.send(&json!({"type":"switch","request":2,"over":"session","direction":"next"}));
    let switched = client.event("selected");
    assert_eq!(switched["request"], 2);
    assert_eq!(switched["pane"], base["pane"]);
    assert_eq!(server.rows().len(), 1);
    assert_eq!(std::fs::read(&launches).unwrap(), b"xx");
    std::fs::rename(
        file(&unfinished),
        file(&unfinished).with_file_name("layout.restoring"),
    )
    .unwrap();
    let selected = select(&mut client, 3, &unfinished);
    assert_eq!(selected["pane"], prior["pane"]);
    assert!(file(&unfinished).with_file_name("layout.bad").is_file());
    let layout = server.ko(&["layout"], "").json();
    assert!(
        !layout["layout"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|session| session["id"] == unfinished["session"])
    );
    let selected = select(&mut client, 4, &rollback);
    assert_eq!(selected["pane"], prior["pane"]);
    assert!(file(&rollback).is_file());
    assert!(!file(&rollback).with_file_name("layout.restoring").exists());
    let layout = server.ko(&["layout"], "").json();
    assert_eq!(
        layout["layout"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|session| session["id"] == rollback["session"])
            .unwrap()["state"],
        "closed"
    );
    assert_eq!(server.rows().len(), 1);
    let selected = select(&mut client, 5, &unknown);
    assert_eq!(selected["pane"], prior["pane"]);
    assert!(!file(&unknown).exists());
    poll("the missing-runtime log line", || {
        std::fs::read_to_string(root.join("log"))
            .unwrap()
            .contains("missing-saved-runtime")
    });
    let selected = select(&mut client, 6, &exiting);
    assert_eq!(selected["pane"], exiting["pane"]);
    let selected = select(&mut client, 7, &missing_cwd);
    assert_eq!(selected["pane"], missing_cwd["pane"]);
    let restored = missing_cwd["pane"].as_str().unwrap();
    server.text(restored, "printf 'FALLBACK=<%s>\\n' \"$PWD\"\n");
    server.screen_has(
        restored,
        &format!("FALLBACK=<{}>", std::env::current_dir().unwrap().display()),
    );
    let selected = select(&mut client, 8, &page);
    assert_eq!(selected["pane"], page["pane"]);
    poll("the restored page creation command", || {
        std::fs::read(&launches).is_ok_and(|bytes| bytes == b"xxx")
    });
    drop(client);
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    let unchanged = std::fs::read(file(&base)).unwrap();
    let directories = std::fs::read_dir(root.join("sessions")).unwrap().count();
    write_config(&root, "server:\n  persist: false\n");
    server.start_again(&[]);
    assert!(
        server.ko(&["layout"], "").json()["layout"]["sessions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let disabled = crate::panes::post(&server, None, "/panes", &json!({"name":"disabled-only"}));
    let terminal = Outer::new(&server.dir, Keys::Extended);
    terminal.attach(disabled["pane"].as_str().unwrap());
    terminal.quiet();
    assert_eq!(disabled["session"], base["session"]);
    assert_eq!(std::fs::read(file(&base)).unwrap(), unchanged);
    assert_eq!(
        std::fs::read_dir(root.join("sessions")).unwrap().count(),
        directories
    );
    terminal.detach();
}

fn greeting_fixture(runtime: bool) -> (crate::harness::Server, Value) {
    let mut server = start(&[]);
    let pane = crate::panes::post(&server, None, "/panes", &json!({}));
    let file = server
        .dir
        .join("sessions")
        .join(pane["session"].as_str().unwrap())
        .join("layout.json");
    poll("the greeting fixture save", || file.is_file());
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    if runtime {
        let mut saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        saved["panes"][0]["runtime"] = json!("dev");
        std::fs::write(&file, serde_json::to_vec(&saved).unwrap()).unwrap();
        crate::harness::write_config(&server.dir, "runtimes:\n  dev:\n    command: {}\n");
    }
    server.start_again(&[("KO_RUNTIME_COMMAND_KIND", "1")]);
    (server, pane)
}

fn greeting(server: &crate::harness::Server, session: &Value) -> (crate::harness::Ws, Value) {
    let mut ws = server.hello(crate::harness::Hello {
        selection: json!({"session":session}),
        focused: true,
        size: crate::harness::size(80, 24),
        windows: vec![],
    });
    let mut next = |expected: &str| {
        let crate::harness::Message::Text(text) = ws.read() else {
            panic!("expected {expected}");
        };
        let (tag, payload) = crate::harness::tagged(&text).unwrap();
        assert_eq!(tag, expected, "greeting event: {text}");
        payload
    };
    next("welcome");
    let layout = next("layout");
    next("selected");
    (ws, layout)
}

#[test]
fn saved_greeting_opens_runtime_after_one_full_layout() {
    let (server, pane) = greeting_fixture(true);
    let (_ws, layout) = greeting(&server, &pane["session"]);
    assert_eq!(layout["panes"][0]["id"], pane["pane"]);
}

#[test]
fn saved_greeting_unfinished_marker_sends_only_one_layout() {
    let (server, pane) = greeting_fixture(false);
    let path = server
        .dir
        .join("sessions")
        .join(pane["session"].as_str().unwrap());
    std::fs::rename(path.join("layout.json"), path.join("layout.restoring")).unwrap();
    let (_ws, layout) = greeting(&server, &pane["session"]);
    assert!(layout["layout"]["sessions"].as_array().unwrap().is_empty());
}

#[test]
fn saved_greeting_contains_panes_from_other_open_sessions() {
    let (server, pane) = greeting_fixture(false);
    let other = crate::panes::post(&server, None, "/panes", &json!({}));
    let (_ws, layout) = greeting(&server, &pane["session"]);
    let mut ids: Vec<_> = layout["panes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].clone())
        .collect();
    ids.sort_by_key(Value::to_string);
    let mut expected = vec![other["pane"].clone(), pane["pane"].clone()];
    expected.sort_by_key(Value::to_string);
    assert_eq!(ids, expected);
}

#[test]
fn saved_order_only_edit_survives_restart() {
    let mut server = start(&[]);
    let a = crate::panes::post(&server, None, "/panes", &json!({}));
    let b = crate::panes::post(&server, None, "/panes", &json!({}));
    let order = server.dir.join("sessions/order");
    let read = || {
        std::fs::read(&order)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    };
    poll("the initial saved order", || {
        read() == Some(json!([a["session"], b["session"]]))
    });
    server.edit(|layout| layout["sessions"].as_array_mut().unwrap().reverse());
    poll("the order-only save", || {
        read() == Some(json!([b["session"], a["session"]]))
    });
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    server.start_again(&[]);
    let layout = server.ko(&["layout"], "").json();
    assert_eq!(layout["layout"]["sessions"][0]["id"], b["session"]);
    assert_eq!(layout["layout"]["sessions"][1]["id"], a["session"]);
}
