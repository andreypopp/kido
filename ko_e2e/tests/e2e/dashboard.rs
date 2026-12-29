use std::fs;
use std::os::fd::AsFd;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

use ko_wire::ids::{Instance, SessionId};
use serde_json::{Value, json};

use crate::harness::{Server, ko, poll, quote, start, text_of, which};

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
    let version = s.ko(&["api", "/version"], "").json();
    let instance: Instance = serde_json::from_value(version["instance"].clone()).unwrap();
    let layout = s.ko(&["layout"], "").json();
    let session: SessionId =
        serde_json::from_value(layout["layout"]["sessions"][0]["id"].clone()).unwrap();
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
