use serde_json::{Value, json};
use std::fs;

use crate::harness::{Message, Server, poll, quote, start, text_of};
use crate::panes::{api, new_pane, refused};
use crate::runtime::{fifo, release};

fn page(s: &Server, script: &str, extra: Value) -> String {
    let mut request = json!({
        "cwd": text_of(&s.scratch),
        "command": {"type":"page", "argv":["/bin/sh", "-c", format!("printf '%s' \"$KO_PANE_TOKEN\" > \"$KO_PANE.token\"; {script}")]}
    });
    request
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let pane = s.new_pane(request);
    poll("page token", || {
        fs::read_to_string(s.scratch.join(format!("{pane}.token")))
            .is_ok_and(|token| !token.is_empty())
    });
    pane
}

fn headers(s: &Server, pane: &str) -> crate::harness::Headers {
    let mut headers = s.headers();
    headers.push(("Ko-Pane".into(), pane.into()));
    headers.push((
        "Ko-Pane-Token".into(),
        fs::read_to_string(s.scratch.join(format!("{pane}.token"))).unwrap(),
    ));
    headers
}

#[test]
fn page_location_reports_and_refusals() {
    let s = start(&[]);
    let pane = page(&s, "exec cat", json!({}));
    let (mut client, _) = s.client(None);
    client.send(&json!({"type":"page","pane":pane,"path":"/topic?at=a%20b"}));
    let surface = client.event("surface");
    assert_eq!(surface["surface"]["page"]["path"], "/topic?at=a%20b");
    assert_eq!(s.row(&pane)["surface"], surface["surface"]);
    let terminal = s.new_pane(json!({}));
    let dead = s.new_pane(
        json!({"command":{"type":"argv","argv":["/bin/sh","-c","exit 0"]},"close":"keep"}),
    );
    s.wait_row(&dead, "dead terminal", |row| !row["dead"].is_null());
    for (target, path) in [(&pane, "/#bad"), (&terminal, "/"), (&dead, "/")] {
        let (mut client, _) = s.client(None);
        client.send(&json!({"type":"page","pane":target,"path":path}));
        client.event("refused");
    }
    s.delete(&format!("/panes/{pane}"));
    client.event("layout");
    client.send(&json!({"type":"page","pane":pane,"path":"/late"}));
    client.send(&json!({"type":"select","request":91,"pane":terminal}));
    assert_eq!(client.event("selected")["request"], 91);
}

#[test]
fn page_contract_proxy_status_and_refusals() {
    let s = crate::runtime::serve_in(
        crate::harness::Dir::new("ko-page-"),
        "runtimes:\n  dev:\n    command: {}\n",
        &[("TERM", "inherited"), ("TERMINFO_DIRS", "inherited")],
    );
    let gate = fifo(&s.scratch, "page-gate");
    let pane = page(
        &s,
        &format!(
            "env > environment; printf ready > environment-ready; read line < {}",
            quote(text_of(&gate))
        ),
        json!({"env":[{"name":"TERM","value":"bad"},{"name":"TERMINFO_DIRS","value":"bad"}]}),
    );
    let row = s.wait_row(&pane, "program status", |row| {
        row["status"]["kind"]["pane"]["type"] == "program"
    });
    assert_eq!(
        row["surface"],
        json!({"type":"page","serving":false,"page":{"path":"/"}})
    );
    assert_eq!(row["title"], "");
    assert_eq!(row["cwd"], text_of(&s.scratch));
    assert!(row["dead"].is_null());
    assert!(row["foreground"].is_null());
    assert!(row["progress"].is_null());
    poll("page environment", || {
        s.scratch.join("environment-ready").exists()
    });
    let env = fs::read_to_string(s.scratch.join("environment")).unwrap();
    assert!(env.lines().any(|line| line == format!("KO_PANE={pane}")));
    assert!(
        !env.lines()
            .any(|line| line.starts_with("TERM=") || line.starts_with("TERMINFO_DIRS=")),
        "{env}"
    );
    for (method, tail, body) in [
        ("GET", "screen", json!({})),
        ("POST", "input", json!({"type":"text","data":"eA=="})),
        ("POST", "clear_history", json!({})),
        ("GET", "images/1/frames/1?generation=1", json!({})),
        ("POST", "drops?name=test", json!({})),
    ] {
        refused(
            api(&s, None, method, &format!("/panes/{pane}/{tail}"), &body),
            409,
            "refused",
            &format!("{pane} has no terminal"),
        );
    }
    for tail in ["view", "search?needle=x"] {
        assert!(
            s.dial_ws(&format!("/panes/{pane}/{tail}"), None, 409)
                .is_none()
        );
    }
    assert!(
        s.dial_ws("/runtimes/missing/visit", Some(headers(&s, &pane)), 409)
            .is_none()
    );
    refused(
        api(
            &s,
            None,
            "PATCH",
            &format!("/panes/{pane}"),
            &json!({"close":"exit"}),
        ),
        409,
        "refused",
        "no close choice",
    );
    refused(
        api(
            &s,
            None,
            "POST",
            "/panes",
            &json!({"close":"keep", "command":{"type":"page","argv":["/bin/sh","-c","exit 0"]}}),
        ),
        400,
        "invalid",
        "page panes",
    );
    for argv in [json!([]), json!(["sh"])] {
        refused(
            api(
                &s,
                None,
                "POST",
                "/panes",
                &json!({"command":{"type":"page","argv":argv}}),
            ),
            400,
            "invalid",
            "absolute",
        );
    }
    let runtime_pane = s.token_pane_with(json!({"runtime":"dev"}), "exec cat");
    let (status, body) = s.exchange_on(
        &s.dir.join("runtimes/dev/io/socket"),
        "POST",
        "/panes",
        &s.as_pane(&runtime_pane),
        json!({"command":{"type":"page","argv":["/bin/cat"]}})
            .to_string()
            .as_bytes(),
    );
    assert_eq!(status, 200);
    let made: Value = serde_json::from_slice(&body).unwrap();
    s.delete(&format!("/panes/{}", made["pane"].as_str().unwrap()))
        .ok();
    let (mut client, welcome) = s.client(None);
    let mut serving = s
        .dial_ws(
            &format!("/panes/{pane}/webview_serve"),
            Some(headers(&s, &pane)),
            101,
        )
        .unwrap();
    match serving.read() {
        Message::Text(text) => assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({"type":"surface","surface":{"type":"page","serving":true,"page":{"path":"/"}}})
        ),
        other => panic!("{other:?}"),
    }
    assert_eq!(serving.event("supported")["supported"], false);
    let response = s.send_request(
        "GET",
        &format!("/panes/{pane}/webview/"),
        &s.client_headers(welcome["client"].as_str().unwrap()),
        b"",
    );
    let request = serving.event("request");
    assert_eq!(request["path"], "/");
    assert_eq!(
        serving.read(),
        Message::Binary(crate::webview_proxy::serve_bytes(4, &request["req"], b""))
    );
    serving.send(&json!({"type":"response","req":request["req"],"status":200,"headers":[]}));
    crate::webview_proxy::send_serve(&mut serving, 5, &request["req"], b"page");
    assert_eq!(s.read_reply(response), (200, b"page".to_vec()));
    api(
        &s,
        None,
        "POST",
        &format!("/panes/{pane}/status"),
        &json!({"type":"set","id":"job","state":"working","app":"builder","title":"Build page"}),
    )
    .ok();
    s.wait_row(&pane, "program report", |row| {
        row["status"]["kind"]["pane"]["type"] == "program"
            && row["status"]["title"] == "Build page"
            && row["status"]["kind"]["pane"]["report"]["state"]["type"] == "running"
    });
    api(&s, None, "POST", &format!("/panes/{pane}/status"), &json!({"type":"set","id":"","state":"idle","app":"pi","title":"Page agent","closeable":true})).ok();
    s.wait_row(&pane, "page agent", |row| {
        row["status"]["kind"]["pane"]["type"] == "some_agent"
            && row["status"]["title"] == "Page agent"
    });
    refused(
        api(
            &s,
            None,
            "POST",
            "/prompt",
            &json!({"from":pane,"id":"page-paste","target":{"pane":pane,"record":""},"text":"no paste"}),
        ),
        409,
        "refused",
        "no terminal",
    );
    let mut inbox = s
        .dial_ws(
            &format!("/panes/{pane}/messages"),
            Some(headers(&s, &pane)),
            101,
        )
        .unwrap();
    let pending = s.send_request(
        "POST",
        &format!("/panes/{pane}/messages"),
        &s.headers(),
        json!({"id":"close-page","kind":"close","text":""})
            .to_string()
            .as_bytes(),
    );
    let message = crate::messages::received(&mut inbox);
    assert_eq!(message["kind"], "close");
    assert_eq!(message["text"], "");
    crate::messages::ack(&mut inbox, "close-page");
    assert_eq!(crate::messages::answer(&s, pending).1["state"], "acked");
    release(&s.scratch, &gate, "exit");
    poll("page removed", || !s.has_pane(&pane));
    client.event("layout");
}

#[test]
fn runtime_page_sdk_serves_through_the_client_proxy_and_owns_its_root() {
    let node = crate::harness::which("node").expect("runtime page SDK test needs Node 24");
    let s = crate::runtime::serve_in(
        crate::harness::Dir::new("ko-page-sdk-"),
        "runtimes:\n  dev:\n    command: {}\n",
        &[],
    );
    let sdk = crate::harness::ko()
        .parent()
        .unwrap()
        .join("../share/ko/webview/index.ts")
        .canonicalize()
        .unwrap();
    let started = s.scratch.join("node-started");
    let source = format!(
        "import {{ createServer }} from 'node:http';\nimport {{ writeFileSync }} from 'node:fs';\nimport {{ webview }} from {};\nwriteFileSync({}, 'started');\nconst server = createServer((req, res) => res.end('runtime sdk page'));\nconst view = await webview(server);\nif (view.surface.type !== 'page') throw new Error('not page');\nawait view.status({{state:'idle',app:'koa',title:'Runtime SDK'}});\nview.on('end', async () => {{ await view.close(); process.exit(0); }});\n",
        serde_json::to_string(text_of(&sdk)).unwrap(),
        serde_json::to_string(text_of(&started)).unwrap()
    );
    let pane = s.new_pane(json!({"runtime":"dev", "vars":{"koa.session":"runtime-sdk"}, "command":{"type":"page","argv":[text_of(&node),"--input-type=module","-e",source]}}));
    poll("the runtime Node program to start", || started.is_file());
    let row = s.wait_row(&pane, "runtime SDK root and bridge", |row| {
        row["surface"]["serving"] == true && row["status"]["kind"]["pane"]["type"] == "koa_agent"
    });
    assert_eq!(row["status"]["kind"]["type"], "runtime");
    assert_eq!(row["status"]["title"], "Runtime SDK");
    let (_client, welcome) = s.client(None);
    let response = s.send_request(
        "GET",
        &format!("/panes/{pane}/webview/"),
        &s.client_headers(welcome["client"].as_str().unwrap()),
        b"",
    );
    assert_eq!(s.read_reply(response), (200, b"runtime sdk page".to_vec()));
    s.delete(&format!("/panes/{pane}")).ok();
}

#[test]
fn runtime_page_exit_cleans_held_output_and_reports_failure_before_removal() {
    let s = crate::runtime::serve_in(
        crate::harness::Dir::new("ko-page-runtime-"),
        "runtimes:\n  dev:\n    command: {}\n    paths:\n      - host: /tmp\n        runtime: /tmp\n",
        &[],
    );
    for code in [0, 3] {
        let gate = fifo(&s.scratch, &format!("exit-{code}"));
        let pane = page(
            &s,
            &format!(
                "cd {}; sleep 60 & printf '%s' $! > descendant; printf ready > ready; read line < {}; printf 'inner last\\n'; exit {code}",
                quote(text_of(&s.scratch)),
                quote(text_of(&gate))
            ),
            json!({"runtime":"dev"}),
        );
        poll("runtime descendant ready", || {
            s.scratch.join("ready").exists()
        });
        let descendant = ko_sys::pid::Pid::new(
            fs::read_to_string(s.scratch.join("descendant"))
                .unwrap()
                .parse()
                .unwrap(),
        )
        .unwrap();
        let (mut client, _) = s.client(None);
        release(&s.scratch, &gate, "exit");
        let mut failed = 0;
        client.within(crate::harness::DEADLINE);
        loop {
            let Message::Text(text) = client.read() else {
                continue;
            };
            let event: Value = serde_json::from_str(&text).unwrap();
            if event["type"] == "failed" {
                failed += 1;
                assert_eq!(event["pane"], pane);
                assert_eq!(event["exit"], json!({"type":"exited","code":code}));
                assert_eq!(event["output"], "inner last\n");
            }
            if event["type"] == "layout" {
                let layout: ko_wire::protocol::Layout =
                    serde_json::from_value(event["layout"].clone()).unwrap();
                if layout.locate(pane.parse().unwrap()).is_none() {
                    break;
                }
            }
        }
        assert_eq!(failed, usize::from(code != 0));
        crate::harness::wait_gone(descendant, "normal inner leader exit cleans descendants");
        fs::remove_file(s.scratch.join("ready")).unwrap();
    }
}

#[test]
fn page_exit_failure_order_and_cleanup() {
    let s = start(&[]);
    for (name, code) in [("failed", 3), ("success", 0)] {
        let gate = fifo(&s.scratch, name);
        let pane = page(
            &s,
            &format!(
                "read line < {}; printf 'last\\033[2J\\r\\n'; exit {code}",
                quote(text_of(&gate))
            ),
            json!({}),
        );
        let child = new_pane(
            &s,
            &json!({"parent":pane,"command":{"type":"argv","argv":["/bin/cat"]}}),
        );
        let (mut client, _) = s.client(None);
        release(&s.scratch, &gate, "exit");
        let mut failed = 0;
        loop {
            match client.read() {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    if event["type"] == "failed" {
                        failed += 1;
                        assert_eq!(event["pane"], pane);
                        assert_eq!(event["exit"], json!({"type":"exited","code":3}));
                        assert_eq!(event["output"], "last�[2J�\n");
                        assert_eq!(event["cut"], false);
                    }
                    if event["type"] == "layout" {
                        let layout: ko_wire::protocol::Layout =
                            serde_json::from_value(event["layout"].clone()).unwrap();
                        if layout.locate(pane.parse().unwrap()).is_none() {
                            assert!(layout.locate(child.parse().unwrap()).is_none());
                            break;
                        }
                    }
                }
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(failed, usize::from(code != 0));
        assert!(!s.has_pane(&child));
    }
    let gate = fifo(&s.scratch, "delete");
    let pane = page(
        &s,
        &format!(
            "trap '' HUP; printf ready > resistant; read line < {}; exit 4",
            quote(text_of(&gate))
        ),
        json!({}),
    );
    poll("HUP handler", || s.scratch.join("resistant").exists());
    let pid = s.row(&pane)["pid"].as_i64().unwrap() as i32;
    let (mut client, _) = s.client(None);
    s.delete(&format!("/panes/{pane}")).ok();
    assert!(s.ko(&["api", "/version"], "").json()["protocol"].is_string());
    client.within(crate::harness::DEADLINE);
    loop {
        let Message::Text(text) = client.next().expect("delete layout") else {
            continue;
        };
        let event: Value = serde_json::from_str(&text).unwrap();
        assert_ne!(event["type"], "failed");
        if event["type"] == "layout" {
            break;
        }
    }
    let owned = ko_sys::pid::Pid::new(i64::from(pid)).unwrap();
    crate::harness::wait_gone(owned, "deleted page program");
    poll("deleted page leader reaped", || !owned.alive());
    let barrier = page(&s, "exec cat", json!({}));
    client.within(crate::harness::DEADLINE);
    loop {
        let Message::Text(text) = client
            .next()
            .expect("layout after the page leader was reaped")
        else {
            continue;
        };
        let event: Value = serde_json::from_str(&text).unwrap();
        assert_ne!(event["type"], "failed");
        if event["type"] == "layout"
            && event["panes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["id"] == barrier)
        {
            break;
        }
    }
}

#[test]
fn page_held_and_flooded_output_does_not_hold_the_pane() {
    let s = start(&[]);
    for (name, background) in [
        ("held", "sleep 60"),
        (
            "flood",
            "(yes flood | head -c 40000; : > flood.ready; exec yes flood)",
        ),
    ] {
        let gate = fifo(&s.scratch, name);
        let pane = page(
            &s,
            &format!(
                "{background} & printf '%s' $! > {name}.pid; read line < {}; printf 'leader last\\n'; exit 3",
                quote(text_of(&gate))
            ),
            json!({}),
        );
        let pidfile = s.scratch.join(format!("{name}.pid"));
        poll("descendant pid", || {
            fs::read_to_string(&pidfile).is_ok_and(|text| !text.is_empty())
        });
        let descendant =
            ko_sys::pid::Pid::new(fs::read_to_string(pidfile).unwrap().parse().unwrap()).unwrap();
        let (mut client, _) = s.client(None);
        if name == "flood" {
            poll("flood output written", || {
                s.scratch.join("flood.ready").exists()
            });
        }
        release(&s.scratch, &gate, "exit");
        let failed = client.event("failed");
        assert_eq!(failed["pane"], pane);
        assert_eq!(failed["exit"], json!({"type":"exited","code":3}));
        if name == "held" {
            assert_eq!(failed["output"], "leader last\n");
        } else {
            assert_eq!(failed["cut"], true);
            assert!(failed["output"].as_str().unwrap().len() <= 16384);
        }
        poll("page with a descendant removed", || !s.has_pane(&pane));
        crate::harness::wait_gone(descendant, "page group cleanup");
    }
}

#[test]
fn page_coalesced_exits_remove_both_leaders_and_the_cascade() {
    let s = start(&[]);
    let a = fifo(&s.scratch, "a");
    let b = fifo(&s.scratch, "b");
    let first = page(
        &s,
        &format!("read line < {}; exit 0", quote(text_of(&a))),
        json!({}),
    );
    let child = new_pane(
        &s,
        &json!({"parent":first,"command":{"type":"argv","argv":["/bin/cat"]}}),
    );
    let second = page(
        &s,
        &format!("read line < {}; exit 0", quote(text_of(&b))),
        json!({}),
    );
    let leaders = [s.pane_program(&first), s.pane_program(&second)];
    s.child.signal(ko_sys::signal::Signal::Stop).unwrap();
    let env = crate::harness::test_env(&s.scratch);
    poll("coordinator stopped", || {
        crate::harness::run_program(
            &s.scratch,
            std::path::Path::new("/bin/ps"),
            &env,
            &["-o", "stat=", "-p", &s.child.pid().to_string()],
            "",
            crate::harness::DEADLINE,
        )
        .stdout
        .trim()
        .starts_with('T')
    });
    release(&s.scratch, &a, "exit");
    release(&s.scratch, &b, "exit");
    poll("both page leaders exited", || {
        leaders.iter().all(|pid| pid.has_ended())
    });
    s.child.signal(ko_sys::signal::Signal::Cont).unwrap();
    poll("coalesced deaths and cascade removed", || {
        !s.has_pane(&first) && !s.has_pane(&second) && !s.has_pane(&child)
    });
}

#[test]
fn page_lifetime_stdin_ends_after_a_coordinator_crash() {
    let mut s = start(&[]);
    let pane = page(&s, "read line; printf eof > lifetime-ended", json!({}));
    let pid = s.pane_program(&pane);
    s.child.signal(ko_sys::signal::Signal::Kill).unwrap();
    assert!(s.child.wait(crate::harness::DEADLINE).is_some());
    poll("lifetime EOF", || {
        fs::read_to_string(s.scratch.join("lifetime-ended")).is_ok_and(|text| text == "eof")
    });
    crate::harness::wait_gone(pid, "lifetime EOF");
    s.start_again(&[]);
}

#[test]
fn page_tui_shows_a_placeholder_and_keeps_prefix_commands() {
    let s = start(&[]);
    let gate = fifo(&s.scratch, "tui");
    let pane = page(
        &s,
        &format!("read line < {}", quote(text_of(&gate))),
        json!({"fixed_title":"Page title"}),
    );
    let outer = crate::outer::Outer::new(&s.dir, crate::outer::Keys::Extended);
    outer.attach("");
    outer.contains("This pane shows a page. Open it in Kido.app.");
    outer.contains("Page title");
    outer.raw("ignored\u{1b}[200~paste\u{1b}[201~");
    outer.prefix("d");
    outer.contains("\nKO-DETACHED\n");
    assert!(!outer.screen().contains("has no terminal"));
    assert!(s.has_pane(&pane));
}

#[test]
fn page_spawn_failure_keeps_the_document() {
    let s = start(&[]);
    let _existing = s.pane("exec cat");
    let before = s.doc();
    let unchanged = |after: Value| {
        assert_eq!(after["revision"], before["revision"]);
        assert_eq!(after["layout"], before["layout"]);
        let ids = |doc: &Value| {
            doc["panes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|pane| pane["id"].clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&after), ids(&before));
    };
    refused(
        api(
            &s,
            None,
            "POST",
            "/panes",
            &json!({"command":{"type":"page","argv":["/no/such/page-program"]}}),
        ),
        500,
        "io",
        "",
    );
    unchanged(s.doc());
    let (mut client, _) = s.client(None);
    let mut draft = before.clone();
    let windows = draft["layout"]["sessions"][0]["windows"]
        .as_array_mut()
        .unwrap();
    let marker = format!(
        "page-rollback-{}",
        s.scratch.file_name().unwrap().to_str().unwrap()
    );
    for _ in 0..3 {
        let script = "trap '' HUP; while :; do sleep 300; done";
        windows.push(json!({"tree":{"pane":{"new":{"command":{"type":"page","argv":["/bin/sh","-c",script,marker]}}}}}));
    }
    windows.push(json!({"name":"failed","tree":{"pane":{"new":{"command":{"type":"page","argv":["/no/such/page-program"]}}}}}));
    refused(api(&s, None, "PUT", "/layout", &draft), 500, "io", "");
    unchanged(s.doc());
    poll("all marked rollback leaders ended", || {
        let processes = crate::harness::run_program(
            &s.scratch,
            std::path::Path::new("/bin/ps"),
            &crate::harness::test_env(&s.scratch),
            &["-axo", "args="],
            "",
            crate::harness::DEADLINE,
        )
        .ok();
        !processes.contains(&marker)
    });
    let barrier = page(&s, "exec cat", json!({}));
    client.within(crate::harness::DEADLINE);
    loop {
        let Message::Text(text) = client.read() else {
            continue;
        };
        let event: Value = serde_json::from_str(&text).unwrap();
        assert_ne!(event["type"], "failed");
        if event["type"] == "layout"
            && event["panes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["id"] == barrier)
        {
            break;
        }
    }
}
