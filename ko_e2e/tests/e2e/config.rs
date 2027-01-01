use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use serde_json::{Value, json};

use crate::harness::{
    DEADLINE, Dir, history_lines, run_ko, run_program, start, start_in, test_env, write_config,
};
use crate::messages::{ack, open, received};

#[test]
fn server_allow_uid() {
    let dir = Dir::new("ko-allow-uid-");
    fs::set_permissions(&*dir, fs::Permissions::from_mode(0o710)).unwrap();
    let uid = ko_sys::sock::uid().to_string();
    let s = start_in(
        dir,
        std::path::Path::new("/bin/sh"),
        &[],
        &["--allow-uid", &uid],
    );
    assert_eq!(
        fs::metadata(s.dir.join("socket"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o660
    );
    assert!(s.ko(&["api", "/version"], "").json()["build"].is_string());
    let plain = start(&[]);
    let probe = plain.scratch.join("socket");
    let _socket = std::os::unix::net::UnixListener::bind(&probe).unwrap();
    assert_eq!(
        fs::metadata(plain.dir.join("socket"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        fs::metadata(probe).unwrap().permissions().mode() & 0o777
    );
    let (status, reply) = plain.exchange(
        "GET",
        "/version",
        &plain.headers_with(&[("Remote-User", "ana")]),
        b"",
    );
    let reply: Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(
        (status, &reply["kind"]),
        (409, &json!("refused")),
        "{reply}"
    );
    let invalid = run_ko(
        &s.scratch,
        &test_env(&s.dir),
        &["server", "--allow-uid", "x"],
        "",
    );
    invalid.error(124);
}

#[test]
fn defaults_and_pane_environment() {
    let dir = Dir::new("ko-config-long-environment-socket-path-");
    write_config(
        &dir,
        "server:\n  scrollback: {bytes: 83886080, lines: 100}\n",
    );
    let s = start_in(dir, std::path::Path::new("/bin/sh"), &[], &[]);
    let data = super::harness::ko()
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("share/ko");
    assert!(data.join("nvim/site/plugin/ko.lua").is_file());
    let (mut c, welcome) = s.client(None);
    let terminal = &welcome["limits"]["terminal"];
    let scrollback = &terminal["scrollback"];
    assert_eq!(
        scrollback["type"],
        json!("scrollback"),
        "limits: {}",
        welcome["limits"]
    );
    assert_eq!(scrollback["max_bytes"], json!(80 * 1024 * 1024));
    assert_eq!(scrollback["max_lines"], json!(100));
    assert_eq!(terminal["continuation_max_bytes"], json!(65 * 1024 * 1024));

    let mut env = test_env(&s.dir);
    env.extend([
        b"KO_FUZZ_SECONDS=abc".to_vec(),
        b"KO_FUZZ_SEED=abc".to_vec(),
        b"KO_AFL_SOURCE=/nonexistent".to_vec(),
    ]);
    let version = run_ko(&s.scratch, &env, &["version"], "").json();
    let build = version["build"].as_str().unwrap_or_default().to_owned();
    assert!(!build.is_empty(), "ko version has no build field");

    let pane = s.new_pane(json!({"close": "keep", "cwd": "/tmp", "env": [
        {"name": "X", "value": "custom"},
        {"name": "TERM", "value": "wrong"},
        {"name": "KO_PANE", "value": "wrong"}
    ]}));
    let mut view = s.ws(&format!("/panes/{pane}/view"));
    let prompt_end = if ko_sys::sock::uid() == 0 { "# " } else { "$ " };
    view.ready(prompt_end);
    let command = format!(
        "{}; printf '%s|%s|%s|%s|%s|%s|%s\\n' \"$TERM\" \"$KO_PANE\" \"$KO_SOCKET\" \"$X\" \"$TERM_PROGRAM\" \"$TERM_PROGRAM_VERSION\" \"$XDG_DATA_DIRS\"; pwd; exit\n",
        history_lines(3000)
    );
    s.text(&pane, &command);
    c.event("dead");

    let screen = s
        .ko(&["api", &format!("/panes/{pane}/screen?history=all")], "")
        .ok();
    let expected = format!(
        "xterm-ghostty|{pane}|{}/socket|custom|ko|{build}|{}:/usr/local/share:/usr/share",
        s.dir.display(),
        data.display()
    );
    assert!(
        screen.lines().collect::<String>().contains(&expected),
        "pane environment: {screen:?}"
    );
    assert!(screen.contains("/tmp"), "pane cwd: {screen:?}");
    assert!(
        screen.contains("history-2999"),
        "last history line: {screen:?}"
    );
    assert!(
        !screen.contains("history-0\n") && !screen.contains("history-0\r"),
        "lines limit kept {} bytes of history",
        screen.len()
    );

    let alternative = s.scratch.join("altsh");
    fs::write(&alternative, "#!/bin/sh\nexec /bin/sh \"$@\"\n").unwrap();
    fs::set_permissions(&alternative, fs::Permissions::from_mode(0o755)).unwrap();
    let report = || {
        let command = format!(
            "{}; echo \"shell=$KO_SHELL\"; exec cat",
            history_lines(3000)
        );
        let pane =
            s.new_pane(json!({"cwd": "/tmp", "command": {"type": "shell", "command": command}}));
        let history = |pane: &str| {
            s.ko(&["api", &format!("/panes/{pane}/screen?history=all")], "")
                .ok()
        };
        (pane, history)
    };
    write_config(
        &s.dir,
        &format!("server:\n  shell: {}\n", alternative.display()),
    );
    let (edited, history) = report();
    s.screen_has(&edited, &format!("shell={}", alternative.display()));
    assert!(
        history(&edited).contains("history-0"),
        "the edit dropped the limits"
    );
    let (_second, welcome) = s.client(None);
    assert_eq!(
        welcome["limits"]["terminal"]["scrollback"]["max_lines"],
        json!(null)
    );
    write_config(&s.dir, "server: [");
    let (broken, history) = report();
    s.screen_has(&broken, "shell=/bin/sh");
    assert!(history(&broken).contains("history-0"), "defaults apply");

    let refused = |new: serde_json::Value| {
        let mut document = s.doc();
        document["layout"]["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": pane}, {"pane": {"new": new}}]});
        s.ko(
            &["api", "-X", "PUT", "--input", "-", "/layout"],
            &document.to_string(),
        )
        .http_error(400)
    };
    let error = refused(json!({"cwd": "relative"}));
    assert!(error.contains(r#""kind":"invalid""#), "{error}");
    let error = refused(json!([]));
    assert!(error.contains("a record must be a JSON object"), "{error}");
}

#[test]
fn a_server_has_one_instance_for_all_its_clients() {
    let (first, second) = (start(&[]), start(&[]));
    let (_a, welcome_a) = first.client(None);
    let (_b, welcome_b) = first.client(None);
    let (_c, welcome_c) = second.client(None);
    assert!(
        welcome_a["instance"]
            .as_str()
            .is_some_and(|text| !text.is_empty()),
        "welcome: {welcome_a}"
    );
    assert_eq!(welcome_b["instance"], welcome_a["instance"]);
    assert_ne!(welcome_c["instance"], welcome_a["instance"]);
}

#[test]
fn the_server_options_that_the_file_replaced_are_refused() {
    let dir = Dir::new("ko-run-");
    for option in [
        &["--shell", "/bin/sh"][..],
        &["--scrollback-bytes", "1M"],
        &["--scrollback-lines", "1"],
        &["--no-scrollback"],
    ] {
        let args = [&["server"][..], option].concat();
        let error = run_ko(&dir, &test_env(&dir), &args, "").error(124);
        assert!(error.contains("unexpected argument"), "{option:?}: {error}");
    }
}

#[test]
fn each_request_of_the_proxy_has_its_own_person() {
    let s = start(&["--allow-uid", &ko_sys::sock::uid().to_string()]);
    let ana = json!({"login": "ana", "name": "Ana Lind", "owner": false});
    let bo = json!({"login": "bo", "owner": false});
    let pane = s.token_pane("exec cat");
    let mut messages = open(&s, &pane);
    let mut connection = s.dial().unwrap();
    let mut send = |headers: &[(&str, &str)], id: &str| {
        let body = json!({"id": id, "kind": "message", "text": "hi"}).to_string();
        s.write_request(
            &mut connection,
            "POST",
            &format!("/panes/{pane}/messages"),
            &s.headers_with(headers),
            body.as_bytes(),
        );
        let message = received(&mut messages);
        ack(&mut messages, id);
        let message = message["from"].clone();
        let (status, _) = s.reply_unless_cut(&mut connection).expect("a reply");
        (status, message)
    };
    let named = [("Remote-User", "ana"), ("Remote-Name", "Ana Lind")];
    let (status, from) = send(&named, "id000001");
    assert_eq!(
        (status, from),
        (200, json!({"type": "user", "person": ana}))
    );
    let (status, from) = send(&[("Remote-User", "bo")], "id000002");
    assert_eq!((status, from), (200, json!({"type": "user", "person": bo})));
    let (status, from) = send(&[], "id000003");
    let id = run_program(
        &s.scratch,
        Path::new("/usr/bin/id"),
        &[],
        &["-un"],
        "",
        DEADLINE,
    )
    .ok();
    let owner = from["person"].clone();
    assert_eq!(
        (status, &from["type"], &owner["login"], &owner["owner"]),
        (200, &json!("user"), &json!(id.trim()), &json!(true))
    );
    let (status, reply) = s.exchange(
        "POST",
        &format!("/panes/{pane}/messages"),
        &s.headers_with(&[("Remote-User", "")]),
        br#"{"id":"id000004","kind":"message","text":"hi"}"#,
    );
    let reply: Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(
        (status, &reply["kind"]),
        (400, &json!("invalid")),
        "{reply}"
    );

    let client = |headers: &[(&str, &str)], device: &str| {
        let mut ws = s
            .dial_ws("/client", Some(s.headers_with(headers)), 101)
            .unwrap();
        ws.send(&json!({
            "type": "hello", "program": "ko", "device": device, "remote": false,
            "webview": "none", "focused": false, "sizing": {"type": "disabled"},
        }));
        let welcome = ws.welcome();
        (ws, welcome)
    };
    let (_first, plain) = client(&[], "desk");
    let (_second, theirs) = client(&named, "phone");
    assert_eq!((&plain["person"], &theirs["person"]), (&owner, &ana));
    assert_eq!(
        s.ko(&["api", "/clients"], "").json(),
        json!([
            {"client": plain["client"], "person": owner, "device": "desk", "program": "ko"},
            {"client": theirs["client"], "person": ana, "device": "phone", "program": "ko"},
        ])
    );
}
