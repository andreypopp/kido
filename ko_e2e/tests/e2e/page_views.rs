use std::io::{Read, Write};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use tungstenite::Message as Msg;

use crate::harness::{DEADLINE, Headers, Message, Server, Steady, Ws, poll, start, start_with};
use crate::panes::{as_pane, raw, raw_on};
use crate::runtime::serve;

pub(crate) const INSPECT: u8 = 8;
pub(crate) const PICTURE: u8 = 9;
pub(crate) const MORE: u8 = 0x80;
const UPGRADE: [(&str, &str); 4] = [
    ("Upgrade", "websocket"),
    ("Connection", "Upgrade"),
    ("Sec-WebSocket-Version", "13"),
    ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
];

pub(crate) struct Client {
    pub(crate) ws: Ws,
    pub(crate) id: String,
}

pub(crate) fn client(
    s: &Server,
    webview: &str,
    device: &str,
    pane: Option<&str>,
    focused: bool,
) -> Client {
    let mut ws = s.ws("/client");
    let mut hello = json!({
        "type": "hello", "program": "kido", "device": device, "remote": device == "far", "webview": webview,
        "focused": focused, "sizing": {"type": "disabled"},
    });
    if let Some(pane) = pane {
        hello["selection"] = json!({"id_space": s.id_space(), "pane": pane});
    }
    ws.send(&hello);
    let id = ws.welcome()["client"].as_str().unwrap().to_owned();
    Client { ws, id }
}

pub(crate) fn page_view(document: &str) -> Value {
    json!({"document": {"type": document}, "width": 1180, "height": 764, "dark": true, "paused": false})
}

pub(crate) fn ready(document: Value) -> Value {
    let mut view = page_view("loaded");
    view["document"] = document;
    json!({"type": "ready", "view": view, "inspector": {"type": "available"}})
}

impl Client {
    pub(crate) fn report(&mut self, s: &Server, pane: &str, view: Value) {
        let mut report = json!({"type": "page_view", "pane": pane});
        if !view.is_null() {
            report["view"] = view.clone();
        }
        self.ws.send(&report);
        poll("the reported view is listed", || {
            entry(s, pane, &self.id)["view"] == view
        });
    }

    fn join(&mut self, s: &Server, pane: &str) -> (Value, Ws) {
        let ask = self.ws.event("page_ask");
        assert_eq!(ask["pane"], pane);
        let answer = dial_answer(s, &self.id, &ask);
        (ask, answer)
    }

    fn answer(&mut self, s: &Server, pane: &str) -> (Value, Ws) {
        let (ask, mut answer) = self.join(s, pane);
        answer.send(&ready(json!({"type": "loaded"})));
        (ask, answer)
    }
}

pub(crate) fn dial_answer(s: &Server, client: &str, ask: &Value) -> Ws {
    let path = format!(
        "/page_views/{}/inspect?ask={}",
        ask["pane"].as_str().unwrap(),
        ask["ask"]
    );
    s.dial_ws(&path, Some(s.client_headers(client)), 101)
        .unwrap()
}

pub(crate) fn close_with(ws: &mut Ws, code: u16, reason: &str) {
    ws.socket
        .close(Some(tungstenite::protocol::CloseFrame {
            code: code.into(),
            reason: reason.to_owned().into(),
        }))
        .unwrap();
}

pub(crate) fn list(s: &Server, pane: &str) -> Vec<Value> {
    serde_json::from_str(&s.request("GET", &format!("/page_views?pane={pane}"), None, 200)).unwrap()
}

pub(crate) fn entry(s: &Server, pane: &str, client: &str) -> Value {
    list(s, pane)
        .into_iter()
        .find(|view| view["client"] == client)
        .unwrap_or_else(|| panic!("{client} has no view of {pane}"))
}

fn open_page(s: &Server, pane: &str) {
    s.text(pane, "\x1b]7502;a=enter\x07");
    s.wait_row(pane, "the pane has a page", |row| {
        row["surface"]["webview"]["page"]["path"] == "/"
    });
}

pub(crate) fn paged(s: &Server) -> String {
    let pane = s.token_pane("exec cat");
    open_page(s, &pane);
    pane
}

struct Session {
    caller: Ws,
    answer: Ws,
    view: Value,
    ask: Value,
}

fn joined(
    s: &Server,
    client: &mut Client,
    pane: &str,
    query: &str,
    who: Option<Headers>,
) -> Session {
    thread::scope(|scope| {
        let caller = scope.spawn(|| {
            s.dial_ws(&format!("/page_views/{pane}/inspect{query}"), who, 101)
                .unwrap()
        });
        let (ask, answer) = client.join(s, pane);
        let mut caller = caller.join().unwrap();
        let view = caller.event("view");
        Session {
            caller,
            answer,
            view,
            ask,
        }
    })
}

fn session(
    s: &Server,
    client: &mut Client,
    pane: &str,
    query: &str,
    who: Option<Headers>,
) -> Session {
    let mut open = joined(s, client, pane, query, who);
    open.answer.send(&ready(json!({"type": "loaded"})));
    assert_eq!(open.caller.event("ready")["view"], page_view("loaded"));
    open
}

pub(crate) fn refusal(s: &Server, path: &str, headers: &Headers) -> (u16, String) {
    let mut headers = headers.clone();
    if path.contains("/inspect") {
        headers.extend(UPGRADE.map(|(name, value)| (name.to_owned(), value.to_owned())));
    }
    let (status, body) = raw(s, "GET", path, &headers, &Value::Null);
    (status, body["message"].as_str().unwrap().to_owned())
}

pub(crate) fn piece(ws: &mut Ws, tag: u8, data: &[u8]) {
    ws.socket
        .send(Msg::binary([&[tag][..], data].concat()))
        .unwrap();
}

fn passes(from: &mut Ws, to: &mut Ws, tag: u8, data: &[u8]) {
    piece(from, tag, data);
    assert_eq!(to.read(), Message::Binary([&[tag][..], data].concat()));
}

fn ends(ws: &mut Ws, code: u16, reason: &str) {
    ws.closed(reason);
    assert_eq!(ws.close_frame(), Some(&(code, reason.to_owned())));
}

#[test]
fn the_list_has_each_client_that_can_show_a_page_with_its_report_and_its_activity() {
    let s = start(&[]);
    let pane = paged(&s);
    let other = s.pane("exec cat");
    let mut near = client(&s, "inspect", "near", Some(&pane), true);
    let far = client(&s, "show", "far", Some(&other), false);
    let _blind = client(&s, "none", "blind", Some(&pane), false);
    let facts = |view: &Value| {
        let mut view = view.clone();
        assert!(
            view.as_object_mut()
                .unwrap()
                .remove("last_active")
                .is_some()
        );
        view
    };
    assert_eq!(
        list(&s, &pane).iter().map(facts).collect::<Vec<_>>(),
        [
            json!({"pane": pane, "client": near.id, "program": "kido", "device": "near", "remote": false, "inspect": true, "shown": true, "focused": true}),
            json!({"pane": pane, "client": far.id, "program": "kido", "device": "far", "remote": true, "inspect": false, "shown": false, "focused": false}),
        ]
    );
    assert_eq!(list(&s, &other), Vec::<Value>::new());
    assert_eq!(
        refusal(&s, "/page_views?pane=pane_999", &s.headers()),
        (404, "pane not found".to_owned())
    );

    near.ws
        .send(&json!({"type": "page_view", "pane": "pane_999", "view": page_view("loaded")}));
    let mut odd = page_view("not_serving");
    odd["paused"] = json!(true);
    near.report(&s, &pane, odd);
    near.report(&s, &pane, page_view("loading"));
    near.report(&s, &pane, page_view("loaded"));
    near.report(&s, &pane, Value::Null);
    near.report(&s, &pane, page_view("loaded"));

    let mut last = entry(&s, &pane, &near.id)["last_active"].as_u64().unwrap();
    let mut later = |what: &str| {
        poll(&format!("{what} moves last_active"), || {
            let now = entry(&s, &pane, &near.id)["last_active"].as_u64().unwrap();
            std::mem::replace(&mut last, now) < now
        });
    };
    near.ws.send(&json!({"type": "focused", "focused": false}));
    near.ws.send(&json!({"type": "focused", "focused": true}));
    later("a focus");
    near.ws
        .send(&json!({"type": "select", "request": 1, "pane": other}));
    later("a selection");
    near.ws
        .send(&json!({"type": "switch", "request": 2, "over": "window", "direction": "next"}));
    later("a switch");
    let mut view = s
        .dial_ws(
            &format!("/panes/{other}/view"),
            Some(s.client_headers(&near.id)),
            101,
        )
        .unwrap();
    view.type_text("x");
    later("a view input");

    let Client { ws, id: far } = far;
    drop(ws);
    poll("a client that left is not listed", || {
        list(&s, &pane)
            .iter()
            .all(|view| view["client"] != far.as_str())
    });
    s.delete(&format!("/panes/{pane}")).ok();
    assert_eq!(s.request("GET", "/page_views", None, 200), "[]");
}

#[test]
fn a_look_takes_the_best_view_and_a_debug_session_never_guesses() {
    let s = start(&[]);
    let blank = s.pane("exec cat");
    let pane = paged(&s);
    let inspect = format!("/page_views/{pane}/inspect");
    let host = s.headers();
    let blind = client(&s, "none", "blind", Some(&pane), true);
    let show = client(&s, "show", "phone", Some(&pane), true);
    let nobody = format!(
        "no attached client can show a page (attached: {} kido, {} kido)",
        blind.id, show.id
    );
    poll("the refusal names the attached clients", || {
        refusal(&s, &inspect, &host) == (503, nobody.clone())
    });
    assert_eq!(
        refusal(&s, &format!("{inspect}?client={}", show.id), &host),
        (409, format!("{} cannot inspect pages", show.id))
    );
    assert_eq!(
        refusal(&s, &format!("{inspect}?client=client_99"), &host),
        (410, "client_99 is gone".to_owned())
    );
    assert_eq!(
        refusal(&s, &format!("/page_views/{blank}/inspect"), &host),
        (409, format!("{blank} has no page"))
    );

    let mut idle = client(&s, "inspect", "idle", Some(&blank), true);
    let first = session(&s, &mut idle, &pane, "?session=debug", None);
    assert_eq!(first.view["client"], idle.id.as_str());
    assert!(first.view.get("view").is_none(), "{}", first.view);
    assert_eq!(
        (&first.ask["kind"], first.ask.get("caller")),
        (&json!("debug"), None)
    );
    assert_eq!(
        refusal(&s, &inspect, &host),
        (
            409,
            format!(
                "{}'s view of {pane} is inspected by a caller outside a pane",
                idle.id
            )
        )
    );
    drop(first);
    poll("the ended session leaves the list", || {
        entry(&s, &pane, &idle.id).get("session").is_none()
    });

    let mut hidden = client(&s, "inspect", "mini", Some(&blank), false);
    hidden.report(&s, &pane, page_view("loaded"));
    let one = session(
        &s,
        &mut hidden,
        &pane,
        "?session=debug",
        Some(as_pane(&s, &pane)),
    );
    assert_eq!(one.view["view"], page_view("loaded"));
    assert_eq!(one.ask["caller"], pane.as_str());
    assert_eq!(
        entry(&s, &pane, &hidden.id)["session"],
        json!({"kind": "debug", "caller": pane})
    );

    let mut shown = client(&s, "inspect", "book", Some(&pane), false);
    shown.report(&s, &pane, page_view("loaded"));
    assert_eq!(
        refusal(&s, &format!("{inspect}?session=debug"), &host),
        (
            409,
            format!(
                "{pane} has 2 loaded page views; name one: {} (mini, hidden), {} (book, shown)",
                hidden.id, shown.id
            )
        )
    );
    let mut two = session(&s, &mut shown, &pane, "", None);
    assert_eq!(two.view["client"], shown.id.as_str());
    assert_eq!(two.ask["kind"], "look");
    drop(one);
    poll("the ended debug session leaves the list", || {
        entry(&s, &pane, &hidden.id).get("session").is_none()
    });
    let named = format!("?session=debug&client={}", hidden.id);
    let named = session(&s, &mut hidden, &pane, &named, None);
    assert_eq!(named.view["client"], hidden.id.as_str());
    passes(&mut two.caller, &mut two.answer, INSPECT, b"{\"id\":1}");
}

#[test]
fn a_session_passes_pieces_and_ends_on_both_sides() {
    let s = start(&[]);
    let pane = paged(&s);
    let caller_pane = s.token_pane("exec cat");
    let mut app = client(&s, "inspect", "mac", Some(&pane), true);
    app.report(&s, &pane, page_view("loaded"));

    let mut open = session(&s, &mut app, &pane, "", None);
    let full = vec![b'w'; 64 << 10];
    passes(&mut open.caller, &mut open.answer, INSPECT | MORE, &full);
    passes(&mut open.caller, &mut open.answer, INSPECT, b"");
    passes(&mut open.answer, &mut open.caller, INSPECT | MORE, &full);
    passes(&mut open.answer, &mut open.caller, INSPECT, b"end");
    open.caller.close();
    ends(&mut open.answer, 1001, "caller_gone");

    let mut open = joined(&s, &mut app, &pane, "", None);
    open.caller.close();
    ends(&mut open.answer, 1001, "caller_gone");
    let mut open = joined(&s, &mut app, &pane, "", None);
    drop(open.caller);
    ends(&mut open.answer, 1001, "caller_gone");
    let mut open = joined(&s, &mut app, &pane, "", None);
    piece(&mut open.caller, INSPECT, b"early");
    ends(&mut open.caller, 1002, "protocol");
    ends(&mut open.answer, 1002, "protocol");
    let mut early = s.send_request(
        "GET",
        &format!("/page_views/{pane}/inspect"),
        &s.headers_with(&UPGRADE),
        b"",
    );
    early.write_all(&[0x88, 0x80, 0, 0, 0, 0]).unwrap();
    let (_, mut answer) = app.join(&s, &pane);
    ends(&mut answer, 1001, "caller_gone");

    for (code, reason) in [
        (1000, "resumed"),
        (1000, "paused"),
        (1000, "released"),
        (1001, "process_ended"),
    ] {
        let mut open = session(&s, &mut app, &pane, "", None);
        close_with(&mut open.answer, code, reason);
        ends(&mut open.caller, code, reason);
    }

    for (text, tag) in [(true, INSPECT), (false, PICTURE), (false, 1)] {
        let mut open = session(&s, &mut app, &pane, "", None);
        if text {
            open.caller.send(&ready(json!({"type": "loaded"})));
        } else {
            piece(&mut open.caller, tag, b"x");
        }
        ends(&mut open.caller, 1002, "protocol");
        ends(&mut open.answer, 1002, "protocol");
    }

    let mut open = session(&s, &mut app, &pane, "", Some(as_pane(&s, &caller_pane)));
    s.delete(&format!("/panes/{caller_pane}")).ok();
    ends(&mut open.answer, 1001, "caller_gone");
    ends(&mut open.caller, 1001, "caller_gone");

    let mut open = session(&s, &mut app, &pane, "", None);
    drop(open.answer);
    ends(&mut open.caller, 1001, "client_left");

    let mut open = session(&s, &mut app, &pane, "", None);
    drop(app);
    ends(&mut open.caller, 1001, "client_left");
    ends(&mut open.answer, 1001, "client_left");

    let mut app = client(&s, "inspect", "mac", Some(&pane), true);
    let mut open = session(&s, &mut app, &pane, "", None);
    let waiting = s.send_request(
        "GET",
        &format!("/page_views/{pane}/picture"),
        &s.headers(),
        b"",
    );
    app.ws.event("page_ask");
    s.delete(&format!("/panes/{pane}")).ok();
    ends(&mut open.caller, 1001, "pane_gone");
    ends(&mut open.answer, 1001, "pane_gone");
    let (status, body) = s.read_reply(waiting);
    assert_eq!(status, 410);
    assert!(
        String::from_utf8(body)
            .unwrap()
            .contains(&format!("{pane} is gone"))
    );
}

fn fill(ws: &mut Ws, kind: u8, data: &[u8]) -> usize {
    ws.raw()
        .set_write_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    let mut sent = 0;
    loop {
        let piece = [&[kind][..], data].concat();
        sent += 1;
        match ws.socket.send(Msg::binary(piece)) {
            Ok(()) => assert!(sent < 1000, "the server buffers without a limit"),
            Err(_) => return sent,
        }
    }
}

fn drain(ws: &mut Ws, count: usize, size: usize) {
    ws.within(DEADLINE);
    for _ in 0..count {
        let Message::Binary(bytes) = ws.read() else {
            panic!("a text among the pieces");
        };
        assert_eq!(bytes.len(), size + 1);
    }
}

#[test]
fn a_slow_side_stops_the_other_side_and_loses_nothing() {
    let s = start_with("/bin/sh".as_ref(), &[("KO_VIEW_QUEUE_BYTES", "65536")], &[]);
    let pane = paged(&s);
    let mut app = client(&s, "inspect", "mac", Some(&pane), true);
    let data = vec![b'w'; 64 << 10];
    let mut open = session(&s, &mut app, &pane, "", None);
    let count = fill(&mut open.answer, INSPECT, &data);
    drain(&mut open.caller, count - 1, data.len());
    let mut open = session_after(&s, &mut app, &pane, open);
    let count = fill(&mut open.caller, INSPECT, &data);
    drain(&mut open.answer, count - 1, data.len());
    drop(open);

    let mut picture = s.send_request(
        "GET",
        &format!("/page_views/{pane}/picture"),
        &s.headers(),
        b"",
    );
    let (_, mut answer) = app.answer(&s, &pane);
    let count = fill(&mut answer, PICTURE | MORE, &data);
    let mut bytes = Vec::new();
    s.read_head(&mut picture, &mut bytes);
    let mut chunk = vec![0; 1 << 20];
    while bytes.len() < (count - 1) * data.len() {
        let read = picture.read(&mut chunk).unwrap();
        assert!(read > 0, "the picture was cut");
        bytes.extend_from_slice(&chunk[..read]);
    }
}

fn session_after(s: &Server, app: &mut Client, pane: &str, open: Session) -> Session {
    drop(open);
    poll("the session ends", || {
        entry(s, pane, &app.id).get("session").is_none()
    });
    session(s, app, pane, "", None)
}

#[test]
fn a_picture_is_the_clients_bytes_in_chunks_and_works_beside_a_session() {
    let s = start(&[]);
    let pane = paged(&s);
    let path = format!("/page_views/{pane}/picture");
    let mut app = client(&s, "inspect", "mac", Some(&pane), true);
    let _open = session(&s, &mut app, &pane, "?session=debug", None);
    let ask = || s.send_request("GET", &path, &s.headers(), b"");

    let mut response = ask();
    let (event, mut answer) = app.answer(&s, &pane);
    assert_eq!(event["kind"], "picture");
    let png = vec![b'p'; 64 << 10];
    piece(&mut answer, PICTURE | MORE, &png);
    piece(&mut answer, PICTURE, b"end");
    answer.closed("the answering side of a finished picture");
    let mut bytes = Vec::new();
    let head = s.read_head(&mut response, &mut bytes);
    let named = [
        ("content-type", "image/png"),
        ("ko-page-client", app.id.as_str()),
        ("ko-page-shown", "true"),
        ("ko-page-width", "1180"),
        ("ko-page-height", "764"),
        ("ko-page-dark", "true"),
    ];
    assert_eq!(head.status, 200);
    assert_eq!(
        named.map(|(name, _)| head.header(name)),
        named.map(|(_, value)| Some(value))
    );
    let body = [b"10000\r\n", &png[..], b"\r\n3\r\nend\r\n0\r\n\r\n"].concat();
    while bytes.len() < head.size + body.len() {
        let mut chunk = [0; 65536];
        let count = response.read(&mut chunk).unwrap();
        assert!(count > 0, "the picture was cut");
        bytes.extend_from_slice(&chunk[..count]);
    }
    assert_eq!(&bytes[head.size..], body);

    for (document, message) in [
        (
            json!({"type": "not_serving"}),
            "'s program does not serve its page",
        ),
        (
            json!({"type": "failed", "reason": "404"}),
            "'s page did not load: 404",
        ),
        (json!({"type": "loading"}), "'s page still loads"),
    ] {
        let response = ask();
        let (_, mut answer) = app.join(&s, &pane);
        answer.send(&ready(document));
        let (status, body) = s.read_reply(response);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            (status, &body["message"]),
            (409, &json!(format!("{pane}{message}")))
        );
        answer.closed("the answering side of a refused picture");
    }

    let mut response = ask();
    let (_, mut answer) = app.answer(&s, &pane);
    piece(&mut answer, PICTURE | MORE, b"part");
    let mut bytes = Vec::new();
    let head = s.read_head(&mut response, &mut bytes);
    while bytes.len() < head.size + b"4\r\npart\r\n".len() {
        let mut chunk = [0; 1024];
        let count = response.read(&mut chunk).unwrap();
        bytes.extend_from_slice(&chunk[..count]);
    }
    drop(answer);
    response.read_to_end(&mut bytes).unwrap();
    assert_eq!(&bytes[head.size..], b"4\r\npart\r\n");

    for (code, reason, message) in [
        (
            1000,
            "released",
            format!("{} released {pane}'s page", app.id),
        ),
        (
            1001,
            "process_ended",
            format!("the process of {pane}'s page ended"),
        ),
    ] {
        let response = ask();
        let (_, mut answer) = app.join(&s, &pane);
        close_with(&mut answer, code, reason);
        let (status, body) = s.read_reply(response);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!((status, &body["message"]), (503, &json!(message)));
    }

    // Each ask comes before the next request: the server takes waiting connections in any order.
    let (mut waiting, asks): (Vec<Steady>, Vec<Value>) =
        (0..4).map(|_| (ask(), app.ws.event("page_ask"))).unzip();
    assert_eq!(
        refusal(&s, &path, &s.headers()),
        (
            503,
            format!("{}'s view of {pane} has 4 pictures in flight", app.id)
        )
    );
    let other = client(&s, "inspect", "book", None, false);
    let first = format!("/page_views/{pane}/inspect?ask={}", asks[0]["ask"]);
    let mut acting = as_pane(&s, &pane);
    acting.push(("Ko-Client".to_owned(), app.id.clone()));
    for headers in [&s.client_headers(&other.id), &s.headers(), &acting] {
        assert_eq!(
            refusal(&s, &first, headers),
            (409, "an ask is answered by its client".to_owned())
        );
    }
    let own = s.client_headers(&app.id);
    assert_eq!(
        refusal(&s, &format!("{first}&session=look"), &own),
        (400, "ask takes no client or session".to_owned())
    );

    drop(waiting.remove(0));
    let mut retry = None;
    poll("a caller that left frees its picture", || {
        let mut stream = ask();
        stream
            .set_read_timeout(Some(Duration::from_millis(50)))
            .unwrap();
        let open = matches!(stream.read(&mut [0; 1]), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock);
        retry = open.then_some(stream);
        open
    });
    assert_eq!(refusal(&s, &first, &own), (410, "no such ask".to_owned()));
    let id = app.id.clone();
    drop(app);
    let (status, body) = s.read_reply(waiting.remove(0));
    assert_eq!(status, 410);
    assert!(
        String::from_utf8(body)
            .unwrap()
            .contains(&format!("{id} is gone"))
    );
}

#[test]
fn an_ask_and_a_picture_that_stand_still_end_in_time() {
    let s = start_with(
        "/bin/sh".as_ref(),
        &[
            ("KO_PAGE_ASK_TIMEOUT_MS", "500"),
            ("KO_VIEW_QUEUE_BYTES", "65536"),
        ],
        &[],
    );
    let pane = paged(&s);
    let mut app = client(&s, "inspect", "mac", Some(&pane), true);
    let picture = || {
        s.send_request(
            "GET",
            &format!("/page_views/{pane}/picture"),
            &s.headers(),
            b"",
        )
    };
    let late = format!("{} did not answer", app.id);
    let unanswered = |waiting| {
        let (status, body) = s.read_reply(waiting);
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!((status, &body["message"]), (503, &json!(late)));
    };

    let unjoined = picture();
    let ask = app.ws.event("page_ask")["ask"].clone();
    let silent = picture();
    let (_, mut joined) = app.join(&s, &pane);
    let headless = picture();
    let (_, mut started) = app.answer(&s, &pane);
    let stuck = picture();
    let (_, mut full) = app.answer(&s, &pane);
    fill(&mut full, PICTURE | MORE, &vec![b'p'; 64 << 10]);
    for answer in [&mut joined, &mut started, &mut full] {
        ends(answer, 1011, "timeout");
    }
    for waiting in [unjoined, silent, headless] {
        unanswered(waiting);
    }
    drop(stuck);
    assert_eq!(
        refusal(
            &s,
            &format!("/page_views/{pane}/inspect?ask={ask}"),
            &s.client_headers(&app.id)
        ),
        (410, "no such ask".to_owned())
    );

    let mut cut = picture();
    let (_, mut answer) = app.answer(&s, &pane);
    piece(&mut answer, PICTURE | MORE, b"half");
    let mut bytes = Vec::new();
    assert_eq!(s.read_head(&mut cut, &mut bytes).status, 200);
    ends(&mut answer, 1011, "timeout");
    cut.read_to_end(&mut bytes).unwrap();
    assert!(bytes.ends_with(b"\r\n\r\n4\r\nhalf\r\n"));
}

#[test]
fn a_runtime_caller_reaches_only_the_pages_of_its_runtime() {
    let s = serve("runtimes:\n  dev:\n    command: {}\n", &[]);
    let host = paged(&s);
    let inside = s.token_pane_with(json!({"runtime": "dev"}), "exec cat");
    open_page(&s, &inside);
    let mut app = client(&s, "inspect", "mac", Some(&host), true);
    let socket = s.dir.join("runtimes/dev/io/socket");
    let who = as_pane(&s, &inside);
    let get = |path: &str| raw_on(&s, &socket, ("GET", path), &who, &Value::Null);
    let (status, views) = get("/page_views");
    assert_eq!(status, 200);
    assert_eq!(
        views
            .as_array()
            .unwrap()
            .iter()
            .map(|view| &view["pane"])
            .collect::<Vec<_>>(),
        [inside.as_str()]
    );
    let hidden = format!("{host} is not visible to {inside} on runtime dev");
    for path in [
        format!("/page_views?pane={host}"),
        format!("/page_views/{host}/picture"),
        format!("/page_views/{host}/inspect"),
    ] {
        let (status, body) = get(&path);
        assert_eq!((status, &body["message"]), (409, &json!(hidden)), "{path}");
    }

    let waiting = s.send_request(
        "GET",
        &format!("/page_views/{inside}/picture"),
        &s.headers(),
        b"",
    );
    let ask = app.ws.event("page_ask")["ask"].clone();
    let (status, body) = get(&format!("/page_views/{inside}/inspect?ask={ask}"));
    assert_eq!(status, 409);
    let message = body["message"].as_str().unwrap();
    assert!(
        message.contains("is not available on a runtime connection"),
        "{message}"
    );
    drop(waiting);

    let mut session = |pane: &str| {
        let (mut caller, answer) = thread::scope(|scope| {
            let caller = scope.spawn(|| {
                let path = format!("/page_views/{pane}/inspect");
                s.dial_ws_on(&socket, &path, Some(who.clone()), 101)
                    .unwrap()
            });
            let (_, answer) = app.answer(&s, pane);
            (caller.join().unwrap(), answer)
        });
        caller.event("ready");
        (caller, answer)
    };
    let (mut caller, mut answer) = session(&inside);
    passes(&mut caller, &mut answer, INSPECT, b"{\"id\":1}");

    let mut visit = s
        .dial_ws("/runtimes/dev/visit", Some(as_pane(&s, &host)), 101)
        .unwrap();
    visit.send(&json!({"type": "visit", "cwd": "/tmp"}));
    visit.event("up");
    let (mut caller, mut answer) = session(&host);
    drop(visit);
    ends(&mut caller, 1001, "pane_gone");
    ends(&mut answer, 1001, "pane_gone");
}
