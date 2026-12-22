use super::*;

mod real;

unsafe extern "C" {
    fn dispatch_queue_set_specific(
        queue: *mut c_void,
        key: *const c_void,
        context: *mut c_void,
        destructor: Option<extern "C" fn(*mut c_void)>,
    );
    fn dispatch_get_specific(key: *const c_void) -> *mut c_void;
}
static KEY: u8 = 0;

#[derive(Debug, PartialEq, Eq)]
enum WebviewSeen {
    Response(u16, Vec<(String, String)>),
    Body(Vec<u8>),
    End(Code, String),
    Message(Vec<u8>, bool),
    Close(Code, u16, String),
    ForwardOpen,
    ForwardEof,
    Drained,
    ForwardClose(Code, ForwardEnd),
}
struct WebviewProbe {
    events: Sender<(WebviewSeen, bool)>,
    on_body: Box<dyn Fn() + Send + Sync>,
}

fn webview_record(user: *mut c_void, event: WebviewSeen) {
    // SAFETY: each test retains its probe until cancellation and the queue flush.
    let probe = unsafe { &*user.cast::<WebviewProbe>() };
    // SAFETY: KEY is static and each test sets its own live queue context.
    let on_queue = unsafe { dispatch_get_specific(std::ptr::from_ref(&KEY).cast()) } == user;
    let _ = probe.events.send((event, on_queue));
}
unsafe extern "C" fn response(
    user: *mut c_void,
    status: u16,
    headers: *const WebviewHeader,
    count: usize,
) {
    // SAFETY: the core supplies count readable records for this callback.
    let headers = unsafe { std::slice::from_raw_parts(headers, count) }
        .iter()
        .map(|header| {
            // SAFETY: each header's strings are NUL-terminated during the callback.
            unsafe { (owned(header.name), owned(header.value)) }
        })
        .collect();
    webview_record(user, WebviewSeen::Response(status, headers));
}
unsafe extern "C" fn body(user: *mut c_void, data: *const u8, len: usize) {
    // SAFETY: the core supplies len readable bytes and a live user pointer.
    let (data, probe) = unsafe {
        (
            std::slice::from_raw_parts(data, len).to_vec(),
            &*user.cast::<WebviewProbe>(),
        )
    };
    webview_record(user, WebviewSeen::Body(data));
    (probe.on_body)();
}
unsafe extern "C" fn end(user: *mut c_void, result: Code, message: *const c_char) {
    // SAFETY: the core passes a NUL-terminated message during the callback.
    webview_record(user, WebviewSeen::End(result, unsafe { owned(message) }));
}
unsafe extern "C" fn message(user: *mut c_void, data: *const u8, len: usize, binary: bool) {
    // SAFETY: the core supplies len readable bytes during the callback.
    webview_record(
        user,
        WebviewSeen::Message(
            unsafe { std::slice::from_raw_parts(data, len) }.to_vec(),
            binary,
        ),
    );
}
unsafe extern "C" fn socket_close(
    user: *mut c_void,
    result: Code,
    code: u16,
    reason: *const c_char,
) {
    // SAFETY: the core passes a NUL-terminated reason during the callback.
    webview_record(
        user,
        WebviewSeen::Close(result, code, unsafe { owned(reason) }),
    );
}

fn webview_probe(
    fixture: &Fixture,
    on_body: impl Fn() + Send + Sync + 'static,
) -> (Box<WebviewProbe>, Receiver<(WebviewSeen, bool)>) {
    let (events, receiver) = channel();
    let mut probe = Box::new(WebviewProbe {
        events,
        on_body: Box::new(on_body),
    });
    // SAFETY: fixture owns a serial queue and probe outlives all callbacks.
    unsafe {
        dispatch_queue_set_specific(
            fixture.queue.0,
            std::ptr::from_ref(&KEY).cast(),
            std::ptr::from_mut(probe.as_mut()).cast(),
            None,
        );
    }
    (probe, receiver)
}
fn next(events: &Receiver<(WebviewSeen, bool)>) -> WebviewSeen {
    let (event, on_queue) = events.recv_timeout(WAIT).unwrap();
    assert!(on_queue);
    event
}
fn fetch(client: *mut Client, probe: &WebviewProbe, path: &CStr) -> *mut WebviewHandle {
    let callbacks = WebviewFetchCallbacks {
        response: Some(response),
        body: Some(body),
        end: Some(end),
        user: std::ptr::from_ref(probe).cast_mut().cast(),
    };
    let mut handle = std::ptr::null_mut();
    assert_eq!(
        // SAFETY: inputs are live and the probe outlives the request and callback queue.
        unsafe {
            ko_client_webview_fetch(
                client,
                c"pane_1".as_ptr(),
                c"GET".as_ptr(),
                path.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                0,
                &callbacks,
                &mut handle,
            )
        },
        Code::Ok
    );
    handle
}
fn socket(client: *mut Client, probe: &WebviewProbe, path: &CStr) -> *mut WebviewHandle {
    let callbacks = WebviewSocketCallbacks {
        open: Some(response),
        message: Some(message),
        close: Some(socket_close),
        drained: None,
        user: std::ptr::from_ref(probe).cast_mut().cast(),
    };
    let mut handle = std::ptr::null_mut();
    assert_eq!(
        // SAFETY: all inputs are live and callbacks retain their probe until cancellation.
        unsafe {
            ko_client_webview_ws_open(
                client,
                c"pane_1".as_ptr(),
                path.as_ptr(),
                std::ptr::null(),
                0,
                &callbacks,
                &mut handle,
            )
        },
        Code::Ok
    );
    handle
}
fn cancel_fetch(handle: *mut WebviewHandle) {
    // SAFETY: each handle is live and consumed once here.
    assert_eq!(unsafe { ko_webview_fetch_cancel(handle) }, Code::Ok);
}
fn cancel_socket(handle: *mut WebviewHandle) {
    // SAFETY: each handle is live and consumed once here.
    assert_eq!(unsafe { ko_webview_ws_cancel(handle) }, Code::Ok);
}
fn idle(socket: &mut Ws, _: String) {
    welcomed(socket);
    wait_for_hangup(socket);
}

#[test]
fn webview_fetch_streams_headers_query_body_and_client_identity() {
    let (release, gate) = channel();
    let gate = Mutex::new(gate);
    let server=serve("webview-stream",client_script(|socket,hello| {
        assert_eq!(serde_json::from_str::<Value>(&hello).unwrap()["webview"],"inspect");
        welcomed(socket);wait_for_hangup(socket);
    }).raw(move |request,stream| {
        if !request.target.contains("/webview") {return false;}
        if request.target.ends_with("/encoded") {
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 3\r\n\r\nabc").unwrap();return true;
        }
        if request.target.ends_with("/bytes") {
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Encoding: identity\r\nContent-Length: 4\r\n\r\n\x00\x80\xffx").unwrap();return true;
        }
        if request.target.ends_with("/broken") {
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nshort").unwrap();return true;
        }
        assert_eq!((request.method.as_str(),request.target.as_str(),request.body.as_slice()),("POST","/panes/pane_1/webview/api?q=a%20b",b"input".as_slice()));
        assert_eq!(header(&request.head,"Ko-Client"),Some("client_7"));
        assert_eq!(header(&request.head,"X-Input"),Some("value"));
        assert_eq!(header(&request.head,"Ko-Pane"),None);
        stream.set_write_timeout(Some(WAIT)).unwrap();
        stream.write_all(b"HTTP/1.1 201 Target\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\nConnection: X-Private\r\nX-Private: hidden\r\nProxy-Custom: hidden\r\nX-Reply: yes\r\n\r\n3\r\none\r\n").unwrap();
        locked(&gate).recv_timeout(WAIT).unwrap();
        stream.write_all(b"3\r\ntwo\r\n0\r\n\r\n").unwrap();true
    }));
    let fixture = Fixture::new();
    let client = fixture.connect_as(
        &server,
        Some(Greeting {
            selection: None,
            program: ClientProgram::Kido,
            device: "app".to_owned(),
            remote: false,
            webview: WebviewSupport::Inspect,
            focused: false,
            sizing: protocol::Sizing::Disabled,
        }),
        crate::wire::WATCHDOG,
    );
    assert!(matches!(fixture.next(), Seen::Welcome(..)));
    assert!(matches!(fixture.next(), Seen::Layout(..)));
    let (probe, events) = webview_probe(&fixture, || {});
    let callbacks = WebviewFetchCallbacks {
        response: Some(response),
        body: Some(body),
        end: Some(end),
        user: std::ptr::from_ref(probe.as_ref()).cast_mut().cast(),
    };
    let headers = [WebviewHeader {
        name: c"X-Input".as_ptr(),
        value: c"value".as_ptr(),
    }];
    let mut handle = std::ptr::null_mut();
    assert_eq!(
        // SAFETY: client and inputs are live; out is writable and the probe stays alive.
        unsafe {
            ko_client_webview_fetch(
                client,
                c"pane_1".as_ptr(),
                c"POST".as_ptr(),
                c"/api?q=a%20b".as_ptr(),
                headers.as_ptr(),
                headers.len(),
                b"input".as_ptr(),
                5,
                &callbacks,
                &mut handle,
            )
        },
        Code::Ok
    );
    let WebviewSeen::Response(status, headers) = next(&events) else {
        panic!("missing response");
    };
    assert_eq!(status, 201);
    assert!(
        headers
            .iter()
            .any(|(name, value)| name.eq_ignore_ascii_case("x-reply") && value == "yes")
    );
    assert!(!headers.iter().any(|(name, _)| {
        [
            "transfer-encoding",
            "content-length",
            "connection",
            "x-private",
            "proxy-custom",
        ]
        .contains(&name.as_str())
    }));
    assert_eq!(next(&events), WebviewSeen::Body(b"one".to_vec()));
    release.send(()).unwrap();
    assert_eq!(next(&events), WebviewSeen::Body(b"two".to_vec()));
    assert_eq!(next(&events), WebviewSeen::End(Code::Ok, String::new()));
    cancel_fetch(handle);
    let encoded = fetch(client, &probe, c"/encoded");
    let WebviewSeen::End(code, message) = next(&events) else {
        panic!("encoded head reached callback")
    };
    assert_ne!(code, Code::Ok);
    assert!(message.contains("gzip"));
    cancel_fetch(encoded);
    let bytes = fetch(client, &probe, c"/bytes");
    assert!(matches!(next(&events), WebviewSeen::Response(200, _)));
    assert_eq!(next(&events), WebviewSeen::Body(b"\x00\x80\xffx".to_vec()));
    assert_eq!(next(&events), WebviewSeen::End(Code::Ok, String::new()));
    cancel_fetch(bytes);
    let broken = fetch(client, &probe, c"/broken");
    assert!(matches!(next(&events), WebviewSeen::Response(200, _)));
    assert_eq!(next(&events), WebviewSeen::Body(b"short".to_vec()));
    assert!(matches!(next(&events), WebviewSeen::End(Code::Closed, _)));
    cancel_fetch(broken);
    close(client);
    fixture.flush();
    assert!(events.try_recv().is_err());
}

#[test]
fn webview_fetch_cancel_joins_io_and_running_callbacks_and_can_run_in_a_callback() {
    let (lost, hangups) = channel();
    let (started, connections) = channel();
    let server = serve(
        "webview-cancel",
        client_script(idle).raw(move |request, stream| {
            if !request.target.contains("/webview") {
                return false;
            }
            stream.set_write_timeout(Some(WAIT)).unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\none\r\n")
                .unwrap();
            started.send(()).unwrap();
            let mut byte = [0];
            assert_eq!(stream.read(&mut byte).unwrap(), 0);
            lost.send(()).unwrap();
            true
        }),
    );
    let fixture = Fixture::new();
    let client = fixture.connect(&server);
    assert!(matches!(fixture.next(), Seen::Welcome(..)));
    assert!(matches!(fixture.next(), Seen::Layout(..)));
    let (release, gate) = channel();
    let gate = Mutex::new(gate);
    let (probe, events) = webview_probe(&fixture, move || {
        let _ = locked(&gate).recv_timeout(WAIT);
    });
    let handle = fetch(client, &probe, c"/cancel");
    connections.recv_timeout(WAIT).unwrap();
    assert!(matches!(next(&events), WebviewSeen::Response(200, _)));
    assert!(matches!(next(&events), WebviewSeen::Body(_)));
    let (done, finished) = channel();
    let handle = handle as usize;
    let cancel = std::thread::spawn(move || {
        // SAFETY: this thread owns the only live handle and cancels it once.
        let result = unsafe { ko_webview_fetch_cancel(handle as *mut WebviewHandle) };
        done.send(result).unwrap();
    });
    hangups.recv_timeout(WAIT).unwrap();
    assert!(finished.try_recv().is_err());
    release.send(()).unwrap();
    assert_eq!(finished.recv_timeout(WAIT).unwrap(), Code::Ok);
    cancel.join().unwrap();
    fixture.flush();
    assert!(events.try_recv().is_err());

    let handle = Arc::new(AtomicPtr::<WebviewHandle>::new(std::ptr::null_mut()));
    let saved = Arc::clone(&handle);
    let (done, finished) = channel();
    let (self_probe, self_events) = webview_probe(&fixture, move || {
        let handle = saved.swap(std::ptr::null_mut(), Ordering::SeqCst);
        // SAFETY: the test sets this live handle before it resumes the callback queue.
        let result = unsafe { ko_webview_fetch_cancel(handle) };
        let _ = done.send(result);
    });
    // SAFETY: fixture owns the live queue; it resumes below.
    unsafe {
        dispatch_suspend(fixture.queue.0);
    }
    handle.store(
        fetch(client, &self_probe, c"/self-cancel"),
        Ordering::SeqCst,
    );
    connections.recv_timeout(WAIT).unwrap();
    // SAFETY: the queue was suspended once above.
    unsafe {
        dispatch_resume(fixture.queue.0);
    }
    assert!(matches!(next(&self_events), WebviewSeen::Response(..)));
    assert!(matches!(next(&self_events), WebviewSeen::Body(_)));
    assert_eq!(finished.recv_timeout(WAIT).unwrap(), Code::Ok);
    hangups.recv_timeout(WAIT).unwrap();
    fixture.flush();
    assert!(self_events.try_recv().is_err());
    // SAFETY: the queue is live; it resumes after client close.
    unsafe {
        dispatch_suspend(fixture.queue.0);
    }
    let pending = fetch(client, &self_probe, c"/close-client");
    connections.recv_timeout(WAIT).unwrap();
    close(client);
    cancel_fetch(pending);
    hangups.recv_timeout(WAIT).unwrap();
    // SAFETY: the queue was suspended once above.
    unsafe {
        dispatch_resume(fixture.queue.0);
    }
    fixture.flush();
    assert!(self_events.try_recv().is_err());
}

#[test]
fn forward_marker_pause_drain_eof_and_cancel() {
    use std::sync::atomic::AtomicUsize;
    static CLOSE_ON_DRAIN: AtomicUsize = AtomicUsize::new(0);
    extern "C" fn opened(user: *mut c_void) {
        webview_record(user, WebviewSeen::ForwardOpen);
    }
    extern "C" fn eof(user: *mut c_void) {
        webview_record(user, WebviewSeen::ForwardEof);
    }
    extern "C" fn drained(user: *mut c_void) {
        webview_record(user, WebviewSeen::Drained);
        let handle = CLOSE_ON_DRAIN.swap(0, Ordering::SeqCst);
        if handle != 0 {
            close(std::ptr::without_provenance_mut(handle));
        }
    }
    extern "C" fn forward_close(user: *mut c_void, result: Code, end: ForwardEnd) {
        webview_record(user, WebviewSeen::ForwardClose(result, end));
    }
    fn finish(socket: &mut Ws, code: u16, reason: &str) {
        socket
            .close(Some(tungstenite::protocol::CloseFrame {
                code: code.into(),
                reason: reason.to_owned().into(),
            }))
            .unwrap();
        let _ = socket.read();
    }
    let (release, marker) = channel();
    let (accepted, upgraded) = channel();
    let (drain, writes) = channel();
    let (flowing, received_while_paused) = channel();
    let (http_seen, http_pending) = channel();
    let (ws_seen, marker_pending) = channel();
    let (http_gone, http_closed) = channel();
    let (ws_gone, ws_closed) = channel();
    let (final_drain, final_writes) = channel();
    let server = serve(
        "forward",
        client_script(idle)
            .raw(move |request, stream| {
                if request.target != "/forward/8081" {
                    return false;
                }
                http_seen.send(()).unwrap();
                assert_eq!(stream.read(&mut [0]).unwrap(), 0);
                http_gone.send(()).unwrap();
                true
            })
            .view(move |socket, _| {
                accepted.send(()).unwrap();
                marker.recv_timeout(WAIT).unwrap();
                send_binary(socket, protocol::FORWARD_OPEN.to_vec());
                assert_eq!(socket.read().unwrap(), Message::binary(b"paused".to_vec()));
                send_binary(socket, vec![0, 255]);
                flowing.send(()).unwrap();
                let expected = vec![7; protocol::EXEC_CHUNK];
                for _ in 0..writes.recv_timeout(WAIT).unwrap() {
                    assert_eq!(socket.read().unwrap(), Message::binary(expected.clone()));
                }
                assert_eq!(socket.read().unwrap(), Message::binary(Vec::new()));
                send_binary(socket, Vec::new());
                finish(socket, 1000, "done");
            })
            .view(|socket, _| finish(socket, 1011, "refused"))
            .view(|socket, _| {
                send_binary(socket, vec![2]);
                wait_for_hangup(socket);
            })
            .view(|socket, _| {
                send_binary(socket, protocol::FORWARD_OPEN.to_vec());
                let Message::Close(Some(frame)) = socket.read().unwrap() else {
                    panic!("missing close")
                };
                assert_eq!(u16::from(frame.code), 1000);
                socket.flush().unwrap();
            })
            .view(move |socket, _| {
                socket.send(Message::Ping(vec![5].into())).unwrap();
                assert_eq!(socket.read().unwrap(), Message::Pong(vec![5].into()));
                ws_seen.send(()).unwrap();
                assert!(matches!(
                    socket.read(),
                    Err(tungstenite::Error::Protocol(
                        tungstenite::error::ProtocolError::ResetWithoutClosingHandshake
                    ))
                ));
                ws_gone.send(()).unwrap();
            })
            .view(|socket, _| finish(socket, 1011, "io"))
            .view(|socket, _| finish(socket, 1008, "io"))
            .view(|socket, _| finish(socket, 1000, "done"))
            .view(|socket, _| {
                send_binary(socket, protocol::FORWARD_OPEN.to_vec());
                send_binary(socket, Vec::new());
                finish(socket, 1000, "done");
            })
            .view(|_, _| {})
            .view(move |socket, _| {
                send_binary(socket, protocol::FORWARD_OPEN.to_vec());
                final_writes.recv_timeout(WAIT).unwrap();
                wait_for_hangup(socket);
            }),
    );
    let fixture = Fixture::new();
    let client = fixture.connect(&server);
    assert!(matches!(fixture.next(), Seen::Welcome(..)));
    assert!(matches!(fixture.next(), Seen::Layout(..)));
    let (probe, events) = webview_probe(&fixture, || {});
    let callbacks = ForwardCallbacks {
        open: Some(opened),
        data: Some(body),
        eof: Some(eof),
        drained: Some(drained),
        close: Some(forward_close),
        user: std::ptr::from_ref(probe.as_ref()).cast_mut().cast(),
    };
    let forward = |port| {
        let mut handle = std::ptr::null_mut();
        assert_eq!(
            // SAFETY: the client and callbacks are live; probe is retained through cancellation.
            unsafe { ko_client_forward_open(client, port, &callbacks, &mut handle) },
            Code::Ok
        );
        handle
    };
    let mut invalid_out = std::ptr::without_provenance_mut(1);
    // SAFETY: null is rejected; the callback record and output storage are live.
    let invalid =
        unsafe { ko_client_forward_open(std::ptr::null(), 8080, &callbacks, &mut invalid_out) };
    assert_eq!(invalid, Code::Argument);
    assert!(invalid_out.is_null());
    let handle = forward(8080);
    let write = |handle, bytes: &[u8]| {
        // SAFETY: handle is live and bytes are readable during the call.
        unsafe { ko_forward_write(handle, bytes.as_ptr(), bytes.len()) }
    };
    upgraded.recv_timeout(WAIT).unwrap();
    assert_eq!(write(handle, b"too soon"), Code::Closed);
    release.send(()).unwrap();
    assert_eq!(next(&events), WebviewSeen::ForwardOpen);
    assert_eq!(
        // SAFETY: handle is live and bytes are readable during the call.
        unsafe { ko_webview_ws_send(handle, b"text".as_ptr(), 4, false) },
        Code::Argument
    );
    assert_eq!(write(handle, b""), Code::Invalid);
    // SAFETY: handle is live and is not being cancelled.
    assert_eq!(unsafe { ko_forward_pause(handle, true) }, Code::Ok);
    let shared = Arc::clone(&crate::ffi::client(client).unwrap().shared);
    assert!(locked(&shared.commands).reserve(8 << 20));
    let sent = write(handle, b"paused");
    locked(&shared.commands).release(8 << 20);
    if sent == Code::Refused {
        assert_eq!(write(handle, b"paused"), Code::Ok);
    }
    received_while_paused.recv_timeout(WAIT).unwrap();
    let bytes = vec![7; protocol::EXEC_CHUNK];
    let mut accepted = 0;
    let mut refused = 0;
    for _ in 0..64 {
        match write(handle, &bytes) {
            Code::Ok => accepted += 1,
            Code::Refused => refused += 1,
            code => panic!("write: {code:?}"),
        }
    }
    assert!(refused > 0, "paused peer must apply backpressure");
    drain.send(accepted).unwrap();
    for _ in 0..refused {
        assert_eq!(next(&events), WebviewSeen::Drained);
    }
    // SAFETY: handle is live and is not being cancelled.
    unsafe {
        assert_eq!(ko_forward_shutdown(handle), Code::Ok);
        assert_eq!(write(handle, b"after shutdown"), Code::Closed);
        assert_eq!(ko_forward_pause(handle, false), Code::Ok);
    }
    assert_eq!(next(&events), WebviewSeen::Body(vec![0, 255]));
    assert_eq!(next(&events), WebviewSeen::ForwardEof);
    assert_eq!(
        next(&events),
        WebviewSeen::ForwardClose(Code::Ok, ForwardEnd::Closed)
    );
    // SAFETY: no other call uses the handle; stale IDs are checked without dereferencing.
    unsafe {
        assert_eq!(ko_forward_cancel(handle), Code::Ok);
        assert_eq!(ko_forward_pause(handle, false), Code::Argument);
    }
    assert_eq!(sent, Code::Ok);
    for end in [ForwardEnd::Refused, ForwardEnd::Protocol] {
        let handle = forward(8080);
        assert_eq!(next(&events), WebviewSeen::ForwardClose(Code::Ok, end));
        // SAFETY: no other call uses the live handle.
        assert_eq!(unsafe { ko_forward_cancel(handle) }, Code::Ok);
    }
    let handle = forward(8080);
    assert_eq!(next(&events), WebviewSeen::ForwardOpen);
    // SAFETY: this live handle is used only on this thread.
    unsafe {
        assert_eq!(ko_forward_pause(handle, true), Code::Ok);
        assert_eq!(ko_forward_close(handle), Code::Ok);
    }
    assert_eq!(
        next(&events),
        WebviewSeen::ForwardClose(Code::Ok, ForwardEnd::Closed)
    );
    // SAFETY: no other call uses the live handle.
    assert_eq!(unsafe { ko_forward_cancel(handle) }, Code::Ok);
    for (port, pending, closed) in [
        (8081, http_pending, http_closed),
        (8080, marker_pending, ws_closed),
    ] {
        let handle = forward(port);
        pending.recv_timeout(WAIT).unwrap();
        // SAFETY: this live handle is used only on this thread.
        assert_eq!(unsafe { ko_forward_close(handle) }, Code::Ok);
        assert_eq!(
            next(&events),
            WebviewSeen::ForwardClose(Code::Ok, ForwardEnd::Closed)
        );
        closed.recv_timeout(WAIT).unwrap();
        // SAFETY: no other call uses the live handle.
        assert_eq!(unsafe { ko_forward_cancel(handle) }, Code::Ok);
        fixture.flush();
        assert!(events.try_recv().is_err());
    }
    let cancel_forward = |handle| {
        // SAFETY: no other call uses the live handle.
        assert_eq!(unsafe { ko_forward_cancel(handle) }, Code::Ok);
    };
    for (result, end, opened) in [
        (Code::Ok, ForwardEnd::Io, false),
        (Code::Ok, ForwardEnd::Io, false),
        (Code::Ok, ForwardEnd::Protocol, false),
        (Code::Ok, ForwardEnd::Protocol, true),
        (Code::Io, ForwardEnd::Io, false),
    ] {
        let handle = forward(8080);
        if opened {
            assert_eq!(next(&events), WebviewSeen::ForwardOpen);
            assert_eq!(next(&events), WebviewSeen::ForwardEof);
        }
        assert_eq!(next(&events), WebviewSeen::ForwardClose(result, end));
        cancel_forward(handle);
    }
    let heads = server.heads("GET", "/forward/8080");
    assert_eq!(heads.len(), 10);
    for head in heads {
        assert_eq!(header(&head, "Ko-Pane"), None);
        assert_eq!(header(&head, "Ko-Client"), None);
    }
    let handle = forward(8080);
    assert_eq!(next(&events), WebviewSeen::ForwardOpen);
    let mut accepted = 0;
    for _ in 0..64 {
        match write(handle, &bytes) {
            Code::Ok => accepted += 1,
            Code::Refused => {}
            code => panic!("write: {code:?}"),
        }
    }
    assert!(accepted < 63);
    CLOSE_ON_DRAIN.store(client.addr(), Ordering::SeqCst);
    final_drain.send(()).unwrap();
    assert_eq!(next(&events), WebviewSeen::Drained);
    fixture.flush();
    cancel_forward(handle);
    assert!(events.try_recv().is_err());
}

#[test]
fn webview_websocket_types_buffered_amount_close_and_cancel() {
    let (release, gate) = channel();
    let (lost, hangups) = channel();
    let lost2 = lost.clone();
    let (accepted, upgrades) = channel();
    let accepted2 = accepted.clone();
    let server = serve(
        "webview-sockets",
        client_script(idle)
            .view(move |socket, _| {
                send(socket, "first");
                send_binary(socket, vec![0, 255]);
                assert_eq!(socket.read().unwrap(), Message::text("text"));
                send(socket, "echo");
                gate.recv_timeout(WAIT).unwrap();
                for _ in 0..16 {
                    assert_eq!(
                        socket.read().unwrap().into_data().len(),
                        protocol::EXEC_CHUNK
                    );
                }
                send(socket, "drained");
                let Message::Close(Some(frame)) = socket.read().unwrap() else {
                    panic!("missing close");
                };
                assert_eq!(
                    (u16::from(frame.code), frame.reason.as_str()),
                    (1000, "bye")
                );
                socket.flush().unwrap();
            })
            .view(move |socket, _| {
                send(socket, "queued");
                accepted.send(()).unwrap();
                wait_for_hangup(socket);
                lost.send(()).unwrap();
            })
            .view(move |socket, _| {
                send(socket, "queued-close");
                accepted2.send(()).unwrap();
                wait_for_hangup(socket);
                lost2.send(()).unwrap();
            }),
    );
    let fixture = Fixture::new();
    let client = fixture.connect(&server);
    assert!(matches!(fixture.next(), Seen::Welcome(..)));
    assert!(matches!(fixture.next(), Seen::Layout(..)));
    let (probe, events) = webview_probe(&fixture, || {});
    let handle = socket(client, &probe, c"/ws?q=1");
    assert!(matches!(next(&events), WebviewSeen::Response(101, _)));
    assert_eq!(
        next(&events),
        WebviewSeen::Message(b"first".to_vec(), false)
    );
    assert_eq!(next(&events), WebviewSeen::Message(vec![0, 255], true));
    assert_eq!(
        // SAFETY: handle and text bytes are live.
        unsafe { ko_webview_ws_send(handle, b"text".as_ptr(), 4, false) },
        Code::Ok
    );
    assert_eq!(next(&events), WebviewSeen::Message(b"echo".to_vec(), false));
    let data = vec![7; protocol::EXEC_CHUNK];
    for _ in 0..16 {
        assert_eq!(
            // SAFETY: the socket and payload stay live for the call.
            unsafe { ko_webview_ws_send(handle, data.as_ptr(), data.len(), true) },
            Code::Ok
        );
    }
    // SAFETY: the socket handle is live.
    assert!(unsafe { ko_webview_ws_buffered_amount(handle) } > 0);
    release.send(()).unwrap();
    assert_eq!(
        next(&events),
        WebviewSeen::Message(b"drained".to_vec(), false)
    );
    // SAFETY: the socket is open and all payload bytes reached its peer.
    assert_eq!(unsafe { ko_webview_ws_buffered_amount(handle) }, 0);
    assert_eq!(
        // SAFETY: the socket and NUL-terminated reason are live.
        unsafe { ko_webview_ws_close(handle, 1000, c"bye".as_ptr()) },
        Code::Ok
    );
    assert_eq!(
        next(&events),
        WebviewSeen::Close(Code::Ok, 1000, "bye".into())
    );
    cancel_socket(handle);
    let heads = server.heads("GET", "/panes/pane_1/webview/ws?q=1");
    assert_eq!(heads.len(), 1);
    assert_eq!(header(&heads[0], "Ko-Client"), Some("client_7"));
    // SAFETY: the serial queue is live and resumes below.
    unsafe {
        dispatch_suspend(fixture.queue.0);
    }
    let pending = socket(client, &probe, c"/cancel-ws");
    upgrades.recv_timeout(WAIT).unwrap();
    cancel_socket(pending);
    hangups.recv_timeout(WAIT).unwrap();
    // SAFETY: the queue was suspended once above.
    unsafe {
        dispatch_resume(fixture.queue.0);
    }
    fixture.flush();
    assert!(events.try_recv().is_err());
    // SAFETY: the queue remains live and resumes after client close.
    unsafe {
        dispatch_suspend(fixture.queue.0);
    }
    let pending = socket(client, &probe, c"/close-client");
    upgrades.recv_timeout(WAIT).unwrap();
    close(client);
    cancel_socket(pending);
    hangups.recv_timeout(WAIT).unwrap();
    // SAFETY: the queue was suspended once above.
    unsafe {
        dispatch_resume(fixture.queue.0);
    }
    fixture.flush();
    assert!(events.try_recv().is_err());
}

#[test]
fn a_page_answer_sends_after_each_refusal_and_survives_calls_inside_callbacks() {
    use std::sync::atomic::AtomicUsize;
    static HANDLE: AtomicUsize = AtomicUsize::new(0);
    static ON_DRAIN: AtomicUsize = AtomicUsize::new(0);
    const SEND: usize = 1;
    const CANCEL: usize = 2;
    fn push(handle: *mut WebviewHandle, bytes: &[u8]) -> Code {
        // SAFETY: the handle is live and bytes are readable during the call.
        unsafe { ko_webview_ws_send(handle, bytes.as_ptr(), bytes.len(), true) }
    }
    extern "C" fn drained(user: *mut c_void) {
        webview_record(user, WebviewSeen::Drained);
        let handle = std::ptr::without_provenance_mut(HANDLE.load(Ordering::SeqCst));
        match ON_DRAIN.load(Ordering::SeqCst) {
            SEND => assert_eq!(push(handle, b"after"), Code::Ok),
            CANCEL => cancel_socket(handle),
            _ => {}
        }
    }
    fn fill(handle: *mut WebviewHandle) -> (usize, usize) {
        let piece = vec![9; protocol::EXEC_CHUNK];
        let sent = (0..64).filter(|_| push(handle, &piece) == Code::Ok).count();
        (sent, 64 - sent)
    }
    fn hold(socket: &mut Ws, count: &Receiver<usize>) {
        for _ in 0..count.recv_timeout(WAIT).unwrap() {
            assert_eq!(socket.read().unwrap().len(), protocol::EXEC_CHUNK);
        }
    }
    let (first, first_count) = channel();
    let (second, second_count) = channel();
    let (reached, upgrading) = channel();
    let server = serve(
        "page-answer",
        client_script(|socket, _| {
            welcomed(socket);
            for expected in [
                r#"{"type":"page_view","pane":"pane_9","view":{"document":{"type":"not_serving"},"width":0,"height":0,"dark":false,"paused":true}}"#,
                r#"{"type":"page_view","pane":"pane_1"}"#,
            ] {
                assert_eq!(
                    serde_json::from_str::<Value>(&text_messages(socket, 1)[0]).unwrap(),
                    serde_json::from_str::<Value>(expected).unwrap()
                );
            }
            send(
                socket,
                r#"{"type":"page_ask","pane":"pane_9","ask":7,"kind":"debug"}"#,
            );
            wait_for_hangup(socket);
        })
        .raw(move |request, stream| {
            if !request.target.ends_with("ask=9") {
                return false;
            }
            reached.send(()).unwrap();
            assert_eq!(stream.read(&mut [0]).unwrap(), 0);
            true
        })
        .view(move |socket, _| {
            assert_eq!(socket.read().unwrap(), Message::text("ready"));
            send_binary(socket, vec![8; protocol::EXEC_CHUNK + 1]);
            hold(socket, &first_count);
            assert_eq!(socket.read().unwrap(), Message::binary(b"after".to_vec()));
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            hold(socket, &second_count);
            wait_for_hangup(socket);
        }),
    );
    let fixture = Fixture::new();
    let client = fixture.connect(&server);
    assert!(matches!(fixture.next(), Seen::Welcome(..)));
    assert!(matches!(fixture.next(), Seen::Layout(..)));
    let report = |pane: &CStr, view: *const c_char| {
        // SAFETY: the client is live; pane and view are null or NUL-terminated.
        unsafe { ko_client_page_view(client, pane.as_ptr(), view) }
    };
    let odd = c"{\"document\":{\"type\":\"not_serving\"},\"width\":0,\"height\":0,\"dark\":false,\"paused\":true}";
    assert_eq!(report(c"tab_1", std::ptr::null()), Code::Argument);
    assert_eq!(report(c"pane_1", c"{}".as_ptr()), Code::Argument);
    assert_eq!(report(c"pane_9", odd.as_ptr()), Code::Ok);
    assert_eq!(report(c"pane_1", std::ptr::null()), Code::Ok);
    assert_eq!(fixture.next(), Seen::PageAsk("pane_9".into(), 7, 3, None));

    let (probe, events) = webview_probe(&fixture, || {});
    let mut callbacks = WebviewSocketCallbacks {
        open: Some(response),
        message: Some(message),
        close: Some(socket_close),
        drained: None,
        user: std::ptr::from_ref(probe.as_ref()).cast_mut().cast(),
    };
    let answer = |callbacks: &WebviewSocketCallbacks, ask| {
        let mut handle = std::ptr::without_provenance_mut(1);
        // SAFETY: the inputs are live and the probe outlives the socket.
        let code = unsafe {
            ko_client_page_answer_open(client, c"pane_1".as_ptr(), ask, callbacks, &mut handle)
        };
        (code, handle)
    };
    assert_eq!(
        answer(&callbacks, 7),
        (Code::Argument, std::ptr::null_mut())
    );
    callbacks.drained = Some(drained);

    let (code, handle) = answer(&callbacks, 7);
    assert_eq!(code, Code::Ok);
    HANDLE.store(handle.addr(), Ordering::SeqCst);
    assert!(matches!(next(&events), WebviewSeen::Response(101, _)));
    assert_eq!(
        // SAFETY: the handle and text are live.
        unsafe { ko_webview_ws_send(handle, b"ready".as_ptr(), 5, false) },
        Code::Ok
    );
    assert_eq!(
        next(&events),
        WebviewSeen::Message(vec![8; protocol::EXEC_CHUNK + 1], true)
    );
    assert_eq!(push(handle, b""), Code::Invalid);
    let (sent, refused) = fill(handle);
    assert!(refused > 0);
    ON_DRAIN.store(SEND, Ordering::SeqCst);
    first.send(sent).unwrap();
    for _ in 0..refused {
        assert_eq!(next(&events), WebviewSeen::Drained);
    }
    fixture.flush();
    cancel_socket(handle);
    let heads = server.heads("GET", "/page_views/pane_1/inspect?ask=7");
    assert_eq!(header(&heads[0], "Ko-Client"), Some("client_7"));

    ON_DRAIN.store(CANCEL, Ordering::SeqCst);
    let (_, handle) = answer(&callbacks, 8);
    HANDLE.store(handle.addr(), Ordering::SeqCst);
    assert!(matches!(next(&events), WebviewSeen::Response(101, _)));
    let (sent, refused) = fill(handle);
    assert!(refused > 1);
    second.send(sent).unwrap();
    assert_eq!(next(&events), WebviewSeen::Drained);
    fixture.flush();
    assert!(events.try_recv().is_err());

    let (_, handle) = answer(&callbacks, 9);
    upgrading.recv_timeout(WAIT).unwrap();
    assert_eq!(
        // SAFETY: the handle and reason are live.
        unsafe { ko_webview_ws_close(handle, 1000, c"".as_ptr()) },
        Code::Ok
    );
    assert!(matches!(
        next(&events),
        WebviewSeen::Close(Code::Closed, ..)
    ));
    cancel_socket(handle);
    close(client);
}
