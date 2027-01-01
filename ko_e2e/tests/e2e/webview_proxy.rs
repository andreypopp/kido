use std::io::Read;

use serde_json::json;

use crate::harness::{Dir, Headers, Message, Server, Ws, start};

pub(crate) fn serve_bytes(tag: u8, req: &serde_json::Value, data: &[u8]) -> Vec<u8> {
    let mut bytes = vec![tag];
    bytes.extend_from_slice(&req.as_u64().unwrap().to_le_bytes());
    bytes.extend_from_slice(data);
    bytes
}

pub(crate) fn send_serve(ws: &mut Ws, tag: u8, req: &serde_json::Value, data: &[u8]) {
    ws.socket
        .send(tungstenite::Message::binary(serve_bytes(tag, req, data)))
        .unwrap();
}

fn assert_serve(ws: &mut Ws, tag: u8, req: &serde_json::Value, data: &[u8]) {
    assert_eq!(ws.read(), Message::Binary(serve_bytes(tag, req, data)));
}

fn serving(s: &Server) -> (String, Ws, Ws, Headers) {
    let pane = s.token_pane("stty raw -echo; exec cat");
    s.text(&pane, "ready\n");
    s.screen_has(&pane, "ready");
    let (client, welcome) = s.client(None);
    let headers = s.client_headers(welcome["client"].as_str().unwrap());
    let mut stream = s
        .dial_ws(
            &format!("/panes/{pane}/webview_serve"),
            Some(s.as_pane(&pane)),
            101,
        )
        .unwrap();
    assert_eq!(stream.event("supported")["supported"], false);
    s.text(&pane, "\x1b]7502;a=enter\x07");
    s.wait_row(&pane, "webview page", |row| {
        row["surface"]["webview"]["page"]["path"] == "/"
    });
    (pane, stream, client, headers)
}

#[test]
fn webview_proxy_http_auth_streaming_and_failures() {
    let s = start(&[]);
    let (pane, mut stream, _client, headers) = serving(&s);
    let response = s.send_request(
        "GET",
        &format!("/panes/{pane}/webview/serve"),
        &headers,
        b"",
    );
    let request = stream.event("request");
    assert_eq!(request["path"], "/serve");
    assert_serve(&mut stream, 4, &request["req"], b"");
    stream.send(&json!({"type":"response","req":request["req"],"status":200,"headers":[]}));
    send_serve(&mut stream, 5, &request["req"], b"serve page");
    assert_eq!(s.read_reply(response), (200, b"serve page".to_vec()));
    let path = format!("/panes/{pane}/webview/fault");
    let response = s.send_request("GET", &path, &headers, b"");
    let req = stream.event("request")["req"].clone();
    assert_serve(&mut stream, 4, &req, b"");
    stream.send(&json!({"type":"abort","req":req,"reason":{"type":"encoded","coding":"gzip"}}));
    let (status, body) = s.read_reply(response);
    assert_eq!(status, 502);
    assert!(String::from_utf8(body).unwrap().contains("gzip"));
    stream.send(&json!({"type":"abort","req":req,"reason":{"type":"program"}}));
    let mut response = s.send_request("GET", &path, &headers, b"");
    let req = stream.event("request")["req"].clone();
    assert_serve(&mut stream, 4, &req, b"");
    stream.send(&json!({"type":"response","req":req,"status":200,"headers":[]}));
    send_serve(&mut stream, 0x85, &req, b"partial");
    let mut bytes = Vec::new();
    assert_eq!(s.read_head(&mut response, &mut bytes).status, 200);
    stream.send(&json!({"type":"abort","req":req,"reason":{"type":"program"}}));
    response.read_to_end(&mut bytes).unwrap();
    assert!(!bytes.ends_with(b"0\r\n\r\n"));
    let response = s.send_request("GET", &path, &headers, b"");
    let req = stream.event("request")["req"].clone();
    assert_serve(&mut stream, 4, &req, b"");
    stream.send(&json!({"type":"response","req":req,"status":200,"headers":[]}));
    send_serve(&mut stream, 5, &req, b"ok");
    assert_eq!(s.read_reply(response), (200, b"ok".to_vec()));
    let mut capable = s.ws("/client");
    capable.send(
        &json!({"type":"hello","program":"ko","device":"webview","remote":false,"webview":"inspect","focused":false,"sizing":{"type":"disabled"}}),
    );
    capable.welcome();
    assert_eq!(stream.event("supported")["supported"], true);
    drop(capable);
    assert_eq!(stream.event("supported")["supported"], false);
    let serve_path = format!("/panes/{pane}/webview_serve");
    assert!(s.dial_ws(&serve_path, None, 409).is_none());
    assert!(
        s.dial_ws(&serve_path, Some(s.as_pane(&pane)), 409)
            .is_none()
    );
    let other = s.token_pane("exec cat");
    assert!(
        s.dial_ws(&serve_path, Some(s.as_pane(&other)), 409)
            .is_none()
    );
    let path = format!("/panes/{pane}/webview/assets/main?plain&x=a=b?c");
    assert_eq!(s.exchange("GET", &path, &s.headers(), b"").0, 409);
    assert_eq!(s.exchange("GET", &path, &s.as_pane(&pane), b"").0, 409);
    let mut sent_headers = headers.clone();
    sent_headers.push(("Origin".into(), "ko://pane".into()));
    sent_headers.push(("Accept-Encoding".into(), "gzip".into()));
    let posted: Vec<u8> = (0..=255).cycle().take(65_537).collect();
    let mut response = s.send_request("POST", &path, &sent_headers, &posted);
    let request = stream.event("request");
    assert_eq!(request["path"], "/assets/main?plain&x=a=b?c");
    assert_eq!(request["method"], "POST");
    let pairs = request["headers"].as_array().unwrap();
    assert!(
        !pairs
            .iter()
            .any(|pair| pair[0].as_str().unwrap().eq_ignore_ascii_case("host"))
    );
    assert!(pairs.iter().any(|pair| pair == &json!(["Ko-Pane", pane])));
    assert_eq!(
        pairs
            .iter()
            .filter(|pair| pair[0]
                .as_str()
                .unwrap()
                .eq_ignore_ascii_case("accept-encoding"))
            .collect::<Vec<_>>(),
        [&json!(["Accept-Encoding", "identity"])]
    );
    assert!(pairs.iter().any(
        |pair| pair[0].as_str().unwrap().eq_ignore_ascii_case("origin") && pair[1] == "ko://pane"
    ));
    let req = request["req"].clone();
    assert_serve(&mut stream, 0x84, &req, &posted[..65_536]);
    assert_serve(&mut stream, 0x04, &req, &posted[65_536..]);
    stream.send(&json!({"type":"response","req":req,"status":201,"headers":[["content-type","text/plain"],["Cache-Control","public, max-age=3600"],["content-security-policy","script-src 'none'"]]}));
    send_serve(&mut stream, 0x85, &req, &posted[..65_536]);
    let mut bytes = Vec::new();
    let head = s.read_head(&mut response, &mut bytes);
    assert_eq!(head.status, 201);
    assert!(
        head.headers
            .iter()
            .any(|(key, value)| key.eq_ignore_ascii_case("cache-control") && value == "no-store")
    );
    assert_eq!(
        head.headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case("cache-control"))
            .count(),
        1
    );
    let policies: Vec<_> = head
        .headers
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case("content-security-policy"))
        .map(|(_, value)| value.as_str())
        .collect();
    assert_eq!(policies.len(), 2);
    assert!(policies.contains(&"script-src 'none'"));
    assert!(
        policies
            .iter()
            .any(|policy| policy.contains("default-src 'self'")
                && policy.contains("frame-src 'none'"))
    );
    send_serve(&mut stream, 5, &req, &posted[65_536..]);
    while !bytes.ends_with(b"0\r\n\r\n") {
        let mut chunk = [0; 1024];
        let n = response.read(&mut chunk).unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&chunk[..n]);
    }
    let expected = [
        b"10000\r\n",
        &posted[..65_536],
        b"\r\n1\r\n",
        &posted[65_536..],
        b"\r\n0\r\n\r\n",
    ]
    .concat();
    assert_eq!(&bytes[head.size..], expected);
    let waiting = s.send_request("GET", &path, &headers, b"");
    stream.event("request");
    drop(stream);
    assert_eq!(s.read_reply(waiting).0, 502);
    s.wait_row(&pane, "serve stream closed", |row| {
        row["surface"]["webview"]["serving"] == false
    });
    assert_eq!(s.exchange("GET", &path, &headers, b"").0, 503);
    let mut stream = s.dial_ws(&serve_path, Some(s.as_pane(&pane)), 101).unwrap();
    stream.event("supported");
    let mut response = s.send_request("GET", &path, &headers, b"");
    let request = stream.event("request");
    stream.send(&json!({"type":"response","req":request["req"],"status":200,"headers":[]}));
    send_serve(&mut stream, 0x85, &request["req"], b"partial");
    let mut bytes = Vec::new();
    let head = s.read_head(&mut response, &mut bytes);
    assert_eq!(head.status, 200);
    drop(stream);
    response.read_to_end(&mut bytes).unwrap();
    assert_eq!(&bytes[head.size..], b"7\r\npartial\r\n");
    let mut stream = s.dial_ws(&serve_path, Some(s.as_pane(&pane)), 101).unwrap();
    stream.event("supported");
    let response = s.send_request("GET", &path, &headers, b"");
    let request = stream.event("request");
    stream.send(&json!({"type":"response","req":request["req"],"status":200,"headers":[["X-Test","ok\r\nInjected: bad"]]}));
    let (status, bytes) = s.read_reply(response);
    assert_eq!(status, 502);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["kind"],
        "io"
    );
}

#[test]
fn webview_proxy_gives_the_program_the_person_of_the_request() {
    let uid = ko_sys::sock::uid().to_string();
    let s = start(&["--allow-uid", &uid]);
    let (pane, mut stream, _client, headers) = serving(&s);
    let path = format!("/panes/{pane}/webview/who");
    let mut ask = |extra: &[(&str, &str)]| {
        let mut sent = headers.clone();
        sent.extend(
            extra
                .iter()
                .map(|(name, value)| ((*name).into(), (*value).into())),
        );
        let response = s.send_request("GET", &path, &sent, b"");
        let request = stream.event("request");
        assert_serve(&mut stream, 4, &request["req"], b"");
        stream.send(&json!({"type":"response","req":request["req"],"status":200,"headers":[]}));
        send_serve(&mut stream, 5, &request["req"], b"ok");
        assert_eq!(s.read_reply(response), (200, b"ok".to_vec()));
        let people: Vec<serde_json::Value> = request["headers"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|pair| pair[0].as_str().unwrap().eq_ignore_ascii_case("ko-person"))
            .map(|pair| serde_json::from_str(pair[1].as_str().unwrap()).unwrap())
            .collect();
        people
    };
    let forged = r#"{"login":"forged","owner":false}"#;
    let owner = ask(&[("Ko-Person", forged)]);
    assert_eq!(owner.len(), 1, "{owner:?}");
    assert_eq!(owner[0]["owner"], true);
    assert_ne!(owner[0]["login"], "forged");
    assert_eq!(
        ask(&[
            ("Remote-User", "ana"),
            ("Remote-Name", "Ana Lind"),
            ("Ko-Person", forged)
        ]),
        [json!({"login":"ana","name":"Ana Lind","owner":false})]
    );
}

#[test]
fn webview_proxy_framing_errors_have_security_headers() {
    let s = start(&[]);
    let (pane, _stream, _client, headers) = serving(&s);
    for (name, value, status) in [
        ("Transfer-Encoding", "chunked", 411),
        ("Content-Length", "1", 400),
    ] {
        let mut fields = headers.clone();
        fields.push((name.into(), value.into()));
        let mut response = s.send_request("POST", &format!("/panes/{pane}/webview/"), &fields, b"");
        let head = s.read_head(&mut response, &mut Vec::new());
        assert_eq!(head.status, status);
        assert!(
            head.headers
                .iter()
                .any(|(name, value)| name.eq_ignore_ascii_case("cache-control")
                    && value == "no-store")
        );
        assert!(head.headers.iter().any(|(name, value)| {
            name.eq_ignore_ascii_case("content-security-policy")
                && value.contains("default-src 'self'")
        }));
    }
}

#[test]
fn webview_proxy_inflight_limit_cancel_and_body_limit() {
    let s = start(&[]);
    let (pane, mut stream, _client, headers) = serving(&s);
    let path = format!("/panes/{pane}/webview/");
    let mut requests = Vec::new();
    let mut ids = Vec::new();
    for _ in 0..16 {
        requests.push(s.send_request("GET", &path, &headers, b""));
        ids.push(stream.event("request")["req"].clone());
    }
    assert_eq!(s.exchange("GET", &path, &headers, b"").0, 429);
    drop(requests.remove(0));
    assert_eq!(stream.event("cancel")["req"], ids[0]);
    let replacement = s.send_request("PUT", &path, &headers, b"put");
    assert_eq!(stream.event("request")["method"], "PUT");
    drop(replacement);
    stream.event("cancel");
    assert_eq!(
        s.exchange("POST", &path, &headers, &vec![b'x'; (1 << 20) + 1])
            .0,
        400
    );
    drop(stream);
    for request in requests {
        assert_eq!(s.read_reply(request).0, 502);
    }
    s.text(&pane, "\x1b]7502;a=leave\x07");
    s.wait_row(&pane, "webview page left", |row| {
        row["surface"]["webview"].is_null()
    });
    assert_eq!(s.exchange("GET", &path, &headers, b"").0, 404);
}

#[test]
fn webview_proxy_websocket_frames_close_and_size_limit() {
    let s = start(&[]);
    let (pane, mut stream, _client, mut headers) = serving(&s);
    let plain_headers = headers.clone();
    headers.extend([
        ("Upgrade".into(), "websocket".into()),
        ("Connection".into(), "Upgrade".into()),
        ("Sec-WebSocket-Version".into(), "13".into()),
        (
            "Sec-WebSocket-Extensions".into(),
            "permessage-deflate".into(),
        ),
        (
            "Sec-WebSocket-Key".into(),
            "dGhlIHNhbXBsZSBub25jZQ==".into(),
        ),
    ]);
    let denied = s.send_request(
        "GET",
        &format!("/panes/{pane}/webview/denied"),
        &headers,
        b"",
    );
    let request = stream.event("upgrade");
    stream.send(&json!({"type":"response","req":request["req"],"status":403,"headers":[]}));
    send_serve(&mut stream, 5, &request["req"], b"");
    assert_eq!(s.read_reply(denied).0, 403);
    let rejected = s.send_request(
        "GET",
        &format!("/panes/{pane}/webview/extensions"),
        &headers,
        b"",
    );
    let request = stream.event("upgrade");
    assert!(!request["headers"].as_array().unwrap().iter().any(|pair| {
        pair[0]
            .as_str()
            .unwrap()
            .eq_ignore_ascii_case("sec-websocket-extensions")
    }));
    stream.send(&json!({"type":"response","req":request["req"],"status":101,"headers":[["Sec-WebSocket-Extensions","permessage-deflate"]]}));
    assert_eq!(s.read_reply(rejected).0, 502);
    assert_eq!(stream.event("close")["code"], 1002);
    let mut socket = s.send_request(
        "GET",
        &format!("/panes/{pane}/webview/serve"),
        &headers,
        b"",
    );
    let request = stream.event("upgrade");
    assert_eq!(request["path"], "/serve");
    let req = request["req"].clone();
    stream.send(&json!({"type":"response","req":req,"status":101,"headers":[]}));
    let mut bytes = Vec::new();
    let head = s.read_head(&mut socket, &mut bytes);
    assert_eq!(head.status, 101);
    assert_eq!(bytes.len(), head.size);
    let mut socket =
        tungstenite::WebSocket::from_raw_socket(socket, tungstenite::protocol::Role::Client, None);
    for (tag, message, data) in [
        (6, tungstenite::Message::text("page"), b"page".as_slice()),
        (7, tungstenite::Message::binary(vec![0, 255]), &[0, 255]),
    ] {
        socket.send(message.clone()).unwrap();
        assert_serve(&mut stream, tag, &req, data);
        send_serve(&mut stream, tag, &req, data);
        assert_eq!(socket.read().unwrap(), message);
    }
    let mut waiting = Vec::new();
    for _ in 0..15 {
        waiting.push(s.send_request(
            "GET",
            &format!("/panes/{pane}/webview/held"),
            &plain_headers,
            b"",
        ));
        stream.event("request");
    }
    assert_eq!(
        s.exchange(
            "GET",
            &format!("/panes/{pane}/webview/held"),
            &plain_headers,
            b""
        )
        .0,
        429
    );
    drop(waiting);
    for _ in 0..15 {
        stream.event("cancel");
    }
    let _ = socket.send(tungstenite::Message::binary(vec![0; 65537]));
    let close = stream.event("close");
    assert_eq!(close["code"], 1009);
    match socket.read().unwrap() {
        tungstenite::Message::Close(Some(close)) => assert_eq!(u16::from(close.code), 1009),
        other => panic!("{other:?}"),
    }
    for (tag, data, code) in [(7, vec![0; 65537], 1009), (6, vec![255], 1007)] {
        let mut socket = s.send_request("GET", &format!("/panes/{pane}/webview/ws"), &headers, b"");
        let request = stream.event("upgrade");
        stream.send(&json!({"type":"response","req":request["req"],"status":101,"headers":[]}));
        s.read_head(&mut socket, &mut Vec::new());
        let mut socket = tungstenite::WebSocket::from_raw_socket(
            socket,
            tungstenite::protocol::Role::Client,
            None,
        );
        send_serve(&mut stream, tag, &request["req"], &data);
        match socket.read().unwrap() {
            tungstenite::Message::Close(Some(close)) => assert_eq!(u16::from(close.code), code),
            other => panic!("{other:?}"),
        }
        assert_eq!(stream.event("close")["code"], code);
    }
    let mut socket = s.send_request("GET", &format!("/panes/{pane}/webview/ws"), &headers, b"");
    let request = stream.event("upgrade");
    stream.send(&json!({"type":"response","req":request["req"],"status":101,"headers":[]}));
    s.read_head(&mut socket, &mut Vec::new());
    let mut socket =
        tungstenite::WebSocket::from_raw_socket(socket, tungstenite::protocol::Role::Client, None);
    stream.send(&json!({"type":"close","req":request["req"],"code":3002,"reason":"program done"}));
    match socket.read().unwrap() {
        tungstenite::Message::Close(Some(close)) => {
            assert_eq!(u16::from(close.code), 3002);
            assert_eq!(close.reason.as_str(), "program done");
        }
        other => panic!("{other:?}"),
    }
    let mut socket = s.send_request("GET", &format!("/panes/{pane}/webview/ws"), &headers, b"");
    let request = stream.event("upgrade");
    stream.send(&json!({"type":"response","req":request["req"],"status":101,"headers":[]}));
    s.read_head(&mut socket, &mut Vec::new());
    let mut socket =
        tungstenite::WebSocket::from_raw_socket(socket, tungstenite::protocol::Role::Client, None);
    drop(stream);
    match socket.read().unwrap() {
        tungstenite::Message::Close(Some(close)) => assert_eq!(u16::from(close.code), 1011),
        other => panic!("{other:?}"),
    }
}

#[test]
fn webview_proxy_runtime_gate_and_serve_identity() {
    let s = crate::runtime::serve_in(
        Dir::new("ko-webviewrt-"),
        r#"
runtimes:
  dev:
    command:
      prefix: ["/bin/sh", "-c", 'exec "$@"', "sh"]
"#,
        &[],
    );
    let pane = s.token_pane_with(json!({"runtime":"dev"}), "stty raw -echo; exec cat");
    s.text(&pane, "ready\n");
    s.screen_has(&pane, "ready");
    let socket = s.dir.join("runtimes/dev/io/socket");
    let serve_path = format!("/panes/{pane}/webview_serve");
    s.dial_ws_on(&socket, &serve_path, None, 409);
    let mut stream = s
        .dial_ws_on(&socket, &serve_path, Some(s.as_pane(&pane)), 101)
        .unwrap();
    assert_eq!(stream.event("supported")["supported"], false);
    let (client, welcome) = s.client(None);
    let mut headers = s.as_pane(&pane);
    headers.push((
        "Ko-Client".into(),
        welcome["client"].as_str().unwrap().into(),
    ));
    assert_eq!(
        s.exchange_on(
            &socket,
            "GET",
            &format!("/panes/{pane}/webview/"),
            &headers,
            b""
        )
        .0,
        409
    );
    drop(client);
}
