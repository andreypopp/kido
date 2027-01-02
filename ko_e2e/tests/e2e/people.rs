use serde_json::{Value, json};

use crate::harness::{Headers, Server, Ws, start};
use crate::outer::{Keys, Outer};

fn proxied() -> Server {
    start(&["--allow-uid", &ko_sys::sock::uid().to_string()])
}

fn ana(s: &Server) -> Headers {
    s.headers_with(&[("Remote-User", "ana"), ("Remote-Name", "Ana Lind")])
}

fn owner_login(s: &Server) -> String {
    let login = &s.client(None).1["person"]["login"];
    login.as_str().expect("the owner's login").to_owned()
}

/// Each person of the next `people` event with the pane of each device.
fn people(ws: &mut Ws) -> Vec<(String, Vec<String>)> {
    let event = ws.event("people");
    event["people"]
        .as_array()
        .expect("a list of people")
        .iter()
        .map(|present| {
            let devices = present["devices"].as_array().expect("devices");
            (
                present["person"]["login"].as_str().unwrap().to_owned(),
                devices
                    .iter()
                    .map(|device| device["pane"].as_str().unwrap_or_default().to_owned())
                    .collect(),
            )
        })
        .collect()
}

fn one(login: &str, pane: &str) -> Vec<(String, Vec<String>)> {
    vec![(login.to_owned(), vec![pane.to_owned()])]
}

fn select(ws: &mut Ws, pane: &str) {
    ws.send(&json!({"type": "select", "request": 1, "pane": pane}));
}

#[test]
fn each_person_sees_the_other_and_their_pane() {
    let s = proxied();
    let (first, second) = (s.pane("exec cat"), s.pane("exec cat"));
    let login = owner_login(&s);
    let mut owner = s.client_of(s.headers(), &first, true);
    let mut other = s.client_of(ana(&s), &second, true);
    let event = owner.event("people");
    assert_eq!(
        event["people"][0]["person"],
        json!({"login": "ana", "name": "Ana Lind", "owner": false})
    );
    assert_eq!(
        event["people"][0]["devices"][0]["pane"],
        Value::from(second.as_str())
    );
    assert_eq!(people(&mut other), one(&login, &first));

    select(&mut other, &first);
    assert_eq!(people(&mut owner), one("ana", &first));
    other.close();
    assert_eq!(people(&mut owner), []);
}

#[test]
fn a_lost_client_leaves_and_comes_back() {
    let s = proxied();
    let pane = s.pane("exec cat");
    let mut owner = s.client_of(s.headers(), &pane, true);
    let other = s.client_of(ana(&s), &pane, true);
    assert_eq!(people(&mut owner), one("ana", &pane));
    drop(other);
    assert_eq!(people(&mut owner), []);
    let _other = s.client_of(ana(&s), &pane, true);
    assert_eq!(people(&mut owner), one("ana", &pane));
}

#[test]
fn a_person_on_two_devices_hears_of_neither() {
    let s = proxied();
    let pane = s.token_pane("exec cat");
    let login = owner_login(&s);
    let mut owners = [
        s.client_of(s.headers(), &pane, true),
        s.client_of(s.headers(), &pane, true),
    ];
    let _program = s.client_of(s.as_pane(&pane), &pane, true);
    let mut other = s.client_of(ana(&s), &pane, true);
    for owner in &mut owners {
        assert_eq!(people(owner), one("ana", &pane));
    }
    assert_eq!(
        people(&mut other),
        [(login, vec![pane.clone(), pane.clone()])]
    );
}

#[test]
fn input_through_a_view_puts_its_device_first() {
    let s = proxied();
    let (first, second) = (s.pane("exec cat"), s.pane("exec cat"));
    let mut owner = s.client_of(s.headers(), &first, true);
    let _older = s.client_of(ana(&s), &first, true);
    assert_eq!(people(&mut owner), one("ana", &first));
    let listing: Value = serde_json::from_str(&s.request("GET", "/clients", None, 200)).unwrap();
    let older = listing
        .as_array()
        .expect("clients")
        .iter()
        .find(|client| client["person"]["login"] == "ana")
        .and_then(|client| client["client"].as_str())
        .expect("ana's client")
        .to_owned();
    let _newer = s.client_of(ana(&s), &second, true);
    let order = |panes: [&String; 2]| vec![("ana".to_owned(), panes.map(String::clone).to_vec())];
    assert_eq!(people(&mut owner), order([&second, &first]));
    let mut headers = ana(&s);
    headers.extend([("Ko-Client".to_owned(), older)]);
    let mut view = s
        .dial_ws(&format!("/panes/{first}/view"), Some(headers), 101)
        .unwrap();
    view.snapshot();
    view.type_text("x");
    assert_eq!(people(&mut owner), order([&first, &second]));
}

#[test]
fn fast_moves_give_the_newest_place() {
    let s = proxied();
    let panes = [s.pane("exec cat"), s.pane("exec cat"), s.pane("exec cat")];
    let mut owner = s.client_of(s.headers(), &panes[0], true);
    let mut other = s.client_of(ana(&s), &panes[0], true);
    assert_eq!(people(&mut owner), one("ana", &panes[0]));
    for step in 0..49 {
        select(&mut other, &panes[(step + 1) % 2]);
    }
    select(&mut other, &panes[2]);
    let last = one("ana", &panes[2]);
    let events = (1..10).find(|_| people(&mut owner) == last);
    assert!(events.is_some(), "ten events or more for fifty moves");
}

#[test]
fn a_removed_pane_moves_the_person() {
    let s = proxied();
    let (kept, removed) = (s.pane("exec cat"), s.pane("exec cat"));
    let mut owner = s.client_of(s.headers(), &kept, true);
    let mut other = s.client_of(ana(&s), &removed, true);
    assert_eq!(people(&mut owner), one("ana", &removed));
    s.request("DELETE", &format!("/panes/{removed}"), None, 200);
    let fallen = other.event("selected");
    assert_eq!(
        people(&mut owner),
        one("ana", fallen["pane"].as_str().expect("a pane to fall to"))
    );
}

#[test]
fn a_client_without_the_field_gets_no_people() {
    let s = proxied();
    let (first, second) = (s.pane("exec cat"), s.pane("exec cat"));
    let login = owner_login(&s);
    let mut other = s.client_of(ana(&s), &first, true);
    let mut old = s.client_of(s.headers(), &first, false);
    assert_eq!(people(&mut other), one(&login, &first));
    // The list went to every client in one turn, so one for `old` would come before this answer.
    select(&mut old, &second);
    loop {
        let message = old.read();
        let (tag, _) = match &message {
            crate::harness::Message::Text(text) => crate::harness::tagged(text).unwrap(),
            crate::harness::Message::Binary(_) => continue,
        };
        assert_ne!(tag, "people");
        if tag == "selected" {
            break;
        }
    }
}

#[test]
fn client_status_line_names_the_other_person_while_they_are_connected() {
    let s = proxied();
    let pane = s.pane("exec cat");
    let o = Outer::new(&s.dir, Keys::Extended);
    o.attach("cat");
    let status = || {
        o.lines()
            .into_iter()
            .rfind(|line| !line.is_empty())
            .unwrap_or_default()
    };
    o.wait("the status line", || status().starts_with('['));
    assert!(!status().contains("Ana"));
    let mut other = s.client_of(ana(&s), &pane, false);
    o.wait("the name", || status().ends_with("Ana"));
    other.close();
    o.wait("no name", || !status().contains("Ana"));
    o.detach();
}
