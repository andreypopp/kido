use std::cell::RefCell;
use std::collections::HashMap;
use std::fs;
use std::thread;

use serde_json::{Value, json};

use crate::harness::{PRINT_TOKEN, Server, poll, run_ko, start, start_with, which};
use crate::harness::{code, ko_command};
use crate::messages::{ack, answer, open, received};
use crate::panes::as_pane;

const AGENT_LOOP: &str =
    "printf '\\033]7501;state=idle:app=koa\\007'; while read line; do echo \"got: $line\"; done";
const PI_ROOT: &str = "printf '\\033]7501;state=idle:app=koa\\007'";

fn pi_vars(name: &str) -> Value {
    json!({"koa.session": format!("session-{name}"), "koa.name": name})
}

fn program(command: &str, vars: Value) -> Value {
    json!({
        "command": {"type": "shell", "command": format!("stty sane; {PRINT_TOKEN}; {command}")},
        "vars": vars
    })
}

fn rooted(s: &Server, pane: &str) {
    s.wait_row(pane, "its pi root", |row| {
        row["status"]["program_status"]["records"]
            .as_array()
            .is_some_and(|records| !records.is_empty())
    });
}

fn foreground(s: &Server, pane: &str, name: &str) {
    s.wait_row(pane, "its foreground", |row| {
        row["foreground"]["name"] == name
    });
}

fn left_editor(s: &Server, pane: &str) {
    s.wait_row(pane, "its shell back", |row| {
        !row["foreground"].is_null() && row["foreground"]["name"] != "nvim"
    });
}

fn agent(s: &Server, name: &str) -> String {
    let pane = s.new_pane(program(AGENT_LOOP, pi_vars(name)));
    s.screen_has(&pane, "TOKEN<");
    rooted(s, &pane);
    pane
}

fn splitting(tree: &mut Value, anchor: &str, new: &Value) {
    if tree["pane"] == anchor {
        *tree = json!({"split": "h", "children": [{"pane": anchor}, {"pane": {"new": new}}]});
        return;
    }
    for child in tree["children"].as_array_mut().into_iter().flatten() {
        splitting(child, anchor, new);
    }
}

fn split_into(s: &Server, anchor: &str, new: Value) -> String {
    let put = s.edit(|layout| {
        for session in layout["sessions"].as_array_mut().unwrap() {
            for window in session["windows"].as_array_mut().unwrap() {
                splitting(&mut window["tree"], anchor, &new);
            }
        }
    });
    let mut leaves = Vec::new();
    for window in crate::layout::windows(&put) {
        crate::layout::leaves(&window["tree"], &mut leaves);
    }
    let added = leaves
        .into_iter()
        .map(|leaf| leaf.0)
        .max_by_key(|pane| pane.trim_start_matches("pane_").parse::<u64>().unwrap_or(0));
    added.expect("the split pane")
}

thread_local! {
    static TOKENS: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
}

// A split narrows its neighbours, and the screen of a narrowed pane no longer holds its token
// whole, so the token is read once, while the pane is new.
fn remembered(s: &Server, pane: String) -> String {
    poll(&format!("the token of {pane}"), || s.token(&pane).is_some());
    TOKENS.with(|tokens| {
        tokens
            .borrow_mut()
            .insert(pane.clone(), s.token(&pane).unwrap())
    });
    pane
}

fn pane_in(s: &Server, anchor: &str, new: Value) -> String {
    remembered(s, split_into(s, anchor, new))
}

fn prompt(s: &Server, from: &str, n: u32) -> (i32, String) {
    prompt_to(s, from, n, None)
}

fn prompt_to(s: &Server, from: &str, n: u32, target: Option<&str>) -> (i32, String) {
    let mut args = vec!["prompt"];
    if let Some(target) = target {
        args.extend(["--target", target]);
    }
    let (mut env, argv) = ko_command(s, Some(from), &args);
    env.retain(|entry| !entry.starts_with(b"KO_PANE_TOKEN="));
    let token = TOKENS.with(|tokens| tokens.borrow()[from].clone());
    env.push(format!("KO_PANE_TOKEN={token}").into_bytes());
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let run = run_ko(&s.scratch, &env, &argv, &format!("echo p{n}x$((40+2))"));
    (code(&run), run.stderr)
}

fn no_agent(s: &Server, from: &str, n: u32) {
    let (status, stderr) = prompt(s, from, n);
    assert_eq!(
        (status, stderr.as_str()),
        (4, "ko prompt: agent not found\n"),
        "prompt {n} from {from}"
    );
}

fn flat(s: &Server, pane: &str) -> String {
    s.screen(pane).split_whitespace().collect()
}

fn untouched(s: &Server, pane: &str, n: u32) {
    let screen = flat(s, pane);
    assert!(
        !screen.contains(&format!("p{n}x")),
        "{pane} got input: {screen}"
    );
}

fn shows(s: &Server, pane: &str, text: String) {
    poll(&format!("{text} on {pane}"), || {
        flat(s, pane).contains(&text)
    });
}

fn got(s: &Server, pane: &str, n: u32) {
    shows(s, pane, format!("got:echop{n}x"));
}

fn ran(s: &Server, pane: &str, n: u32) {
    shows(s, pane, format!("p{n}x42"));
}

#[test]
fn implicit_prompt_targets_follow_the_panes_shown_with_a_session_float() {
    let s = start(&[]);
    let target = agent(&s, "session-float-target");
    let caller = remembered(&s, s.token_pane("exec cat"));
    let floating = |pane: &str| json!({"pane":pane,"x":1,"y":1,"cols":60,"rows":12});
    s.edit(|layout| {
        layout["sessions"][0]["windows"]
            .as_array_mut()
            .unwrap()
            .retain(|window| window["tree"]["pane"] != caller);
        layout["sessions"][0]["floats"] = json!([floating(&caller)]);
    });
    assert_eq!(prompt(&s, &caller, 101), (0, String::new()));
    got(&s, &target, 101);
    s.edit(|layout| {
        layout["sessions"][0]["windows"] = json!([{"tree":{"pane":caller}}]);
        layout["sessions"][0]["floats"] = json!([floating(&target)]);
    });
    assert_eq!(prompt(&s, &caller, 102), (0, String::new()));
    got(&s, &target, 102);
    s.edit(|layout| {
        layout["sessions"][0]["windows"]
            .as_array_mut()
            .unwrap()
            .push(json!({"tree":{"pane":target}}));
        layout["sessions"][0]["floats"] = json!([]);
    });
    no_agent(&s, &caller, 103);
}

#[test]
fn a_prompt_goes_to_the_one_live_agent_of_the_callers_window() {
    let s = start(&[]);
    let bin = s.dir.join("bin");
    fs::create_dir(&bin).unwrap();
    let nvim = crate::shell::fake(&bin, "nvim");
    let claude = crate::shell::fake(&bin, "claude");
    let (nvim, claude) = (nvim.display().to_string(), claude.display().to_string());
    let editing = |pane: &str| {
        s.text(pane, &format!("{PI_ROOT}\r"));
        rooted(&s, pane);
        s.text(pane, &format!("{nvim}\r"));
        foreground(&s, pane, "nvim");
    };

    let caller = remembered(&s, s.new_pane(program("exec sh -i", pi_vars("former"))));
    editing(&caller);
    let stale = pane_in(&s, &caller, program("exec sh -i", pi_vars("stale")));
    editing(&stale);
    let terminal = split_into(&s, &caller, json!({"cwd": "/tmp"}));
    let dead = split_into(
        &s,
        &caller,
        json!({
            "command": {"type": "shell", "command": format!("{PI_ROOT}; exit 0")},
            "vars": pi_vars("dead"), "close": "on_exit"
        }),
    );
    s.wait_row(&dead, "its end", |row| !row["dead"].is_null());
    let far = agent(&s, "far");

    no_agent(&s, &caller, 1);
    no_agent(&s, &stale, 2);
    for pane in [&caller, &stale, &terminal, &dead, &far] {
        untouched(&s, pane, 1);
        untouched(&s, pane, 2);
    }

    let user = remembered(&s, s.token_pane("exec cat"));
    let shell = pane_in(&s, &user, program("exec sh -i", pi_vars("shell")));
    s.text(&shell, &format!("{PI_ROOT}\r"));
    rooted(&s, &shell);
    assert_eq!(prompt(&s, &user, 3), (0, String::new()));
    ran(&s, &shell, 3);
    s.text(&shell, &format!("{nvim}\r"));
    foreground(&s, &shell, "nvim");
    no_agent(&s, &user, 4);
    untouched(&s, &shell, 4);
    s.text(&shell, "exit\r");
    left_editor(&s, &shell);
    assert_eq!(
        prompt(&s, &user, 5),
        (0, String::new()),
        "the agent is back without a new report"
    );
    ran(&s, &shell, 5);
    s.text(
        &shell,
        "printf '\\033]7501;state=done:app=koa\\007\\033]133;A\\007'\r",
    );
    s.text(&shell, &format!("{nvim}\r"));
    foreground(&s, &shell, "nvim");
    no_agent(&s, &user, 6);
    untouched(&s, &shell, 6);
    s.text(&shell, "exit\r");
    left_editor(&s, &shell);
    no_agent(&s, &user, 7);
    untouched(&s, &shell, 7);

    let pi = pane_in(&s, &user, program(AGENT_LOOP, pi_vars("one")));
    rooted(&s, &pi);
    assert_eq!(prompt(&s, &user, 8), (0, String::new()));
    got(&s, &pi, 8);
    for pane in [&user, &far] {
        untouched(&s, pane, 8);
    }

    let code_pane = pane_in(&s, &user, program(&format!("exec {claude}"), json!({})));
    s.text(&code_pane, "agent\r");
    rooted(&s, &code_pane);
    assert_eq!(prompt(&s, &user, 9).0, 5, "two agents in the window");
    untouched(&s, &pi, 9);
    untouched(&s, &code_pane, 9);
    assert_eq!(prompt(&s, &pi, 10), (0, String::new()));
    got(&s, &code_pane, 10);
    untouched(&s, &pi, 10);
    assert_eq!(prompt(&s, &code_pane, 11), (0, String::new()));
    got(&s, &pi, 11);
    untouched(&s, &code_pane, 11);

    assert_eq!(prompt_to(&s, &pi, 12, Some(&far)), (0, String::new()));
    got(&s, &far, 12);
    for (n, target) in [(13, &terminal), (14, &dead), (15, &pi)] {
        assert_eq!(
            prompt_to(&s, &pi, n, Some(target)),
            (
                1,
                format!("ko prompt: pane {target} is no live agent of the session of pane {pi}\n")
            )
        );
        for pane in [&pi, &code_pane, &far, &terminal, &dead] {
            untouched(&s, pane, n);
        }
    }
    for (id, from, target) in [
        ("user-self-target", &pi, Some(&pi)),
        ("user-self-resolve", &far, None),
    ] {
        let run = s.ko(
            &["api", "-X", "POST", "--input", "-", "/prompt"],
            &json!({"from": from, "id": id, "target": target.map(|pane| json!({"pane":pane,"record":""})), "text": id}).to_string(),
        );
        assert_eq!((code(&run), run.stderr.as_str()), (0, ""), "{id}");
        assert_eq!(
            serde_json::from_str::<Value>(&run.stdout).unwrap(),
            json!({"via": {"type": "paste"}})
        );
        shows(&s, from, format!("got:{id}"));
    }
    s.edit(|layout| {
        let sessions = layout["sessions"].as_array_mut().unwrap();
        let windows = sessions[0]["windows"].as_array_mut().unwrap();
        let index = windows
            .iter()
            .position(|window| window["tree"]["pane"] == far)
            .unwrap();
        let window = windows.remove(index);
        sessions.push(json!({"name": "other", "windows": [window]}));
    });
    assert_eq!(
        prompt_to(&s, &pi, 16, Some(&far)),
        (
            1,
            format!("ko prompt: pane {far} is no live agent of the session of pane {pi}\n")
        )
    );
    untouched(&s, &far, 16);
    let (status, stderr) = prompt_to(&s, &pi, 17, Some("pane_bad"));
    assert_eq!(status, 124);
    assert!(stderr.contains("invalid id"));
    untouched(&s, &pi, 17);
    untouched(&s, &far, 17);
}

#[test]
fn a_prompt_goes_through_the_message_queue_when_the_agent_has_a_stream() {
    let s = start(&[]);
    let from = s.token_pane("exec cat");
    let pane = pane_in(&s, &from, program(AGENT_LOOP, pi_vars("streamer")));
    rooted(&s, &pane);
    let mut stream = open(&s, &pane);
    let mut next = || {
        let message = received(&mut stream);
        ack(&mut stream, message["id"].as_str().unwrap());
        message
    };

    let (env, argv) = ko_command(&s, Some(&from), &["prompt"]);
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let scratch = &s.scratch;
    let (sent, message) = thread::scope(|scope| {
        let sending = scope.spawn(|| run_ko(scratch, &env, &argv, "over the stream"));
        let message = next();
        (sending.join().unwrap(), message)
    });
    assert_eq!((code(&sent), sent.stderr.as_str()), (0, ""));
    assert_eq!(
        (
            message["kind"].as_str(),
            message["text"].as_str(),
            message["from"].clone(),
            message["relation"].as_str()
        ),
        (
            Some("user"),
            Some("over the stream"),
            json!({"type": "pane", "pane": from}),
            Some("sibling")
        ),
        "a pane sender is stamped"
    );
    assert!(
        !s.screen(&pane).contains("got: over the stream"),
        "a queued prompt types nothing"
    );

    let body = json!({"from": from, "id": "prompt-user-1", "target": {"pane":pane,"record":""}, "text": "as the user"});
    let waiting = s.send_request("POST", "/prompt", &s.headers(), body.to_string().as_bytes());
    let message = next();
    assert_eq!(
        answer(&s, waiting),
        (
            200,
            json!({"via": {"type": "message", "state": "acked", "seq": 2}})
        )
    );
    assert_eq!(message["from"], json!({"type": "user"}));
    assert_eq!(message.get("relation"), None);

    let lost_body =
        json!({"from": from, "id": "prompt-lost-1", "target": {"pane":pane,"record":""}, "text": "lost reply"})
            .to_string();
    let lost = s.send_request("POST", "/prompt", &s.headers(), lost_body.as_bytes());
    assert_eq!(received(&mut stream)["id"], "prompt-lost-1");
    drop(lost);
    drop(stream);
    s.wait_row(&pane, "its stream to close", |row| {
        row.get("inbox").is_none()
    });
    let (status, repeat) = s.exchange("POST", "/prompt", &s.headers(), lost_body.as_bytes());
    assert_eq!(
        (status, serde_json::from_slice::<Value>(&repeat).unwrap()),
        (
            200,
            json!({"via": {"type": "message", "state": "queued", "seq": 3, "duplicate": true}})
        ),
        "a repeat of a prompt id that the queue knows goes by the queue, not by a paste"
    );

    let far = agent(&s, "far");
    let headers = as_pane(&s, &from);
    let send_as = |who: &crate::panes::Headers, from: &str, target: &str, text: &str| {
        let body = json!({"from": from, "id": "prompt-0001", "target": {"pane":target,"record":""}, "text": text});
        s.exchange("POST", "/prompt", who, body.to_string().as_bytes())
            .0
    };
    let resolved = s.exchange(
        "GET",
        &format!("/prompt/resolve?from={from}"),
        &headers,
        b"",
    );
    let panes: Vec<String> = serde_json::from_slice::<Vec<Value>>(&resolved.1)
        .unwrap()
        .iter()
        .map(|candidate| candidate["target"]["pane"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!((resolved.0, panes), (200, vec![pane.clone(), far.clone()]));
    assert_eq!(
        send_as(&headers, &from, &from, "x"),
        400,
        "a terminal is no agent"
    );
    assert_eq!(send_as(&headers, &from, &pane, ""), 400);
    assert_eq!(
        send_as(&headers, &pane, &far, "x"),
        409,
        "a pane identity names only itself"
    );
    assert_eq!(send_as(&s.headers(), &from, &far, "explicit"), 200);
    shows(&s, &far, "got:explicit".to_owned());
    let missing = s.exchange("GET", "/prompt/resolve", &s.headers(), b"");
    assert_eq!(missing.0, 400, "no pane to prompt from");
}

#[test]
fn a_prompt_targets_only_published_promptable_records() {
    let s = start(&[]);
    let from = remembered(&s, s.token_pane("exec cat"));
    let pane = pane_in(&s, &from, program(AGENT_LOOP, pi_vars("records")));
    rooted(&s, &pane);
    let headers = as_pane(&s, &pane);
    for record in [
        json!({"type":"set", "id":"agents/kid", "state":"idle", "selectable":true, "promptable":true}),
        json!({"type":"set", "id":"agents/kid/jobs/j1", "state":"working", "selectable":true}),
    ] {
        assert_eq!(
            s.exchange(
                "POST",
                &format!("/panes/{pane}/status"),
                &headers,
                record.to_string().as_bytes()
            )
            .0,
            200
        );
    }
    let resolved = s.exchange(
        "GET",
        &format!("/prompt/resolve?from={from}"),
        &s.headers(),
        b"",
    );
    let candidates: Vec<Value> = serde_json::from_slice(&resolved.1).unwrap();
    assert_eq!(
        candidates
            .iter()
            .map(|c| c["target"].clone())
            .collect::<Vec<_>>(),
        vec![
            json!({"pane":pane,"record":""}),
            json!({"pane":pane,"record":"agents/kid"})
        ]
    );
    let mut stream = open(&s, &pane);
    for (n, record) in [(1, "agents/kid"), (2, "")] {
        let target = if record.is_empty() {
            pane.clone()
        } else {
            format!("{pane}/{record}")
        };
        let (env, argv) = ko_command(&s, Some(&from), &["prompt", "--target", &target]);
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        let sent = thread::scope(|scope| {
            let sending = scope.spawn(|| run_ko(&s.scratch, &env, &argv, "record prompt"));
            let message = received(&mut stream);
            assert_eq!(message["kind"], "user");
            assert_eq!(message["record"], record);
            assert_eq!(message["text"], "record prompt");
            assert_eq!(message["from"]["pane"], from);
            assert_eq!(message.get("data"), None);
            ack(&mut stream, message["id"].as_str().unwrap());
            sending.join().unwrap()
        });
        assert_eq!((code(&sent), sent.stderr.as_str()), (0, ""), "{n}");
    }
    let topic_command = |target: &str, topic: &str| {
        ko_command(
            &s,
            Some(&from),
            &["prompt", "--target", target, "--topic", topic],
        )
    };
    let topic_prompt = |target: &str, topic: &str| {
        let (env, argv) = topic_command(target, topic);
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        run_ko(&s.scratch, &env, &argv, "topic prompt")
    };
    let command = topic_command(&pane, "  Release \u{a0} notes ");
    let scratch = &s.scratch;
    let sent = thread::scope(|scope| {
        let sending = scope.spawn(move || {
            let (env, argv) = command;
            let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
            run_ko(scratch, &env, &argv, "topic prompt")
        });
        let message = received(&mut stream);
        assert_eq!(
            (&message["kind"], &message["record"], &message["topic"]),
            (&json!("user"), &json!(""), &json!("Release notes"))
        );
        ack(&mut stream, message["id"].as_str().unwrap());
        sending.join().unwrap()
    });
    assert_eq!((code(&sent), sent.stderr.as_str()), (0, ""));
    let bad = topic_prompt(&pane, "a\tb");
    assert_eq!(code(&bad), 124, "a control character is no topic");
    let kid = topic_prompt(&format!("{pane}/agents/kid"), "t");
    assert_eq!(
        (code(&kid), kid.stderr),
        (
            1,
            format!("ko prompt: record agents/kid of {pane} takes no topic\n")
        )
    );
    let pi = pane_in(
        &s,
        &from,
        program(
            "printf '\\033]7501;state=idle:app=pi\\007'; exec cat",
            json!({}),
        ),
    );
    rooted(&s, &pi);
    let other = topic_prompt(&pi, "t");
    assert_eq!(
        (code(&other), other.stderr),
        (
            1,
            format!("ko prompt: {pi} is not a koa agent, so it takes no topic\n")
        )
    );
    let body = json!({"from":from,"id":"record-user-1","target":{"pane":pane,"record":"agents/kid"},"text":"as the user"});
    let waiting = s.send_request("POST", "/prompt", &s.headers(), body.to_string().as_bytes());
    let message = received(&mut stream);
    assert_eq!(message["from"], json!({"type":"user"}));
    assert_eq!(message["record"], "agents/kid");
    assert_eq!(message.get("data"), None);
    ack(&mut stream, message["id"].as_str().unwrap());
    assert_eq!(answer(&s, waiting).0, 200);
    let invalid = format!("{pane}/agents/kid/jobs/j1");
    assert!(
        prompt_to(&s, &from, 3, Some(&invalid))
            .1
            .contains("accepts no prompt")
    );
    drop(stream);
    s.wait_row(&pane, "its stream to close", |row| {
        row.get("inbox").is_none()
    });
    let body = json!({"from":from,"id":"record-queued-1","target":{"pane":pane,"record":"agents/kid"},"text":"never pasted"});
    let queued = s.exchange("POST", "/prompt", &s.headers(), body.to_string().as_bytes());
    assert_eq!(queued.0, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&queued.1).unwrap()["via"]["state"],
        "queued"
    );
    assert!(!s.screen(&pane).contains("never pasted"));
    let body = json!({"from":from,"id":"topic-queued-1","target":{"pane":pane,"record":""},"text":"topic never pasted","topic":"t"});
    let queued = s.exchange("POST", "/prompt", &s.headers(), body.to_string().as_bytes());
    assert_eq!(
        (
            queued.0,
            serde_json::from_slice::<Value>(&queued.1).unwrap()["via"]["state"].clone()
        ),
        (200, json!("queued")),
        "a prompt with a topic is never a paste"
    );
    assert_eq!(
        s.exchange(
            "POST",
            &format!("/panes/{pane}/status"),
            &headers,
            br#"{"type":"clear","id":"agents"}"#
        )
        .0,
        200
    );
    assert!(
        prompt_to(&s, &from, 4, Some(&format!("{pane}/agents/kid")))
            .1
            .contains("accepts no prompt")
    );
    assert_eq!(
        prompt_to(&s, &from, 5, Some("pane_x/not a status id")).0,
        124
    );
}

#[test]
fn a_multi_line_prompt_reaches_the_agent_as_one_paste() {
    let Some(zsh) = which("zsh") else {
        return;
    };
    let s = start_with(std::path::Path::new("/bin/sh"), &[], &[]);
    let from = s.token_pane("exec cat");
    let pane = pane_in(
        &s,
        &from,
        program(&format!("exec {} -f", zsh.display()), pi_vars("multi")),
    );
    poll("a zsh prompt", || {
        s.screen(&pane)
            .lines()
            .any(|line| line.trim_end().ends_with('%'))
    });
    s.text(&pane, &format!("{PI_ROOT}\r"));
    rooted(&s, &pane);

    let run = s.ko_as(Some(&from), &["prompt"], "echo AAA\necho BBB");
    assert_eq!((code(&run), run.stderr.as_str()), (0, ""));
    poll("both lines to have run", || {
        s.screen(&pane).lines().any(|line| line.trim() == "BBB")
    });
    let screen = s.screen(&pane);
    let rows: Vec<&str> = screen.lines().map(str::trim).collect();
    let echo_bbb = rows
        .iter()
        .position(|row| row.contains("echo BBB"))
        .unwrap();
    let out_aaa = rows.iter().position(|row| *row == "AAA").unwrap();
    assert!(
        echo_bbb < out_aaa,
        "the two lines were one input, so both echoes show before either output: {screen}"
    );
}

#[test]
fn a_prompt_with_images_goes_only_to_a_koa_stream_that_takes_them() {
    let s = start(&[]);
    let from = s.token_pane("exec cat");
    let pane = pane_in(&s, &from, program(AGENT_LOOP, pi_vars("seeing")));
    rooted(&s, &pane);
    let pi = pane_in(
        &s,
        &from,
        program(
            "printf '\\033]7501;state=idle:app=pi\\007'; exec cat",
            json!({}),
        ),
    );
    rooted(&s, &pi);
    let dial = |query: &str| {
        s.dial_ws(
            &format!("/panes/{pane}/messages{query}"),
            Some(as_pane(&s, &pane)),
            101,
        )
        .unwrap()
    };
    // Nine bytes of head and zeros in threes, so the base64 is easy to write.
    let mut picture = b"\x89PNG\r\n\x1a\n\0".to_vec();
    picture.resize(9 + 1_500_000, 0);
    let shot = s.dir.join("shot.png");
    fs::write(&shot, picture).unwrap();
    let shot = shot.display().to_string();
    let image = json!({"name": "shot.png", "data": "iVBORw0KGgo="});
    let body = |id: &str, target: &str, images: Value| json!({"from": from, "id": id, "target": {"pane": target, "record": ""}, "text": "see", "images": images});
    let post = |path: &str, body: &Value| {
        let (status, reply) = s.exchange("POST", path, &s.headers(), body.to_string().as_bytes());
        (status, serde_json::from_slice::<Value>(&reply).unwrap())
    };

    let mut stream = dial("?images=true");
    let (env, argv) = ko_command(
        &s,
        Some(&from),
        &["prompt", "--target", &pane, "--image", &shot],
    );
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let scratch = &s.scratch;
    let (sent, message) = thread::scope(|scope| {
        let sending = scope.spawn(|| run_ko(scratch, &env, &argv, ""));
        let message = received(&mut stream);
        ack(&mut stream, message["id"].as_str().unwrap());
        (sending.join().unwrap(), message)
    });
    assert_eq!((code(&sent), sent.stderr.as_str()), (0, ""));
    assert_eq!(
        (&message["kind"], &message["text"], &message["images"]),
        (
            &json!("user"),
            &json!(""),
            &json!([{"name": "shot.png", "data": format!("iVBORw0KGgoA{}", "AAAA".repeat(500_000))}])
        )
    );

    let repeated = body("prompt-image-1", &pane, json!([image]));
    let waiting = s.send_request(
        "POST",
        "/prompt/images",
        &s.headers(),
        repeated.to_string().as_bytes(),
    );
    assert_eq!(received(&mut stream)["id"], "prompt-image-1");
    ack(&mut stream, "prompt-image-1");
    assert_eq!(answer(&s, waiting).0, 200);
    assert_eq!(
        post("/prompt/images", &repeated),
        (
            200,
            json!({"via": {"type": "message", "state": "acked", "seq": 2, "duplicate": true}})
        )
    );

    let refused = |path: &str, body: &Value, status: u16, message: &str| {
        let (got, reply) = post(path, body);
        assert_eq!((got, reply["message"].as_str().unwrap()), (status, message));
    };
    let one = |id: &str| body(id, &pane, json!([image]));
    refused(
        "/prompt",
        &one("prompt-image-2"),
        400,
        "send images to /prompt/images",
    );
    refused(
        "/prompt/images",
        &body("prompt-image-3", &pane, json!([])),
        400,
        "no images given; send a prompt without images to /prompt",
    );
    refused(
        "/prompt/images",
        &body("prompt-image-4", &pi, json!([image])),
        409,
        &format!("{pi} is not a koa agent, so it takes no images"),
    );
    let mut huge = one("prompt-image-5");
    huge["text"] = json!("x".repeat(8 << 20));
    refused(
        "/prompt/images",
        &huge,
        400,
        &format!(
            "the body is {} bytes; the limit is 8388608 bytes",
            huge.to_string().len()
        ),
    );
    let cli = |file: &str, bytes: &[u8]| {
        let path = s.dir.join(file);
        fs::write(&path, bytes).unwrap();
        let path = path.display().to_string();
        let run = s.ko_as(Some(&from), &["prompt", "--image", &path], "see");
        (code(&run), run.stderr)
    };
    assert_eq!(
        cli("notes.txt", b"text"),
        (
            1,
            "ko prompt: image notes.txt is not a PNG, JPEG, GIF or WebP file\n".to_owned()
        )
    );
    assert_eq!(
        cli("large.png", &vec![0; 7 << 20]),
        (
            1,
            format!(
                "ko prompt: {} is 7340032 bytes; the limit is 5242880 bytes\n",
                s.dir.join("large.png").display()
            )
        )
    );
    let dir = s.dir.display().to_string();
    let run = s.ko_as(Some(&from), &["prompt", "--image", &dir], "see");
    assert_eq!(
        (code(&run), run.stderr),
        (1, format!("ko prompt: {dir} is not a regular file\n"))
    );

    drop(stream);
    s.wait_row(&pane, "its stream to close", |row| {
        row.get("inbox").is_none()
    });
    refused(
        "/prompt/images",
        &one("prompt-image-6"),
        409,
        &format!("{pane} is not receiving messages now; send the images again later"),
    );
    let mut old = dial("");
    refused(
        "/prompt/images",
        &one("prompt-image-7"),
        409,
        &format!("the koa of {pane} takes no images; restart it with a newer koa"),
    );
    let after = json!({"from": from, "id": "prompt-after-1", "target": {"pane": pane, "record": ""}, "text": "after"});
    let waiting = s.send_request(
        "POST",
        "/prompt",
        &s.headers(),
        after.to_string().as_bytes(),
    );
    let message = received(&mut old);
    assert_eq!(
        (&message["id"], &message["seq"]),
        (&json!("prompt-after-1"), &json!(3)),
        "nothing was queued for a refusal"
    );
    ack(&mut old, "prompt-after-1");
    assert_eq!(answer(&s, waiting).0, 200);
    assert!(!flat(&s, &pane).contains("got:"), "nothing was pasted");
}
