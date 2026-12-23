use ko_sys::pid::Exit;
use serde_json::{Value, json};

use crate::harness::{poll, start};
use crate::outer::{Keys, Outer};
use crate::status::{Flavour, shell_of};

fn saved_resume(flavour: Flavour, promptvars: bool) {
    use crate::harness::{quote, start_with};
    use std::os::unix::fs::PermissionsExt;
    let Some(shell) = shell_of(&flavour) else {
        return;
    };
    let shell_text = shell.to_str().unwrap();
    let mut server = start_with(
        &shell,
        &[
            ("KO_RUNTIME_COMMAND_KIND", "1"),
            ("OSC7577_TOKEN", "inherited-token-must-be-removed"),
        ],
        &[],
    );
    let root = server.dir.to_path_buf();
    if matches!(flavour, Flavour::Bash) {
        std::fs::write(
            root.join(".bash_profile"),
            format!(
                "{}PROMPT_COMMAND='export RESUME_HOOK=ran RESUME_HOOK_CWD=$PWD RESUME_HOOK_ENV=${{KO_RESUME-unset}}'\n",
                if promptvars {
                    ""
                } else {
                    "shopt -u promptvars\n"
                }
            ),
        )
        .unwrap();
    } else {
        std::fs::write(
            root.join(".zshrc"),
            r#"HISTSIZE=100
resume_test_precmd() { export RESUME_HOOK=ran RESUME_HOOK_CWD=$PWD RESUME_HOOK_ENV=${KO_RESUME-unset}; }
[[ ! -f $HOME/no-zle-$KO_PANE ]] || unsetopt zle
precmd_functions+=(resume_test_precmd)
if [[ -n ${KO_RESUME-} ]]; then
  resume_test_line_init() {
    add-zle-hook-widget -d line-init resume_test_line_init
    BUFFER="printf '%s%s\\n' KEPT- LINE"
    CURSOR=$((${#BUFFER} - 5))
  }
  autoload -Uz add-zle-hook-widget
  add-zle-hook-widget line-init resume_test_line_init
fi
"#,
        )
        .unwrap();
    }
    let wrapper = root.join("report");
    let program = root.join("resumed");
    let result = root.join("result-valid");
    let cwd = root.join("resume-cwd");
    std::fs::create_dir(&cwd).unwrap();
    std::fs::write(
        &program,
        "#!/bin/sh\nprintf '%s\\n' \"$PWD\" \"$1\" \"$RESUME_HOOK\" \"$RESUME_HOOK_CWD\" \"$RESUME_HOOK_ENV\" > \"$2\"\n",
    )
    .unwrap();
    std::fs::write(&wrapper, r#"#!/bin/sh
mode=$1
shift
cd "$RESUME_TEST_CWD" || exit 1
printf '%s' "$OSC7577_TOKEN" > "$HOME/token-$mode"
args=$(for a in "$@"; do printf '%s' "$a" | base64 | tr -d '\n'; echo; done | paste -sd, -)
cwd=$(printf '%s' "$PWD" | base64 | tr -d '\n')
body="pid=$$:time=$(date +%s):argv=$args:cwd=$cwd"
mac=$(printf '%s:%s' "$body" "$OSC7577_TOKEN" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)
[ "$mode" != wrong ] || mac=0000000000000000000000000000000000000000000000000000000000000000
printf '\033]7577;%s:mac=%s\033\\' "$body" "$mac"
if [ "$mode" = clear ]; then
  body="pid=$$:time=$(date +%s):clear=1"
  mac=$(printf '%s:%s' "$body" "$OSC7577_TOKEN" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)
  printf '\033]7577;%s:mac=%s\033\\' "$body" "$mac"
fi
unset OSC7577_TOKEN
printf 'REPORT-READY\n'
read answer
"#).unwrap();
    for path in [&wrapper, &program] {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let hostile = "$(touch NOT-RUN); 'literal'";
    let mut panes = Vec::new();
    let mut no_zle = None;
    for mode in ["valid", "wrong", "clear"]
        .into_iter()
        .chain(matches!(flavour, Flavour::Zsh).then_some("no-zle"))
    {
        let pane = crate::panes::post(
            &server,
            None,
            "/panes",
            &json!({"cwd": root.to_str().unwrap()}),
        );
        let id = pane["pane"].as_str().unwrap();
        server.text(
            id,
            &format!(
                "{}; RESUME_TEST_CWD={} {} {} {} {} {}\n",
                "printf 'TO''KEN<%s>' \"$KO_PANE_TOKEN\"",
                quote(cwd.to_str().unwrap()),
                quote(wrapper.to_str().unwrap()),
                mode,
                quote(program.to_str().unwrap()),
                quote(hostile),
                quote(root.join(format!("result-{mode}")).to_str().unwrap())
            ),
        );
        server.screen_has(id, "REPORT-READY");
        if mode == "no-zle" {
            std::fs::write(root.join(format!("no-zle-{id}")), "").unwrap();
            no_zle = Some(pane);
        } else {
            panes.push(pane);
        }
    }
    let first_token = std::fs::read(root.join("token-valid")).unwrap();
    let second_token = std::fs::read(root.join("token-wrong")).unwrap();
    assert_eq!(first_token.len(), 22);
    assert_eq!(second_token.len(), 22);
    assert_ne!(first_token, second_token);
    let page_token = root.join("page-token");
    let page = crate::panes::post(
        &server,
        None,
        "/panes",
        &json!({"session":panes[0]["session"], "env":[{"name":"OSC7577_TOKEN", "value":"requested-token"}], "command":{"type":"page", "argv":["/bin/sh", "-c", format!("printf '%s' \"${{OSC7577_TOKEN-unset}}\" > {}; exec sleep 60", quote(page_token.to_str().unwrap()))]}}),
    );
    let page_id = page["pane"].as_str().unwrap();
    let (mut page_client, _) = server.client(None);
    page_client.send(&json!({"type":"page", "pane":page_id, "path":"/resume?topic=combined"}));
    assert_eq!(
        page_client.event("surface")["surface"]["page"]["path"],
        "/resume?topic=combined"
    );
    poll("the page to check its environment", || {
        std::fs::metadata(&page_token).is_ok_and(|token| token.len() > 0)
    });
    assert_eq!(std::fs::read_to_string(page_token).unwrap(), "unset");
    let runtime = server.ko_as(
        Some(panes[0]["pane"].as_str().unwrap()),
        &[
            "api",
            "--method",
            "PUT",
            "--input",
            "-",
            "/runtimes/resume-test",
        ],
        r#"{"command":{},"env":{"OSC7577_TOKEN":"runtime-token"}}"#,
    );
    assert_eq!(runtime.exit, Exit::Exited(0), "{}", runtime.stderr);
    for env in [
        json!([]),
        json!([{"name":"OSC7577_TOKEN", "value":"requested-token"}]),
    ] {
        let runtime_pane = crate::panes::post(
            &server,
            None,
            "/panes",
            &json!({"session":panes[0]["session"], "runtime":"resume-test", "env":env}),
        );
        let runtime_id = runtime_pane["pane"].as_str().unwrap();
        server.text(
            runtime_id,
            "printf 'RUNTIME<%s>\\n' \"${OSC7577_TOKEN-unset}\"\n",
        );
        server.screen_has(runtime_id, "RUNTIME<unset>");
    }
    let saved = |pane: &Value| {
        root.join("sessions")
            .join(pane["session"].as_str().unwrap())
            .join("layout.json")
    };
    poll("the authenticated resume command to be saved", || {
        std::fs::read(saved(&panes[0]))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|value| {
                value["panes"][0]["body"]["resume"]["argv"][0] == program.to_str().unwrap()
            })
    });
    poll(
        "the page location in the resume session to be saved",
        || {
            std::fs::read(saved(&panes[0]))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .is_some_and(|saved| {
                    saved["panes"].as_array().unwrap().iter().any(|pane| {
                        pane["id"] == page_id && pane["body"]["page"] == "/resume?topic=combined"
                    })
                })
        },
    );
    drop(page_client);
    for pane in panes.iter().chain(no_zle.iter()) {
        poll("each session to be saved", || {
            std::fs::read(saved(pane))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .is_some_and(|saved| {
                    if Some(pane) == no_zle.as_ref() {
                        !saved["panes"][0]["body"]["resume"].is_null()
                    } else {
                        true
                    }
                })
        });
    }
    for pane in &panes[1..] {
        let value: Value = serde_json::from_slice(&std::fs::read(saved(pane)).unwrap()).unwrap();
        assert!(value["panes"][0]["body"]["resume"].is_null());
    }
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    server.start_again(&[("SHELL", shell_text)]);
    let (mut client, _) = server.client(None);
    for (request, pane) in panes.iter().chain(no_zle.iter()).enumerate() {
        client.send(&json!({"type":"select", "request":request + 1, "session":pane["session"]}));
        client.event("selected");
    }
    crate::harness::poll_detailed(
        "the resume program to run",
        (
            crate::harness::DEADLINE,
            std::time::Duration::from_millis(10),
        ),
        || {
            if result.is_file() {
                Ok(())
            } else {
                Err(server.screen(panes[0]["pane"].as_str().unwrap()))
            }
        },
    );
    assert_eq!(
        server.row(page_id)["surface"]["page"]["path"],
        "/resume?topic=combined"
    );
    let output = std::fs::read_to_string(&result).unwrap();
    let mut lines = output.lines();
    assert_eq!(
        std::fs::canonicalize(lines.next().unwrap()).unwrap(),
        std::fs::canonicalize(&cwd).unwrap()
    );
    assert_eq!(lines.next(), Some(hostile));
    assert_eq!(lines.next(), Some("ran"));
    assert_eq!(
        std::fs::canonicalize(lines.next().unwrap()).unwrap(),
        std::fs::canonicalize(&cwd).unwrap()
    );
    assert_eq!(lines.next(), Some("unset"));
    assert_eq!(lines.next(), None);
    if let Some(pane) = &no_zle {
        let id = pane["pane"].as_str().unwrap();
        server.text(id, "printf '%s%s\\n' NO-ZLE- READY\n");
        server.screen_has(id, "NO-ZLE-READY");
        server.text(
            id,
            "/bin/sh -c 'printf \"CHILD<%s>\\n\" \"${KO_RESUME-unset}\"'\n",
        );
        server.screen_has(id, "CHILD<unset>");
        assert!(!root.join("result-no-zle").exists());
        assert!(
            root.join("sessions")
                .join(pane["session"].as_str().unwrap())
                .join("resume")
                .join(id)
                .is_file()
        );
    }
    assert!(!cwd.join("NOT-RUN").exists());
    let id = panes[0]["pane"].as_str().unwrap();
    if matches!(flavour, Flavour::Zsh) {
        server.screen_has(id, "KEPT- LINE");
        server.text(id, "CURSOR-\x05\n");
        server.screen_has(id, "KEPT-CURSOR-LINE");
        let history = root.join("resume-history");
        server.text(
            id,
            &format!(
                "fc -ln 1 > {}; printf '%s%s\\n' HISTORY- READY\n",
                quote(history.to_str().unwrap())
            ),
        );
        server.screen_has(id, "HISTORY-READY");
        let history = std::fs::read_to_string(history).unwrap();
        assert!(!history.contains("ko shell --resume"), "{history}");
        assert!(history.contains("KEPT-CURSOR-"), "{history}");
    }
    server.text(id, "printf '%s%s\\n' PROMPT- AFTER-RESUME\n");
    server.screen_has(id, "PROMPT-AFTER-RESUME");
    for (pane, mode) in panes[1..].iter().zip(["wrong", "clear"]) {
        let id = pane["pane"].as_str().unwrap();
        server.text(id, "printf '%s%s\\n' NO- RESUME\n");
        server.screen_has(id, "NO-RESUME");
        assert!(!root.join(format!("result-{mode}")).exists());
    }
    std::fs::remove_file(&result).unwrap();
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    drop(client);
    server.start_again(&[("SHELL", shell_text)]);
    let (mut client, _) = server.client(None);
    client.send(&json!({"type":"select", "request":1, "session":panes[0]["session"]}));
    client.event("selected");
    server.text(id, "printf '%s%s\\n' SECOND- PROMPT\n");
    server.screen_has(id, "SECOND-PROMPT");
    assert!(!result.exists());
}

#[test]
fn saved_resume_bash() {
    saved_resume(Flavour::Bash, true);
}

#[test]
fn saved_resume_bash_without_promptvars() {
    saved_resume(Flavour::Bash, false);
}

#[test]
fn saved_resume_zsh() {
    saved_resume(Flavour::Zsh, true);
}

#[test]
fn saved_page_location_is_restored_before_serving() {
    let mut server = start(&[]);
    let made = crate::panes::post(
        &server,
        None,
        "/panes",
        &json!({"command":{"type":"page","argv":["/bin/sh","-c","printf '%s' \"$KO_PANE_TOKEN\" > token; exec cat"]},"cwd":server.scratch.to_str().unwrap()}),
    );
    let pane = made["pane"].as_str().unwrap();
    let (mut client, _) = server.client(None);
    client.send(&json!({"type":"page","pane":pane,"path":"/restored?topic=two"}));
    assert_eq!(
        client.event("surface")["surface"]["page"]["path"],
        "/restored?topic=two"
    );
    let file = server
        .dir
        .join("sessions")
        .join(made["session"].as_str().unwrap())
        .join("layout.json");
    poll("saved page location", || {
        std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|saved| saved["panes"][0]["body"]["page"] == "/restored?topic=two")
    });
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    std::fs::remove_file(server.scratch.join("token")).unwrap();
    server.start_again(&[]);
    let (mut client, _) = server.client(None);
    client.send(&json!({"type":"select","request":1,"session":made["session"]}));
    client.event("selected");
    assert_eq!(
        server.row(pane)["surface"]["page"]["path"],
        "/restored?topic=two"
    );
    poll("restored token", || {
        std::fs::read_to_string(server.scratch.join("token")).is_ok_and(|token| !token.is_empty())
    });
    let mut headers = server.headers();
    headers.push(("Ko-Pane".into(), pane.into()));
    headers.push((
        "Ko-Pane-Token".into(),
        std::fs::read_to_string(server.scratch.join("token")).unwrap(),
    ));
    let mut serving = server
        .dial_ws(&format!("/panes/{pane}/webview_serve"), Some(headers), 101)
        .unwrap();
    match serving.read() {
        crate::harness::Message::Text(text) => assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["surface"]["page"]["path"],
            "/restored?topic=two"
        ),
        other => panic!("{other:?}"),
    }
}

#[test]
fn saved_id_space_survives_restarts_and_does_not_reuse_deleted_ids() {
    use crate::harness::write_config;

    let mut server = start(&[]);
    let (_, welcome) = server.client(None);
    let space = welcome["id_space"]
        .as_str()
        .expect("welcome names its id space")
        .to_owned();
    let first = crate::panes::post(&server, None, "/panes", &json!({}));
    let newest = crate::panes::post(&server, None, "/panes", &json!({}));
    poll("newest session saved", || {
        server.dir.join("sessions/session_2/layout.json").is_file()
    });
    server.delete(&format!(
        "/sessions/{}",
        newest["session"].as_str().unwrap()
    ));
    poll("saved order without the newest session", || {
        std::fs::read(server.dir.join("sessions/order"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            == Some(json!([first["session"]]))
    });
    for _ in 0..2 {
        assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
        server.start_again(&[]);
        assert_eq!(server.client(None).1["id_space"], space);
    }
    let wrong = if space == "00000000000000000000000000000000" {
        "11111111111111111111111111111111"
    } else {
        "00000000000000000000000000000000"
    };
    for (token, opens) in [(wrong, false), (space.as_str(), true)] {
        let mut client = server.ws("/client");
        client.send(&json!({"type": "hello", "program": "ko", "device": "scoped", "remote": false, "webview": "none", "focused": false, "sizing": {"type": "disabled"}, "selection": {"id_space": token, "session": first["session"]}}));
        client.event("welcome");
        client.event("layout");
        let selected = client.event("selected");
        if opens {
            assert_eq!(selected["session"], first["session"]);
            assert_eq!(selected["pane"], first["pane"]);
        } else {
            assert!(selected["session"].is_null());
            assert!(server.rows().is_empty());
        }
    }
    let next = crate::panes::post(&server, None, "/panes", &json!({}));
    assert_eq!(next["pane"], "pane_3");
    assert_eq!(next["window"], "window_3");
    assert_eq!(next["session"], "session_3");
    server.delete("/sessions/session_3");
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    server.start_again(&[]);
    let after_stop = crate::panes::post(&server, None, "/panes", &json!({}));
    assert_eq!(after_stop["pane"], "pane_4");
    assert_eq!(after_stop["session"], "session_4");
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    std::fs::remove_dir_all(server.dir.join("sessions")).unwrap();
    server.start_again(&[]);
    let reset = server.client(None).1["id_space"].clone();
    assert!(reset.is_string());
    assert_ne!(reset, space);
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    let saved_identity = std::fs::read(server.dir.join("sessions/id-space.json")).unwrap();
    write_config(&server.dir, "server:\n  persist: false\n");
    server.start_again(&[]);
    let disabled = server.client(None).1["id_space"].clone();
    assert!(disabled.is_string());
    assert_ne!(disabled, reset);
    assert_eq!(server.ko(&["kill-server"], "").exit, Exit::Exited(0));
    server.start_again(&[]);
    assert_ne!(server.client(None).1["id_space"], disabled);
    assert_eq!(
        std::fs::read(server.dir.join("sessions/id-space.json")).unwrap(),
        saved_identity
    );
}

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
    assert!(prior.get("error").is_none());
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
    assert_eq!(selected["error"]["kind"], "gone");
    assert_eq!(selected["error"]["message"], "unfinished restore");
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
    assert_eq!(selected["error"]["kind"], "io");
    assert_eq!(
        selected["error"]["message"],
        "No such file or directory (os error 2)"
    );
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
    let mut conflicting: Value =
        serde_json::from_slice(&std::fs::read(file(&rollback)).unwrap()).unwrap();
    conflicting["session"]["windows"][0]["id"] = base["window"].clone();
    std::fs::write(file(&rollback), serde_json::to_vec(&conflicting).unwrap()).unwrap();
    let selected = select(&mut client, 42, &rollback);
    assert_eq!(selected["error"]["kind"], "io");
    assert_eq!(
        selected["error"]["message"],
        "The saved session layout is not valid"
    );
    let selected = select(&mut client, 5, &unknown);
    assert_eq!(selected["pane"], prior["pane"]);
    assert!(!file(&unknown).exists());
    assert_eq!(selected["error"]["kind"], "gone");
    assert_eq!(
        selected["error"]["message"],
        "The saved session has no panes that can start"
    );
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

fn greeting_fixture(runtime: bool, request: Value) -> (crate::harness::Server, Value) {
    let mut server = start(&[]);
    let pane = crate::panes::post(&server, None, "/panes", &request);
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
    let layout = server.ko(&["layout"], "").json();
    let sessions = layout["layout"]["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["id"], pane["session"]);
    assert_eq!(sessions[0]["state"], "closed");
    (server, pane)
}

fn greeting(
    server: &crate::harness::Server,
    session: &Value,
) -> (crate::harness::Ws, Value, Value) {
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
    let selected = next("selected");
    (ws, layout, selected)
}

#[test]
fn saved_greeting_opens_runtime_after_one_full_layout() {
    let (server, pane) = greeting_fixture(true, json!({}));
    let (_ws, layout, selected) = greeting(&server, &pane["session"]);
    assert_eq!(layout["panes"][0]["id"], pane["pane"]);
    assert!(selected.get("error").is_none());
}

#[test]
fn saved_greeting_unfinished_marker_sends_only_one_layout() {
    let (server, pane) = greeting_fixture(false, json!({}));
    let path = server
        .dir
        .join("sessions")
        .join(pane["session"].as_str().unwrap());
    std::fs::rename(path.join("layout.json"), path.join("layout.restoring")).unwrap();
    let (_ws, layout, selected) = greeting(&server, &pane["session"]);
    assert!(layout["layout"]["sessions"].as_array().unwrap().is_empty());
    assert_eq!(selected["error"]["kind"], "gone");
    assert_eq!(selected["error"]["message"], "unfinished restore");
}

#[test]
fn saved_greeting_spawn_failure_has_its_reason() {
    let (server, pane) = greeting_fixture(
        false,
        json!({"command":{"type":"page","argv":["/bin/cat"]}}),
    );
    let path = server
        .dir
        .join("sessions")
        .join(pane["session"].as_str().unwrap())
        .join("layout.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let missing = server.scratch.join("missing-page");
    saved["panes"][0]["body"]["command"]["argv"] = json!([missing.to_str().unwrap()]);
    std::fs::write(path, serde_json::to_vec(&saved).unwrap()).unwrap();
    let (_ws, _, selected) = greeting(&server, &pane["session"]);
    assert_eq!(selected["error"]["kind"], "io");
    assert_eq!(
        selected["error"]["message"],
        missing.symlink_metadata().unwrap_err().to_string()
    );
}

#[test]
fn saved_greeting_contains_panes_from_other_open_sessions() {
    let (server, pane) = greeting_fixture(false, json!({}));
    let other = crate::panes::post(&server, None, "/panes", &json!({}));
    let (_ws, layout, _) = greeting(&server, &pane["session"]);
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
