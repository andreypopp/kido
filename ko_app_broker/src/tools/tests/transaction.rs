use crate::storage::data::Command;
use ko_wire::protocol::tools::{
    Message, data,
    transaction::{Handle, Operation, Outcome},
};

use super::*;
use crate::transactions::Operation as JobOp;

fn control(n: u32, op: Operation) -> Request {
    Request::Transaction { id: id(n), op }
}

fn authenticated(h: &mut Harness) -> (UnixStream, Service) {
    let peer = h.direct();
    h.welcome(&peer);
    let metadata = metadata("lambda", 1, "Lambda");
    h.authenticate(&peer, &metadata);
    (peer, metadata.service)
}

impl Harness {
    pub(super) fn transaction(&mut self, n: u32) -> super::super::transaction::TransactionCall {
        self.until(|tools| {
            tools
                .peers
                .iter()
                .any(|peer| peer.last == Some(id(n)) && peer.transaction_ready())
        });
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        self.tools.take_transaction(lease).unwrap()
    }

    pub(super) fn root(&mut self, peer: &UnixStream, n: u32) -> Handle {
        send(
            peer,
            control(
                n,
                Operation::Begin {
                    invocation: None,
                    read_only: false,
                },
            ),
        );
        let call = self.transaction(n);
        assert_eq!(call.execute, None);
        assert_eq!(call.job.operation(), JobOp::Begin);
        let Stream::Live(lease) = &self.observer else {
            panic!("expected lease")
        };
        assert!(self.tools.transaction_current(call.job, lease));
        self.tools.transaction_dispatched(call.job).unwrap();
        self.tools
            .complete_transaction(call.job, TransactionResult::Begun)
            .unwrap();
        let Reply::Transaction {
            id: reply,
            outcome: Outcome::Begun { tx },
        } = self.reply(peer)
        else {
            panic!("expected transaction handle")
        };
        assert_eq!(reply, id(n));
        tx
    }
}

#[test]
fn transaction_executes_with_the_authenticated_actor_and_keeps_commit_result() {
    let mut h = Harness::new();
    let (peer, actor) = authenticated(&mut h);
    let tx = h.root(&peer, 2);
    let statement = data::Statement {
        sql: "select 1".to_owned(),
        params: vec![],
    };
    send(
        &peer,
        Request::Data {
            id: id(3),
            op: data::Operation::Execute {
                statement: statement.clone(),
            },
            tx: Some(tx.clone()),
        },
    );
    let execute = h.transaction(3);
    assert_eq!(
        execute.execute,
        Some((actor, Command::Statement(statement)))
    );
    h.tools.transaction_dispatched(execute.job).unwrap();
    assert_eq!(
        h.tools
            .complete_transaction(execute.job, TransactionResult::Committed)
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    let result = data::Query {
        columns: vec![],
        rows: vec![],
        row_count: "1".to_owned().try_into().unwrap(),
    };
    h.tools
        .complete_transaction(
            execute.job,
            TransactionResult::Executed(data::Outcome::Executed {
                result: result.clone(),
            }),
        )
        .unwrap();
    assert_eq!(
        h.reply(&peer),
        Reply::Data {
            id: id(3),
            outcome: data::Outcome::Executed { result }
        }
    );
    send(&peer, control(4, Operation::Commit { tx }));
    let commit = h.transaction(4);
    h.tools.transaction_dispatched(commit.job).unwrap();
    send(
        &peer,
        Request::Cancel {
            id: id(5),
            target: id(4),
        },
    );
    assert_eq!(h.reply(&peer), Reply::CancelAck { id: id(5) });
    h.tools
        .complete_transaction(commit.job, TransactionResult::Committed)
        .unwrap();
    assert_eq!(
        h.reply(&peer),
        Reply::Transaction {
            id: id(4),
            outcome: Outcome::Committed {}
        }
    );
    assert_eq!(
        h.tools
            .complete_transaction(commit.job, TransactionResult::Committed)
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
}

#[test]
fn transaction_vetoes_queued_commit_and_drains_cleanup_without_lease() {
    let mut h = Harness::new();
    let (peer, _) = authenticated(&mut h);
    let tx = h.root(&peer, 2);
    let commit = control(3, Operation::Commit { tx });
    let cancel = Request::Cancel {
        id: id(4),
        target: id(3),
    };
    let frames = [commit, cancel]
        .map(|request| request.encode(FrameLimit::Established).unwrap())
        .concat();
    (&peer).write_all(&frames).unwrap();
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 4)));
    let mut reader = BufReader::new(&peer);
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Error {
            id: id(3),
            kind: ErrorKind::Cancelled,
            message: message(ErrorKind::Cancelled).unwrap()
        }
    );
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(4) });
    let rollback = h.tools.take_rollback().unwrap();
    assert!(h.tools.rollback_current(rollback));
    h.tools.transaction_dispatched(rollback).unwrap();
    h.tools
        .complete_transaction(rollback, TransactionResult::RolledBack)
        .unwrap();
    assert_eq!(h.tools.take_rollback(), None);
}

#[test]
fn scoped_failure_and_queued_cancel_abort_the_active_frame() {
    let mut h = Harness::new();
    let (peer, _) = authenticated(&mut h);
    let tx = h.root(&peer, 2);
    send(
        &peer,
        Request::Invoke {
            id: id(3),
            op: InvokeOp::Call {
                name: "missing.run".to_owned().try_into().unwrap(),
                args: "{}".to_owned().try_into().unwrap(),
            },
            tx: Some(tx),
        },
    );
    let kind = ErrorKind::Unavailable;
    assert_eq!(
        h.reply(&peer),
        Reply::Error {
            id: id(3),
            kind,
            message: message(kind).unwrap()
        }
    );
    let rollback = h.tools.take_rollback().unwrap();
    h.tools.transaction_dispatched(rollback).unwrap();
    h.tools
        .complete_transaction(rollback, TransactionResult::RolledBack)
        .unwrap();

    let tx = h.root(&peer, 4);
    let execute = Request::Data {
        id: id(5),
        op: data::Operation::Execute {
            statement: data::Statement {
                sql: "select 1".to_owned(),
                params: vec![],
            },
        },
        tx: Some(tx),
    };
    let cancel = Request::Cancel {
        id: id(6),
        target: id(5),
    };
    let frames = [execute, cancel]
        .map(|frame| frame.encode(FrameLimit::Established).unwrap())
        .concat();
    (&peer).write_all(&frames).unwrap();
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 6)));
    let mut reader = BufReader::new(&peer);
    let kind = ErrorKind::Cancelled;
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Error {
            id: id(5),
            kind,
            message: message(kind).unwrap()
        }
    );
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(6) });
    let rollback = h.tools.take_rollback().unwrap();
    h.tools.transaction_dispatched(rollback).unwrap();
    h.tools
        .complete_transaction(rollback, TransactionResult::RolledBack)
        .unwrap();
}

#[test]
fn refused_commit_vetoes_pending_execute_but_preserves_explicit_rollback() {
    let mut h = Harness::new();
    let (peer, _) = authenticated(&mut h);
    let tx = h.root(&peer, 2);
    send(
        &peer,
        Request::Data {
            id: id(3),
            op: data::Operation::Execute {
                statement: data::Statement {
                    sql: "select 1".to_owned(),
                    params: vec![],
                },
            },
            tx: Some(tx.clone()),
        },
    );
    let execute = h.transaction(3).job;
    send(&peer, control(4, Operation::Commit { tx }));
    h.until(|tools| {
        tools
            .peers
            .iter()
            .any(|peer| peer.last == Some(id(4)) && peer.transaction_ready())
    });
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    assert!(h.tools.take_transaction(lease).is_none());
    assert!(!h.tools.transaction_current(execute, lease));
    h.tools.reject_unsent(execute).unwrap();
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 4)));
    let mut reader = BufReader::new(&peer);
    let error = |n, kind| Reply::Error {
        id: id(n),
        kind,
        message: message(kind).unwrap(),
    };
    assert_eq!(mux_reply(&mut reader), error(3, ErrorKind::Cancelled));
    let cleanup = h.tools.take_rollback().unwrap();
    h.tools.transaction_dispatched(cleanup).unwrap();
    h.tools
        .complete_transaction(cleanup, TransactionResult::RolledBack)
        .unwrap();
    // The commit replies after the close is confirmed.
    assert_eq!(h.reply(&peer), error(4, ErrorKind::Refused));

    let tx = h.root(&peer, 5);
    send(&peer, control(6, Operation::Rollback { tx: tx.clone() }));
    h.until(|tools| tools.rollback_queued());
    let rollback = h.tools.take_rollback().unwrap();
    let commit = control(7, Operation::Commit { tx });
    let cancel = Request::Cancel {
        id: id(8),
        target: id(7),
    };
    let frames = [commit, cancel]
        .map(|frame| frame.encode(FrameLimit::Established).unwrap())
        .concat();
    (&peer).write_all(&frames).unwrap();
    h.until(|tools| tools.peers.iter().any(|peer| mux_drained(peer, 8)));
    let kind = ErrorKind::Cancelled;
    assert_eq!(
        mux_reply(&mut reader),
        Reply::Error {
            id: id(7),
            kind,
            message: message(kind).unwrap()
        }
    );
    assert_eq!(mux_reply(&mut reader), Reply::CancelAck { id: id(8) });
    assert!(h.tools.rollback_current(rollback));
    h.tools.transaction_dispatched(rollback).unwrap();
    h.tools
        .complete_transaction(rollback, TransactionResult::RolledBack)
        .unwrap();
    assert_eq!(
        h.reply(&peer),
        Reply::Transaction {
            id: id(6),
            outcome: Outcome::RolledBack {}
        }
    );
}

#[test]
fn undeliverable_begin_retires_the_peer_and_stages_cleanup_without_a_lease() {
    let mut h = Harness::new();
    let (peer, _) = authenticated(&mut h);
    send(
        &peer,
        control(
            2,
            Operation::Begin {
                invocation: None,
                read_only: false,
            },
        ),
    );
    let begin = h.transaction(2).job;
    h.tools.transaction_dispatched(begin).unwrap();
    h.tools
        .peers
        .first_mut()
        .unwrap()
        .fill_buffers(SPILL_BYTES + PRE_AUTH_BYTES);
    assert_eq!(h.tools.output_budget(h.tools.peers.first().unwrap()), 0);
    h.tools
        .complete_transaction(begin, TransactionResult::Begun)
        .unwrap();
    assert!(h.tools.peers.is_empty());
    let rollback = h.tools.take_rollback().unwrap();
    assert_eq!(rollback.key(), begin.key());
    h.tools.transaction_dispatched(rollback).unwrap();
    h.tools
        .complete_transaction(rollback, TransactionResult::RolledBack)
        .unwrap();
}

#[test]
fn transaction_reports_storage_rejection_but_cannot_confirm_cleanup_failure() {
    let mut h = Harness::new();
    let (peer, _) = authenticated(&mut h);
    send(
        &peer,
        control(
            2,
            Operation::Begin {
                invocation: None,
                read_only: false,
            },
        ),
    );
    let begin = h.transaction(2);
    h.tools.transaction_dispatched(begin.job).unwrap();
    h.tools
        .complete_transaction(
            begin.job,
            TransactionResult::Rejected(ErrorKind::Invalid, None),
        )
        .unwrap();
    assert_eq!(
        h.reply(&peer),
        Reply::Error {
            id: id(2),
            kind: ErrorKind::Invalid,
            message: message(ErrorKind::Invalid).unwrap()
        }
    );
    let tx = h.root(&peer, 3);
    send(&peer, control(4, Operation::Rollback { tx }));
    h.until(|tools| tools.rollback_queued());
    let rollback = h.tools.take_rollback().unwrap();
    h.tools.transaction_dispatched(rollback).unwrap();
    assert_eq!(
        h.tools
            .complete_transaction(rollback, TransactionResult::Unconfirmed)
            .unwrap_err()
            .kind(),
        io::ErrorKind::Other
    );
    assert_eq!(
        h.reply(&peer),
        Reply::Error {
            id: id(4),
            kind: ErrorKind::UnknownOutcome,
            message: message(ErrorKind::UnknownOutcome).unwrap()
        }
    );
    assert_eq!(h.tools.take_rollback(), None);

    h.root(&peer, 5);
    disconnect(peer);
    h.until(|tools| tools.rollback_queued());
    let rollback = h.tools.take_rollback().unwrap();
    assert_eq!(
        h.tools.reject_unsent(rollback).unwrap_err().kind(),
        io::ErrorKind::Other
    );
}

#[test]
fn the_commit_after_an_own_failed_statement_repeats_its_text() {
    let mut h = Harness::new();
    let (peer, _) = authenticated(&mut h);
    let tx = h.root(&peer, 2);
    send(
        &peer,
        Request::Data {
            id: id(3),
            op: protocol::decode(
                br#"{"type":"execute","statement":{"sql":"SELECT nope","params":[]}}"#,
            )
            .unwrap(),
            tx: Some(tx.clone()),
        },
    );
    let call = h.transaction(3);
    h.tools.transaction_dispatched(call.job).unwrap();
    let text = Message::try_from("no such column: nope".to_owned()).unwrap();
    h.tools
        .complete_transaction(
            call.job,
            TransactionResult::Rejected(ErrorKind::Invalid, Some(text.clone())),
        )
        .unwrap();
    let refused = |n| Reply::Error {
        id: id(n),
        kind: ErrorKind::Invalid,
        message: text.clone(),
    };
    assert_eq!(h.reply(&peer), refused(3));
    send(&peer, control(4, Operation::Commit { tx }));
    h.until(|tools| {
        tools
            .peers
            .iter()
            .any(|peer| peer.last == Some(id(4)) && peer.transaction_ready())
    });
    let Stream::Live(lease) = &h.observer else {
        panic!("expected lease")
    };
    // No job for storage: the manager replies at once.
    assert!(h.tools.take_transaction(lease).is_none());
    assert_eq!(h.reply(&peer), refused(4));
}
