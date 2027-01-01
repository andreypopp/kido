use serde_json::{Value, json};

use crate::harness::{Server, Ws, base64, start};

pub(crate) struct Probe<'a> {
    pub(crate) s: &'a Server,
    pub(crate) pane: String,
    watcher: Ws,
}

pub(crate) fn osc7501(body: &str) -> String {
    format!("\x1b]7501;{body}\x07")
}

impl<'a> Probe<'a> {
    pub(crate) fn new(s: &'a Server, pane: String) -> Probe<'a> {
        s.text(&pane, "\n");
        Probe::after(s, pane, "the status of cat", |status| {
            status["title"] == "cat"
        })
    }

    pub(crate) fn after(
        s: &'a Server,
        pane: String,
        what: &str,
        mut check: impl FnMut(&Value) -> bool,
    ) -> Probe<'a> {
        s.wait_row(&pane, what, |row| {
            !row["status"].is_null() && check(&row["status"])
        });
        let (watcher, _) = s.client(None);
        Probe { s, pane, watcher }
    }

    pub(crate) fn collect_until(
        &mut self,
        what: &str,
        mut check: impl FnMut(&Value) -> bool,
    ) -> Vec<Value> {
        let mut seen = Vec::new();
        for _ in 0..200 {
            let status = self.next();
            let done = check(&status);
            seen.push(status);
            if done {
                return seen;
            }
        }
        panic!("no status event: {what}");
    }

    pub(crate) fn feed(&self, bytes: &str) {
        self.s.text(&self.pane, bytes);
    }

    pub(crate) fn next(&mut self) -> Value {
        let event = self.watcher.event("status");
        assert_eq!(event["pane"], self.pane.as_str(), "{event}");
        event["status"].clone()
    }

    pub(crate) fn send(&mut self, bytes: &str) -> Value {
        self.feed(bytes);
        self.next()
    }

    pub(crate) fn osc(&mut self, body: &str) -> Value {
        self.send(&osc7501(body))
    }

    pub(crate) fn until(&mut self, what: &str, mut check: impl FnMut(&Value) -> bool) -> Value {
        for _ in 0..200 {
            let status = self.next();
            if check(&status) {
                return status;
            }
        }
        panic!("no status event: {what}");
    }
}

pub(crate) fn agent(status: &Value) -> &Value {
    &status["kind"]["pane"]["status"]
}

pub(crate) fn state(status: &Value) -> &str {
    agent(status)["state"]["type"].as_str().unwrap_or_default()
}

pub(crate) fn phase(status: &Value) -> &Value {
    &status["kind"]["pane"]["phase"]
}

pub(crate) fn serial(status: &Value) -> u64 {
    status["program_status"]["serial"].as_u64().unwrap()
}

pub(crate) fn records(status: &Value) -> Vec<(String, String)> {
    status["program_status"]["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|record| {
            (
                record["id"].as_str().unwrap().to_owned(),
                record["state"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

#[test]
fn status_events_for_an_agent() {
    let s = start(&[]);
    let pane = s.echo_pane();
    let mut probe = Probe::new(&s, pane.clone());

    let status = probe.osc("state=idle:app=claude-code");
    assert_eq!(status["kind"]["pane"]["type"], "some_agent");
    assert_eq!(status["kind"]["pane"]["name"], "claude-code");
    assert_eq!(status["title"], "claude-code");
    assert_eq!(state(&status), "idle");
    assert!(agent(&status)["state"]["outcome"].is_null());

    let status = probe.send("\x1b]2;Claude Code\x07");
    assert_eq!(status["title"], "Claude Code");
    let status = probe.send("\x1b]2;\x07");
    assert_eq!(status["title"], "claude-code");

    let status = probe.osc("state=working:app=claude-code");
    assert_eq!(state(&status), "running");
    let working = serial(&status);

    let status = probe.osc("state=done:app=claude-code");
    assert_eq!(state(&status), "idle");
    let done = serial(&status);
    assert!(done > working);
    assert_eq!(
        agent(&status)["state"]["outcome"],
        json!({"serial": done, "result": "success"})
    );

    let message = base64("Allow rm?".as_bytes());
    let status = probe.osc(&format!(
        "state=blocked:app=claude-code:kind=permission:msg={message}"
    ));
    assert_eq!(state(&status), "waiting");
    assert_eq!(agent(&status)["state"]["kind"], "permission");
    assert_eq!(agent(&status)["msg"], "Allow rm?");
    assert_eq!(status["message"], "Allow rm?");

    let status = probe.osc("state=idle:app=claude-code");
    assert_eq!(state(&status), "idle");
    assert!(agent(&status)["state"]["outcome"].is_null());
    let idle = serial(&status);

    probe.feed(&osc7501("state=idle:app=claude-code"));
    let status = probe.osc("state=working:app=claude-code");
    assert_eq!(state(&status), "running");
    assert_eq!(
        serial(&status),
        idle + 1,
        "an unchanged report moved neither the serial nor the events"
    );
}

fn report(status: &Value) -> &Value {
    &status["kind"]["pane"]["report"]
}

fn record<'a>(status: &'a Value, id: &str) -> &'a Value {
    status["program_status"]["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|record| record["id"] == id)
        .unwrap_or_else(|| panic!("no record {id:?} in {}", status["program_status"]))
}

#[test]
fn status_route_replaces_subtrees_atomically() {
    let s = start(&[]);
    let pane = s.token_pane("stty raw -echo; exec cat");
    let other = s.token_pane("exec cat");
    s.wait_row(&other, "the other cat", |row| {
        row["status"]["title"] == "cat"
    });
    let mut probe = Probe::new(&s, pane.clone());
    probe.osc("state=idle:app=koa");
    let path = format!("/panes/{pane}/status");
    crate::panes::post(
        &s,
        None,
        &path,
        &json!({"type":"set","id":"outside","state":"idle"}),
    );
    let before = probe.next();
    let body = json!({"type":"replace_subtrees","roots":["agents","jobs"],"records":[
        {"id":"agents/a","state":"working","selectable":true,"colour":2},
        {"id":"agents/a/jobs/b","state":"working","title":"build"}
    ]});
    assert_eq!(
        s.ko(
            &["api", "-X", "POST", "--input", "-", &path],
            &body.to_string()
        )
        .json(),
        json!({})
    );
    let first = probe.next();
    assert_eq!(serial(&first), serial(&before) + 1);
    assert_eq!(records(&first).len(), 4);
    assert_eq!(record(&first, "")["app"], "koa");
    assert_eq!(record(&first, "outside")["state"], "idle");
    assert_eq!(record(&first, "agents/a")["colour"], 2);
    assert_eq!(
        records(&first)
            .iter()
            .map(|(id, _)| id.as_str())
            .collect::<Vec<_>>(),
        ["", "outside", "agents/a", "agents/a/jobs/b"]
    );
    let mut reordered = body.clone();
    reordered["records"].as_array_mut().unwrap().reverse();
    crate::panes::post(&s, None, &path, &reordered);
    let second = probe.next();
    assert_eq!(serial(&second), serial(&first) + 1);
    assert_eq!(
        records(&second)
            .iter()
            .map(|(id, _)| id.as_str())
            .collect::<Vec<_>>(),
        ["", "outside", "agents/a/jobs/b", "agents/a"]
    );
    assert_eq!(
        record(&second, "agents/a")["started"],
        record(&first, "agents/a")["started"]
    );
    assert_eq!(
        record(&second, "agents/a/jobs/b")["started"],
        record(&first, "agents/a/jobs/b")["started"]
    );
    crate::panes::post(&s, None, &path, &reordered);
    assert_eq!(
        s.row(&pane)["status"]["program_status"],
        second["program_status"]
    );
    for malformed in [
        json!({"type":"replace_subtrees","roots":[""],"records":[]}),
        json!({"type":"replace_subtrees","roots":["agents","agents/a"],"records":[]}),
    ] {
        crate::panes::refused(
            crate::panes::api(&s, None, "POST", &path, &malformed),
            400,
            "invalid",
            "",
        );
    }
    crate::panes::refused(
        crate::panes::api(&s, Some(&other), "POST", &path, &body),
        409,
        "refused",
        "change only its own status",
    );
    let version = s.ko(&["api", "/version"], "").json();
    assert_eq!(version["status_record_limit"], 1 << 16);
    assert_eq!(version["status_record_byte_limit"], 256 * 1024);
    let roots: Vec<_> = (0..=ko_wire::protocol::MAX_STATUS_RECORDS)
        .map(|i| format!("r{i:x}"))
        .collect();
    crate::panes::refused(
        crate::panes::api(
            &s,
            None,
            "POST",
            &path,
            &json!({"type":"replace_subtrees","roots":roots,"records":[]}),
        ),
        409,
        "refused",
        "capacity",
    );
    assert_eq!(
        s.row(&pane)["status"]["program_status"],
        second["program_status"]
    );
    let full: Vec<_> = (0..150)
        .map(|i| json!({"id":format!("jobs/j{i}"),"state":"idle","msg":"x".repeat(2048)}))
        .collect();
    crate::panes::refused(
        crate::panes::api(
            &s,
            None,
            "POST",
            &path,
            &json!({"type":"replace_subtrees","roots":["agents","jobs"],"records":full}),
        ),
        409,
        "refused",
        "capacity",
    );
    assert_eq!(
        s.row(&pane)["status"]["program_status"],
        second["program_status"]
    );
    crate::panes::post(
        &s,
        None,
        &path,
        &json!({"type":"replace_subtrees","roots":["agents","jobs"],"records":[]}),
    );
    let cleared = probe.next();
    assert_eq!(serial(&cleared), serial(&second) + 1);
    assert_eq!(records(&cleared).len(), 2);
    assert_eq!(record(&cleared, "")["app"], "koa");
    assert_eq!(record(&cleared, "outside")["state"], "idle");
    for state in [
        json!({"state":"idle"}),
        json!({"state":"working","progress":0}),
    ] {
        let mut body = state;
        body["type"] = json!("set");
        body["id"] = json!("labelled");
        body["label"] = json!("3");
        assert_eq!(
            s.ko(
                &["api", "-X", "POST", "--input", "-", &path],
                &body.to_string()
            )
            .json(),
            json!({})
        );
        let status = probe.next();
        assert_eq!(record(&status, "labelled")["label"], "3");
    }
    let osc = probe.osc("id=labelled:state=idle");
    assert!(record(&osc, "labelled")["label"].is_null());
    for label in ["", "12345678901234567"] {
        let body = json!({"type":"set","id":"labelled","state":"idle","label":label});
        crate::panes::refused(
            crate::panes::api(&s, None, "POST", &path, &body),
            400,
            "invalid",
            "",
        );
    }
    for colour in 0..=5 {
        let body =
            json!({"type":"set","id":"coloured","state":"working","progress":0,"colour":colour});
        assert_eq!(
            s.ko(
                &["api", "-X", "POST", "--input", "-", &path],
                &body.to_string()
            )
            .json(),
            json!({})
        );
        let status = probe.next();
        assert_eq!(record(&status, "coloured")["colour"], colour);
    }
    let osc = probe.osc("id=coloured:state=idle");
    assert!(record(&osc, "coloured")["colour"].is_null());
    for colour in [json!(6), json!(-1), json!("a")] {
        let body = json!({"type":"set","id":"coloured","state":"idle","colour":colour});
        crate::panes::refused(
            crate::panes::api(&s, None, "POST", &path, &body),
            400,
            "invalid",
            "",
        );
        assert_ne!(
            crate::harness::code(&s.ko(
                &["api", "-X", "POST", "--input", "-", &path],
                &body.to_string()
            )),
            0
        );
    }
}

#[test]
fn each_person_gets_the_label_of_their_own() {
    let s = start(&["--allow-uid", &ko_sys::sock::uid().to_string()]);
    let pane = s.token_pane("stty raw -echo; exec cat");
    let mut probe = Probe::new(&s, pane.clone());
    probe.osc("state=idle:app=koa");
    let named = |login| s.headers_with(&[("Remote-User", login)]);
    let join = |login| {
        let mut ws = s.dial_ws("/client", Some(named(login)), 101).unwrap();
        ws.send(&json!({
            "type": "hello", "program": "ko", "device": login, "remote": false,
            "webview": "none", "focused": false, "sizing": {"type": "disabled"},
        }));
        let layout = ws.event("layout");
        (ws, layout)
    };
    let mut people = [join("ana").0, join("ana").0, join("ben").0];
    let path = format!("/panes/{pane}/status");
    let publish = |ana: &str, msg: &str| {
        let body = json!({"type":"set","id":"t","state":"idle","msg":msg,"label":"1",
            "labels":{"ana":ana,"ben":null}});
        assert_eq!(crate::panes::post(&s, None, &path, &body), json!({}));
    };
    let seen = |message: &Value| {
        assert!(!message.to_string().contains("labels"), "{message}");
        let status = &message["status"];
        (
            record(status, "t")["label"].clone(),
            record(status, "t")["msg"].clone(),
        )
    };
    let of_row = |panes: &Value| record(&panes[0]["status"], "t")["label"].clone();

    publish("3", "first");
    let owner = probe.next();
    assert_eq!(record(&owner, "t")["label"], "1");
    let [ana, ana_too, ben] = people.each_mut().map(|ws| ws.event("status"));
    let serial_of_ben = serial(&ben["status"]);
    assert_eq!(ana, ana_too);
    assert_eq!(seen(&ana), (json!("3"), json!("first")));
    assert_eq!(seen(&ben), (Value::Null, json!("first")));

    let (_late, layout) = join("ana");
    assert!(!layout.to_string().contains("labels"), "{layout}");
    assert_eq!(of_row(&layout["panes"]), "3");
    let listed = |login| {
        let (status, body) = s.exchange("GET", "/panes", &named(login), b"");
        assert_eq!(status, 200);
        serde_json::from_slice::<Value>(&body).unwrap()
    };
    assert_eq!(of_row(&listed("ana")), "3");
    assert_eq!(of_row(&s.ko(&["api", "/panes"], "").json()), "1");
    assert_eq!(of_row(&listed("cy")), "1");

    publish("4", "first");
    let [ana, ana_too, _] = &mut people;
    for ws in [ana, ana_too] {
        assert_eq!(seen(&ws.event("status")), (json!("4"), json!("first")));
    }
    assert_eq!(serial(&listed("ben")[0]["status"]), serial_of_ben);
    publish("4", "later");
    let owner = probe.next();
    assert_eq!(record(&owner, "t")["msg"], "later");
    let [ana, _, ben] = people.each_mut().map(|ws| ws.event("status"));
    assert_eq!(seen(&ana), (json!("4"), json!("later")));
    assert_eq!(seen(&ben), (Value::Null, json!("later")));
}

#[test]
fn status_route_shares_records_and_restricts_the_caller() {
    let s = start(&[]);
    let pane = s.token_pane("stty raw -echo; exec cat");
    let other = s.token_pane("exec cat");
    s.wait_row(&other, "the other cat", |row| {
        row["status"]["title"] == "cat"
    });
    let mut probe = Probe::new(&s, pane.clone());
    let path = format!("/panes/{pane}/status");
    let body = json!({"type":"set", "id":"job/build", "state":"working", "title":"Build λ", "msg":"compiling", "progress":42});
    crate::panes::post(&s, None, &path, &body);
    let status = probe.next();
    assert_eq!(record(&status, "job/build")["msg"], "compiling");
    assert_eq!(record(&status, "job/build")["progress"], 42);
    assert_eq!(
        s.row(&pane)["status"]["program_status"],
        status["program_status"]
    );
    crate::panes::post(
        &s,
        None,
        &path,
        &json!({"type":"set", "id":"agents/a-b", "state":"idle", "selectable":true, "promptable":true}),
    );
    let offered = probe.next();
    assert_eq!(record(&offered, "agents/a-b")["selectable"], true);
    assert_eq!(record(&offered, "agents/a-b")["promptable"], true);
    assert_eq!(record(&offered, "job/build").get("selectable"), None);
    assert_eq!(
        s.row(&pane)["status"]["program_status"],
        offered["program_status"]
    );
    crate::panes::post(&s, None, &path, &json!({"type":"clear", "id":"agents"}));
    let status = probe.next();
    crate::panes::refused(
        crate::panes::api(
            &s,
            None,
            "POST",
            &path,
            &json!({"type":"set", "id":"", "state":"idle", "selectable":"offered"}),
        ),
        400,
        "invalid",
        "",
    );
    crate::panes::refused(
        crate::panes::api(
            &s,
            Some(&other),
            "POST",
            &path,
            &json!({"type":"clear", "id":""}),
        ),
        409,
        "refused",
        "change only its own status",
    );
    assert_eq!(
        s.row(&pane)["status"]["program_status"],
        status["program_status"]
    );
    crate::panes::post(&s, Some(&pane), &path, &json!({"type":"clear", "id":"job"}));
    assert!(records(&probe.next()).is_empty());
    crate::panes::post(&s, None, &path, &body);
    probe.next();
    let osc = probe.osc("id=o1:state=idle");
    assert_eq!(record(&osc, "o1").get("selectable"), None);
    assert!(records(&probe.osc("state=clear")).is_empty());
    for invalid in [
        json!({"type":"set", "id":"bad//id", "state":"idle"}),
        json!({"type":"set", "id":"", "state":"working", "progress":101}),
        json!({"type":"set", "id":"", "state":"idle", "title":"bad\ntext"}),
        json!({"type":"set", "id":"", "state":"idle", "msg":"m".repeat(2049)}),
    ] {
        crate::panes::refused(
            crate::panes::api(&s, None, "POST", &path, &invalid),
            400,
            "invalid",
            "",
        );
    }
}

#[test]
fn program_status_records() {
    let s = start(&[]);
    let pane = s.echo_pane();
    let started = s.row(&pane)["started"].as_u64().unwrap();
    assert!(started > 0);
    let mut probe = Probe::new(&s, pane);
    let message = base64("compiling".as_bytes());
    let title = base64("Build".as_bytes());

    let status = probe.osc(&format!(
        "state=working:app=builder:title={title}:msg={message}"
    ));
    assert_eq!(status["kind"]["pane"]["type"], "terminal");
    assert_eq!(report(&status)["state"]["type"], "running");
    assert_eq!(report(&status)["msg"], "compiling");
    assert_eq!(record(&status, "")["title"], "Build");
    assert!(record(&status, "").get("started").is_none());

    let long = "m".repeat(1500);
    let status = probe.osc(&format!(
        "state=working:app=builder:msg={}",
        base64(long.as_bytes())
    ));
    assert_eq!(report(&status)["msg"].as_str().map(str::len), Some(1500));

    let status = probe.osc("state=blocked:app=builder:kind=question");
    assert_eq!(report(&status)["state"]["type"], "waiting");
    assert_eq!(report(&status)["state"]["kind"], "question");

    let status = probe.osc("id=child:state=blocked:progress=42");
    assert_eq!(record(&status, "child")["progress"], 42);
    let child_started = record(&status, "child")["started"].as_u64().unwrap();
    assert!(record(&status, "child")["app"].is_null());
    assert_eq!(report(&status)["state"]["type"], "waiting");

    let status = probe.osc("state=working:app=builder");
    assert_eq!(report(&status)["state"]["type"], "waiting");
    let status = probe.osc("id=child:state=error");
    assert_eq!(record(&status, "child")["started"], child_started);
    assert_eq!(report(&status)["state"]["type"], "running");
    assert!(report(&status)["state"]["outcome"].is_null());
    let failed_at = serial(&status);

    let status = probe.osc("state=idle:app=builder");
    assert_eq!(
        report(&status)["state"],
        json!({"type": "idle", "outcome": {"serial": failed_at, "result": "failure"}})
    );

    let status = probe.osc("id=child:state=clear");
    assert!(!records(&status).iter().any(|(id, _)| id == "child"));
    assert_eq!(
        report(&status)["state"]["outcome"],
        json!({"serial": failed_at, "result": "failure"}),
        "clearing a record keeps the outcome"
    );
    let status = probe.osc("state=clear");
    assert!(records(&status).is_empty());
    assert_eq!(
        report(&status)["state"]["outcome"]["result"],
        "failure",
        "clearing everything keeps the failure"
    );

    let status = probe.osc("state=working:app=builder");
    assert_eq!(report(&status)["state"]["type"], "running");
    let status = probe.send("\x1b]133;A\x07");
    assert!(
        !records(&status).iter().any(|(_, state)| state == "working"),
        "a prompt start clears the working root: {status}"
    );

    let status = probe.osc("state=done:app=builder");
    let done = serial(&status);
    let outcome = json!({"serial": done, "result": "success"});
    assert_eq!(report(&status)["state"]["outcome"], outcome);
    let status = probe.osc(&format!(
        "state=done:app=builder:msg={}",
        base64("again".as_bytes())
    ));
    assert_eq!(report(&status)["state"]["outcome"], outcome);
    assert_eq!(report(&status)["msg"], "again");
    assert!(serial(&status) > done);
    let status = probe.osc("state=error:app=builder");
    assert_eq!(report(&status)["state"]["outcome"]["result"], "failure");
    assert_eq!(
        report(&status)["state"]["outcome"]["serial"],
        serial(&status)
    );
    let status = probe.osc("id=child:state=working");
    assert!(record(&status, "child")["started"].as_u64().unwrap() > child_started);
    assert_eq!(s.row(&probe.pane)["started"], started);
}

#[test]
fn record_set_rules() {
    let s = start(&[]);
    let pane = s.echo_pane();
    let mut probe = Probe::new(&s, pane);
    let mut batch = String::new();
    for index in 0..65 {
        batch.push_str(&osc7501(&format!(
            "id=r{index:02}:state=working:progress=5"
        )));
    }
    probe.feed(&batch);
    let status = probe.until("all 65 reports", |status| {
        status["program_status"]["records"].as_array().map(Vec::len) == Some(65)
            && serial(status) == 65
    });
    let ids: Vec<String> = records(&status).into_iter().map(|(id, _)| id).collect();
    assert!(
        ids.contains(&"r00".to_owned()),
        "the oldest is retained: {ids:?}"
    );
    assert!(ids.contains(&"r64".to_owned()));

    let before = serial(&status);
    probe.feed(&osc7501("id=r01:state=working:progress=5"));
    let status = probe.osc("id=r02:state=working:progress=6");
    assert_eq!(
        serial(&status),
        before + 1,
        "an identical report moved nothing"
    );
    probe.osc("id=newest:state=working:progress=1");
    let status = probe.osc("id=newer:state=working:progress=1");
    let ids: Vec<String> = records(&status).into_iter().map(|(id, _)| id).collect();
    assert!(
        ids.contains(&"r02".to_owned()),
        "an updated record moved to the newest: {ids:?}"
    );
    assert!(
        ids.contains(&"r01".to_owned()),
        "identical records are retained: {ids:?}"
    );

    probe.osc("state=clear");
    probe.osc("id=x:state=idle");
    probe.osc("id=x/y:state=idle");
    let status = probe.osc("id=xy:state=idle");
    assert_eq!(records(&status).len(), 3);
    let status = probe.osc("id=x:state=clear");
    assert_eq!(
        records(&status),
        [("xy".to_owned(), "idle".to_owned())],
        "clear x removes x/y and not xy"
    );
}

#[test]
fn child_records() {
    let s = start(&[]);
    let pane = s.echo_pane();
    let mut probe = Probe::new(&s, pane);
    for (id, app) in [("", "claude-code"), ("a", ""), ("a/b", ""), ("a-other", "")] {
        let app = if app.is_empty() {
            String::new()
        } else {
            format!(":app={app}")
        };
        let id = if id.is_empty() {
            String::new()
        } else {
            format!("id={id}:")
        };
        probe.osc(&format!("{id}state=working{app}"));
    }
    let status = probe.osc("id=a/b/c:state=idle");
    assert_eq!(
        records(&status)
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        ["", "a", "a-other", "a/b", "a/b/c"],
        "published in bytewise order"
    );
    assert_eq!(status["kind"]["pane"]["name"], "claude-code");
    let status = probe.osc("state=done:app=claude-code");
    assert_eq!(record(&status, "a")["state"], "working");
    assert_eq!(state(&status), "idle");
    assert_eq!(agent(&status)["state"]["outcome"]["result"], "success");
}

use std::path::PathBuf;

use crate::harness::{DEADLINE, Dir, run_program, which};

pub(crate) enum Flavour {
    Zsh,
    Bash,
}

pub(crate) fn shell_of(flavour: &Flavour) -> Option<PathBuf> {
    match flavour {
        Flavour::Zsh => which("zsh"),
        Flavour::Bash => {
            let bash = which("bash")?;
            let probe = Dir::new("ko-bash-probe-");
            let version = run_program(
                &probe,
                &bash,
                &[],
                &["-c", "echo ${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"],
                "",
                DEADLINE,
            )
            .stdout;
            let (major, minor) = version.trim().split_once('.')?;
            let (major, minor): (u32, u32) = (major.parse().ok()?, minor.parse().ok()?);
            (major > 4 || (major == 4 && minor >= 4)).then_some(bash)
        }
    }
}

pub(crate) fn dotfiles(flavour: &Flavour, home: &std::path::Path, extra: &str) {
    let (name, body) = match flavour {
        Flavour::Zsh => (".zshrc", format!("PROMPT='READY> '\n{extra}")),
        Flavour::Bash => (".bash_profile", format!("PS1='READY> '\n{extra}")),
    };
    std::fs::write(home.join(name), body).unwrap();
}

pub(crate) fn command_of(phase: &Value) -> Option<&str> {
    phase["origin"]["command"].as_str()
}

fn shell_phases(flavour: Flavour) {
    let Some(shell) = shell_of(&flavour) else {
        eprintln!("skipped: no suitable shell on PATH");
        return;
    };
    let s = crate::harness::start_with(&shell, &[], &[]);
    dotfiles(&flavour, &s.dir, "");
    let pane = s.shell_pane();
    let mut probe = Probe::after(&s, pane.clone(), "the first prompt", |status| {
        status["kind"]["pane"]["phase"]["type"] == "idle"
    });
    let row = s.row(&pane);
    assert!(
        row["status"]["kind"]["pane"]["phase"]["last"].is_null(),
        "no exit at the first prompt: {row}"
    );

    s.text(&pane, "sleep 1\r");
    let seen = probe.collect_until("sleep 1 running", |status| {
        phase(status)["type"] == "running"
    });
    let running = seen.last().unwrap();
    assert_eq!(command_of(phase(running)), Some("sleep 1"));
    assert_eq!(phase(running)["fullscreen"], false);
    let started = phase(running)["origin"]["started_at"].as_u64().unwrap();
    let promoted = running["since"].as_u64().unwrap();
    assert!(
        promoted - started >= 200_000_000,
        "promoted {} ms after the command started",
        (promoted - started) / 1_000_000
    );
    assert!(
        seen[..seen.len() - 1]
            .iter()
            .all(|status| phase(status)["type"] != "running"),
        "no running phase before the debounce: {seen:?}"
    );
    let seen = probe.collect_until("sleep 1 done", |status| {
        phase(status)["type"] == "idle" && !phase(status)["last"].is_null()
    });
    let last = &phase(seen.last().unwrap())["last"];
    assert_eq!(last["code"], 0);
    assert_eq!(last["command"], "sleep 1");

    s.text(&pane, "false\r");
    let seen = probe.collect_until("false done", |status| {
        phase(status)["last"]["command"] == "false"
    });
    assert_eq!(phase(seen.last().unwrap())["last"]["code"], 1);
    assert!(
        seen.iter().all(|status| phase(status)["type"] != "running"),
        "a short command never shows running: {seen:?}"
    );

    s.text(&pane, "true\r");
    let seen = probe.collect_until("true done", |status| {
        phase(status)["last"]["command"] == "true"
    });
    assert_eq!(phase(seen.last().unwrap())["last"]["code"], 0);
    assert!(seen.iter().all(|status| phase(status)["type"] != "running"));
}

#[test]
fn shell_phase_zsh() {
    shell_phases(Flavour::Zsh);
}

#[test]
fn shell_phase_bash() {
    shell_phases(Flavour::Bash);
}

#[test]
fn heal_rule() {
    let s = start(&[]);
    let pane = s.echo_pane();
    let mut probe = Probe::new(&s, pane);
    probe.feed("\x1b]133;C;cmdline_url=lost\x07");
    probe.collect_until("lost running", |status| phase(status)["type"] == "running");
    let status = probe.send("\x1b]133;A\x07");
    assert_eq!(phase(&status), &json!({"type": "idle"}));
}

#[test]
fn alternate_screen() {
    let s = start(&[]);
    let pane = s.echo_pane();
    let mut probe = Probe::new(&s, pane);
    probe.feed("\x1b]133;C;cmdline_url=vim\x07\x1b[?1049h");
    let seen = probe.collect_until("fullscreen at once", |status| {
        phase(status)["fullscreen"] == true
    });
    let running = seen.last().unwrap().clone();
    assert_eq!(command_of(phase(&running)), Some("vim"), "{seen:?}");
    let started = phase(&running)["origin"]["started_at"].as_u64().unwrap();
    assert!(
        running["since"].as_u64().unwrap() - started < 200_000_000,
        "the alternate screen runs at once, without the debounce"
    );
    let status = probe.send("\x1b[?1049l");
    assert_eq!(phase(&status)["type"], "running");
    assert_eq!(phase(&status)["fullscreen"], false);
    assert_eq!(command_of(phase(&status)), Some("vim"));
}

#[test]
fn foreground_on_events() {
    let Some(shell) = shell_of(&Flavour::Zsh) else {
        eprintln!("skipped: no zsh on PATH");
        return;
    };
    let s = crate::harness::start_with(&shell, &[], &[]);
    dotfiles(&Flavour::Zsh, &s.dir, "");
    let pane = s.shell_pane();
    s.wait_row(&pane, "the first prompt", |row| {
        row["status"]["kind"]["pane"]["phase"]["type"] == "idle"
    });
    assert_eq!(s.row(&pane)["foreground"]["name"], "zsh");
    let probe_dir = Dir::new("ko-probe-");
    crate::shell::fake(&probe_dir, "ko-probe");
    s.text(
        &pane,
        &format!("{}\r", probe_dir.join("ko-probe").display()),
    );
    let row = s.wait_row(
        &pane,
        "the program in the foreground at its output",
        |row| row["foreground"]["name"] == "ko-probe",
    );
    assert!(row["foreground"]["pid"].as_u64().unwrap() > 1);
    s.text(&pane, "\r");
    s.wait_row(&pane, "zsh back in the foreground at the prompt", |row| {
        row["foreground"]["name"] == "zsh"
    });
}

#[test]
fn koa_variables_gate_and_a_bare_pi_root_is_an_agent() {
    let s = start(&[]);
    let pane = s.echo_pane();
    let mut probe = Probe::new(&s, pane.clone());
    for (name, value) in [
        ("koa.session", "s1"),
        ("koa.name", "Worker"),
        ("koa.activity", "checking"),
    ] {
        s.set_var(&pane, name, &json!(value));
    }
    let status = s.wait_row(&pane, "the variables", |row| {
        row["vars"]["koa.activity"] == "checking"
    })["status"]
        .clone();
    assert_eq!(status["kind"]["pane"]["type"], "terminal");
    assert_ne!(
        status["title"], "Worker",
        "options need a koa root: {status}"
    );

    let status = probe.osc("state=idle:app=koa");
    assert_eq!(status["kind"]["pane"]["type"], "koa_agent");
    assert_eq!(status["kind"]["pane"]["session"], "s1");
    assert_eq!(status["title"], "Worker");
    assert_eq!(status["message"], "checking");

    let status = probe.osc("state=clear");
    assert_eq!(status["kind"]["pane"]["type"], "terminal");
    assert_ne!(status["title"], "Worker");

    let status = probe.osc("state=working:app=pi");
    assert_eq!(status["kind"]["pane"]["type"], "some_agent");
    assert_eq!(status["kind"]["pane"]["name"], "pi");
    assert_eq!(status["kind"]["pane"]["status"]["state"]["type"], "running");
    assert_eq!(status["program_status"]["records"][0]["app"], "pi");
}
