use std::io::{BufRead, BufReader, Read, Write};

use ko_wire::protocol::{
    decode,
    tools::{ServiceId, ServiceName, data::Watch},
};

use super::*;
use crate::ipc::GUARD;

fn fixture() -> (DataLink, PeerHandle, BufReader<UnixStream>) {
    let (parent, child) = UnixStream::pair().unwrap();
    parent.set_nonblocking(true).unwrap();
    child.set_read_timeout(Some(GUARD)).unwrap();
    child.set_write_timeout(Some(GUARD)).unwrap();
    let mut link = DataLink::new(parent).unwrap();
    let peer = link
        .open_peer(Service {
            id: ServiceId::try_from("00000000-0000-4000-8000-000000000000".to_owned()).unwrap(),
            name: ServiceName::try_from("example".to_owned()).unwrap(),
        })
        .unwrap();
    (link, peer, BufReader::new(child))
}

fn watch() -> Watch {
    NonZeroU64::MIN.into()
}

fn submit(link: &mut DataLink, peer: PeerHandle) -> Receipt {
    link.submit(peer, Operation::Unwatch { watch: watch() })
        .unwrap()
}

fn read_request(child: &mut BufReader<UnixStream>) -> Request {
    let mut bytes = Vec::new();
    child.read_until(b'\n', &mut bytes).unwrap();
    decode(&bytes).unwrap()
}

fn reply(child: &mut BufReader<UnixStream>, reply: Reply) {
    writeln!(child.get_mut(), "{}", ko_wire::protocol::json(&reply)).unwrap();
}

#[test]
fn pending_prepare_is_inert_and_discarded_on_revocation() {
    let (mut link, peer, mut child) = fixture();
    let receipt = submit(&mut link, peer);
    link.turn(Instant::now(), |r| {
        assert_eq!(r, receipt);
        Ok(Dispatch::Pending)
    })
    .unwrap();
    assert!(
        matches!(read_request(&mut child), Request::Prepare { sequence, .. } if sequence == receipt.1)
    );
    assert!(child.buffer().is_empty());
    assert!(!link.interest().writes());
    link.turn(Instant::now(), |_| Ok(Dispatch::Stale)).unwrap();
    assert!(matches!(read_request(&mut child), Request::Cancel { target } if target == receipt.1));
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::Cancelled,
            message: None,
        },
    );
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    let completion = link.take_completion().unwrap();
    assert_eq!(completion.receipt, receipt);
    assert!(matches!(completion.result, Err(Failure::Cancelled)));
    assert!(link.take_completion().is_none());
}

#[test]
fn loss_classifies_the_dispatch_boundary() {
    for (dispatch, expected) in [
        (Dispatch::Pending, Failure::Cancelled),
        (Dispatch::Live, Failure::UnknownOutcome),
    ] {
        let (mut link, peer, child) = fixture();
        let receipt = submit(&mut link, peer);
        link.turn(Instant::now(), |_| Ok(dispatch)).unwrap();
        drop(child);
        assert!(link.turn(Instant::now(), |_| unreachable!()).is_err());
        let completion = link.take_completion().unwrap();
        assert_eq!(completion.receipt, receipt);
        assert_eq!(completion.result.unwrap_err(), expected);
        assert!(link.take_completion().is_none());
    }
}

#[test]
fn retirement_drains_after_discard_without_reusing_peer() {
    let (mut link, peer, mut child) = fixture();
    let receipt = submit(&mut link, peer);
    link.turn(Instant::now(), |_| Ok(Dispatch::Pending))
        .unwrap();
    read_request(&mut child);
    link.retire_peer(peer).unwrap();
    assert!(link.interest().writes());
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(
        matches!(read_request(&mut child), Request::Retire { peer: retired } if retired == peer.1)
    );
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::Cancelled,
            message: None,
        },
    );
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(link.take_completion().is_some());
    assert!(
        link.submit(peer, Operation::Unwatch { watch: watch() })
            .is_err()
    );
}

#[test]
fn cancelled_prefix_finishes_inert_before_the_discard_byte() {
    use ko_wire::protocol::tools::data::Statement;

    let (mut link, peer, mut child) = fixture();
    let sql = "x".repeat(16_384);
    let receipt = link
        .submit(
            peer,
            Operation::Execute {
                statement: Statement {
                    sql: sql.clone(),
                    params: Vec::new(),
                },
            },
        )
        .unwrap();
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(matches!(link.jobs[&receipt].state, State::Writing));
    link.cancel(receipt).unwrap();
    let drain = std::thread::spawn(move || {
        let Request::Prepare {
            op: Operation::Execute { statement },
            ..
        } = read_request(&mut child)
        else {
            panic!("expected Prepare")
        };
        assert_eq!(statement.sql, sql);
        assert!(
            matches!(read_request(&mut child), Request::Cancel { target } if target == receipt.1)
        );
    });
    let end = super::super::super::until(FRAME_TIME).unwrap();
    while link.interest().writes() {
        use ko_sys::fd::{Waited, Want, wait};
        let left = super::super::super::remaining(end).unwrap();
        assert_eq!(
            wait(link.as_fd(), Want::Write, None, Some(left)).unwrap(),
            Waited::Ready
        );
        link.turn(Instant::now(), |_| unreachable!()).unwrap();
    }
    drain.join().unwrap();
}

#[test]
fn a_retire_passes_a_prepared_job_that_waits_for_a_grant() {
    let (mut link, peer, mut child) = fixture();
    let actor = link.peers.get(&peer).unwrap().clone().unwrap();
    let other = link.open_peer(actor.clone()).unwrap();
    for _ in 2..PEERS {
        link.open_peer(actor.clone()).unwrap();
    }
    assert_eq!(
        link.open_peer(actor).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    // The supervisor's peer takes no place of a client.
    link.open_own_peer().unwrap();
    let receipt = submit(&mut link, peer);
    link.turn(Instant::now(), |_| Ok(Dispatch::Pending))
        .unwrap();
    read_request(&mut child);
    link.retire_peer(other).unwrap();
    link.retire_peer(other).unwrap();
    assert!(link.interest().writes());
    link.turn(Instant::now(), |r| {
        assert_eq!(r, receipt);
        Ok(Dispatch::Pending)
    })
    .unwrap();
    assert!(matches!(read_request(&mut child), Request::Retire { peer } if peer == other.1));
    assert!(!link.interest().writes());
}

#[test]
fn unknown_outcome_can_only_come_from_local_link_loss() {
    let (mut link, peer, mut child) = fixture();
    let receipt = submit(&mut link, peer);
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::UnknownOutcome,
            message: None,
        },
    );
    assert_eq!(
        link.turn(Instant::now(), |_| unreachable!())
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    let completion = link.take_completion().unwrap();
    assert_eq!(completion.receipt, receipt);
    assert_eq!(completion.result.unwrap_err(), Failure::UnknownOutcome);
    assert!(link.take_completion().is_none());
}

#[test]
fn a_cancel_behind_a_partly_written_go_follows_it() {
    let (mut link, _, mut child) = fixture();
    let receipt = link
        .submit_tx(NonZeroU64::MIN, TxOp::Begin { read_only: false })
        .unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Pending))
        .unwrap();
    read_request(&mut child);
    let end = super::super::super::until(FRAME_TIME).unwrap();
    let filler = [b' '; 8192];
    let mut filled = 0;
    for bytes in [&filler[..], &filler[..1]] {
        loop {
            assert!(Instant::now() < end);
            let count = match ko_sys::sock::send(link.as_fd(), bytes) {
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => 0,
                Err(error) => panic!("{error}"),
            };
            filled += count;
            if count == 0 {
                break;
            }
        }
    }
    // Room for a part of one `go` only.
    let mut part = [0; 8];
    child.read_exact(&mut part).unwrap();
    link.turn(Instant::now(), |r| {
        Ok(if r == receipt {
            Dispatch::Live
        } else {
            Dispatch::Pending
        })
    })
    .unwrap();
    assert_eq!(link.take_dispatched(), Some(receipt));
    link.cancel(receipt).unwrap();
    child.read_exact(&mut vec![0; filled - part.len()]).unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Pending))
        .unwrap();
    assert!(matches!(read_request(&mut child), Request::Go { sequence } if sequence == receipt.1));
    assert!(matches!(read_request(&mut child), Request::Cancel { target } if target == receipt.1));
}

#[test]
fn tx_dispatch_rechecks_admission_after_a_blocked_go() {
    let (mut link, _, mut child) = fixture();
    let key = NonZeroU64::MIN;
    let receipt = link.submit_tx(key, TxOp::Commit).unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Pending))
        .unwrap();
    assert!(matches!(
        read_request(&mut child),
        Request::PrepareTx { sequence, key: sent, op: TxOp::Commit }
            if sequence == receipt.1 && sent == key
    ));
    let end = super::super::super::until(FRAME_TIME).unwrap();
    let filler = [0; 8192];
    let mut filled = 0;
    for bytes in [&filler[..], &filler[..1]] {
        loop {
            assert!(Instant::now() < end);
            let count = match ko_sys::sock::send(link.as_fd(), bytes) {
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => 0,
                Err(error) => panic!("{error}"),
            };
            filled += count;
            if count == 0 {
                break;
            }
        }
    }
    link.turn(Instant::now(), |r| {
        assert_eq!(r, receipt);
        Ok(Dispatch::Live)
    })
    .unwrap();
    assert_eq!(link.take_dispatched(), None);
    child.read_exact(&mut vec![0; filled]).unwrap();
    link.turn(Instant::now(), |r| {
        assert_eq!(r, receipt);
        Ok(Dispatch::Stale)
    })
    .unwrap();
    assert!(matches!(read_request(&mut child), Request::Cancel { target } if target == receipt.1));
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::Cancelled,
            message: None,
        },
    );
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert_eq!(link.take_dispatched(), None);
    let completion = link.take_tx_completion().unwrap();
    assert_eq!(completion.receipt, receipt);
    assert_eq!(completion.result.unwrap_err(), Failure::Cancelled);
    link.submit_tx(key, TxOp::Rollback).unwrap();
}

#[test]
fn tx_dispatch_precedes_and_preserves_known_commit_completion() {
    let (mut link, _, mut child) = fixture();
    let receipt = link.submit_tx(NonZeroU64::MIN, TxOp::Commit).unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    read_request(&mut child);
    assert!(matches!(read_request(&mut child), Request::Go { sequence } if sequence == receipt.1));
    reply(
        &mut child,
        Reply::TxResult {
            sequence: receipt.1,
            outcome: TxResult::Committed,
        },
    );
    assert!(link.receive_available().unwrap());
    // The dispatch comes first.
    assert!(link.take_tx_completion().is_none());
    assert_eq!(link.take_dispatched(), Some(receipt));
    assert_eq!(link.take_dispatched(), None);
    link.cancel(receipt).unwrap();
    link.fail();
    assert!(link.take_completion().is_none());
    let completion = link.take_tx_completion().unwrap();
    assert_eq!(completion.receipt, receipt);
    assert!(matches!(completion.result, Ok(TxResult::Committed)));
    assert!(link.take_tx_completion().is_none());
}

#[test]
fn tx_wrong_reply_after_dispatch_is_unknown() {
    let wrong_replies: [fn(NonZeroU64) -> Reply; 3] = [
        |sequence| Reply::TxResult {
            sequence,
            outcome: TxResult::RolledBack,
        },
        |_| Reply::TxResult {
            sequence: NonZeroU64::MAX,
            outcome: TxResult::Committed,
        },
        |sequence| Reply::Error {
            sequence,
            kind: Failure::Cancelled,
            message: None,
        },
    ];
    for wrong_reply in wrong_replies {
        let (mut link, _, mut child) = fixture();
        let receipt = link.submit_tx(NonZeroU64::MIN, TxOp::Commit).unwrap();
        link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
        assert_eq!(link.take_dispatched(), Some(receipt));
        reply(&mut child, wrong_reply(receipt.1));
        assert_eq!(
            link.turn(Instant::now(), |_| unreachable!())
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        let completion = link.take_tx_completion().unwrap();
        assert_eq!(completion.receipt, receipt);
        assert_eq!(completion.result.unwrap_err(), Failure::UnknownOutcome);
        assert!(link.take_tx_completion().is_none());
    }
}

#[test]
fn replayed_completion_fails_the_link() {
    let (mut link, peer, mut child) = fixture();
    let receipt = submit(&mut link, peer);
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    let terminal = || Reply::Result {
        sequence: receipt.1,
        outcome: Outcome::Unwatched { watch: watch() },
    };
    reply(&mut child, terminal());
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(link.take_completion().unwrap().result.is_ok());
    reply(&mut child, terminal());
    assert!(link.turn(Instant::now(), |_| unreachable!()).is_err());
    assert!(link.take_completion().is_none());
}

#[test]
fn an_idle_link_sends_no_ping_and_a_missing_pong_fails_it() {
    use ko_sys::fd::{Want, wait};

    let (mut link, peer, mut child) = fixture();
    link.heartbeat(Duration::from_millis(20), Duration::from_millis(100));
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert_eq!(link.deadline(), None);
    let receipt = submit(&mut link, peer);
    let start = Instant::now();
    let error = loop {
        if let Err(error) = link.turn(Instant::now(), |_| Ok(Dispatch::Live)) {
            break error;
        }
        assert!(start.elapsed() < GUARD);
        let left = link
            .deadline()
            .unwrap()
            .saturating_duration_since(Instant::now());
        wait(link.as_fd(), Want::Read, None, Some(left)).unwrap();
    };
    assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    assert!(start.elapsed() >= Duration::from_millis(100));
    assert!(matches!(read_request(&mut child), Request::Prepare { .. }));
    assert!(matches!(read_request(&mut child), Request::Go { .. }));
    assert!(matches!(read_request(&mut child), Request::Ping { .. }));
    let completion = link.take_completion().unwrap();
    assert_eq!(completion.receipt, receipt);
    assert_eq!(completion.result.unwrap_err(), Failure::UnknownOutcome);
}

#[test]
fn the_pong_time_starts_when_a_ping_is_sent() {
    let (mut link, peer, mut child) = fixture();
    submit(&mut link, peer);
    let start = Instant::now();
    let at = |seconds| start + Duration::from_secs(seconds);
    link.turn(start, |_| Ok(Dispatch::Live)).unwrap();
    // The supervisor was stopped for a minute: it asks before it judges.
    link.turn(at(60), |_| unreachable!()).unwrap();
    assert!(matches!(read_request(&mut child), Request::Prepare { .. }));
    assert!(matches!(read_request(&mut child), Request::Go { .. }));
    assert!(matches!(read_request(&mut child), Request::Ping { .. }));
    link.turn(at(89), |_| unreachable!()).unwrap();
    let error = link.turn(at(90), |_| unreachable!()).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::TimedOut);
}

#[test]
fn unfinished_requests_use_the_capacity_until_they_end_or_park() {
    let (mut link, peer, mut child) = fixture();
    link.limit = 1;
    let next_op = Operation::Next {
        watch: watch(),
        after: None,
    };
    let next = link.submit(peer, next_op).unwrap();
    assert!(!link.capacity());
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    assert!(!link.capacity());
    let unwatch = Operation::Unwatch { watch: watch() };
    let refused = link.submit(peer, unwatch.clone()).unwrap_err();
    assert_eq!(refused.kind(), io::ErrorKind::WouldBlock);
    let rollback = link.submit_tx(NonZeroU64::MIN, TxOp::Rollback).unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    reply(&mut child, Reply::Parked { sequence: next.1 });
    reply(
        &mut child,
        Reply::TxResult {
            sequence: rollback.1,
            outcome: TxResult::RolledBack,
        },
    );
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    assert!(link.capacity());
    let second = link.submit(peer, unwatch).unwrap();
    assert!(!link.capacity());
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    reply(
        &mut child,
        Reply::Error {
            sequence: second.1,
            kind: Failure::Invalid,
            message: None,
        },
    );
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    assert!(link.capacity());
}

fn write_of(receipt: Receipt) -> Reply {
    Reply::Write {
        sequence: receipt.1,
        owner: ko_wire::protocol::decode(
            br#"{"id":"00000000-0000-4000-8000-000000000001","name":"notes"}"#,
        )
        .unwrap(),
        change: ko_wire::protocol::tools::data::TableChange {
            table: "Note".to_owned(),
            columns: vec!["id".to_owned()],
            rows: Vec::new(),
        },
    }
}

#[test]
fn a_write_for_a_job_which_cannot_write_fails_the_link() {
    let (mut link, peer, mut child) = fixture();
    let receipt = submit(&mut link, peer);
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    reply(&mut child, write_of(receipt));
    assert_eq!(
        link.turn(Instant::now(), |_| unreachable!())
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    assert!(link.take_write().is_none());
}

#[test]
fn a_settle_after_the_end_sends_nothing() {
    let (mut link, _, mut child) = fixture();
    let receipt = link.submit_tx(NonZeroU64::MIN, TxOp::Commit).unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    assert_eq!(link.take_dispatched(), Some(receipt));
    read_request(&mut child);
    read_request(&mut child);
    reply(&mut child, write_of(receipt));
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert_eq!(link.take_write().unwrap().receipt, receipt);
    link.settle(receipt, None);
    assert!(link.interest().writes());
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(matches!(
        read_request(&mut child),
        Request::Settle { refused: None, .. }
    ));
    reply(
        &mut child,
        Reply::TxResult {
            sequence: receipt.1,
            outcome: TxResult::Committed,
        },
    );
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(link.take_tx_completion().is_some());
    link.settle(receipt, None);
    assert!(!link.interest().writes());
}

fn notes() -> Service {
    ko_wire::protocol::decode(br#"{"id":"00000000-0000-4000-8000-000000000001","name":"notes"}"#)
        .unwrap()
}

fn call_of(receipt: Receipt) -> Reply {
    Reply::Call {
        sequence: receipt.1,
        caller: notes(),
        owner: notes(),
        function: "ids".to_owned(),
        args: Vec::new(),
    }
}

fn select(link: &mut DataLink, peer: PeerHandle) -> Receipt {
    let statement = ko_wire::protocol::decode(br#"{"sql":"SELECT 1","params":[]}"#).unwrap();
    link.submit(peer, Operation::Execute { statement }).unwrap()
}

#[test]
fn a_call_for_a_job_which_cannot_call_fails_the_link() {
    for sent in [false, true] {
        let (mut link, peer, mut child) = fixture();
        // A sent job which runs no statement, and an execute which is not sent.
        let receipt = if sent {
            submit(&mut link, peer)
        } else {
            select(&mut link, peer)
        };
        let dispatch = if sent {
            Dispatch::Live
        } else {
            Dispatch::Pending
        };
        link.turn(Instant::now(), |_| Ok(dispatch)).unwrap();
        reply(&mut child, call_of(receipt));
        assert_eq!(
            link.turn(Instant::now(), |_| Ok(dispatch))
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData,
            "{sent}"
        );
        assert!(link.take_call().is_none());
    }
}

#[test]
fn the_end_of_a_job_removes_its_call() {
    let (mut link, peer, mut child) = fixture();
    let receipt = select(&mut link, peer);
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    reply(&mut child, call_of(receipt));
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::Cancelled,
            message: None,
        },
    );
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(link.take_completion().is_some());
    assert!(link.take_call().is_none());
    let rows = ko_wire::protocol::decode(br#"{"columns":[],"rows":[]}"#).unwrap();
    link.called(receipt, Ok(rows));
    assert!(!link.interest().writes());
}
