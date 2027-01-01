#![allow(clippy::print_stdout, clippy::print_stderr)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, Read, Write};
use std::os::fd::AsFd;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use ko_config::runtime::RuntimeKoa;
use ko_pane_wire::frame;
use ko_sys::fd::Want;
use ko_sys::signal::{Signal, Signals};
use ko_sys::spawn::Env;
use ko_wire::exec_wire;
use ko_wire::protocol::{self, *};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

const GATE_DEADLINE: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(5);
const ESCALATION: Duration = Duration::from_millis(250);

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

fn wait_gate(name: &str) {
    let gate = env(name);
    if gate.is_empty() {
        return;
    }
    let _ = fs::write(format!("{gate}.waiting"), "");
    let deadline = Instant::now() + GATE_DEADLINE;
    while !Path::new(&gate).exists() && Instant::now() < deadline {
        std::thread::sleep(POLL);
    }
}

fn append(name: &str, line: &str) {
    let path = env(name);
    if path.is_empty() {
        return;
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(format!("{line}\n").as_bytes());
    }
}

fn fixture<T: Serialize + DeserializeOwned>(value: &Value) -> T {
    protocol::decode(value.to_string().as_bytes()).unwrap_or_else(|error| {
        eprintln!("fake ko: invalid fixture {value}: {error}");
        std::process::exit(1);
    })
}

fn emit_message(message: &impl Serialize) {
    emit(&protocol::json(message));
}

fn text(row: &Value, key: &str) -> String {
    row[key].as_str().unwrap_or_default().to_owned()
}

fn rows(name: &str) -> Vec<Value> {
    let path = env(name);
    match fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
    {
        Some(Value::Array(rows)) => rows,
        _ => Vec::new(),
    }
}

#[derive(Debug)]
struct Locked(String);

impl Locked {
    fn take(path: &str) -> Locked {
        let lock = format!("{path}.lock");
        let deadline = Instant::now() + GATE_DEADLINE;
        while let Err(error) = OpenOptions::new().write(true).create_new(true).open(&lock) {
            let parent = Path::new(&lock)
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            if error.kind() == std::io::ErrorKind::NotFound
                && parent
                    .metadata()
                    .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            {
                eprintln!("fake ko: lock directory is missing: {}", parent.display());
                std::process::exit(1);
            }
            if Instant::now() >= deadline {
                eprintln!("fake ko: timed out waiting for {lock}");
                std::process::exit(1);
            }
            std::thread::sleep(POLL);
        }
        Locked(lock)
    }
}

impl Drop for Locked {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn write_rows(path: &str, rows: &[Value]) {
    if !path.is_empty() {
        let temp = format!("{path}.tmp");
        if fs::write(&temp, Value::Array(rows.to_vec()).to_string()).is_ok() {
            let _ = fs::rename(temp, path);
        }
    }
}

fn panes_path() -> String {
    env("KO_FAKE_PANES")
}

fn with_table<T>(change: impl FnOnce(&mut Vec<Value>) -> T) -> T {
    let path = panes_path();
    let _lock = Locked::take(&path);
    let mut table = rows("KO_FAKE_PANES");
    let result = change(&mut table);
    write_rows(&path, &table);
    if !path.is_empty() {
        let temp = format!("{}.tmp", high_water_path());
        if fs::write(&temp, high_water(&table).to_string()).is_ok() {
            let _ = fs::rename(temp, high_water_path());
        }
    }
    result
}

fn row_of<'a>(table: &'a [Value], pane: &str) -> Option<&'a Value> {
    table.iter().find(|row| text(row, "id") == pane)
}

fn listing(row: &Value) -> Listing {
    let gate = env("KO_FAKE_PEER_IDENTITY_GATE");
    let identity = !gate.is_empty() && Path::new(&gate).exists() && row["fake_session"].is_string();
    let mut vars = row.get("vars").cloned().unwrap_or(json!({}));
    let kind = if identity {
        vars["koa.session"] = row["fake_session"].clone();
        Some(Live::Host {
            pane: Local::KoaAgent {
                session: text(row, "fake_session"),
                status: Agent {
                    since: 0,
                    msg: None,
                    state: AgentState::Idle { outcome: None },
                },
            },
        })
    } else {
        row.get("status")
            .and_then(|status| status.get("kind"))
            .map(fixture)
    };
    let status = kind.map(|kind| PaneStatus {
        kind,
        program_status: row
            .get("program_status")
            .or_else(|| row["status"].get("program_status"))
            .map(fixture)
            .unwrap_or_default(),
        title: text(&row["status"], "title"),
        message: row["status"].get("message").map(fixture).unwrap_or(None),
        progress: row["status"].get("progress").map(fixture).unwrap_or(None),
        since: row["status"]["since"].as_u64().unwrap_or(0),
    });
    Listing {
        row: Row {
            surface: row
                .get("surface")
                .map(fixture)
                .unwrap_or(protocol::Surface::Terminal { webview: None }),
            id: fixture(&row["id"]),
            started: row["started"].as_u64().unwrap_or(0),
            pid: row.get("pid").map(fixture).unwrap_or(Some(1)),
            command: row.get("command").map(fixture).unwrap_or_default(),
            cwd: row
                .get("cwd")
                .map(fixture)
                .unwrap_or_else(|| "/tmp".to_owned()),
            title: text(row, "title"),
            dead: row.get("dead").map(fixture).unwrap_or(None),
            foreground: row.get("foreground").map(fixture).unwrap_or(None),
            status,
            progress: row.get("progress").map(fixture).unwrap_or(None),
            parent: row.get("parent").map(fixture).unwrap_or(None),
            close: row.get("close").map(fixture).unwrap_or_default(),
            fixed_title: row.get("fixed_title").map(fixture).unwrap_or(None),
            close_confirm: row.get("close_confirm").map(fixture).unwrap_or_default(),
            inbox: row["inbox"] == true,
            runtime: row.get("runtime").map(fixture).unwrap_or(None),
        },
        vars: fixture(&vars),
    }
}

type Windows = Vec<(String, Vec<String>)>;

fn revision_path() -> String {
    format!("{}.rev", panes_path())
}

fn revision() -> u64 {
    fs::read_to_string(revision_path())
        .ok()
        .and_then(|raw| raw.trim().parse().ok())
        .unwrap_or(1)
}

fn layout(table: &[Value]) -> LayoutPanes {
    let mut sessions: Vec<(String, Windows)> = Vec::new();
    let mut floats: Vec<(String, Float)> = Vec::new();
    for row in table {
        let (session, window, pane) = (text(row, "session"), text(row, "window"), text(row, "id"));
        if let Some(float) = row.get("float") {
            let mut float = float.clone();
            float["pane"] = json!(pane);
            floats.push((session, fixture(&float)));
            continue;
        }
        let at = match sessions.iter().position(|(id, _)| *id == session) {
            Some(at) => at,
            None => {
                sessions.push((session, Vec::new()));
                sessions.len() - 1
            }
        };
        let windows = &mut sessions[at].1;
        match windows.iter_mut().find(|(id, _)| *id == window) {
            Some((_, panes)) => panes.push(pane),
            None => windows.push((window, vec![pane])),
        }
    }
    let leaf = |pane: &String| {
        Node::Leaf(Leaf {
            pane: fixture(&json!(pane)),
            cols: fixture(&json!(80)),
            rows: fixture(&json!(24)),
        })
    };
    let sessions = sessions
        .iter()
        .map(|(id, windows)| {
            Session::Open(ko_wire::protocol::OpenSession {
                id: fixture(&json!(id)),
                name: fixture(&json!(id)),
                vars: fixture(&json!({})),
                floats: floats
                    .iter()
                    .filter(|(owner, _)| owner == id)
                    .map(|(_, float)| float.clone())
                    .collect(),
                windows: windows
                    .iter()
                    .map(|(window, panes)| Window {
                        id: fixture(&json!(window)),
                        name: fixture(&json!(window)),
                        vars: fixture(&json!({})),
                        cols: fixture(&json!(80)),
                        rows: fixture(&json!(24)),
                        cell_px: None,
                        zoom: None,
                        focus: fixture(&json!(panes[0])),
                        tree: match panes.as_slice() {
                            [only] => leaf(only),
                            many => Node::Split {
                                split: Axis::Horizontal,
                                children: many.iter().map(leaf).collect(),
                            },
                        },
                    })
                    .collect(),
            })
        })
        .collect();
    LayoutPanes {
        snapshot: Snapshot {
            revision: fixture(&json!(revision())),
            layout: Layout { sessions },
        },
        panes: table.iter().map(listing).collect(),
    }
}

fn high_water_path() -> String {
    format!("{}.high", panes_path())
}

fn high_water(table: &[Value]) -> u64 {
    let minted = fs::read_to_string(high_water_path())
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .unwrap_or(0);
    table
        .iter()
        .filter_map(|row| text(row, "id").strip_prefix("pane_")?.parse::<u64>().ok())
        .max()
        .unwrap_or(1)
        .max(minted)
        .max(9)
}

fn next_pane(table: &[Value]) -> u64 {
    high_water(table) + 1
}

fn draft_panes<'a>(node: &'a Node<DraftLeaf>, out: &mut Vec<&'a PaneRef>) {
    match node {
        Node::Leaf(leaf) => out.push(&leaf.pane),
        Node::Split { children, .. } => children.iter().for_each(|child| draft_panes(child, out)),
    }
}

// ko's refusal of a new pane whose program is not an absolute path.
fn refused_program(pane: &CreatePane) -> Option<&'static str> {
    match &pane.command {
        Some(Command::Argv { argv } | Command::Page { argv })
            if !argv.first().is_some_and(|program| program.starts_with('/')) =>
        {
            Some("command executable must be absolute")
        }
        _ => None,
    }
}

// Whether the pane's koa runs on the host, also for a runtime.
fn koa_on_host(pane: &CreatePane) -> bool {
    matches!(pane.command, Some(Command::Koa { .. }))
        && pane.runtime.as_ref().is_none_or(|name| {
            runtime_entry(name.as_str())
                .is_none_or(|entry| runtime_info(name.as_str(), &entry).koa == RuntimeKoa::Host)
        })
}

// ko's refusal of a directory that a pane on the host cannot start in.
fn refused_cwd(pane: &CreatePane) -> Option<&'static str> {
    let on_host = env("KO_RUNTIME").is_empty() && (pane.runtime.is_none() || koa_on_host(pane));
    match &pane.cwd {
        Some(Cwd::Path(path)) if on_host && !Path::new(path.as_str()).is_dir() => {
            Some("cwd must be a directory")
        }
        _ => None,
    }
}

fn pane_row(table: &[Value], pane: &CreatePane, session: &str, window: &str) -> Value {
    let id = format!("pane_{}", next_pane(table));
    let mut row = json!({
        "id": id,
        "session": session,
        "window": window,
        "cwd": pane.cwd,
        "command": match &pane.command { Some(Command::Argv { argv }) => Some(argv), _ => None },
        "vars": pane.vars,
        "close": pane.close,
        "fixed_title": pane.fixed_title,
        "close_confirm": pane.close_confirm,
        "parent": pane.parent,
        "runtime": pane.runtime,
    });
    if let Some(fields) = row.as_object_mut() {
        fields.retain(|_, value| !value.is_null());
    }
    row
}

// The server's side of a layout put, enough for a float: the revision must be current, every
// existing pane must exist, and each new float pane joins its window, centered when it has no
// position. A gate file makes the next put stale, as another writer would.
fn put_layout(body: &str) -> ExitCode {
    let Ok(request) = protocol::decode::<PutLayout>(body.as_bytes()) else {
        return http_error(400, ErrorKind::Invalid, "not a PutLayout");
    };
    wait_gate("KO_FAKE_PUT_GATE");
    let stale = env("KO_FAKE_PUT_STALE");
    let injected = !stale.is_empty() && fs::remove_file(&stale).is_ok();
    if injected {
        let _ = fs::write(revision_path(), (revision() + 1).to_string());
    }
    let table = rows("KO_FAKE_PANES");
    if injected || request.revision != fixture(&json!(revision())) {
        println!("{}", protocol::json(&layout(&table).snapshot));
        eprintln!("ko api: HTTP 409");
        return ExitCode::FAILURE;
    }
    let result = with_table(|table| {
        let mut added = Vec::new();
        for session in &request.layout.sessions {
            for window in &session.windows {
                let (Some(_), Some(_)) = (&session.id, &window.id) else {
                    return Err("the fake needs session and window ids".to_owned());
                };
                let mut tree = Vec::new();
                draft_panes(&window.tree, &mut tree);
                for pane in tree {
                    if let PaneRef::Existing(id) = pane
                        && row_of(table, &id.to_string()).is_none()
                    {
                        return Err(format!("no pane {id}"));
                    }
                }
            }
            for float in &session.floats {
                match &float.pane {
                    PaneRef::Existing(id) => {
                        if row_of(table, &id.to_string()).is_none() {
                            return Err(format!("no pane {id}"));
                        }
                    }
                    PaneRef::New { new } => {
                        if let Some(message) = refused_program(new).or_else(|| refused_cwd(new)) {
                            return Err(message.to_owned());
                        }
                        let (cols, rows) = (float.cols.get(), float.rows.get());
                        let mut row = pane_row(
                            &table
                                .iter()
                                .chain(added.iter())
                                .cloned()
                                .collect::<Vec<_>>(),
                            new,
                            &session.id.ok_or("the fake needs a session id")?.to_string(),
                            "",
                        );
                        row["float"] = json!({
                            "x": float.x,
                            "y": float.y,
                            "cols": cols,
                            "rows": rows,
                            "cell_px": float.cell_px,
                            "z": float.z.unwrap_or(0),
                            "border": float.border,
                            "title": float.title,
                        });
                        added.push(row);
                    }
                }
            }
        }
        table.extend(added);
        Ok(())
    });
    if let Err(message) = result {
        return http_error(400, ErrorKind::Invalid, &message);
    }
    let _ = fs::write(revision_path(), (revision() + 1).to_string());
    let snapshot = protocol::json(&layout(&rows("KO_FAKE_PANES")).snapshot);
    wait_gate("KO_FAKE_PUT_DONE_GATE");
    println!("{snapshot}");
    ExitCode::SUCCESS
}

fn http_error(status: u16, kind: ErrorKind, message: &str) -> ExitCode {
    println!(
        "{}",
        protocol::json(&protocol::Error {
            kind,
            message: message.to_owned()
        })
    );
    eprintln!("ko api: HTTP {status}");
    ExitCode::FAILURE
}

fn new_pane(body: &str) -> ExitCode {
    let Ok(request) = protocol::decode::<NewWindow>(body.as_bytes()) else {
        return http_error(400, ErrorKind::Invalid, "not a NewWindow");
    };
    let refusal = env("KO_FAKE_SPAWN_FAIL");
    if !refusal.is_empty() {
        return http_error(409, ErrorKind::Refused, &refusal);
    }
    let named = match &request.session {
        Some(SessionRef::Id(id)) => Some(id.to_string()),
        Some(SessionRef::Name(name)) => Some(name.as_str().to_owned()),
        None => None,
    };
    if let Some(name) = &named
        && !rows("KO_FAKE_PANES")
            .iter()
            .any(|row| text(row, "session") == *name)
    {
        return http_error(404, ErrorKind::Missing, &format!("no session {name}"));
    }
    if let Some(message) = refused_program(&request.pane).or_else(|| refused_cwd(&request.pane)) {
        return http_error(400, ErrorKind::Invalid, message);
    }
    let caller = env("KO_PANE");
    let placed = with_table(|table| {
        let next = next_pane(table);
        let session_of = |pane: &str| row_of(table, pane).map(|row| text(row, "session"));
        let session = named
            .or_else(|| {
                request
                    .pane
                    .parent
                    .and_then(|parent| session_of(&parent.to_string()))
            })
            .or_else(|| session_of(&caller))
            .unwrap_or_else(|| "session_1".to_owned());
        let (pane, window) = (format!("pane_{next}"), format!("window_{next}"));
        let page = match &request.pane.command {
            Some(Command::Page { .. }) => true,
            Some(Command::Koa { browser: false, .. }) => koa_on_host(&request.pane),
            Some(
                Command::Koa { browser: true, .. } | Command::Argv { .. } | Command::Shell { .. },
            )
            | None => false,
        };
        let surface = if page {
            protocol::Surface::Page {
                serving: false,
                page: ko_wire::protocol::webview::Page {
                    path: fixture(&json!("/")),
                },
            }
        } else {
            protocol::Surface::Terminal { webview: None }
        };
        let mut row = json!({
            "id": pane,
            "surface": surface,
            "session": session,
            "window": window,
            "cwd": request.pane.cwd,
            "command": match &request.pane.command { Some(Command::Argv { argv }) => Some(argv), _ => None },
            "vars": request.pane.vars,
            "close": request.pane.close,
            "fixed_title": request.pane.fixed_title,
            "close_confirm": request.pane.close_confirm,
            "parent": request.pane.parent,
        });
        if !env("KO_FAKE_PEER_IDENTITY_GATE").is_empty() {
            let id = match &request.pane.command {
                Some(Command::Koa { start, .. }) => match start {
                    KoaStart::New { session_id } | KoaStart::Fork { session_id, .. } => {
                        session_id.clone()
                    }
                    KoaStart::Resume { session } => std::path::Path::new(session.as_str())
                        .file_stem()
                        .and_then(|stem| stem.to_str())
                        .map(str::to_owned),
                },
                _ => None,
            };
            row["fake_session"] = id.map(|id| json!(id)).unwrap_or(Value::Null);
        }
        if let Some(fields) = row.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
        }
        table.push(row);
        Placement {
            session: fixture(&json!(session)),
            window: fixture(&json!(window)),
            pane: fixture(&json!(pane)),
        }
    });
    println!("{}", protocol::json(&placed));
    ExitCode::SUCCESS
}

fn stop_pane(pane: &str) -> ExitCode {
    let found = with_table(|table| {
        let before = table.len();
        table.retain(|row| text(row, "id") != pane);
        table.len() != before
    });
    if found {
        println!("{}", protocol::json(&Empty {}));
        ExitCode::SUCCESS
    } else {
        http_error(404, ErrorKind::Missing, &format!("no pane {pane}"))
    }
}

fn sent_path() -> String {
    env("KO_FAKE_SENT")
}

// The server's side of a post: the body must be a SendMessage for a live pane, an id that the pane has
// seen answers from its first state with duplicate set, and a scripted reply stands for a lost or late
// answer: an error reply still leaves the message delivered, an acked reply is the receiver's ack.
fn send_message(pane: &str, body: &str) -> ExitCode {
    let Ok(request) = protocol::decode::<SendMessage>(body.as_bytes()) else {
        return http_error(400, ErrorKind::Invalid, "not a SendMessage");
    };
    let id = String::from(request.id);
    let table = rows("KO_FAKE_PANES");
    let Some(row) = row_of(&table, pane) else {
        return http_error(404, ErrorKind::Missing, &format!("no pane {pane}"));
    };
    if !row["dead"].is_null() {
        return http_error(410, ErrorKind::Gone, &format!("{pane} is dead"));
    }
    wait_gate("KO_FAKE_SEND_GATE");
    let script = env("KO_FAKE_SEND_SCRIPT");
    let scripted = if script.is_empty() {
        None
    } else {
        let _lock = Locked::take(&script);
        let mut queued = rows("KO_FAKE_SEND_SCRIPT");
        let next = (!queued.is_empty()).then(|| queued.remove(0));
        write_rows(&script, &queued);
        next
    };
    let _lock = Locked::take(&sent_path());
    let mut sent = rows("KO_FAKE_SENT");
    let at = sent
        .iter()
        .position(|one| text(one, "pane") == pane && text(one, "id") == id);
    let scripted_state = scripted
        .as_ref()
        .filter(|reply| reply["status"].as_u64().unwrap_or(200) == 200)
        .map(|reply| fixture::<Posted>(&reply["body"]).state);
    let fallback = if row["inbox"] == true {
        MessageState::Acked
    } else {
        MessageState::Queued
    };
    let failure = scripted
        .as_ref()
        .filter(|reply| reply["status"].as_u64().unwrap_or(200) != 200);
    let duplicate = at.is_some();
    let message = match at {
        Some(at) => {
            if let Some(state) = scripted_state.filter(|state| *state == MessageState::Acked) {
                sent[at]["state"] = json!(state);
            }
            sent[at].clone()
        }
        None => {
            let seq = sent.iter().filter(|one| text(one, "pane") == pane).count() + 1;
            let state = if failure.is_some() {
                MessageState::Delivered
            } else {
                scripted_state.unwrap_or(fallback)
            };
            let one = json!({"pane": pane, "id": id, "state": state, "seq": seq});
            sent.push(one.clone());
            one
        }
    };
    write_rows(&sent_path(), &sent);
    if let Some(reply) = failure {
        let error: protocol::Error = fixture(&reply["body"]);
        println!("{}", protocol::json(&error));
        eprintln!("ko api: HTTP {}", reply["status"]);
        return ExitCode::FAILURE;
    }
    let answer = Posted {
        state: fixture(&message["state"]),
        seq: fixture(&message["seq"]),
        duplicate,
    };
    println!("{}", protocol::json(&answer));
    ExitCode::SUCCESS
}

fn screen(path: &str) -> ExitCode {
    let name = match path
        .split('?')
        .next()
        .unwrap_or_default()
        .split('/')
        .collect::<Vec<_>>()[..]
    {
        ["", "panes", pane, "screen"] => pane.to_owned(),
        _ => return ExitCode::FAILURE,
    };
    match fs::read_to_string(Path::new(&env("KO_FAKE_SCREENS")).join(name)) {
        Ok(screen) => {
            print!("{screen}");
            ExitCode::SUCCESS
        }
        Err(_) => http_error(404, ErrorKind::Missing, "no screen"),
    }
}

fn set_var(pane: &str, name: &str, value: Option<Value>) {
    with_table(|table| {
        let Some(vars) = table
            .iter_mut()
            .find(|row| text(row, "id") == pane)
            .and_then(|row| row.get_mut("vars"))
            .and_then(Value::as_object_mut)
        else {
            return;
        };
        match value {
            Some(value) => vars.insert(name.to_owned(), value),
            None => vars.remove(name),
        };
    });
}

fn put_var(pane: &str, name: &str, body: &str) -> ExitCode {
    let fail = env("KO_FAKE_VAR_FAIL");
    if name == "koa.name" && !fail.is_empty() && fs::remove_file(&fail).is_ok() {
        return http_error(503, ErrorKind::Unavailable, "injected var failure");
    }
    let Ok(value) = protocol::decode::<Value>(body.as_bytes()) else {
        return http_error(400, ErrorKind::Invalid, "invalid variable value");
    };
    set_var(pane, name, Some(value));
    println!("{}", protocol::json(&Empty {}));
    ExitCode::SUCCESS
}

fn delete_vars(pane: &str, body: &str) -> ExitCode {
    let Ok(request) = protocol::decode::<DeleteVars>(body.as_bytes()) else {
        return http_error(400, ErrorKind::Invalid, "not a DeleteVars");
    };
    let table = rows("KO_FAKE_PANES");
    let held = |name: &str| row_of(&table, pane).map(|row| row["vars"][name].clone());
    if let Some(condition) = &request.condition
        && held(condition.name.as_str()).as_ref() != Some(&condition.value)
    {
        return http_error(
            412,
            ErrorKind::PreconditionFailed,
            "variable does not have the expected value",
        );
    }
    for name in request.names {
        set_var(pane, name.as_str(), None);
    }
    println!("{}", protocol::json(&Empty {}));
    ExitCode::SUCCESS
}

fn set_inbox(pane: &str, open: bool) {
    with_table(|table| {
        if let Some(row) = table.iter_mut().find(|row| text(row, "id") == pane) {
            row["inbox"] = json!(open);
        }
    });
}

fn emit(line: &str) {
    println!("{line}");
    let _ = std::io::stdout().flush();
}

fn answered(id: &str) -> bool {
    let acks = fs::read_to_string(env("KO_FAKE_ACKS")).unwrap_or_default();
    acks.lines()
        .filter_map(|line| protocol::decode::<StreamRequest>(line.as_bytes()).ok())
        .any(|ack| match ack {
            StreamRequest::Ack { id: message } | StreamRequest::Refuse { id: message } => {
                String::from(message) == id
            }
        })
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawFeed {
    id: String,
    fake_raw: String,
}

fn dropped(name: &str) -> bool {
    let path = env(name);
    !path.is_empty() && fs::remove_file(path).is_ok()
}

fn stream_webview() -> ExitCode {
    if env("KO_PANE").is_empty() {
        return ExitCode::from(6);
    }
    let (ended, input) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = std::io::stdin().read_to_end(&mut bytes);
        let _ = ended.send(());
    });
    let mut printed = 0;
    loop {
        if input.try_recv().is_ok() {
            return ExitCode::SUCCESS;
        }
        if dropped("KO_FAKE_SERVE_DROP") {
            return ExitCode::FAILURE;
        }
        let feed = fs::read_to_string(env("KO_FAKE_SERVE")).unwrap_or_default();
        let lines: Vec<_> = feed.lines().collect();
        for line in lines.iter().skip(printed) {
            let message: webview::ServeOut = match protocol::decode(line.as_bytes()) {
                Ok(message) => message,
                Err(error) => return http_error(400, ErrorKind::Invalid, &error.to_string()),
            };
            emit_message(&message);
        }
        printed = lines.len();
        std::thread::sleep(POLL);
    }
}

fn stream_messages(pane: &str) -> ExitCode {
    set_inbox(pane, true);
    let (ended, input) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if let Ok(message) = protocol::decode::<StreamRequest>(line.as_bytes()) {
                append("KO_FAKE_ACKS", &protocol::json(&message));
            }
        }
        let _ = ended.send(());
    });
    let mut printed = BTreeSet::new();
    loop {
        if input.try_recv().is_ok() {
            set_inbox(pane, false);
            return ExitCode::SUCCESS;
        }
        if dropped("KO_FAKE_STREAM_DROP") {
            set_inbox(pane, false);
            eprintln!("ko api: closed: 1011 dropped");
            return ExitCode::FAILURE;
        }
        let queue = fs::read_to_string(env("KO_FAKE_FEED")).unwrap_or_default();
        for line in queue.lines() {
            let (id, output) = match serde_json::from_str::<RawFeed>(line) {
                Ok(raw) => (raw.id, raw.fake_raw),
                Err(_) => match protocol::decode::<Message>(line.as_bytes()) {
                    Ok(message) => (String::from(message.id.clone()), protocol::json(&message)),
                    Err(error) => {
                        eprintln!("fake ko: invalid message fixture: {error}");
                        return ExitCode::FAILURE;
                    }
                },
            };
            if !printed.contains(&id) && !answered(&id) {
                emit(&output);
                printed.insert(id);
            }
        }
        std::thread::sleep(POLL);
    }
}

fn stream_client() -> ExitCode {
    let mut hello = String::new();
    let _ = std::io::stdin().read_line(&mut hello);
    let Ok(ClientRequest::Hello(hello)) = protocol::decode(hello.as_bytes()) else {
        return http_error(400, ErrorKind::Invalid, "invalid observer hello");
    };
    if hello.focused || hello.sizing != Sizing::Disabled || hello.selection.is_some() {
        return http_error(400, ErrorKind::Invalid, "invalid observer hello");
    }
    emit_message(&ClientEvent::Welcome(Welcome {
        id_space: fixture(&json!(env("KO_FAKE_INSTANCE"))),
        client: fixture(&json!("client_1")),
        instance: fixture(&json!(env("KO_FAKE_INSTANCE"))),
        limits: Limits::of(
            frame::Limits {
                scrollback: frame::Scrollback::Disabled,
                apc_max_bytes: 0,
                kitty_images_max_bytes: 0,
                continuation_max_bytes: 0,
            },
            &[],
        ),
        now: 0,
        person: None,
        runtimes: Vec::new(),
        runtimes_error: None,
    }));
    let mut previous = String::new();
    let mut known = BTreeSet::new();
    let own = env("KO_FAKE_CLIENT_LAYOUTS");
    let reconnect = !own.is_empty() && Path::new(&format!("{own}.{}", hello.device)).exists();
    let mut fed = if reconnect {
        fs::read_to_string(env("KO_FAKE_CLIENT_FEED")).map_or(0, |feed| feed.lines().count())
    } else {
        0
    };
    loop {
        let drop = env("KO_FAKE_CLIENT_DROP");
        if !drop.is_empty() && Path::new(&drop).exists() {
            let _ = fs::remove_file(drop);
            return ExitCode::FAILURE;
        }
        let table = if Path::new(&env("KO_FAKE_CLIENT_PANES")).exists() {
            rows("KO_FAKE_CLIENT_PANES")
        } else {
            rows("KO_FAKE_PANES")
        };
        let snapshot = layout(&table);
        let raw = protocol::json(&snapshot);
        if raw != previous {
            let mut event = snapshot;
            event
                .panes
                .retain(|listing| !known.contains(&listing.row.id.to_string()));
            let event = ClientEvent::Layout(event);
            known = table.iter().map(|row| text(row, "id")).collect();
            emit_message(&event);
            let line = protocol::json(&event);
            append("KO_FAKE_CLIENT_LAYOUTS", &line);
            if !own.is_empty()
                && let Ok(mut file) = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(format!("{own}.{}", hello.device))
            {
                let _ = file.write_all(format!("{line}\n").as_bytes());
            }
            previous = raw;
        }
        let feed = fs::read_to_string(env("KO_FAKE_CLIENT_FEED")).unwrap_or_default();
        let lines: Vec<_> = feed.lines().collect();
        for line in lines.iter().skip(fed) {
            let event: ClientEvent = match protocol::decode(line.as_bytes()) {
                Ok(event) => event,
                Err(error) => return http_error(400, ErrorKind::Invalid, &error.to_string()),
            };
            emit_message(&event);
            append("KO_FAKE_CLIENT_FED", line);
        }
        fed = lines.len();
        std::thread::sleep(POLL);
    }
}

fn runtime_entry(name: &str) -> Option<Value> {
    let raw = fs::read_to_string(env("KO_FAKE_RUNTIMES")).ok()?;
    let mut all: Value = serde_json::from_str(&raw).ok()?;
    all.as_object_mut()?.remove(name)
}

fn runtime_info(name: &str, entry: &Value) -> RuntimeInfo {
    RuntimeInfo {
        runtime: ClientRuntime {
            name: fixture(&json!(name)),
            source: entry
                .get("source")
                .map(fixture)
                .unwrap_or(RuntimeSource::Config),
            kind: entry
                .get("kind")
                .map(fixture)
                .unwrap_or(RuntimeKind::Command),
            color: entry.get("color").map(fixture).unwrap_or(None),
            state: entry.get("state").map(fixture).unwrap_or(LinkState::Up),
        },
        panes: entry.get("panes").map(fixture).unwrap_or(0),
        socket: text(entry, "socket"),
        paths: entry.get("paths").map(fixture).unwrap_or_default(),
        cwd: entry.get("cwd").map(fixture).unwrap_or(None),
        koa: entry.get("koa").map(fixture).unwrap_or(RuntimeKoa::Host),
    }
}

fn get_runtimes(name: Option<&str>) -> ExitCode {
    let raw = fs::read_to_string(env("KO_FAKE_RUNTIMES")).unwrap_or_default();
    let all: BTreeMap<String, Value> = serde_json::from_str(&raw).unwrap_or_default();
    match name {
        None => println!(
            "{}",
            protocol::json(
                &all.iter()
                    .map(|(name, entry)| runtime_info(name, entry))
                    .collect::<Vec<_>>()
            )
        ),
        Some(name) => match all.get(name) {
            Some(entry) => {
                if let Some(message) = entry["not_found"].as_str() {
                    return http_error(404, ErrorKind::Missing, message);
                }
                println!("{}", protocol::json(&runtime_info(name, entry)));
            }
            None => {
                return http_error(
                    404,
                    ErrorKind::Missing,
                    &format!("no runtime {name} in the fake"),
                );
            }
        },
    }
    ExitCode::SUCCESS
}

fn exec_failed(message: &str) -> ExitCode {
    emit_message(&ExecServerControl::Error {
        message: message.to_owned(),
    });
    eprintln!("ko api: closed: 1011 {message}");
    ExitCode::FAILURE
}

// The ko inside a runtime reports a failed start on its stderr and by its status, and no error frame.
fn enter_failed(message: &str, status: i32) -> ExitCode {
    emit_message(&ExecServer::Stderr {
        data: Text(format!("ko enter: {message}\n").into_bytes()),
    });
    emit_message(&ExecServerControl::Exit {
        ended: Ended::Status { status },
    });
    ExitCode::SUCCESS
}

fn pump_output(
    mut source: impl Read + Send + 'static,
    stderr: bool,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut chunk = vec![0u8; 64 << 10];
        while let Ok(count) = source.read(&mut chunk) {
            if count == 0 {
                break;
            }
            let data = Text(chunk[..count].to_vec());
            emit_message(&if stderr {
                ExecServer::Stderr { data }
            } else {
                ExecServer::Stdout { data }
            });
        }
    })
}

fn exec_session(name: &str) -> ExitCode {
    let (lines, messages) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    let Ok(line) = messages.recv() else {
        return exec_failed("missing exec request");
    };
    let Ok(ExecClientControl::Exec(request)) = protocol::decode(line.as_bytes()) else {
        return exec_failed("invalid exec request");
    };
    append(
        "KO_FAKE_EXEC_LOG",
        &json!({"runtime": name, "request": protocol::decode::<Value>(line.as_bytes()).unwrap_or(Value::Null)}).to_string(),
    );
    wait_gate("KO_FAKE_EXEC_GATE");
    let Some(entry) = runtime_entry(name) else {
        return exec_failed(&format!("no runtime {name} in the fake"));
    };
    if entry["state"]["type"] == "failed" {
        return exec_failed(entry["state"]["message"].as_str().unwrap_or("failed"));
    }
    let Some((program, args)) = request.argv.split_first() else {
        return exec_failed("argv needs a program");
    };
    let mut variables = BTreeMap::from([
        ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
        ("HOME".to_owned(), "/var/empty".to_owned()),
    ]);
    for (key, value) in entry["env"].as_object().into_iter().flatten() {
        variables.insert(key.clone(), value.as_str().unwrap_or_default().to_owned());
    }
    variables.extend(request.env.clone());
    variables.insert("KO_RUNTIME".to_owned(), name.to_owned());
    let start = exec_wire::Start {
        command: exec_wire::Command::Argv {
            argv: request.argv.clone(),
        },
        cwd: request
            .cwd
            .clone()
            .or_else(|| entry.get("cwd").map(fixture)),
        env: variables
            .iter()
            .map(|(name, value)| Variable {
                name: name.clone(),
                value: value.clone(),
            })
            .collect(),
        escalation_ms: 250,
    };
    // The ko inside takes a start that does not fit one frame for a broken link and ends silently.
    if serde_json::to_vec(&start).is_ok_and(|frame| frame.len() > EXEC_CHUNK) {
        emit_message(&ExecServerControl::Exit {
            ended: Ended::Status { status: 1 },
        });
        return ExitCode::SUCCESS;
    }
    let Some(found) = ko_sys::file::program_path(&variables["PATH"], program) else {
        return enter_failed(&format!("{program}: command not found"), 127);
    };
    let environment: Vec<Vec<u8>> = variables
        .iter()
        .map(|(key, value)| format!("{key}={value}").into_bytes())
        .collect();
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    let dir = request
        .cwd
        .as_ref()
        .map(|cwd| cwd.as_str())
        .or(entry["cwd"].as_str());
    if let Some(dir) = dir {
        let problem = match fs::metadata(dir) {
            Ok(meta) if meta.is_dir() => None,
            Ok(_) => Some("Not a directory".to_owned()),
            Err(error) => Some(match error.kind() {
                std::io::ErrorKind::NotFound => "No such file or directory".to_owned(),
                std::io::ErrorKind::PermissionDenied => "Permission denied".to_owned(),
                _ => error.to_string(),
            }),
        };
        if let Some(problem) = problem {
            return enter_failed(&format!("cwd {dir}: {problem}"), 1);
        }
    }
    let (Ok((out_read, out_write)), Ok((err_read, err_write)), Ok((in_read, in_write))) =
        (std::io::pipe(), std::io::pipe(), std::io::pipe())
    else {
        return exec_failed("pipe failed");
    };
    let null = std::fs::File::open("/dev/null");
    let Ok(null) = null else {
        return exec_failed("/dev/null");
    };
    let stdin = if request.stdin {
        in_read.as_fd()
    } else {
        null.as_fd()
    };
    let Ok(signals) = Signals::install(&[Signal::Term]) else {
        return exec_failed("signals");
    };
    let started = ko_sys::spawn::grouped(
        &found,
        &words,
        &[(stdin, 0), (out_write.as_fd(), 1), (err_write.as_fd(), 2)],
        Env::Only(&environment),
        dir.map(Path::new),
    );
    let command = match started {
        Ok(command) => Arc::new(command),
        Err(error) => {
            let status = match error.kind() {
                std::io::ErrorKind::NotFound => 127,
                std::io::ErrorKind::PermissionDenied => 126,
                _ => 1,
            };
            return enter_failed(&format!("{program}: {error}"), status);
        }
    };
    drop((out_write, err_write, in_read));
    let cancelled = Arc::new(AtomicBool::new(false));
    std::thread::spawn({
        let (command, cancelled) = (command.clone(), cancelled.clone());
        move || {
            let _ = ko_sys::fd::wait(signals.fd(), Want::Read, None, None);
            cancelled.store(true, Ordering::SeqCst);
            let _ = command.signal(Signal::Term);
            let deadline = Instant::now() + ESCALATION;
            while matches!(command.peek_exit(), Ok(None)) && Instant::now() < deadline {
                std::thread::sleep(POLL);
            }
            let _ = command.signal(Signal::Kill);
            std::process::exit(143);
        }
    });
    let mut input = Some(in_write);
    std::thread::spawn(move || {
        for line in messages {
            let message = match protocol::decode::<ExecClient>(line.as_bytes()) {
                Ok(message) => message,
                Err(_) => {
                    exec_failed("invalid exec message");
                    std::process::exit(1);
                }
            };
            match message {
                ExecClient::Stdin { data: Text(bytes) } => {
                    if let Some(pipe) = input.as_mut() {
                        let _ = pipe.write_all(&bytes);
                    }
                }
                ExecClient::Control(ExecClientControl::Eof {}) => input = None,
                _ => {}
            }
        }
    });
    let pumps = [pump_output(out_read, false), pump_output(err_read, true)];
    for pump in pumps {
        let _ = pump.join();
    }
    let ended = loop {
        match command.peek_exit() {
            Ok(Some(exit)) => break exit.into(),
            Ok(None) => std::thread::sleep(POLL),
            Err(_) => break Ended::Status { status: 255 },
        }
    };
    while cancelled.load(Ordering::SeqCst) {
        std::thread::park();
    }
    emit_message(&ExecServerControl::Exit { ended });
    ExitCode::SUCCESS
}

fn status_report(pane: &str, body: &str) -> ExitCode {
    let Ok(report) = protocol::decode::<StatusReport>(body.as_bytes()) else {
        return http_error(400, ErrorKind::Invalid, "not a StatusReport");
    };
    if env("KO_FAKE_STATUS_REFUSE") == "1" {
        return http_error(409, ErrorKind::Refused, "controlled status refusal");
    }
    let result = with_table(|table| {
        let Some(row) = table.iter_mut().find(|row| text(row, "id") == pane) else {
            return Err((404, ErrorKind::Missing, "pane not found"));
        };
        let mut status: ProgramStatus = row
            .get("program_status")
            .or_else(|| row["status"].get("program_status"))
            .map(fixture)
            .unwrap_or_default();
        for record in &mut status.records {
            if let Some(labels) = row["labels"].get(record.id.as_str()) {
                record.labels = fixture(labels);
            }
        }
        let before = status.records.clone();
        let (insertion, replacement) = match report {
            StatusReport::ReplaceSubtrees { replacement } => {
                let owned = |record: &ProgramRecord| {
                    replacement
                        .roots()
                        .iter()
                        .any(|root| record.id.is_within(root))
                };
                let insertion = status
                    .records
                    .iter()
                    .position(owned)
                    .unwrap_or(status.records.len());
                status.records.retain(|record| !owned(record));
                if !replacement.fits_capacity() {
                    return Err((409, ErrorKind::Refused, "status record capacity exceeded"));
                }
                (insertion, replacement.records().to_vec())
            }
            StatusReport::Clear { id } => {
                status.records.retain(|record| !record.id.is_within(&id));
                (status.records.len(), Vec::new())
            }
            StatusReport::Set { record } => {
                let insertion = if let Some(index) =
                    status.records.iter().position(|old| old.id == record.id)
                {
                    status.records.remove(index);
                    index
                } else {
                    status
                        .records
                        .iter()
                        .position(|old| old.id > record.id)
                        .unwrap_or(status.records.len())
                };
                (insertion, vec![record])
            }
        };
        let updates = replacement
            .into_iter()
            .map(|record| {
                let started = if record.id.is_root() {
                    None
                } else {
                    before
                        .iter()
                        .find(|old| old.id == record.id)
                        .and_then(|old| old.started)
                        .or(Some(status.serial + 1))
                };
                ProgramRecord {
                    started,
                    ..record.into()
                }
            })
            .collect::<Vec<_>>();
        status.records.splice(insertion..insertion, updates);
        if !ProgramRecord::fits_capacity(&status.records) {
            return Err((409, ErrorKind::Refused, "status record capacity exceeded"));
        }
        if status.records != before {
            status.serial += 1;
            row["program_status"] = fixture(&serde_json::json!(status));
            // A record's labels are not in its JSON: they stand beside the records, by id.
            let labels: serde_json::Map<_, _> = status
                .records
                .iter()
                .filter(|record| !record.labels.is_empty())
                .map(|record| (record.id.as_str().to_owned(), json!(record.labels)))
                .collect();
            let mut revision = json!({"pane": pane, "status": status});
            if !labels.is_empty() {
                revision["labels"] = json!(labels);
            }
            row["labels"] = fixture(&serde_json::Value::Object(labels));
            append("KO_FAKE_STATUS_REVISIONS", &revision.to_string());
        }
        Ok(())
    });
    if let Err((code, kind, message)) = result {
        return http_error(code, kind, message);
    }
    let lose = env("KO_FAKE_STATUS_LOSE_RESPONSE");
    if !lose.is_empty()
        && OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(lose)
            .is_ok()
    {
        return ExitCode::FAILURE;
    }
    println!("{}", protocol::json(&Empty {}));
    ExitCode::SUCCESS
}

// ko's refusals before a route: the caller must be a pane, a named pane must exist, a caller in a
// runtime has only some routes, and a pane changes only its own status and variables.
fn refused_route(method: &str, path: &str, segments: &[&str]) -> Option<ExitCode> {
    if env("KO_FAKE_PANES").is_empty() {
        return None;
    }
    let (caller, table) = (env("KO_PANE"), rows("KO_FAKE_PANES"));
    let refused = |message: &str| Some(http_error(409, ErrorKind::Refused, message));
    if !caller.is_empty() && row_of(&table, &caller).is_none() {
        return refused("Ko-Pane-Token does not match Ko-Pane");
    }
    if let ["", "panes", pane, ..] = segments
        && row_of(&table, pane).is_none()
    {
        return Some(http_error(404, ErrorKind::Missing, "pane not found"));
    }
    if !env("KO_RUNTIME").is_empty()
        && matches!(
            (method, segments),
            ("PUT", ["", "layout"])
                | ("DELETE", ["", "panes", _])
                | ("STREAM", ["", "client"])
                | (_, ["", "runtimes", ..])
        )
    {
        let method = method.replace("STREAM", "GET");
        return refused(&format!(
            "{method} {path} is not available on a runtime connection"
        ));
    }
    match segments {
        ["", "panes", pane, what @ ("status" | "vars"), ..]
            if !caller.is_empty() && *pane != caller =>
        {
            let what = what.replace("vars", "variables");
            refused(&format!(
                "{caller} may change only its own {what}, not {pane}"
            ))
        }
        _ => None,
    }
}

fn api(argv: &[String]) -> ExitCode {
    let mut method = "GET".to_owned();
    let (mut input, mut path, mut stream) = (false, String::new(), false);
    let mut rest = argv.iter().skip(1);
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "-X" | "--method" => method = rest.next().cloned().unwrap_or_default(),
            "--input" => {
                input = true;
                rest.next();
            }
            "--stream" => stream = true,
            "--server" => {
                rest.next();
            }
            other if other.starts_with('/') => path = other.to_owned(),
            _ => {}
        }
    }
    let mut body = String::new();
    if input {
        let _ = std::io::stdin().read_to_string(&mut body);
    }
    if stream {
        method = "STREAM".to_owned();
    }
    append(
        "KO_FAKE_API_LOG",
        &json!({"method": method, "path": path, "body": body}).to_string(),
    );
    let route = path
        .split_once('?')
        .map_or(path.as_str(), |(route, _)| route);
    let segments: Vec<&str> = route.split('/').collect();
    if let Some(refusal) = refused_route(&method, &path, &segments) {
        return refusal;
    }
    match (method.as_str(), segments.as_slice()) {
        ("STREAM", ["", "panes", pane, "messages"]) if *pane == env("KO_PANE") => {
            return stream_messages(pane);
        }
        ("STREAM", ["", "client"]) => return stream_client(),
        ("STREAM", ["", "runtimes", name, "exec"]) => return exec_session(name),
        ("GET", ["", "runtimes"]) => return get_runtimes(None),
        ("GET", ["", "runtimes", name]) => return get_runtimes(Some(name)),
        ("GET", ["", "layout"]) => {
            wait_gate("KO_FAKE_LAYOUT_GATE");
            if env("KO_FAKE_LAYOUT_FAIL") == "1" {
                return ExitCode::FAILURE;
            }
            println!("{}", protocol::json(&layout(&rows("KO_FAKE_PANES"))));
        }
        ("GET", ["", "version"]) => {
            let instance = Some(env("KO_FAKE_INSTANCE")).filter(|text| !text.is_empty());
            let instance = instance.unwrap_or_else(|| "0".repeat(32));
            println!(
                "{}",
                protocol::json(&ServerVersion {
                    instance: fixture(&json!(instance)),
                    status_record_limit: protocol::MAX_STATUS_RECORDS,
                    status_record_byte_limit: protocol::MAX_STATUS_BYTES,
                    version: Version {
                        build: "fake".to_owned(),
                        protocol: "1".to_owned(),
                        vt: "fake".to_owned()
                    }
                })
            );
        }
        ("PUT", ["", "layout"]) => return put_layout(&body),
        ("DELETE", ["", "panes", pane]) => {
            wait_gate("KO_FAKE_DELETE_GATE");
            let refusal = env("KO_FAKE_DELETE_FAIL");
            if !refusal.is_empty() {
                return http_error(409, ErrorKind::Refused, &refusal);
            }
            let code = stop_pane(pane);
            wait_gate("KO_FAKE_DELETE_DONE_GATE");
            return code;
        }
        ("POST", ["", "panes"]) => return new_pane(&body),
        ("POST", ["", "panes", pane, "stop"]) => {
            if protocol::decode::<StopPane>(body.as_bytes()).is_err() {
                return http_error(400, ErrorKind::Invalid, "not a StopPane");
            }
            return stop_pane(pane);
        }
        ("POST", ["", "panes", pane, "status"]) => return status_report(pane, &body),
        ("GET", ["", "panes", pane]) => {
            let table = rows("KO_FAKE_PANES");
            let Some(row) = row_of(&table, pane) else {
                return http_error(404, ErrorKind::Missing, "pane not found");
            };
            println!("{}", protocol::json(&listing(row)));
        }
        ("POST", ["", "panes", pane, "messages"]) => return send_message(pane, &body),
        ("GET", ["", "panes", _, "screen"]) => return screen(&path),
        ("PUT", ["", "panes", pane, "vars", name]) => return put_var(pane, name, &body),
        ("DELETE", ["", "panes", pane, "vars", name]) => {
            set_var(pane, name, None);
            println!("{}", protocol::json(&Empty {}));
        }
        ("DELETE", ["", "panes", pane, "vars"]) => return delete_vars(pane, &body),
        _ => return ExitCode::FAILURE,
    }
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let gate = env("KO_FAKE_STATUS_GATE");
    let _gate = if !gate.is_empty() && argv.last().is_some_and(|arg| arg.ends_with("/status")) {
        let Ok(address) = gate.parse() else {
            return ExitCode::FAILURE;
        };
        let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address, GATE_DEADLINE) else {
            return ExitCode::FAILURE;
        };
        if stream.set_read_timeout(Some(GATE_DEADLINE)).is_err()
            || stream.read_exact(&mut [0]).is_err()
        {
            return ExitCode::FAILURE;
        }
        Some(stream)
    } else {
        None
    };
    append("KO_FAKE_LOG", &json!(argv).to_string());
    match argv.first().map(String::as_str) {
        Some("api") => api(&argv),
        Some("webview") if argv.get(1).map(String::as_str) == Some("serve") => stream_webview(),
        Some("webview") if matches!(argv.get(1).map(String::as_str), Some("enter" | "leave")) => {
            ExitCode::SUCCESS
        }
        _ => ExitCode::FAILURE,
    }
}
