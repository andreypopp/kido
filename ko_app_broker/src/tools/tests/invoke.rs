use ko_wire::protocol::tools::{
    ToolName,
    invoke::{Completion, Event, FailureKind, FailureText, InvocationId, Operation, Outcome},
};

use super::*;

fn invoke(peer: &UnixStream, n: u32, op: Operation) {
    send(
        peer,
        Request::Invoke {
            id: id(n),
            op,
            tx: None,
        },
    );
}

fn call(peer: &UnixStream, n: u32, target: &str) {
    invoke(
        peer,
        n,
        Operation::Call {
            name: target.to_owned().try_into().unwrap(),
            args: "{}".to_owned().try_into().unwrap(),
        },
    );
}

fn finish(peer: &UnixStream, n: u32, invocation: InvocationId) {
    invoke(
        peer,
        n,
        Operation::Return {
            invocation,
            outcome: Completion::Success {
                result: "42".to_owned().try_into().unwrap(),
            },
        },
    );
}

fn response(n: u32, outcome: Outcome) -> Reply {
    Reply::Invoke { id: id(n), outcome }
}

fn error(n: u32, kind: ErrorKind) -> Reply {
    Reply::Error {
        id: id(n),
        kind,
        message: message(kind).unwrap(),
    }
}

fn connected(h: &mut Harness, name: &str, number: u8) -> (UnixStream, Metadata) {
    let peer = h.direct();
    h.welcome(&peer);
    let meta = metadata(name, number, name);
    h.authenticate(&peer, &meta);
    (peer, meta)
}

fn stage_registration(h: &mut Harness, peer: &UnixStream, n: u32) -> Ticket {
    stage_tool(h, peer, n, "run", "true").0
}

/// Also gives the names which the connection held before the batch.
fn stage_tool(
    h: &mut Harness,
    peer: &UnixStream,
    n: u32,
    name: &str,
    input: &str,
) -> (Ticket, Vec<ToolName>) {
    use crate::storage::data::ToolOp;
    use ko_wire::protocol::tools::invoke::Definition;

    let tools = vec![Definition {
        name: name.to_owned().try_into().unwrap(),
        description: "Run a tool".to_owned().try_into().unwrap(),
        input: input.to_owned().try_into().unwrap(),
        output: "true".to_owned().try_into().unwrap(),
    }];
    let tools = tools.try_into().unwrap();
    invoke(peer, n, Operation::Register { tools });
    h.until(|tools| tools.peers.iter().any(Peer::data_ready));
    while h.tools.take_retired().is_some() {}
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    let call = h.tools.take_data(lease).unwrap();
    let DataOp::Tool(ToolOp::Register { tools, .. }) = call.op else {
        panic!("expected registration")
    };
    let held = h
        .tools
        .reserve_tool(call.peer, call.ticket, &tools)
        .unwrap()
        .unwrap();
    (call.ticket, held)
}

fn confirm_registration(h: &mut Harness, ticket: Ticket) {
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    h.tools
        .complete_tool(
            ticket,
            Ok(crate::storage::data::ToolResult::Registered {}),
            lease,
        )
        .unwrap();
}

fn register(h: &mut Harness, peer: &UnixStream) {
    let ticket = stage_registration(h, peer, 2);
    confirm_registration(h, ticket);
    assert_eq!(h.reply(peer), response(2, Outcome::Registered {}));
}

fn ready(h: &mut Harness, peer: &UnixStream, n: u32) {
    send(peer, Request::Ready { id: id(n) });
    assert_eq!(h.reply(peer), Reply::Ready { id: id(n) });
}

fn invocation(frame: Reply, actor: &Service) -> InvocationId {
    let Reply::Event {
        tx: None,
        event:
            Event::Invoke {
                invocation,
                caller,
                name,
                args,
                ..
            },
    } = frame
    else {
        panic!("expected invocation: {frame:?}");
    };
    assert_eq!(&caller, actor);
    assert_eq!(name.as_ref(), "run");
    assert_eq!(args.as_ref(), "{}");
    invocation
}

#[test]
fn registration_lists_before_ready_and_routes_only_to_ready_replicas() {
    let mut h = Harness::new();
    let (a, meta) = connected(&mut h, "a:one.test", 1);
    let (b, _) = connected(&mut h, "a:one.test", 1);
    register(&mut h, &a);
    register(&mut h, &b);
    let rows = h.rows();
    assert_eq!(rows.len(), 2);
    for row in &rows {
        assert!(!row.as_ref().ready);
        assert_eq!(
            row.as_ref().tools.first().unwrap().as_ref(),
            "a:one.test.run"
        );
    }
    call(&a, 3, "a:one.test.run");
    assert_eq!(h.reply(&a), error(3, ErrorKind::Unavailable));
    ready(&mut h, &b, 3);
    call(&a, 5, "a:one.test.run");
    let job = invocation(h.reply(&b), &meta.service);
    finish(&a, 6, job.clone());
    assert_eq!(h.reply(&a), error(6, ErrorKind::Refused));
    finish(&b, 4, job.clone());
    assert_eq!(h.reply(&b), response(4, Outcome::Returned {}));
    assert_eq!(
        h.reply(&a),
        response(
            5,
            Outcome::Called {
                result: "42".to_owned().try_into().unwrap()
            }
        )
    );
    finish(&b, 5, job);
    assert_eq!(h.reply(&b), error(5, ErrorKind::Refused));
}

#[test]
fn ready_waits_for_durable_registration_and_cancellation_discards_live_names() {
    let mut h = Harness::new();
    let (a, _) = connected(&mut h, "a", 1);
    let (b, _) = connected(&mut h, "b", 2);
    let ticket = stage_registration(&mut h, &b, 2);
    send(&b, Request::Ready { id: id(3) });
    call(&a, 2, "b.run");
    assert_eq!(h.reply(&a), error(2, ErrorKind::Unavailable));
    assert!(
        h.rows()
            .iter()
            .all(|row| !row.as_ref().ready && row.as_ref().tools.is_empty())
    );
    send(
        &b,
        Request::Cancel {
            id: id(4),
            target: id(2),
        },
    );
    assert_eq!(h.reply(&b), Reply::CancelAck { id: id(4) });
    confirm_registration(&mut h, ticket);
    assert_eq!(h.reply(&b), error(2, ErrorKind::Cancelled));
    assert_eq!(h.reply(&b), Reply::Ready { id: id(3) });
    call(&a, 3, "b.run");
    assert_eq!(h.reply(&a), error(3, ErrorKind::Unavailable));
}

#[test]
fn eight_reciprocal_calls_and_returns_preserve_both_directions() {
    let mut h = Harness::new();
    let (a, am) = connected(&mut h, "a", 1);
    let (b, bm) = connected(&mut h, "b", 2);
    for peer in [&a, &b] {
        register(&mut h, peer);
        ready(&mut h, peer, 3);
    }
    for n in 4..12 {
        call(&a, n, "b.run");
        call(&b, n, "a.run");
    }
    h.until(|tools| {
        tools
            .peers
            .iter()
            .filter(|peer| mux_drained(peer, 11))
            .count()
            == 2
    });
    let mut ar = BufReader::new(&a);
    let mut br = BufReader::new(&b);
    for n in 12..20 {
        finish(&a, n, invocation(mux_reply(&mut ar), &bm.service));
        finish(&b, n, invocation(mux_reply(&mut br), &am.service));
    }
    h.until(|tools| {
        tools
            .peers
            .iter()
            .filter(|peer| mux_drained(peer, 19))
            .count()
            == 2
    });
    for reader in [&mut ar, &mut br] {
        let mut called = Vec::new();
        let mut returned = Vec::new();
        for _ in 0..16 {
            match mux_reply(reader) {
                Reply::Invoke {
                    id,
                    outcome: Outcome::Called { result },
                } => {
                    assert_eq!(result.as_ref(), "42");
                    called.push(id);
                }
                Reply::Invoke {
                    id,
                    outcome: Outcome::Returned {},
                } => returned.push(id),
                frame => panic!("unexpected reply: {frame:?}"),
            }
        }
        assert_eq!(called, (4..12).map(id).collect::<Vec<_>>());
        assert_eq!(returned, (12..20).map(id).collect::<Vec<_>>());
    }
}

#[test]
fn self_cancel_interrupts_once_and_refuses_late_returns() {
    let mut h = Harness::new();
    let (a, am) = connected(&mut h, "a", 1);
    register(&mut h, &a);
    ready(&mut h, &a, 3);
    call(&a, 4, "a.run");
    let job = invocation(h.reply(&a), &am.service);
    send(
        &a,
        Request::Cancel {
            id: id(5),
            target: id(4),
        },
    );
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 5)));
    let mut reader = BufReader::new(&a);
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(5) });
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Event {
            tx: None,
            event: Event::Interrupt {
                invocation: job.clone()
            }
        }
    );
    assert_eq!(mux_reply(&mut reader), error(4, ErrorKind::UnknownOutcome));
    finish(&a, 6, job);
    assert_eq!(h.reply(&a), error(6, ErrorKind::Refused));
}

#[test]
fn transaction_invocation_checks_provider_and_restores_parent_after_child_return() {
    use ko_wire::protocol::tools::transaction::{Operation as TxOp, Outcome as TxOutcome};

    let mut h = Harness::new();
    let (a, am) = connected(&mut h, "a", 1);
    let (b, bm) = connected(&mut h, "b", 2);
    register(&mut h, &a);
    ready(&mut h, &a, 3);
    register(&mut h, &b);
    ready(&mut h, &b, 3);
    call(&a, 4, "b.run");
    let outer = invocation(h.reply(&b), &am.service);
    let begin = |n, invocation| Request::Transaction {
        id: id(n),
        op: TxOp::Begin {
            invocation: Some(invocation),
            read_only: false,
        },
    };
    fn refuse_begin(h: &mut Harness, peer: &UnixStream, n: u32, request: Request) {
        send(peer, request);
        h.until(|tools| {
            tools
                .peers
                .iter()
                .any(|peer| peer.last == Some(id(n)) && peer.transaction_ready())
        });
        let Stream::Live(lease) = &h.observer else {
            panic!("expected lease")
        };
        assert!(h.tools.take_transaction(lease).is_none());
        assert_eq!(h.reply(peer), error(n, ErrorKind::Refused));
    }
    refuse_begin(&mut h, &a, 5, begin(5, outer.clone()));
    send(&b, begin(4, outer.clone()));
    let job = h.transaction(4).job;
    h.tools.transaction_dispatched(job).unwrap();
    h.tools
        .complete_transaction(job, TransactionResult::Begun)
        .unwrap();
    let Reply::Transaction {
        id: begun,
        outcome: TxOutcome::Begun { tx },
    } = h.reply(&b)
    else {
        panic!("expected begun")
    };
    assert_eq!(begun, id(4));
    refuse_begin(&mut h, &b, 5, begin(5, outer.clone()));
    send(
        &b,
        Request::Invoke {
            id: id(6),
            op: Operation::Call {
                name: "a.run".to_owned().try_into().unwrap(),
                args: "{}".to_owned().try_into().unwrap(),
            },
            tx: Some(tx.clone()),
        },
    );
    let Reply::Event {
        event:
            Event::Invoke {
                invocation: inner,
                caller,
                ..
            },
        tx: Some(child),
    } = h.reply(&a)
    else {
        panic!("expected child")
    };
    assert_eq!(caller, bm.service);
    assert_ne!(child, tx);
    refuse_begin(&mut h, &a, 6, begin(6, inner.clone()));
    for (peer, n) in [(&a, 7), (&b, 7)] {
        send(
            peer,
            Request::Invoke {
                id: id(n),
                op: Operation::Call {
                    name: "missing.run".to_owned().try_into().unwrap(),
                    args: "{}".to_owned().try_into().unwrap(),
                },
                tx: Some(tx.clone()),
            },
        );
        assert_eq!(h.reply(peer), error(n, ErrorKind::Refused));
    }
    finish(&a, 8, inner);
    assert_eq!(h.reply(&a), response(8, Outcome::Returned {}));
    assert_eq!(
        h.reply(&b),
        response(
            6,
            Outcome::Called {
                result: "42".to_owned().try_into().unwrap()
            }
        )
    );
    send(
        &b,
        Request::Transaction {
            id: id(8),
            op: TxOp::Commit { tx },
        },
    );
    let commit = h.transaction(8).job;
    h.tools.transaction_dispatched(commit).unwrap();
    finish(&b, 9, outer);
    assert_eq!(h.reply(&b), response(9, Outcome::Returned {}));
    assert_eq!(
        h.reply(&a),
        response(
            4,
            Outcome::Called {
                result: "42".to_owned().try_into().unwrap()
            }
        )
    );
    h.tools
        .complete_transaction(commit, TransactionResult::Committed)
        .unwrap();
    assert_eq!(
        h.reply(&b),
        Reply::Transaction {
            id: id(8),
            outcome: TxOutcome::Committed {}
        }
    );
}

fn fail(peer: &UnixStream, n: u32, invocation: InvocationId, message: &FailureText) {
    invoke(
        peer,
        n,
        Operation::Return {
            invocation,
            outcome: Completion::Failure {
                kind: FailureKind::Failed,
                message: message.clone(),
            },
        },
    );
}

#[test]
fn the_text_of_a_failed_tool_reaches_its_caller() {
    let mut h = Harness::new();
    let (a, am) = connected(&mut h, "a", 1);
    let (b, _) = connected(&mut h, "b", 2);
    register(&mut h, &b);
    ready(&mut h, &b, 3);
    // JSON writes each of these bytes as six.
    let message = FailureText::try_from("\u{1}".repeat(8192)).unwrap();
    call(&a, 4, "b.run");
    let job = invocation(h.reply(&b), &am.service);
    b.set_nonblocking(true).unwrap();
    let request = Request::Invoke {
        tx: None,
        id: id(4),
        op: Operation::Return {
            invocation: job,
            outcome: Completion::Failure {
                kind: FailureKind::Failed,
                message: message.clone(),
            },
        },
    };
    a.set_nonblocking(true).unwrap();
    assert_eq!(
        exchange(&mut h, &b, request, 1),
        [response(4, Outcome::Returned {})]
    );
    let kind = FailureKind::Failed;
    let failed = response(4, Outcome::Failed { kind, message });
    let none = Request::Invoke {
        tx: None,
        id: id(5),
        op: Operation::Call {
            name: "missing.run".to_owned().try_into().unwrap(),
            args: "{}".to_owned().try_into().unwrap(),
        },
    };
    assert_eq!(
        exchange(&mut h, &a, none, 2),
        [failed, error(5, ErrorKind::Unavailable)]
    );
}

#[test]
fn a_statement_which_closes_the_transaction_fails_the_call_which_ran_it() {
    use ko_wire::protocol::tools::{Message, data};

    for kind in [ErrorKind::Invalid, ErrorKind::Conflict] {
        let mut h = Harness::new();
        let (a, _) = connected(&mut h, "a", 1);
        let (b, _) = connected(&mut h, "b", 2);
        register(&mut h, &a);
        ready(&mut h, &a, 3);
        register(&mut h, &b);
        ready(&mut h, &b, 3);
        let tx = h.root(&b, 4);
        send(
            &b,
            Request::Invoke {
                id: id(5),
                op: Operation::Call {
                    name: "a.run".to_owned().try_into().unwrap(),
                    args: "{}".to_owned().try_into().unwrap(),
                },
                tx: Some(tx),
            },
        );
        let Reply::Event { tx: child, .. } = h.reply(&a) else {
            panic!("expected child")
        };
        send(
            &a,
            Request::Data {
                id: id(4),
                op: data::Operation::Execute {
                    statement: data::Statement {
                        sql: "select nope".to_owned(),
                        params: vec![],
                    },
                },
                tx: child,
            },
        );
        let execute = h.transaction(4).job;
        h.tools.transaction_dispatched(execute).unwrap();
        // The text of a statement of the called tool is not for its caller.
        let text = Message::try_from("no such column: nope".to_owned()).unwrap();
        h.tools
            .complete_transaction(execute, TransactionResult::Rejected(kind, Some(text)))
            .unwrap();
        assert_eq!(
            h.reply(&b),
            response(
                5,
                Outcome::Failed {
                    kind: FailureKind::Failed,
                    message: "A statement in the transaction failed."
                        .to_owned()
                        .try_into()
                        .unwrap(),
                }
            )
        );
    }
}

#[test]
fn a_failed_call_rolls_back_the_transaction_which_it_inherited() {
    use ko_wire::protocol::tools::transaction::Operation as TxOp;

    let mut h = Harness::new();
    let (a, _) = connected(&mut h, "a", 1);
    let (b, bm) = connected(&mut h, "b", 2);
    register(&mut h, &a);
    ready(&mut h, &a, 3);
    register(&mut h, &b);
    ready(&mut h, &b, 3);
    let tx = h.root(&b, 4);
    send(
        &b,
        Request::Invoke {
            id: id(5),
            op: Operation::Call {
                name: "a.run".to_owned().try_into().unwrap(),
                args: "{}".to_owned().try_into().unwrap(),
            },
            tx: Some(tx.clone()),
        },
    );
    let Reply::Event {
        event: Event::Invoke {
            invocation, caller, ..
        },
        ..
    } = h.reply(&a)
    else {
        panic!("expected child")
    };
    assert_eq!(caller, bm.service);
    let message = FailureText::try_from("no".to_owned()).unwrap();
    fail(&a, 6, invocation, &message);
    assert_eq!(h.reply(&a), response(6, Outcome::Returned {}));
    assert_eq!(
        h.reply(&b),
        response(
            5,
            Outcome::Failed {
                kind: FailureKind::Failed,
                message
            }
        )
    );
    // The failure marks the transaction, so its commit only rolls back.
    send(
        &b,
        Request::Transaction {
            id: id(7),
            op: TxOp::Commit { tx },
        },
    );
    h.tick();
    let rollback = h.tools.take_rollback().unwrap();
    h.tools.transaction_dispatched(rollback).unwrap();
    h.tools
        .complete_transaction(rollback, TransactionResult::RolledBack)
        .unwrap();
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    assert!(h.tools.take_transaction(lease).is_none());
    assert_eq!(h.reply(&b), error(7, ErrorKind::Cancelled));
}

/// Sends a request which can be larger than the socket takes at once, and reads its replies.
#[expect(clippy::arithmetic_side_effects, reason = "test counters")]
fn exchange(
    h: &mut Harness,
    mut peer: &UnixStream,
    request: Request,
    replies: usize,
) -> Vec<Reply> {
    use std::io::Read;
    let bytes = request.encode(FrameLimit::Established).unwrap();
    let deadline = Instant::now() + GUARD;
    let mut written = 0;
    let mut output = Vec::new();
    let mut lines = 0;
    while written < bytes.len() || lines < replies {
        assert!(Instant::now() < deadline);
        if written < bytes.len() {
            match peer.write(&bytes[written..]) {
                Ok(n) => written += n,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                Err(error) => panic!("{error}"),
            }
        }
        h.tick();
        let mut chunk = [0; 65536];
        match peer.read(&mut chunk) {
            Ok(0) => panic!("unexpected disconnect"),
            Ok(n) => {
                lines += chunk[..n].iter().filter(|&&byte| byte == b'\n').count();
                output.extend_from_slice(&chunk[..n]);
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
            Err(error) => panic!("{error}"),
        }
    }
    output
        .split_inclusive(|&byte| byte == b'\n')
        .map(|line| Reply::decode(line, FrameLimit::Established).unwrap())
        .collect::<Vec<_>>()
}

#[test]
fn escaped_maximum_call_and_return_fit_the_established_credits() {
    let mut h = Harness::new();
    let (a, am) = connected(&mut h, "a", 1);
    register(&mut h, &a);
    ready(&mut h, &a, 3);
    let text = format!("{{{}}}", "\t".repeat(1024 * 1024 - 2));
    a.set_nonblocking(true).unwrap();
    let mut frames = exchange(
        &mut h,
        &a,
        Request::Invoke {
            tx: None,
            id: id(4),
            op: Operation::Call {
                name: "a.run".to_owned().try_into().unwrap(),
                args: text.clone().try_into().unwrap(),
            },
        },
        1,
    );
    let Reply::Event {
        tx: None,
        event:
            Event::Invoke {
                invocation,
                caller,
                args,
                ..
            },
    } = frames.pop().unwrap()
    else {
        panic!("expected invocation");
    };
    assert_eq!(caller, am.service);
    assert_eq!(args.as_ref(), &text);
    let result: ko_wire::protocol::tools::invoke::ResultText = text.try_into().unwrap();
    let frames = exchange(
        &mut h,
        &a,
        Request::Invoke {
            tx: None,
            id: id(5),
            op: Operation::Return {
                invocation,
                outcome: Completion::Success {
                    result: result.clone(),
                },
            },
        },
        2,
    );
    assert_eq!(
        frames,
        [
            response(4, Outcome::Called { result }),
            response(5, Outcome::Returned {})
        ]
    );
}

#[test]
fn terminal_reservations_fail_before_dispatch_and_recover_after_return() {
    let mut h = Harness::new();
    let peers: Vec<_> = (1..=4)
        .map(|n| connected(&mut h, &format!("p{n}"), n))
        .collect();
    for (index, (peer, meta)) in peers.iter().enumerate() {
        register(&mut h, peer);
        ready(&mut h, peer, 3);
        for n in 4..12 {
            call(peer, n, &format!("{}.run", meta.service.name.as_ref()));
        }
        h.until(|tools| {
            tools
                .peers
                .iter()
                .filter(|peer| mux_drained(peer, 11))
                .count()
                == index + 1
        });
    }
    let (a, am) = &peers[0];
    let (d, dm) = &peers[3];
    let mut ar = BufReader::new(a);
    let mut dr = BufReader::new(d);
    let first = invocation(mux_reply(&mut ar), &am.service);
    for _ in 4..11 {
        invocation(mux_reply(&mut dr), &dm.service);
    }
    assert_eq!(mux_reply(&mut dr), error(11, ErrorKind::Busy));
    finish(a, 12, first);
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 12)));
    for _ in 5..12 {
        invocation(mux_reply(&mut ar), &am.service);
    }
    assert_eq!(
        mux_reply(&mut ar),
        response(
            4,
            Outcome::Called {
                result: "42".to_owned().try_into().unwrap()
            }
        )
    );
    assert_eq!(mux_reply(&mut ar), response(12, Outcome::Returned {}));
    call(d, 12, "p4.run");
    invocation(h.reply(d), &dm.service);
}

#[test]
fn return_bypasses_a_full_ordinary_queue_behind_parked_data() {
    let mut h = Harness::new();
    let (a, am) = connected(&mut h, "a", 1);
    let (b, _) = connected(&mut h, "b", 2);
    register(&mut h, &b);
    ready(&mut h, &b, 3);
    let next = |n| Request::Data {
        tx: None,
        id: id(n),
        op: ko_wire::protocol::tools::data::Operation::Next {
            watch: "1".to_owned().try_into().unwrap(),
            after: None,
        },
    };
    send(&b, next(4));
    h.until(|tools| tools.peers.iter().any(Peer::data_ready));
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    let data = h.tools.take_data(lease).unwrap();
    assert_eq!(data.actor.name.as_ref(), "b");
    call(&a, 2, "b.run");
    let job = invocation(h.reply(&b), &am.service);
    let server = h
        .tools
        .peers
        .iter_mut()
        .find(|peer| peer.has_data(data.ticket))
        .unwrap();
    for n in 5..ACTIVE as u32 + 4 {
        let Request::Data { op, .. } = next(n) else {
            unreachable!()
        };
        let op = Box::new(DataOp::Data(op));
        server.admit(id(n), LiveOp::Data { op, bytes: 0 }).unwrap();
    }
    assert_eq!(server.ordinary(), ACTIVE);
    let last = ACTIVE as u32 + 4;
    finish(&b, last, job);
    assert_eq!(h.reply(&b), response(last, Outcome::Returned {}));
    assert_eq!(
        h.reply(&a),
        response(
            2,
            Outcome::Called {
                result: "42".to_owned().try_into().unwrap()
            }
        )
    );
    assert!(
        h.tools
            .peers
            .iter()
            .any(|peer| peer.ordinary() == ACTIVE && peer.has_data(data.ticket))
    );
}

#[test]
fn provider_disconnect_settles_without_replay_on_reconnect() {
    let mut h = Harness::new();
    let (a, am) = connected(&mut h, "a", 1);
    let (b, _) = connected(&mut h, "b", 2);
    register(&mut h, &b);
    ready(&mut h, &b, 3);
    call(&a, 2, "b.run");
    let job = invocation(h.reply(&b), &am.service);
    disconnect(b);
    assert_eq!(h.reply(&a), error(2, ErrorKind::UnknownOutcome));
    let (b, _) = connected(&mut h, "b", 2);
    register(&mut h, &b);
    ready(&mut h, &b, 3);
    finish(&b, 4, job);
    assert_eq!(h.reply(&b), error(4, ErrorKind::Refused));
    call(&a, 3, "b.run");
    let new_job = invocation(h.reply(&b), &am.service);
    disconnect(a);
    assert_eq!(
        h.reply(&b),
        Reply::Event {
            tx: None,
            event: Event::Interrupt {
                invocation: new_job
            }
        }
    );
}

#[test]
fn a_call_of_the_holder_passes_the_requests_before_it_at_the_memory_limit() {
    let mut h = Harness::new();
    let (a, _) = connected(&mut h, "a", 1);
    let (b, _) = connected(&mut h, "b", 2);
    for peer in [&a, &b] {
        register(&mut h, peer);
        ready(&mut h, peer, 3);
    }
    let tx = h.root(&a, 4);
    // The data request needs memory of the link, the call of the holder does not.
    let blocked = |h: &mut Harness, peer: &UnixStream, n: u32, target: &str, tx| {
        send(
            peer,
            Request::Data {
                id: id(n),
                op: protocol::decode(
                    br#"{"type":"execute","statement":{"sql":"SELECT 1","params":[]}}"#,
                )
                .unwrap(),
                tx: None,
            },
        );
        send(
            peer,
            Request::Invoke {
                id: id(n + 1),
                op: Operation::Call {
                    name: target.to_owned().try_into().unwrap(),
                    args: "{}".to_owned().try_into().unwrap(),
                },
                tx: Some(tx),
            },
        );
        h.until(|tools| tools.peers.iter().any(|peer| peer.last == Some(id(n + 1))));
        let Stream::Live(lease) = &h.observer else {
            panic!("expected lease")
        };
        assert!(h.tools.take_holder_transaction(lease).is_none());
    };
    blocked(&mut h, &a, 5, "b.run", tx);
    let Reply::Event {
        tx: Some(child), ..
    } = h.reply(&b)
    else {
        panic!("expected child")
    };
    blocked(&mut h, &b, 15, "a.run", child);
    assert!(matches!(h.reply(&a), Reply::Event { tx: Some(_), .. }));
}

#[test]
fn a_call_in_progress_over_a_new_registration_ends_with_the_old_handlers_result() {
    let mut h = Harness::new();
    let (old, _) = connected(&mut h, "a", 1);
    let (new, _) = connected(&mut h, "a", 1);
    let (caller, meta) = connected(&mut h, "b", 2);
    register(&mut h, &old);
    ready(&mut h, &old, 3);
    call(&caller, 4, "a.run");
    let job = invocation(h.reply(&old), &meta.service);
    let (ticket, held) = stage_tool(&mut h, &new, 2, "run", r#"{"type":"object"}"#);
    assert_eq!(held, []);
    confirm_registration(&mut h, ticket);
    assert_eq!(h.reply(&new), response(2, Outcome::Registered {}));
    let (ticket, held) = stage_tool(&mut h, &new, 3, "more", "true");
    assert_eq!(held, [ToolName::try_from("a.run".to_owned()).unwrap()]);
    confirm_registration(&mut h, ticket);
    assert_eq!(h.reply(&new), response(3, Outcome::Registered {}));
    ready(&mut h, &new, 4);
    finish(&old, 4, job);
    assert_eq!(h.reply(&old), response(4, Outcome::Returned {}));
    assert_eq!(
        h.reply(&caller),
        response(
            4,
            Outcome::Called {
                result: "42".to_owned().try_into().unwrap()
            }
        )
    );
}

mod source_write {
    use ko_wire::protocol::tools::data::{Cell, Row, RowChange, TableChange};

    use super::*;
    use crate::storage::data::Failure;

    fn change(text: &str) -> TableChange {
        TableChange {
            table: "Note".to_owned(),
            columns: vec!["id".to_owned()],
            rows: vec![RowChange {
                before: None,
                after: Some(Row(vec![Cell::Text {
                    value: text.to_owned(),
                }])),
            }],
        }
    }

    fn write(h: &mut Harness, owner: &Service, text: &str) -> Result<PeerKey, Failure> {
        let Stream::Live(lease) = &h.observer else {
            panic!("expected lease")
        };
        h.tools
            .write(owner, change(text), lease)
            .map_err(|refused| refused.kind)
    }

    fn said(refused: &crate::storage::data::Refused) -> Option<&str> {
        let message = refused.message.as_ref()?;
        Some(AsRef::<String>::as_ref(message))
    }

    fn asked(frame: Reply) -> (InvocationId, TableChange) {
        let Reply::Event {
            tx: None,
            event: Event::Write { invocation, change },
        } = frame
        else {
            panic!("expected a write: {frame:?}")
        };
        (invocation, change)
    }

    fn service(h: &mut Harness) -> (UnixStream, Service) {
        let (b, meta) = connected(h, "b", 2);
        register(h, &b);
        ready(h, &b, 3);
        (b, meta.service)
    }

    #[test]
    fn a_write_arrives_with_eight_calls_in_work_and_its_answer_is_taken() {
        let mut h = Harness::new();
        let (a, am) = connected(&mut h, "a", 1);
        let (b, owner) = service(&mut h);
        for n in 0..8 {
            call(&a, 10 + n, "b.run");
            invocation(h.reply(&b), &am.service);
        }
        write(&mut h, &owner, "x").unwrap();
        let (job, got) = asked(h.reply(&b));
        assert_eq!(got, change("x"));
        assert!(h.tools.take_written().is_none());
        let wrong = InvocationId::try_from("0".repeat(32)).unwrap();
        finish(&b, 30, wrong);
        assert_eq!(h.reply(&b), error(30, ErrorKind::Refused));
        assert!(h.tools.take_written().is_none());
        finish(&b, 31, job.clone());
        assert_eq!(h.reply(&b), response(31, Outcome::Returned {}));
        assert!(h.tools.take_written().unwrap().is_ok());
        finish(&b, 32, job);
        assert_eq!(h.reply(&b), error(32, ErrorKind::Refused));
    }

    #[test]
    fn a_failed_write_is_a_refusal_with_its_text_cut_to_a_message() {
        let mut h = Harness::new();
        let (b, owner) = service(&mut h);
        for (n, thrown, text) in [
            (30, "disk full".to_owned(), "disk full".to_owned()),
            (31, "é".repeat(600), format!("{}…", "é".repeat(510))),
        ] {
            write(&mut h, &owner, "x").unwrap();
            let (job, _) = asked(h.reply(&b));
            fail(&b, n, job, &thrown.try_into().unwrap());
            assert_eq!(h.reply(&b), response(n, Outcome::Returned {}));
            let refused = h.tools.take_written().unwrap().unwrap_err();
            assert_eq!(refused.kind, Failure::Refused);
            assert_eq!(said(&refused), Some(text.as_str()));
        }
    }

    #[test]
    fn a_write_needs_a_ready_service_and_ends_with_its_loss() {
        let mut h = Harness::new();
        let (b, meta) = connected(&mut h, "b", 2);
        let Stream::Live(lease) = &h.observer else {
            panic!("expected lease")
        };
        let refused = h
            .tools
            .write(&meta.service, change("x"), lease)
            .unwrap_err();
        assert_eq!(refused.kind, Failure::Unavailable);
        assert_eq!(
            said(&refused),
            Some(r#""b.Note" is read-only now: the service "b" does not run"#)
        );
        register(&mut h, &b);
        ready(&mut h, &b, 3);
        write(&mut h, &meta.service, "x").unwrap();
        asked(h.reply(&b));
        disconnect(b);
        h.until(|tools| tools.peers.is_empty());
        let refused = h.tools.take_written().unwrap().unwrap_err();
        assert_eq!(refused.kind, Failure::Unavailable);
        assert_eq!(
            said(&refused),
            Some(
                r#"the service "b" stopped while it wrote "b.Note"; nothing is saved in the table"#
            )
        );
    }

    #[test]
    fn a_write_of_15_mib_arrives() {
        let mut h = Harness::new();
        let (b, owner) = service(&mut h);
        let text = "x".repeat(15 << 20);
        write(&mut h, &owner, &text).unwrap();
        b.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + GUARD;
        let mut frame = Vec::new();
        while !frame.ends_with(b"\n") {
            assert!(Instant::now() < deadline);
            h.tick();
            let mut chunk = [0; 65536];
            match std::io::Read::read(&mut &b, &mut chunk) {
                Ok(0) => panic!("unexpected disconnect"),
                Ok(n) => frame.extend_from_slice(&chunk[..n]),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                Err(error) => panic!("{error}"),
            }
        }
        let frame = Reply::decode(&frame, FrameLimit::Established).unwrap();
        assert_eq!(asked(frame).1, change(&text));
    }
}

mod fetch {
    use super::*;
    use crate::storage::data::{Failure, Refused};

    fn fetch(h: &mut Harness, owner: &Service, caller: &Service) -> Option<InvocationId> {
        let Stream::Live(lease) = &h.observer else {
            panic!("expected lease")
        };
        h.tools.fetch(owner, "ids", &[], caller, lease).unwrap()
    }

    fn asked(frame: Reply) -> InvocationId {
        let Reply::Event {
            tx: None,
            event:
                Event::Fetch {
                    invocation,
                    function,
                    ..
                },
        } = frame
        else {
            panic!("expected a fetch: {frame:?}")
        };
        assert_eq!(function, "ids");
        invocation
    }

    fn rows(peer: &UnixStream, n: u32, invocation: InvocationId) {
        let rows = protocol::decode(br#"{"columns":["id"],"rows":[]}"#).unwrap();
        invoke(
            peer,
            n,
            Operation::Return {
                invocation,
                outcome: Completion::Rows { rows },
            },
        );
    }

    fn said(refused: &Refused) -> &str {
        refused.message.as_ref().unwrap().as_ref()
    }

    fn service(h: &mut Harness, name: &str, number: u8) -> (UnixStream, Service) {
        let (peer, meta) = connected(h, name, number);
        register(h, &peer);
        ready(h, &peer, 3);
        (peer, meta.service)
    }

    #[test]
    fn the_ninth_fetch_waits_for_one_to_end_and_holds_back_no_other_service() {
        let mut h = Harness::new();
        let (a, am) = connected(&mut h, "a", 1);
        let (b, owner) = service(&mut h, "b", 2);
        let (c, other) = service(&mut h, "c", 3);
        for n in 0..8 {
            call(&a, 10 + n, "b.run");
            invocation(h.reply(&b), &am.service);
        }
        let first = fetch(&mut h, &owner, &am.service).unwrap();
        assert_eq!(asked(h.reply(&b)), first);
        for _ in 1..8 {
            fetch(&mut h, &owner, &am.service).unwrap();
            asked(h.reply(&b));
        }
        assert!(fetch(&mut h, &owner, &am.service).is_none());
        fetch(&mut h, &other, &am.service).unwrap();
        asked(h.reply(&c));
        rows(&b, 30, first.clone());
        assert_eq!(h.reply(&b), response(30, Outcome::Returned {}));
        let (ended, answer) = h.tools.take_fetched().unwrap();
        assert_eq!(ended, first);
        assert!(answer.is_ok());
        fetch(&mut h, &owner, &am.service).unwrap();
        asked(h.reply(&b));
    }

    #[test]
    fn a_fetch_ends_with_the_loss_of_its_service_or_with_an_interrupt() {
        let mut h = Harness::new();
        let (b, owner) = service(&mut h, "b", 2);
        let stopped = fetch(&mut h, &owner, &owner).unwrap();
        asked(h.reply(&b));
        h.tools.stop_fetch(&stopped);
        assert_eq!(
            h.reply(&b),
            Reply::Event {
                tx: None,
                event: Event::Interrupt {
                    invocation: stopped.clone()
                }
            }
        );
        rows(&b, 30, stopped);
        assert_eq!(h.reply(&b), error(30, ErrorKind::Refused));
        assert!(h.tools.take_fetched().is_none());
        fetch(&mut h, &owner, &owner).unwrap();
        asked(h.reply(&b));
        disconnect(b);
        h.until(|tools| tools.peers.is_empty());
        let refused = h.tools.take_fetched().unwrap().1.unwrap_err();
        assert_eq!(refused.kind, Failure::Unavailable);
        assert_eq!(
            said(&refused),
            r#"the service "b" stopped while it read "b.ids""#
        );
    }

    #[test]
    fn rows_answer_no_tool_call_and_no_write() {
        let mut h = Harness::new();
        let (a, am) = connected(&mut h, "a", 1);
        let (b, owner) = service(&mut h, "b", 2);
        call(&a, 10, "b.run");
        let job = invocation(h.reply(&b), &am.service);
        rows(&b, 30, job);
        assert_eq!(h.reply(&b), response(30, Outcome::Returned {}));
        let reply = h.reply(&a);
        assert!(
            matches!(&reply, Reply::Invoke { id: got, outcome: Outcome::Failed { kind: FailureKind::InvalidResult, .. } } if *got == id(10)),
            "{reply:?}"
        );
        let Stream::Live(lease) = &h.observer else {
            panic!("expected lease")
        };
        let change = protocol::decode(br#"{"table":"Note","columns":["id"],"rows":[]}"#).unwrap();
        h.tools.write(&owner, change, lease).unwrap();
        let Reply::Event {
            event: Event::Write { invocation, .. },
            ..
        } = h.reply(&b)
        else {
            panic!("expected a write")
        };
        rows(&b, 31, invocation);
        assert_eq!(h.reply(&b), response(31, Outcome::Returned {}));
        let refused = h.tools.take_written().unwrap().unwrap_err();
        assert_eq!(said(&refused), "the write() of a source returns no rows");
    }
}
