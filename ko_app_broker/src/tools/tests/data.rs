use ko_wire::protocol::tools::Message;
use ko_wire::protocol::tools::data::{Cell, Item, Operation, Outcome, Query, Row, Statement};

use super::*;

fn next(value: u32) -> Request {
    Request::Data {
        tx: None,
        id: id(value),
        op: Operation::Next {
            watch: "1".to_owned().try_into().unwrap(),
            after: None,
        },
    }
}

fn watch(value: u32) -> Request {
    Request::Data {
        tx: None,
        id: id(value),
        op: Operation::Watch {
            statement: Statement {
                sql: "select 1".to_owned(),
                params: vec![],
            },
        },
    }
}

fn reset() -> Outcome {
    Outcome::Reset {
        watch: "1".to_owned().try_into().unwrap(),
        version: "1".to_owned().try_into().unwrap(),
        columns: vec!["n".to_owned()],
        items: Vec::new(),
    }
}

fn cancel(value: u32, target: u32) -> Request {
    Request::Cancel {
        id: id(value),
        target: id(target),
    }
}

fn error(value: u32, kind: ErrorKind) -> Reply {
    Reply::Error {
        id: id(value),
        kind,
        message: message(kind).unwrap(),
    }
}

impl Harness {
    fn take_data(&mut self, last: u32) -> DataCall {
        self.until(|tools| {
            tools
                .peers
                .iter()
                .any(|peer| peer.last == Some(id(last)) && peer.data_ready())
        });
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.take_data(lease).unwrap()
    }

    fn complete_data(&mut self, ticket: Ticket, outcome: Result<Outcome, ErrorKind>) -> bool {
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        let reply = outcome.map_err(|kind| (kind, None));
        self.tools.complete_data(ticket, reply, lease).unwrap()
    }

    fn current_data(&mut self, ticket: Ticket) -> bool {
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.data_current(ticket, lease)
    }
}

#[test]
fn data_mux_answers_a_read_of_tables_with_data_and_refuses_a_transaction() {
    use crate::storage::data::{ToolOp, ToolResult};

    let mut h = Harness::new();
    let metadata = metadata("lambda", 1, "Lambda");
    let mut peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &metadata);
    let tables = |value| Request::Data {
        tx: None,
        id: id(value),
        op: Operation::Tables {
            query: String::new().try_into().unwrap(),
        },
    };

    send(&peer, tables(2));
    let call = h.take_data(2);
    assert!(matches!(call.op, DataOp::Tool(ToolOp::Tables { .. })));
    let none = ko_wire::protocol::tools::tables::TableSummaries::try_from(Vec::new()).unwrap();
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    let result = Ok(ToolResult::Tables {
        tables: none.clone(),
    });
    h.tools.complete_tool(call.ticket, result, lease).unwrap();
    assert_eq!(
        h.reply(&peer),
        Reply::Data {
            id: id(2),
            outcome: Outcome::Tables { tables: none },
        }
    );

    let describe = Operation::DescribeTable {
        name: "lambda.Absent".to_owned().try_into().unwrap(),
    };
    send(
        &peer,
        Request::Data {
            tx: None,
            id: id(3),
            op: describe,
        },
    );
    let call = h.take_data(3);
    assert!(matches!(
        call.op,
        DataOp::Tool(ToolOp::DescribeTable { .. })
    ));
    let text = Message::try_from("a text of storage".to_owned()).unwrap();
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    let result = Err((ErrorKind::Unavailable, Some(text.clone())));
    h.tools.complete_tool(call.ticket, result, lease).unwrap();
    assert_eq!(
        h.reply(&peer),
        Reply::Error {
            id: id(3),
            kind: ErrorKind::Unavailable,
            message: text,
        }
    );

    let frames = [tables(4), cancel(5, 4)]
        .map(|request| request.encode(FrameLimit::Established).unwrap())
        .concat();
    peer.write_all(&frames).unwrap();
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 5)));
    let mut reader = BufReader::new(&peer);
    assert_eq!(mux_reply(&mut reader), error(4, ErrorKind::Cancelled));
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(5) });
    peer.write_all(
        b"{\"type\":\"data\",\"id\":6,\"tx\":\"00000000000000000000000000000001\",\"op\":{\"type\":\"tables\",\"query\":\"\"}}\n",
    )
    .unwrap();
    h.until(|tools| tools.peers.is_empty());
}

#[test]
fn data_mux_rejects_before_auth_and_cancels_queued_data() {
    let mut h = Harness::new();
    let metadata = metadata("lambda", 1, "Lambda");
    let unauthorized = h.direct();
    h.welcome(&unauthorized);
    send(&unauthorized, next(1));
    assert_eq!(h.reply(&unauthorized), error(1, ErrorKind::Invalid));
    let mut peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &metadata);
    let frame = next(2).encode(FrameLimit::Established).unwrap();
    let (first, rest) = frame.split_at(18);
    peer.write_all(first).unwrap();
    h.tick();
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    assert!(h.tools.take_data(lease).is_none());
    let ack = cancel(3, 2).encode(FrameLimit::Established).unwrap();
    peer.write_all(&[rest, &ack].concat()).unwrap();
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 3)));
    let mut reader = BufReader::new(&peer);
    assert_eq!(mux_reply(&mut reader), error(2, ErrorKind::Cancelled));
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(3) });
    assert_eq!(h.tools.take_data_cancel(), None);
    assert_eq!(h.tools.take_retired(), None);

    let mut frames = next(4).encode(FrameLimit::Established).unwrap();
    let target = 5 + u32::try_from(TURN_FRAMES).unwrap();
    for value in 5..target {
        frames.extend(cancel(value, 1).encode(FrameLimit::Established).unwrap());
    }
    frames.extend(cancel(target, 4).encode(FrameLimit::Established).unwrap());
    (&peer).write_all(&frames).unwrap();
    h.until(|tools| tools.peers.iter().any(Peer::buffered));
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    assert!(h.tools.take_data(lease).is_none());
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, target)));
    for value in 5..target {
        assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(value) });
    }
    assert_eq!(mux_reply(&mut reader), error(4, ErrorKind::Cancelled));
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(target) });
}

#[test]
fn data_mux_keeps_authoritative_results_and_next_does_not_block_the_peer() {
    let mut h = Harness::new();
    let metadata = metadata("lambda", 1, "Lambda");
    let peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &metadata);
    send(&peer, next(2));
    let next = h.take_data(2);
    assert_eq!(next.actor, metadata.service);
    assert!(h.current_data(next.ticket));
    send(&peer, Request::Ready { id: id(3) });
    send(&peer, Request::ListServices { id: id(4) });
    send(&peer, cancel(5, 2));
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 5)));
    assert_eq!(h.tools.take_data_cancel(), Some(next.ticket));
    assert_eq!(h.tools.take_data_cancel(), None);
    assert!(!h.current_data(next.ticket));
    assert_eq!(h.tools.peers.first().unwrap().ordinary(), 1);
    let mut reader = BufReader::new(&peer);
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(5) });
    assert_eq!(mux_reply(&mut reader), Reply::Ready { id: id(3) });
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Services {
            id: id(4),
            rows: h.rows()
        }
    );
    send(
        &peer,
        Request::Data {
            tx: None,
            id: id(6),
            op: Operation::Unwatch {
                watch: "1".to_owned().try_into().unwrap(),
            },
        },
    );
    let unwatch = h.take_data(6);
    assert_eq!(unwatch.peer, next.peer);
    let outcome = Outcome::Unwatched {
        watch: "1".to_owned().try_into().unwrap(),
    };
    assert!(h.complete_data(unwatch.ticket, Ok(outcome.clone())));
    assert!(h.complete_data(next.ticket, Ok(reset())));
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 6)));
    assert_eq!(mux_reply(&mut reader), Reply::Data { id: id(6), outcome });
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Data {
            id: id(2),
            outcome: reset()
        }
    );

    let committed = Outcome::Executed {
        result: Query {
            columns: vec![],
            rows: vec![],
            row_count: "1".to_owned().try_into().unwrap(),
        },
    };
    for (request, completion, expected, delivered) in [
        (watch(7), Ok(reset()), error(7, ErrorKind::Cancelled), false),
        (
            Request::Data {
                tx: None,
                id: id(9),
                op: Operation::Execute {
                    statement: Statement {
                        sql: "update t set n = 1".to_owned(),
                        params: Vec::new(),
                    },
                },
            },
            Err(ErrorKind::UnknownOutcome),
            error(9, ErrorKind::UnknownOutcome),
            true,
        ),
        (
            Request::Data {
                tx: None,
                id: id(11),
                op: Operation::Execute {
                    statement: Statement {
                        sql: "update t set n = 2".to_owned(),
                        params: vec![],
                    },
                },
            },
            Ok(committed.clone()),
            Reply::Data {
                id: id(11),
                outcome: committed,
            },
            true,
        ),
    ] {
        let value = *request.id().as_ref();
        send(&peer, request);
        let call = h.take_data(value);
        send(&peer, cancel(value + 1, value));
        h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, value + 1)));
        assert_eq!(
            mux_reply(&mut reader),
            Reply::CancelAck { id: id(value + 1) }
        );
        assert_eq!(h.complete_data(call.ticket, completion), delivered);
        h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, value + 1)));
        assert_eq!(mux_reply(&mut reader), expected);
        assert_eq!(h.tools.take_data_cancel(), None);
    }
}

#[test]
fn data_mux_retires_each_generation_and_late_tickets_cannot_cross_peers() {
    let mut h = Harness::new();
    let metadata = metadata("lambda", 1, "Lambda");
    let direct = h.direct();
    h.welcome(&direct);
    h.authenticate(&direct, &metadata);
    let grant = HostGrant::try_from("4".repeat(64)).unwrap();
    h.tools.set_host(Some(grant.clone()));
    let hosted = h.host(&grant);
    h.welcome(&hosted);
    h.authenticate(&hosted, &metadata);
    send(&direct, watch(2));
    let a = h.take_data(2);
    send(&hosted, next(2));
    let b = h.take_data(2);
    assert_eq!(a.actor, b.actor);
    assert_ne!(a.peer, b.peer);
    h.move_peer();
    assert!(!h.current_data(a.ticket));
    assert_eq!(h.tools.take_retired(), Some(a.peer));
    assert!(h.current_data(b.ticket));
    assert!(!h.complete_data(a.ticket, Ok(reset())));
    h.tools.set_host(None);
    assert_eq!(h.tools.take_retired(), Some(b.peer));
    assert!(!h.complete_data(b.ticket, Ok(reset())));

    let mut replacement = h.direct();
    h.welcome(&replacement);
    h.authenticate(&replacement, &metadata);
    send(&replacement, next(2));
    let new = h.take_data(2);
    assert_ne!(a.peer, new.peer);
    h.tools.retire_data_peer(a.peer);
    assert!(h.current_data(new.ticket));
    replacement
        .write_all(b"{\"type\":\"data\",\"id\":3,\"op\":{\"type\":\"unwatch\",\"watch\":\"01\"}}\n")
        .unwrap();
    h.until(|tools| tools.data_retired.contains(&new.peer));
    assert_eq!(h.tools.take_retired(), Some(new.peer));
    h.tools.retire_data_peer(new.peer);
    assert_eq!(h.tools.take_retired(), None);

    let disconnected = h.direct();
    h.welcome(&disconnected);
    h.authenticate(&disconnected, &metadata);
    send(&disconnected, next(2));
    let disconnected_call = h.take_data(2);
    disconnect(disconnected);
    h.until(|tools| tools.data_retired.contains(&disconnected_call.peer));
    assert_eq!(h.tools.take_retired(), Some(disconnected_call.peer));
    assert_eq!(h.tools.take_retired(), None);
}

#[test]
fn data_mux_reserves_input_for_unwatch_and_cancel_under_spill_pressure() {
    let mut h = Harness::new();
    let peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &metadata("lambda", 1, "Lambda"));
    let _pressure = h.connect();
    let _more_pressure = h.connect();
    let mut pressure = h
        .tools
        .peers
        .iter_mut()
        .filter(|peer| matches!(peer.phase, Phase::Hello));
    pressure.next().unwrap().fill_input(FRAME_BYTES);
    pressure
        .next()
        .unwrap()
        .fill_input(SPILL_BYTES - FRAME_BYTES + 2 * PRE_AUTH_BYTES);

    let watch = "1".to_owned().try_into().unwrap();
    send(
        &peer,
        Request::Data {
            tx: None,
            id: id(2),
            op: Operation::Unwatch { watch },
        },
    );
    let call = h.take_data(2);
    send(&peer, cancel(3, 2));
    assert_eq!(h.reply(&peer), Reply::CancelAck { id: id(3) });
    assert_eq!(h.tools.take_data_cancel(), Some(call.ticket));
    assert!(h.complete_data(call.ticket, Ok(Outcome::Unwatched { watch })));
    assert_eq!(
        h.reply(&peer),
        Reply::Data {
            id: id(2),
            outcome: Outcome::Unwatched { watch }
        }
    );
}

#[test]
fn data_mux_sets_no_time_limit_and_does_not_retract_queued_watch() {
    let mut h = Harness::new();
    let peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &metadata("lambda", 1, "Lambda"));
    send(&peer, watch(2));
    let call = h.take_data(2);
    let taken = h
        .tools
        .peers
        .iter()
        .find(|peer| peer.data_key() == Some(call.peer))
        .unwrap();
    assert_eq!(taken.next_deadline(), None);
    assert!(h.current_data(call.ticket));
    assert!(h.complete_data(call.ticket, Ok(reset())));
    send(&peer, cancel(3, 2));
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 3)));
    let mut reader = BufReader::new(&peer);
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Data {
            id: id(2),
            outcome: reset()
        }
    );
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(3) });
    assert_eq!(h.tools.take_data_cancel(), None);
}

#[test]
fn data_mux_queues_watch_completion_without_a_lease_and_retires_on_revocation() {
    let mut h = Harness::new();
    let peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &metadata("lambda", 1, "Lambda"));
    send(&peer, watch(2));
    let cancelled = h.take_data(2);
    send(&peer, cancel(3, 2));
    assert_eq!(h.reply(&peer), Reply::CancelAck { id: id(3) });
    assert!(!h.tools.queue_data(cancelled.ticket, Ok(reset())).unwrap());
    assert_eq!(h.reply(&peer), error(2, ErrorKind::Cancelled));

    send(&peer, watch(4));
    let accepted = h.take_data(4);
    h.move_peer();
    assert!(h.tools.queue_data(accepted.ticket, Ok(reset())).unwrap());
    h.until(|tools| tools.peers.is_empty());
    assert_eq!(h.tools.take_retired(), Some(accepted.peer));
    assert!(!h.tools.queue_data(accepted.ticket, Ok(reset())).unwrap());
}

#[test]
fn data_mux_drains_retirement_discovered_during_take_before_next_ticket() {
    let mut h = Harness::new();
    let metadata = metadata("lambda", 1, "Lambda");
    let departing = h.direct();
    h.welcome(&departing);
    h.authenticate(&departing, &metadata);
    send(&departing, watch(2));
    let old = h.take_data(2);
    let peer = h.direct();
    h.welcome(&peer);
    h.authenticate(&peer, &metadata);
    send(&peer, next(2));
    h.until(|tools| tools.peers.iter().any(Peer::data_ready));
    disconnect(departing);
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    assert!(h.tools.take_data(lease).is_none());
    assert!(h.tools.take_data(lease).is_none());
    assert_eq!(h.tools.take_retired(), Some(old.peer));
    let new = h.tools.take_data(lease).unwrap();
    assert_ne!(old.peer, new.peer);
    assert_eq!(h.tools.take_retired(), None);
}

#[test]
fn data_mux_bounds_aggregate_output_and_retires_an_expired_slow_reader() {
    let mut h = Harness::new();
    let metadata = metadata("lambda", 1, "Lambda");
    let grant = HostGrant::try_from("4".repeat(64)).unwrap();
    h.tools.set_host(Some(grant.clone()));
    let slow = h.host(&grant);
    h.welcome(&slow);
    h.authenticate(&slow, &metadata);
    send(&slow, watch(2));
    let call = h.take_data(2);
    let Outcome::Reset {
        watch,
        version,
        columns,
        ..
    } = reset()
    else {
        unreachable!()
    };
    let large = Outcome::Reset {
        watch,
        version,
        columns,
        items: vec![Item {
            key: "1".to_owned().try_into().unwrap(),
            row: Row(vec![Cell::Text {
                value: "\u{1}".repeat(256 * 1024),
            }]),
        }],
    };
    let slow_peer = h
        .tools
        .peers
        .iter()
        .find(|peer| peer.data_key() == Some(call.peer))
        .unwrap();
    ko_sys::sock::set_send_buffer(slow_peer.stream.as_fd(), 4096).unwrap();
    assert!(h.complete_data(call.ticket, Ok(large.clone())));
    h.tick();
    h.tick();
    assert!(
        h.tools
            .peers
            .iter()
            .any(|peer| peer.data_key() == Some(call.peer) && peer.interest().writes())
    );

    let other = h.direct();
    h.welcome(&other);
    h.authenticate(&other, &metadata);
    send(&other, Request::Ready { id: id(2) });
    assert_eq!(h.reply(&other), Reply::Ready { id: id(2) });
    send(&other, next(3));
    let other_call = h.take_data(3);
    let _pressure = h.connect();
    let _more_pressure = h.connect();
    let mut pressure = h
        .tools
        .peers
        .iter()
        .enumerate()
        .filter(|(_, peer)| matches!(peer.phase, Phase::Hello));
    let (a, _) = pressure.next().unwrap();
    let (b, _) = pressure.next().unwrap();
    h.tools.peers[a].fill_buffers(12 * 1024 * 1024);
    let remainder = h
        .tools
        .output_budget(&h.tools.peers[b])
        .saturating_sub(512 * 1024);
    h.tools.peers[b].fill_buffers(remainder);
    assert!(!h.complete_data(other_call.ticket, Ok(large)));
    assert_eq!(h.tools.take_retired(), Some(other_call.peer));
    let slow_peer = h
        .tools
        .peers
        .iter_mut()
        .find(|peer| peer.data_key() == Some(call.peer))
        .unwrap();
    slow_peer.expire_output();
    h.tick();
    assert_eq!(h.tools.take_retired(), Some(call.peer));
    assert_eq!(h.tools.take_retired(), None);
}

#[test]
fn a_migration_ends_the_connections_of_the_failed_services() {
    use ko_wire::protocol::tools::data::{Change, MigratedTable};

    let mut h = Harness::new();
    let connect = |h: &mut Harness, name: &str, number: u8, ready: bool| {
        let peer = h.direct();
        h.welcome(&peer);
        h.authenticate(&peer, &metadata(name, number, name));
        if ready {
            send(&peer, Request::Ready { id: id(2) });
            assert_eq!(h.reply(&peer), Reply::Ready { id: id(2) });
        }
        peer
    };
    let caller = connect(&mut h, "todo", 1, false);
    let failed = connect(&mut h, "todo", 1, false);
    let running = connect(&mut h, "todo", 1, true);
    let other = connect(&mut h, "other", 2, false);
    let table = |kind| MigratedTable {
        name: "todo.Todo".to_owned().try_into().unwrap(),
        old: "1".to_owned().try_into().unwrap(),
        new: "1".to_owned().try_into().unwrap(),
        kept: "1".to_owned().try_into().unwrap(),
        kind,
    };
    let migrate = |value, check| Request::Data {
        tx: None,
        id: id(value),
        op: Operation::Migrate {
            root: "/project".into(),
            sql: String::new(),
            services: Vec::new(),
            drop: Vec::new(),
            empty: Vec::new(),
            check,
            backup: false,
        },
    };
    // A check and a drop end no connection.
    for (value, check, kind, left) in [
        (3, true, Change::Rebuilt, 4),
        (4, false, Change::Dropped, 4),
        (5, false, Change::Rebuilt, 3),
    ] {
        send(&caller, migrate(value, check));
        let call = h.take_data(value);
        let outcome = Outcome::Migrated {
            tables: vec![table(kind)],
            backup: None,
        };
        assert!(h.complete_data(call.ticket, Ok(outcome.clone())));
        assert_eq!(
            h.reply(&caller),
            Reply::Data {
                id: id(value),
                outcome
            }
        );
        assert_eq!(h.tools.peers.len(), left, "{value}");
    }
    let mut end = String::new();
    BufReader::new(&failed).read_line(&mut end).unwrap();
    assert_eq!(end, "");
    // The caller can be gone when the migration ends.
    let late = connect(&mut h, "todo", 1, false);
    send(&caller, migrate(6, false));
    let call = h.take_data(6);
    disconnect(caller);
    h.until(|tools| tools.peers.len() == 3);
    let outcome = Outcome::Migrated {
        tables: vec![table(Change::Rebuilt)],
        backup: None,
    };
    assert!(!h.complete_data(call.ticket, Ok(outcome)));
    assert_eq!(h.tools.peers.len(), 2);
    end.clear();
    BufReader::new(&late).read_line(&mut end).unwrap();
    assert_eq!(end, "");
    drop((running, other));
}
