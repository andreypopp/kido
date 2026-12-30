use std::io::{BufRead, BufReader, Read, Write};

use ko_wire::protocol::{
    decode,
    tools::{ServiceId, ServiceName, data::Watch},
};

use super::*;

fn fixture() -> (DataLink, PeerHandle, BufReader<UnixStream>) {
    let (parent, child) = UnixStream::pair().unwrap();
    parent.set_nonblocking(true).unwrap();
    child
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    child
        .set_write_timeout(Some(Duration::from_secs(2)))
        .unwrap();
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
    link.submit(
        peer,
        Operation::Unwatch { watch: watch() },
        super::super::super::until(FRAME_TIME).unwrap(),
    )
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
    let mut decision = [0];
    child.read_exact(&mut decision).unwrap();
    assert_eq!(decision, *b"-");
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::Cancelled,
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
    let mut decision = [0];
    child.read_exact(&mut decision).unwrap();
    assert_eq!(decision, *b"-");
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(
        matches!(read_request(&mut child), Request::Retire { peer: retired } if retired == peer.1)
    );
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::Cancelled,
        },
    );
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(link.take_completion().is_some());
    assert!(
        link.submit(peer, Operation::Unwatch { watch: watch() }, Instant::now())
            .is_err()
    );
}

#[test]
fn expired_grant_after_verification_discards_the_prepare() {
    use ko_sys::event::{Events, Mode, Poll};

    let (mut link, peer, mut child) = fixture();
    let now = Instant::now();
    let end = now.checked_add(Duration::from_millis(20)).unwrap();
    link.submit(peer, Operation::Unwatch { watch: watch() }, end)
        .unwrap();
    link.turn(now, |_| {
        let mut poll = Poll::new();
        let timer = poll.timer();
        poll.start(timer, end.saturating_duration_since(Instant::now()), None)?;
        poll.turn(Mode::Wait, &mut Events::default())?;
        assert!(Instant::now() >= end);
        Ok(Dispatch::Live)
    })
    .unwrap();
    assert!(matches!(read_request(&mut child), Request::Prepare { .. }));
    let mut decision = [0];
    child.read_exact(&mut decision).unwrap();
    assert_eq!(decision, *b"-");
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
            super::super::super::until(FRAME_TIME).unwrap(),
        )
        .unwrap();
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert!(matches!(
        link.active.as_ref().unwrap().state,
        State::Writing(..)
    ));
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
        let mut decision = [0];
        child.read_exact(&mut decision).unwrap();
        assert_eq!(decision, *b"-");
    });
    let end = super::super::super::until(FRAME_TIME).unwrap();
    while matches!(
        link.active.as_ref().unwrap().state,
        State::Writing(..) | State::Deciding { .. }
    ) {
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
fn cleanup_has_bounded_credit_while_another_peer_waits_for_a_grant() {
    let (mut link, peer, mut child) = fixture();
    let actor = link.peers.get(&peer).unwrap().clone();
    let other = link.open_peer(actor.clone()).unwrap();
    for _ in 2..PEERS {
        link.open_peer(actor.clone()).unwrap();
    }
    assert_eq!(
        link.open_peer(actor).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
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
    let mut escape = [0];
    child.read_exact(&mut escape).unwrap();
    assert_eq!(escape, *b"!");
    assert!(matches!(read_request(&mut child), Request::Retire { peer } if peer == other.1));
    assert!(!link.interest().writes());
}

#[test]
fn complete_prepare_does_not_keep_its_frame_deadline() {
    let (mut link, peer, mut child) = fixture();
    let now = Instant::now();
    let end = now.checked_add(ADMISSION_TIME).unwrap();
    link.submit(peer, Operation::Unwatch { watch: watch() }, end)
        .unwrap();
    link.turn(now, |_| Ok(Dispatch::Pending)).unwrap();
    read_request(&mut child);
    let later = now.checked_add(Duration::from_secs(11)).unwrap();
    link.turn(later, |_| Ok(Dispatch::Live)).unwrap();
    let mut decision = [0];
    child.read_exact(&mut decision).unwrap();
    assert_eq!(decision, *b"+");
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
fn tx_dispatch_rechecks_admission_after_blocked_decision() {
    let (mut link, _, mut child) = fixture();
    let key = NonZeroU64::MIN;
    let end = super::super::super::until(FRAME_TIME).unwrap();
    let receipt = link.submit_tx(key, TxOp::Commit, end).unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Pending))
        .unwrap();
    assert!(matches!(
        read_request(&mut child),
        Request::PrepareTx { sequence, key: sent, op: TxOp::Commit }
            if sequence == receipt.1 && sent == key
    ));
    let filler = [0; 8192];
    let mut filled = 0;
    for bytes in [&filler[..], &filler[..1]] {
        loop {
            assert!(Instant::now() < end);
            let count = frame::send(&link.stream, bytes).unwrap();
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
    let mut decision = [0];
    child.read_exact(&mut decision).unwrap();
    assert_eq!(decision, *b"-");
    reply(
        &mut child,
        Reply::Error {
            sequence: receipt.1,
            kind: Failure::Cancelled,
        },
    );
    link.turn(Instant::now(), |_| unreachable!()).unwrap();
    assert_eq!(link.take_dispatched(), None);
    let completion = link.take_tx_completion().unwrap();
    assert_eq!(completion.receipt, receipt);
    assert_eq!(completion.result.unwrap_err(), Failure::Cancelled);
    link.submit_tx(key, TxOp::Rollback, end).unwrap();
}

#[test]
fn tx_dispatch_precedes_and_preserves_known_commit_completion() {
    let (mut link, _, mut child) = fixture();
    let end = super::super::super::until(FRAME_TIME).unwrap();
    let receipt = link.submit_tx(NonZeroU64::MIN, TxOp::Commit, end).unwrap();
    link.turn(Instant::now(), |_| Ok(Dispatch::Live)).unwrap();
    read_request(&mut child);
    let mut decision = [0];
    child.read_exact(&mut decision).unwrap();
    assert_eq!(decision, *b"+");
    reply(
        &mut child,
        Reply::TxResult {
            sequence: receipt.1,
            outcome: TxResult::Committed,
        },
    );
    assert!(!link.receive_available().unwrap());
    assert!(link.take_tx_completion().is_none());
    assert_eq!(link.take_dispatched(), Some(receipt));
    assert_eq!(link.take_dispatched(), None);
    link.cancel(receipt).unwrap();
    assert!(link.receive_available().unwrap());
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
        },
    ];
    for wrong_reply in wrong_replies {
        let (mut link, _, mut child) = fixture();
        let end = super::super::super::until(FRAME_TIME).unwrap();
        let receipt = link.submit_tx(NonZeroU64::MIN, TxOp::Commit, end).unwrap();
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
