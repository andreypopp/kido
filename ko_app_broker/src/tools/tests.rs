use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt, symlink};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::Duration;

use ko_sys::event::Mode;
use ko_wire::protocol;
use ko_wire::protocol::tools::FrameLimit;

use super::peer::ACTIVE;
use super::*;
use crate::lease::{
    Stream,
    tests::{LAYOUT, WELCOME},
};

#[derive(Debug)]
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path = PathBuf::from(format!("/tmp/kt-{}", ko_sys::entropy::hex(8).unwrap()));
        DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}

fn lock(dir: &Path, stem: &str) -> File {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.join(format!("{stem}.lock")))
        .unwrap();
    file.try_lock().unwrap();
    file
}

impl Drop for Scratch {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[derive(Debug)]
struct Harness {
    tools: Tools,
    poll: Poll,
    events: Events,
    observer: Stream,
    path: PathBuf,
    held: File,
    dir: Scratch,
}

impl Harness {
    fn new() -> Self {
        let dir = Scratch::new();
        let mut observer = Stream::Starting(PaneId::new(1));
        for event in [WELCOME, LAYOUT] {
            observer
                .apply(protocol::decode(event.as_bytes()).unwrap(), true)
                .unwrap();
        }
        let Stream::Live(lease) = &observer else {
            panic!("expected lease")
        };
        let database =
            DatabaseId::try_from("00000000-0000-4000-8000-000000000000".to_owned()).unwrap();
        let bound = Tools::binding(database, lease).unwrap();
        let stem = format!("{}-{}", lease.instance(), lease.session());
        let path = dir.0.join(format!("{stem}.sock"));
        let held = lock(&dir.0, &stem);
        let socket = Socket::bind_session(&dir.0, &stem, &held.metadata().unwrap()).unwrap();
        let mut poll = Poll::new();
        let tools = Tools::watch(bound, socket, &mut poll);
        Self {
            tools,
            poll,
            events: Events::default(),
            observer,
            path,
            held,
            dir,
        }
    }

    fn tick(&mut self) {
        self.poll.turn(Mode::Peek, &mut self.events).unwrap();
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.advance(lease, &self.events).unwrap();
        self.tools.sync(&mut self.poll, &self.events).unwrap();
    }

    fn until(&mut self, condition: impl Fn(&Tools) -> bool) {
        let deadline = Instant::now().checked_add(Duration::from_secs(2)).unwrap();
        while !condition(&self.tools) {
            assert!(Instant::now() < deadline);
            self.tick();
        }
    }

    fn connect(&mut self) -> UnixStream {
        let peer = UnixStream::connect(&self.path).unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        peer.set_write_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        self.tick();
        peer
    }

    fn pane_hello(&self, pane: u64) -> ClientHello {
        ClientHello::Hello {
            version: Version,
            instance: self.tools.instance.clone(),
            session: self.tools.session,
            pane: PaneId::new(pane),
            token: HelloToken::try_from("0".repeat(32)).unwrap(),
            database: Some(self.tools.database.clone()),
        }
    }

    fn proof(&mut self) -> Option<Proof> {
        self.tick();
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.take_proof(lease)
    }

    fn complete_proof(&mut self, ticket: Ticket, instance: Option<Instance>) {
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.complete_proof(ticket, instance, lease).unwrap();
    }

    fn catalog(&mut self) -> Option<Call> {
        self.tick();
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.take_catalog(lease)
    }

    fn complete_catalog(&mut self, ticket: Ticket, result: Result<Metadata, Rejection>) {
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.complete_catalog(ticket, result, lease).unwrap();
    }

    fn rows(&mut self) -> Vec<ServiceRow> {
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.rows(lease)
    }

    fn line(&mut self, peer: &UnixStream) -> Vec<u8> {
        self.tick();
        self.tick();
        let mut frame = Vec::new();
        BufReader::new(peer).read_until(b'\n', &mut frame).unwrap();
        frame
    }

    fn welcome(&mut self, peer: &UnixStream) -> ConnectionId {
        match ServerHello::decode(&self.line(peer)).unwrap() {
            ServerHello::Welcome {
                connection,
                database,
                ..
            } => {
                assert_eq!(database, self.tools.database);
                connection
            }
            other => panic!("expected welcome: {other:?}"),
        }
    }

    fn reply(&mut self, peer: &UnixStream) -> Reply {
        Reply::decode(&self.line(peer), FrameLimit::Established).unwrap()
    }

    fn authenticate(&mut self, peer: &UnixStream, metadata: &Metadata) {
        auth(peer, 1, metadata);
        let call = self.catalog().unwrap();
        self.complete_catalog(call.ticket, Ok(metadata.clone()));
        assert_eq!(
            self.reply(peer),
            Reply::Authenticated {
                id: id(1),
                service: metadata.service.clone()
            }
        );
    }

    fn host(&mut self, grant: &HostGrant) -> UnixStream {
        let mut peer = self.connect();
        peer.write_all(
            &ClientHello::HostHello {
                version: Version,
                grant: grant.clone(),
            }
            .encode()
            .unwrap(),
        )
        .unwrap();
        peer
    }

    fn direct(&mut self) -> UnixStream {
        let mut peer = self.connect();
        let hello = self.pane_hello(2).encode().unwrap();
        let (first, rest) = hello.split_at(19);
        peer.write_all(first).unwrap();
        assert!(self.proof().is_none());
        peer.write_all(rest).unwrap();
        let proof = self.proof().unwrap();
        assert_eq!(proof.pane, PaneId::new(2));
        self.complete_proof(proof.ticket, Some(self.tools.instance.clone()));
        peer
    }

    fn move_peer(&mut self) {
        for runtime in [r#""box""#, "null"] {
            let event = format!(r#"{{"type":"pane_runtime","pane":"pane_2","runtime":{runtime}}}"#);
            self.observer
                .apply(protocol::decode(event.as_bytes()).unwrap(), true)
                .unwrap();
        }
    }
}

mod data;
mod invoke;
mod transaction;

/// Unlike a close, this ends the connection while the spawn of another test holds a copy of the
/// descriptor.
fn disconnect(peer: UnixStream) {
    peer.shutdown(Shutdown::Both).unwrap();
}

fn id(value: u32) -> RequestId {
    RequestId::try_from(value).unwrap()
}

fn mux_reply(reader: &mut BufReader<&UnixStream>) -> Reply {
    let mut line = Vec::new();
    reader.read_until(b'\n', &mut line).unwrap();
    Reply::decode(&line, FrameLimit::Established).unwrap()
}

fn mux_drained(peer: &Peer, last: u32) -> bool {
    peer.last == Some(id(last)) && peer.next_work().is_none() && !peer.interest().writes()
}

fn metadata(name: &str, number: u8, title: &str) -> Metadata {
    Metadata {
        service: Service {
            id: format!("00000000-0000-4000-8000-0000000000{number:02x}")
                .try_into()
                .unwrap(),
            name: name.to_owned().try_into().unwrap(),
        },
        title: title.to_owned().try_into().unwrap(),
        description: String::new().try_into().unwrap(),
    }
}

fn send(mut peer: &UnixStream, request: Request) {
    peer.write_all(&request.encode(FrameLimit::PreAuth).unwrap())
        .unwrap();
}

fn auth(peer: &UnixStream, request: u32, metadata: &Metadata) {
    send(
        peer,
        Request::Auth {
            id: id(request),
            credential: Credential {
                service: metadata.service.clone(),
                secret: "0".repeat(64).try_into().unwrap(),
            },
            title: Some(metadata.title.clone()),
            description: None,
        },
    );
}

#[test]
fn direct_and_hosted_connections_have_independent_rows_and_shared_metadata() {
    let mut h = Harness::new();
    let direct = h.direct();
    let direct_id = h.welcome(&direct);
    let a = metadata("z:dir.with.dot", 1, "Original");
    auth(&direct, 1, &a);
    let call = h.catalog().unwrap();
    assert!(
        matches!(call.op, Operation::Auth { credential, .. } if credential.service == a.service)
    );
    h.complete_catalog(call.ticket, Ok(a.clone()));
    assert_eq!(
        h.reply(&direct),
        Reply::Authenticated {
            id: id(1),
            service: a.service.clone()
        }
    );
    send(&direct, Request::ListServices { id: id(2) });
    let rows = h.rows();
    assert_eq!((rows.len(), rows[0].as_ref().ready), (1, false));
    assert_eq!(h.reply(&direct), Reply::Services { id: id(2), rows });

    let grant = HostGrant::try_from("1".repeat(64)).unwrap();
    h.tools.set_host(Some(grant.clone()));
    let hosted = h.host(&grant);
    let hosted_id = h.welcome(&hosted);
    assert_ne!(direct_id, hosted_id);
    let updated = metadata("z:dir.with.dot", 1, "Updated");
    auth(&hosted, 1, &updated);
    let call = h.catalog().unwrap();
    h.complete_catalog(call.ticket, Ok(updated.clone()));
    assert_eq!(
        h.reply(&hosted),
        Reply::Authenticated {
            id: id(1),
            service: a.service
        }
    );
    send(&hosted, Request::Ready { id: id(2) });
    assert_eq!(h.reply(&hosted), Reply::Ready { id: id(2) });

    let other = h.host(&grant);
    h.welcome(&other);
    let b = metadata("a", 2, "A");
    send(
        &other,
        Request::Enroll {
            id: id(1),
            name: b.service.name.clone(),
            secret: "2".repeat(64).try_into().unwrap(),
            title: None,
            description: None,
        },
    );
    let call = h.catalog().unwrap();
    assert!(matches!(call.op, Operation::Enroll { name, .. } if name == b.service.name));
    h.complete_catalog(call.ticket, Ok(b.clone()));
    assert_eq!(
        h.reply(&other),
        Reply::Enrolled {
            id: id(1),
            service: b.service.clone()
        }
    );
    assert_eq!(h.rows().len(), 2);
    auth(&other, 2, &b);
    let call = h.catalog().unwrap();
    h.complete_catalog(call.ticket, Ok(b.clone()));
    h.reply(&other);
    let rows = h.rows();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].as_ref().name, b.service.name);
    for row in &rows[1..] {
        let row = row.as_ref();
        assert_eq!(row.title, updated.title);
        assert_eq!(row.ready, row.connection == hosted_id);
        assert_eq!(row.tools.len(), 0);
    }
    disconnect(other);
    h.tick();
    assert_eq!(h.rows().len(), 2);
    h.tools.set_host(None);
    assert_eq!(h.line(&hosted), b"");
    assert_eq!(h.rows()[0].as_ref().connection, direct_id);
}

#[test]
fn refuses_wrong_hello_and_discards_proof_after_membership_changes() {
    let mut h = Harness::new();
    let grant = HostGrant::try_from("1".repeat(64)).unwrap();
    let wrong = HostGrant::try_from("2".repeat(64)).unwrap();
    for (active, presented) in [
        (None, &grant),
        (Some(grant.clone()), &wrong),
        (None, &grant),
    ] {
        h.tools.set_host(active);
        let peer = h.host(presented);
        assert!(matches!(
            ServerHello::decode(&h.line(&peer)),
            Ok(ServerHello::Refused {
                kind: ErrorKind::Credential,
                ..
            })
        ));
        assert_eq!(h.line(&peer), b"");
    }
    for hello in [
        h.pane_hello(99),
        ClientHello::Hello {
            version: Version,
            instance: Instance::try_from("f".repeat(32)).unwrap(),
            session: h.tools.session,
            pane: PaneId::new(2),
            token: "0".repeat(32).try_into().unwrap(),
            database: None,
        },
        ClientHello::Hello {
            version: Version,
            instance: h.tools.instance.clone(),
            session: SessionId::new(99),
            pane: PaneId::new(2),
            token: "0".repeat(32).try_into().unwrap(),
            database: None,
        },
        ClientHello::Hello {
            version: Version,
            instance: h.tools.instance.clone(),
            session: h.tools.session,
            pane: PaneId::new(2),
            token: "0".repeat(32).try_into().unwrap(),
            database: Some(
                "ffffffff-ffff-4fff-8fff-ffffffffffff"
                    .to_owned()
                    .try_into()
                    .unwrap(),
            ),
        },
    ] {
        let mut peer = h.connect();
        peer.write_all(&hello.encode().unwrap()).unwrap();
        assert!(matches!(
            ServerHello::decode(&h.line(&peer)),
            Ok(ServerHello::Refused {
                kind: ErrorKind::Refused,
                ..
            })
        ));
        assert!(h.proof().is_none());
    }
    let mut peer = h.connect();
    peer.write_all(&h.pane_hello(2).encode().unwrap()).unwrap();
    let proof = h.proof().unwrap();
    h.move_peer();
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    assert!(!h.tools.current(proof.ticket, lease));
    h.complete_proof(proof.ticket, Some(h.tools.instance.clone()));
    assert_eq!(h.line(&peer), b"");
}

#[test]
fn late_catalog_result_updates_metadata_without_resurrecting_peer() {
    let mut h = Harness::new();
    let grant = HostGrant::try_from("1".repeat(64)).unwrap();
    h.tools.set_host(Some(grant.clone()));
    let hosted = h.host(&grant);
    h.welcome(&hosted);
    let a = metadata("a", 1, "Old");
    auth(&hosted, 1, &a);
    let call = h.catalog().unwrap();
    h.complete_catalog(call.ticket, Ok(a));
    h.reply(&hosted);
    let mut peer = h.direct();
    h.welcome(&peer);
    let updated = metadata("a", 1, "New");
    auth(&peer, 1, &updated);
    let call = h.catalog().unwrap();
    peer.write_all(b"garbage").unwrap();
    disconnect(peer);
    h.complete_catalog(call.ticket, Ok(updated.clone()));
    let rows = h.rows();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].as_ref().title, updated.title);
}

#[test]
fn no_timer_ends_a_waiting_auth_and_a_disconnect_leaves_nothing() {
    let mut h = Harness::new();
    let a = metadata("a", 1, "Title");
    for taken in [false, true] {
        let peer = h.direct();
        h.welcome(&peer);
        auth(&peer, 1, &a);
        h.tick();
        h.tick();
        let call = taken.then(|| h.catalog().unwrap());
        assert!(
            h.tools
                .peers
                .iter()
                .all(|peer| peer.next_deadline().is_none())
        );
        disconnect(peer);
        h.tick();
        h.tick();
        assert!(h.tools.peers.is_empty());
        if let Some(call) = call {
            h.complete_catalog(call.ticket, Ok(a.clone()));
        }
        assert!(h.catalog().is_none());
        assert!(h.rows().is_empty());
    }
}

#[test]
fn closes_bad_frames_pipeline_and_expired_fragments() {
    let mut h = Harness::new();
    for input in [b"garbage\n".to_vec(), vec![b' '; 65_536]] {
        let mut peer = h.connect();
        for chunk in input.chunks(4096) {
            peer.write_all(chunk).unwrap();
            h.tick();
        }
        assert_eq!(h.line(&peer), b"");
    }
    let mut peer = h.connect();
    peer.write_all(b"{").unwrap();
    h.tick();
    h.tools.peers.first_mut().unwrap().deadline = Some(Instant::now());
    assert_eq!(h.line(&peer), b"");
    let mut peer = h.direct();
    h.welcome(&peer);
    peer.write_all(b"{\"type\":\"ready\",\"id\":1}\n{\"type\":\"ready\",\"id\":2}\n")
        .unwrap();
    assert_eq!(h.line(&peer), b"");
}

#[test]
fn bounds_proofs_and_keeps_fifo_with_a_rejected_proof() {
    let mut h = Harness::new();
    let mut peers = Vec::new();
    let mut active = Vec::new();
    for _ in 0..PROOFS.saturating_add(2) {
        let mut peer = h.connect();
        peer.write_all(&h.pane_hello(2).encode().unwrap()).unwrap();
        peers.push(peer);
        if let Some(proof) = h.proof() {
            active.push(proof.ticket);
        }
    }
    assert_eq!(active.len(), PROOFS);
    assert!(h.proof().is_none());
    h.complete_proof(active[0], None);
    assert!(matches!(
        ServerHello::decode(&h.line(&peers[0])),
        Ok(ServerHello::Refused {
            kind: ErrorKind::Credential,
            ..
        })
    ));
    let next = h.proof().unwrap();
    assert!(h.proof().is_none());
    h.tools.cancel(active[1]);
    assert_eq!(h.line(&peers[1]), b"");
    let last = h.proof().unwrap();
    h.complete_proof(next.ticket, Some(h.tools.instance.clone()));
    h.welcome(&peers[PROOFS]);
    h.complete_proof(last.ticket, Some(h.tools.instance.clone()));
    let peer = &peers[PROOFS + 1];
    h.welcome(peer);
    send(peer, Request::ListServices { id: id(1) });
    assert!(matches!(
        h.reply(peer),
        Reply::Error {
            kind: ErrorKind::Invalid,
            ..
        }
    ));
    assert_eq!(h.line(peer), b"");
}

#[test]
fn suspended_watches_do_not_wake_for_peers_and_stop_removes_socket() {
    let mut h = Harness::new();
    let mut peer = h.connect();
    peer.write_all(&h.pane_hello(2).encode().unwrap()).unwrap();
    h.tools.interests(&mut h.poll, false).unwrap();
    h.poll.turn(Mode::Peek, &mut h.events).unwrap();
    assert_eq!(h.events.ready(), &[]);
    h.tools.interests(&mut h.poll, true).unwrap();
    assert!(h.proof().is_some());
    let database = h.tools.database.clone();
    h.tools.unwatch(&mut h.poll).unwrap();
    assert!(!h.path.exists());
    assert_eq!(BufReader::new(peer).fill_buf().unwrap(), b"");
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    let bound = Tools::binding(database, lease).unwrap();
    let stem = format!("{}-{}", lease.instance(), lease.session());
    let socket = Socket::bind_session(&h.dir.0, &stem, &h.held.metadata().unwrap()).unwrap();
    h.tools = Tools::watch(bound, socket, &mut h.poll);
    let peer = h.direct();
    h.welcome(&peer);
}

#[test]
fn cancellation_releases_a_catalog_slot_and_buffered_input_revokes_taken_work() {
    let mut h = Harness::new();
    let a = metadata("a", 1, "A");
    let mut first = h.direct();
    h.welcome(&first);
    let second = h.direct();
    h.welcome(&second);
    auth(&first, 1, &a);
    let call = h.catalog().unwrap();
    first.write_all(b"xx").unwrap();
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    assert!(!h.tools.current(call.ticket, lease));
    assert!(!h.tools.current(call.ticket, lease));
    h.tools.cancel(call.ticket);
    auth(&second, 1, &a);
    let next = h.catalog().unwrap();
    assert_ne!(next.ticket, call.ticket);
    h.complete_catalog(next.ticket, Ok(a));
    assert!(matches!(h.reply(&second), Reply::Authenticated { .. }));
    assert_eq!(h.rows().len(), 1);
}

#[test]
fn a_small_request_and_busy_reply_survive_input_and_output_spill_pressure() {
    let mut h = Harness::new();
    let mut a = metadata("a", 1, "A");
    a.description = "\0".repeat(4096).try_into().unwrap();
    let mut clients = Vec::new();
    for _ in 0..2 {
        let peer = h.direct();
        h.welcome(&peer);
        auth(&peer, 1, &a);
        let call = h.catalog().unwrap();
        h.complete_catalog(call.ticket, Ok(a.clone()));
        h.reply(&peer);
        clients.push(peer);
    }
    let rest = SPILL_BYTES
        .saturating_sub(FRAME_BYTES.saturating_sub(PRE_AUTH_BYTES))
        .saturating_add(PRE_AUTH_BYTES);
    for (peer, bytes) in h.tools.peers.iter_mut().zip([FRAME_BYTES, rest]) {
        peer.fill_buffers(bytes);
    }
    let third = h.direct();
    h.welcome(&third);
    auth(&third, 1, &a);
    let call = h.catalog().unwrap();
    h.complete_catalog(call.ticket, Ok(a));
    h.reply(&third);
    send(&third, Request::ListServices { id: id(2) });
    assert!(matches!(
        h.reply(&third),
        Reply::Error {
            kind: ErrorKind::Busy,
            ..
        }
    ));
    send(&third, Request::Ready { id: id(3) });
    assert_eq!(h.reply(&third), Reply::Ready { id: id(3) });
    assert_eq!(h.rows().len(), 3);
}

#[test]
fn terminal_error_keeps_the_live_slot_until_its_reply_drains() {
    let mut h = Harness::new();
    let a = metadata("a", 1, "A");
    let peer = h.direct();
    h.welcome(&peer);
    auth(&peer, 1, &a);
    let call = h.catalog().unwrap();
    h.complete_catalog(call.ticket, Ok(a));
    h.reply(&peer);
    send(&peer, Request::Ready { id: id(1) });
    h.tick();
    assert!(matches!(
        h.tools.peers.first().unwrap().phase,
        Phase::ClosingLive
    ));
    assert!(h.tools.peers.first().unwrap().phase.established());
    assert!(h.rows().is_empty());
    assert!(matches!(
        h.reply(&peer),
        Reply::Error {
            kind: ErrorKind::Invalid,
            ..
        }
    ));
    assert_eq!(h.tools.peers.len(), 0);
}

#[test]
fn mux_cancels_only_own_queued_work_and_keeps_committed_readiness() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    let mut first = h.direct();
    let second = h.direct();
    for peer in [&first, &second] {
        h.welcome(peer);
        h.authenticate(peer, &meta);
    }
    let cancel = |id_value, target| Request::Cancel {
        id: id(id_value),
        target: id(target),
    };
    let mut frames = Request::Ready { id: id(2) }
        .encode(FrameLimit::Established)
        .unwrap();
    frames.extend(cancel(3, 2).encode(FrameLimit::Established).unwrap());
    let (start, tail) = frames.split_at(10);
    first.write_all(start).unwrap();
    h.tick();
    first.write_all(tail).unwrap();
    send(&second, Request::Ready { id: id(2) });
    h.tick();
    send(&second, cancel(3, 2));
    h.until(|tools| tools.peers.len() == 2 && tools.peers.iter().all(|peer| mux_drained(peer, 3)));
    let mut first_reader = BufReader::new(&first);
    let mut second_reader = BufReader::new(&second);
    assert_eq!(
        mux_reply(&mut first_reader),
        Reply::Error {
            id: id(2),
            kind: ErrorKind::Cancelled,
            message: message(ErrorKind::Cancelled).unwrap(),
        }
    );
    assert_eq!(mux_reply(&mut first_reader), Reply::CancelAck { id: id(3) });
    assert_eq!(mux_reply(&mut second_reader), Reply::Ready { id: id(2) });
    assert_eq!(
        mux_reply(&mut second_reader),
        Reply::CancelAck { id: id(3) }
    );
    send(&first, Request::ListServices { id: id(4) });
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 4)));
    let Reply::Services { rows, .. } = mux_reply(&mut first_reader) else {
        panic!("expected rows")
    };
    assert_eq!(rows.iter().filter(|row| row.as_ref().ready).count(), 1);
    send(&second, Request::ListServices { id: id(4) });
    send(&second, Request::ListServices { id: id(5) });
    h.until(|tools| {
        tools
            .peers
            .iter()
            .any(|peer| peer.next_work() == Some(&id(5)))
    });
    send(&first, cancel(6, 5));
    h.until(|tools| {
        tools.peers.iter().any(|peer| mux_drained(peer, 6))
            && tools.peers.iter().any(|peer| mux_drained(peer, 5))
    });
    assert_eq!(mux_reply(&mut first_reader), Reply::CancelAck { id: id(6) });
    for value in [4, 5] {
        let Reply::Services { id: reply_id, .. } = mux_reply(&mut second_reader) else {
            panic!("expected rows")
        };
        assert_eq!(reply_id, id(value));
    }
}

#[test]
fn buffered_control_frames_resume_without_socket_readiness() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    let mut peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &meta);
    let frames: Vec<_> = std::iter::once(Request::Ready { id: id(2) })
        .chain((3..=10).map(|value| Request::Cancel {
            id: id(value),
            target: id(if value == 10 { 2 } else { 1 }),
        }))
        .flat_map(|request| request.encode(FrameLimit::Established).unwrap())
        .collect();
    peer.write_all(&frames).unwrap();
    h.tick();
    let server = h.tools.peers.first().unwrap();
    assert_eq!(server.controls(), TURN_FRAMES - 1);
    assert_eq!(server.next_work(), Some(&id(2)));
    assert!(server.buffered());
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    h.tools.advance(lease, &Events::default()).unwrap();
    let server = h.tools.peers.first().unwrap();
    assert_eq!(server.controls(), TURN_FRAMES);
    assert_eq!(server.next_work(), None);
    assert!(!server.buffered());
    assert!(!h.rows().first().unwrap().as_ref().ready);
    h.until(|tools| {
        tools
            .peers
            .first()
            .is_some_and(|peer| mux_drained(peer, 10))
    });
    let mut reader = BufReader::new(&peer);
    for value in 3..10 {
        assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(value) });
    }
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Error {
            id: id(2),
            kind: ErrorKind::Cancelled,
            message: message(ErrorKind::Cancelled).unwrap(),
        }
    );
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(10) });
}

#[test]
fn a_saturated_shared_pool_preserves_the_first_request_and_control_per_peer() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    let mut clients = Vec::new();
    for _ in 0..6 {
        let peer = h.direct();
        h.welcome(&peer);
        h.authenticate(&peer, &meta);
        clients.push(peer);
    }
    let client = clients.last().unwrap();
    let mut shared = SHARED_ACTIVE;
    for server in h.tools.peers.iter_mut().take(5) {
        let count = shared.min(ACTIVE - 1);
        shared -= count;
        for value in 2..=(count as u32 + 2) {
            server.admit(id(value), LiveOp::List).unwrap();
        }
    }
    assert_eq!(shared, 0);
    send(client, Request::Ready { id: id(2) });
    send(
        client,
        Request::Cancel {
            id: id(3),
            target: id(1),
        },
    );
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 3)));
    let mut reader = BufReader::new(client);
    for expected in [Reply::CancelAck { id: id(3) }, Reply::Ready { id: id(2) }] {
        assert_eq!(mux_reply(&mut reader), expected);
    }
}

#[test]
fn repeated_ready_fails_only_that_operation() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    let peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &meta);
    send(&peer, Request::Ready { id: id(2) });
    send(&peer, Request::ListServices { id: id(3) });
    send(&peer, Request::Ready { id: id(4) });
    send(&peer, Request::ListServices { id: id(5) });
    h.until(|tools| tools.peers.first().is_some_and(|peer| mux_drained(peer, 5)));
    let mut reader = BufReader::new(&peer);
    assert_eq!(mux_reply(&mut reader), Reply::Ready { id: id(2) });
    for expected_id in [3, 5] {
        if expected_id == 5 {
            assert_eq!(
                mux_reply(&mut reader),
                Reply::Error {
                    id: id(4),
                    kind: ErrorKind::Invalid,
                    message: message(ErrorKind::Invalid).unwrap(),
                }
            );
        }
        let Reply::Services { id: reply_id, rows } = mux_reply(&mut reader) else {
            panic!("expected rows")
        };
        assert_eq!(reply_id, id(expected_id));
        assert!(rows.first().unwrap().as_ref().ready);
    }
}

#[test]
fn mux_rejects_self_and_future_cancel_targets() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    for target in [2, 3] {
        let peer = h.direct();
        h.welcome(&peer);
        h.authenticate(&peer, &meta);
        send(
            &peer,
            Request::Cancel {
                id: id(2),
                target: id(target),
            },
        );
        assert_eq!(
            h.reply(&peer),
            Reply::Error {
                id: id(2),
                kind: ErrorKind::Invalid,
                message: message(ErrorKind::Invalid).unwrap(),
            }
        );
        assert_eq!(h.line(&peer), Vec::<u8>::new());
    }
}

#[test]
fn mux_count_overflow_drops_only_the_offender() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    let survivor = h.direct();
    h.welcome(&survivor);
    h.authenticate(&survivor, &meta);
    for controls in [false, true] {
        let mut peer = h.direct();
        h.welcome(&peer);
        h.authenticate(&peer, &meta);
        let request = |value| {
            if controls {
                Request::Cancel {
                    id: id(value),
                    target: id(1),
                }
            } else {
                Request::ListServices { id: id(value) }
            }
        };
        let frames: Vec<_> = (2..=ACTIVE as u32 + 1)
            .flat_map(|value| request(value).encode(FrameLimit::Established).unwrap())
            .collect();
        peer.write_all(&frames).unwrap();
        h.tick();
        let Stream::Live(lease) = &h.observer else {
            panic!("expected lease")
        };
        for _ in 1..ACTIVE.div_ceil(TURN_FRAMES) {
            h.tools.advance(lease, &Events::default()).unwrap();
        }
        assert_eq!(
            h.tools
                .peers
                .iter()
                .map(|peer| if controls {
                    peer.controls()
                } else {
                    peer.ordinary()
                })
                .max(),
            Some(ACTIVE)
        );
        send(&peer, request(ACTIVE as u32 + 2));
        h.until(|tools| tools.peers.len() == 1);
        assert_eq!(h.line(&peer), Vec::<u8>::new());
    }
    send(&survivor, Request::Ready { id: id(2) });
    assert_eq!(h.reply(&survivor), Reply::Ready { id: id(2) });
}

#[test]
fn host_revocation_discards_queued_effects_before_reauthentication() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    let grant = HostGrant::try_from("a".repeat(64)).unwrap();
    h.tools.set_host(Some(grant.clone()));
    let first = h.host(&grant);
    let old = h.welcome(&first);
    h.authenticate(&first, &meta);
    send(&first, Request::ListServices { id: id(2) });
    send(&first, Request::Ready { id: id(3) });
    h.tick();
    assert_eq!(h.tools.peers.first().unwrap().next_work(), Some(&id(3)));
    h.tools.set_host(None);
    assert!(h.tools.peers.is_empty());
    assert_eq!(h.line(&first), Vec::<u8>::new());

    let grant = HostGrant::try_from("b".repeat(64)).unwrap();
    h.tools.set_host(Some(grant.clone()));
    let second = h.host(&grant);
    let new = h.welcome(&second);
    assert_ne!(old, new);
    h.authenticate(&second, &meta);
    let rows = h.rows();
    assert_eq!(rows.len(), 1);
    let row = rows.first().unwrap().as_ref();
    assert_eq!(row.connection, new);
    assert!(!row.ready);
}

#[test]
fn authenticated_frames_sent_before_the_auth_reply_are_rejected() {
    let mut h = Harness::new();
    let meta = metadata("a", 1, "A");
    let peer = h.direct();
    h.welcome(&peer);
    auth(&peer, 1, &meta);
    let call = h.catalog().unwrap();
    h.complete_catalog(call.ticket, Ok(meta));
    assert!(matches!(
        h.tools.peers.first().unwrap().phase,
        Phase::Authenticating(_)
    ));
    assert!(!h.rows().first().unwrap().as_ref().ready);
    send(&peer, Request::Ready { id: id(2) });
    assert_eq!(h.line(&peer), Vec::<u8>::new());
    assert!(h.rows().is_empty());
}

#[test]
fn refuses_a_replaced_or_linked_session_lock_without_touching_socket() {
    let dir = Scratch::new();
    let held = lock(&dir.0, "node");
    let path = dir.0.join("node.lock");
    let old = dir.0.join("old.lock");
    let socket = dir.0.join("node.sock");
    drop(UnixListener::bind(&socket).unwrap());
    fs::rename(&path, &old).unwrap();
    symlink(&old, &path).unwrap();
    let bind = || Socket::bind_session(&dir.0, "node", &held.metadata().unwrap());
    assert_eq!(bind().unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    fs::remove_file(&path).unwrap();
    let _replacement = lock(&dir.0, "node");
    assert_eq!(bind().unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    assert!(socket.exists());
}

#[test]
fn cleanup_does_not_remove_other_files_or_replacements() {
    let dir = Scratch::new();
    let node = dir.0.join("node.sock");
    let lock_path = dir.0.join("node.lock");
    let mut held = lock(&dir.0, "node");
    held.write_all(b"lock").unwrap();
    let bind = || Socket::bind_session(&dir.0, "node", &held.metadata().unwrap());
    symlink(&lock_path, &node).unwrap();
    assert_eq!(bind().unwrap_err().kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(node.read_link().unwrap(), lock_path);
    fs::remove_file(&node).unwrap();
    drop(UnixListener::bind(&node).unwrap());
    let mut socket = bind().unwrap();
    assert_eq!(bind().unwrap_err().kind(), io::ErrorKind::AddrInUse);
    let old = dir.0.join("old.sock");
    fs::rename(&node, &old).unwrap();
    let _replacement = UnixListener::bind(&node).unwrap();
    assert_eq!(
        socket.unlink().unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    drop(socket);
    assert!(node.exists());
    assert!(old.exists());
    assert_eq!(fs::read_to_string(&lock_path).unwrap(), "lock");
    let other = lock(&dir.0, "other");
    let socket = Socket::bind_session(&dir.0, "other", &other.metadata().unwrap()).unwrap();
    drop(socket);
    assert!(!dir.0.join("other.sock").exists());
    fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(bind().unwrap_err().kind(), io::ErrorKind::PermissionDenied);
}

#[test]
fn only_a_socket_without_a_listener_is_abandoned() {
    let dir = Scratch::new();
    let path = dir.0.join("node.sock");
    let held = lock(&dir.0, "node");
    let remove = |limit| remove_abandoned(&path, &held.metadata().unwrap(), limit);
    let short = Duration::from_millis(50);
    remove(short).unwrap();

    let live = Socket::bind_session(&dir.0, "node", &held.metadata().unwrap()).unwrap();
    assert_eq!(remove(short).unwrap_err().kind(), io::ErrorKind::AddrInUse);
    assert!(path.exists());
    drop(live);

    // The broker's listener can close after its link to the storage process.
    let dying = UnixListener::bind(&path).unwrap();
    std::thread::scope(|scope| {
        let removal = scope.spawn(|| remove(Duration::from_secs(5)));
        drop(dying.accept().unwrap());
        drop(dying);
        removal.join().unwrap().unwrap();
    });
    assert!(!path.exists());

    drop(UnixListener::bind(&path).unwrap());
    let other = lock(&dir.0, "other");
    let refused = remove_abandoned(&path, &other.metadata().unwrap(), short);
    assert_eq!(refused.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    assert!(path.exists());
    remove(short).unwrap();
    assert!(!path.exists());
}

/// `expiredMessage` of the SDK has the same text.
#[test]
fn an_expired_transaction_has_the_text_of_the_sdk() {
    assert_eq!(
        message(ErrorKind::Expired).unwrap().as_ref(),
        "The transaction ended because it was idle. Nothing was saved. \
         Do slow work before transact(), and use tx.execute inside it."
    );
}
