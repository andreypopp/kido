use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::fd::AsFd;
use std::path::Path;
use std::sync::mpsc::channel;

use ko_wire::protocol::{CloseCode, EXEC_CHUNK, FORWARD_CAP, FORWARD_OPEN};
use tungstenite::Message as Frame;

use crate::harness::{DEADLINE, End, Message, PROTOCOL, Server, Ws, poll, start, start_with};

fn path(listener: &TcpListener) -> String {
    format!("/forward/{}", listener.local_addr().unwrap().port())
}

fn open(server: &Server, listener: &TcpListener) -> (Ws, TcpStream) {
    let mut ws = server.ws(&path(listener));
    assert_eq!(ws.read(), Message::Binary(FORWARD_OPEN.to_vec()));
    listener.set_nonblocking(true).unwrap();
    let mut accepted = None;
    poll("TCP connect", || match listener.accept() {
        Ok((peer, _)) => {
            accepted = Some(peer);
            true
        }
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => false,
        Err(error) => panic!("{error}"),
    });
    let peer = accepted.unwrap();
    peer.set_nonblocking(false).unwrap();
    peer.set_read_timeout(Some(DEADLINE)).unwrap();
    peer.set_write_timeout(Some(DEADLINE)).unwrap();
    (ws, peer)
}

fn send(ws: &mut Ws, bytes: &[u8]) {
    ws.socket.send(Frame::binary(bytes.to_vec())).unwrap();
}

fn read(ws: &mut Ws, len: usize) -> Vec<u8> {
    let mut data = Vec::new();
    while data.len() < len {
        let Message::Binary(bytes) = ws.read() else {
            panic!("expected binary")
        };
        assert!(!bytes.is_empty());
        data.extend(bytes);
    }
    data
}

fn closed(ws: &mut Ws, code: u16, reason: &str) {
    assert_eq!(ws.next(), Err(End::Closed));
    assert_eq!(ws.close_frame(), Some(&(code, reason.to_owned())));
}

#[test]
fn forward_splices_and_closes() {
    let server = start(&[]);
    for (host, tcp_first) in [("127.0.0.1:0", false), ("[::1]:0", true)] {
        let listener = TcpListener::bind(host).unwrap();
        let (mut ws, mut peer) = open(&server, &listener);
        if tcp_first {
            peer.write_all(b"greeting").unwrap();
            peer.shutdown(Shutdown::Write).unwrap();
            assert_eq!(read(&mut ws, 8), b"greeting");
            assert_eq!(ws.read(), Message::Binary(Vec::new()));
        }
        send(&mut ws, &[0, 3, 255, 0]);
        send(&mut ws, b"tail");
        send(&mut ws, b"");
        let mut bytes = Vec::new();
        peer.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"\x00\x03\xff\x00tail");
        if !tcp_first {
            peer.write_all(b"after client EOF").unwrap();
            drop(peer);
            assert_eq!(read(&mut ws, 16), b"after client EOF");
            assert_eq!(ws.read(), Message::Binary(Vec::new()));
        }
        closed(&mut ws, 1000, "done");
    }
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let (mut ws, mut peer) = open(&server, &listener);
    ws.close();
    assert_eq!(peer.read(&mut [0]).unwrap(), 0);
    for (frame, (code, reason)) in [
        (Frame::text("text"), (1003, "unsupported")),
        (Frame::binary(vec![5]), (1008, "after_eof")),
        (Frame::binary(Vec::new()), (1008, "after_eof")),
    ] {
        let (mut ws, mut peer) = open(&server, &listener);
        if code == 1008 {
            send(&mut ws, b"");
            assert_eq!(peer.read(&mut [0]).unwrap(), 0);
        }
        ws.socket.send(frame).unwrap();
        closed(&mut ws, code, reason);
        assert_eq!(peer.read(&mut [0]).unwrap(), 0);
    }
    let (mut ws, mut peer) = open(&server, &listener);
    let oversized = ko_wire::ws::masked(2, true, &[], [1, 2, 3, 4], (EXEC_CHUNK + 1) as i64);
    ws.raw().write_all(&oversized).unwrap();
    closed(&mut ws, 1009, CloseCode::SIZE_REASON);
    assert_eq!(peer.read(&mut [0]).unwrap(), 0);

    let target = path(&listener);
    let pane = server.token_pane("exec cat");
    server.dial_ws(&target, Some(server.as_pane(&pane)), 409);
    let unused = TcpListener::bind("127.0.0.1:0").unwrap();
    let unused_path = path(&unused);
    drop(unused);
    closed(&mut server.ws(&unused_path), 1011, "refused");
    let mut held: Vec<_> = (0..FORWARD_CAP).map(|_| open(&server, &listener)).collect();
    closed(&mut server.ws(&target), 1013, "limit");
    let (mut ws, mut peer) = held.pop().unwrap();
    let key = [1, 2, 3, 4];
    let mut frames = ko_wire::ws::masked(9, true, &[7; 125], key, 0).repeat(32 << 10);
    frames.extend(ko_wire::ws::masked(
        1,
        true,
        b"close with output queued",
        key,
        0,
    ));
    ws.raw().write_all(&frames).unwrap();
    assert_eq!(peer.read(&mut [0]).unwrap(), 0);
    let (mut replacement, _) = open(&server, &listener);
    let mut poll = ko_sys::event::Poll::new();
    let mut events = ko_sys::event::Events::default();
    poll.watch(ws.raw().as_fd(), ko_sys::event::Interest::Hangup);
    poll.turn(ko_sys::event::Mode::Peek, &mut events).unwrap();
    assert!(events.ready().is_empty(), "old forward is still draining");
    replacement.close();
    ws.closed("the old forward drains its close");
    assert_eq!(ws.close_frame(), Some(&(1003, "unsupported".to_owned())));
}

#[test]
fn forward_backpressure() {
    let server = start_with(
        Path::new("/bin/sh"),
        &[("KO_VIEW_QUEUE_BYTES", "65536")],
        &[],
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let (mut ws, mut peer) = open(&server, &listener);
    ko_sys::sock::set_send_buffer(peer.as_fd(), EXEC_CHUNK).unwrap();
    let data: Vec<_> = (0..8 << 20).map(|i| (i ^ (i >> 12)) as u8).collect();
    let (blocked, hit_limit) = channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            peer.set_nonblocking(true).unwrap();
            let mut offset = 0;
            while offset < data.len() {
                match peer.write(&data[offset..]) {
                    Ok(count) if count != 0 => offset += count,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    result => panic!("write: {result:?}"),
                }
            }
            assert!(
                offset < data.len(),
                "the slow consumer did not apply backpressure"
            );
            blocked.send(()).unwrap();
            peer.set_nonblocking(false).unwrap();
            peer.write_all(&data[offset..]).unwrap();
            peer.shutdown(Shutdown::Write).unwrap();
        });
        hit_limit.recv_timeout(DEADLINE).unwrap();
        assert_eq!(
            server.ko(&["api", "/version"], "").json()["protocol"],
            PROTOCOL
        );
        assert_eq!(read(&mut ws, data.len()), data);
        assert_eq!(ws.read(), Message::Binary(Vec::new()));
        send(&mut ws, b"");
        closed(&mut ws, 1000, "done");
    });

    let (mut ws, mut peer) = open(&server, &listener);
    ko_sys::sock::set_send_buffer(ws.raw().as_fd(), EXEC_CHUNK).unwrap();
    ko_sys::sock::set_receive_buffer(peer.as_fd(), EXEC_CHUNK).unwrap();
    let (blocked, hit_limit) = channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            ws.raw().set_nonblocking(true).unwrap();
            let mut chunks = data.chunks(EXEC_CHUNK);
            let mut full = false;
            for chunk in chunks.by_ref() {
                match ws.socket.send(Frame::binary(chunk.to_vec())) {
                    Ok(()) => {}
                    Err(tungstenite::Error::Io(error))
                        if error.kind() == io::ErrorKind::WouldBlock =>
                    {
                        full = true;
                        break;
                    }
                    result => panic!("write: {result:?}"),
                }
            }
            assert!(full, "the TCP reader did not apply backpressure");
            blocked.send(()).unwrap();
            ws.raw().set_nonblocking(false).unwrap();
            ws.socket.flush().unwrap();
            for chunk in chunks {
                send(&mut ws, chunk);
            }
            send(&mut ws, b"");
        });
        hit_limit.recv_timeout(DEADLINE).unwrap();
        let mut received = Vec::new();
        peer.read_to_end(&mut received).unwrap();
        assert_eq!(received, data);
    });
    peer.write_all(b"tail after EOF").unwrap();
    peer.shutdown(Shutdown::Write).unwrap();
    assert_eq!(read(&mut ws, 14), b"tail after EOF");
    assert_eq!(ws.read(), Message::Binary(Vec::new()));
    closed(&mut ws, 1000, "done");
}
