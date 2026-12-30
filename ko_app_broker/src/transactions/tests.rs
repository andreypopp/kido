use super::*;

type Manager = Transactions<u32, u32>;

fn invocation(n: u32) -> InvocationId {
    InvocationId::try_from(format!("{n:032x}")).unwrap()
}

fn dispatch(tx: &mut Manager, job: Job, now: Instant) {
    assert!(tx.current(job, now));
    assert_eq!(tx.dispatched(job), Ok(()));
    assert!(!tx.current(job, now));
}

fn open(tx: &mut Manager, owner: u32, now: Instant) -> (Job, Handle) {
    let begin = tx.begin(owner, 1, None, now).unwrap();
    (begin, begun(tx, begin, 1, now))
}

fn begun(tx: &mut Manager, begin: Job, expected: u32, now: Instant) -> Handle {
    dispatch(tx, begin, now);
    let effects: [_; 1] = tx
        .acknowledge(begin, Ack::Began)
        .unwrap()
        .try_into()
        .unwrap();
    let [
        Effect::Reply {
            ticket,
            outcome: Ok(Reply::Begun(handle)),
        },
    ] = effects
    else {
        panic!("expected root handle");
    };
    assert_eq!(ticket, expected);
    handle
}

fn rollback(effects: Vec<Effect<u32>>, root: NonZeroU64) -> Job {
    let effects: [_; 1] = effects.try_into().unwrap();
    let [Effect::Storage(job)] = effects else {
        panic!("expected one rollback");
    };
    assert_eq!(job.key(), root);
    assert_eq!(job.operation(), Operation::Rollback);
    job
}

#[test]
fn todo_calls_calendar_and_only_the_current_frame_can_work() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, todo) = open(&mut tx, 1, now);
    let call = invocation(1);
    let calendar = tx.enter(1, &todo, 2, call.clone()).unwrap();
    assert_ne!(todo, calendar);
    assert_eq!(tx.execute(1, &todo, 2), Err(Error::Inactive));
    assert_eq!(tx.execute(3, &calendar, 2), Err(Error::Inactive));
    assert_eq!(tx.fail(3, &calendar), []);
    assert_eq!(tx.veto_commit(2, &calendar), []);
    assert_eq!(tx.veto_commit(3, &todo), []);
    assert_eq!(tx.fail_active(1, &todo), []);
    assert_eq!(tx.fail_active(3, &calendar), []);
    assert_eq!(tx.commit(2, &calendar, 2), Err(Error::Inactive));
    assert_eq!(tx.rollback(2, &calendar, 2), Err(Error::Inactive));

    let insert = tx.execute(2, &calendar, 2).unwrap();
    assert_eq!(insert.key(), begin.key());
    assert_eq!(
        tx.acknowledge(insert, Ack::Executed),
        Err(Error::UnexpectedAck)
    );
    dispatch(&mut tx, insert, now);
    assert_eq!(tx.dispatched(insert), Err(Error::Inactive));
    assert_eq!(
        tx.acknowledge(insert, Ack::Executed),
        Ok(vec![Effect::Reply {
            ticket: 2,
            outcome: Ok(Reply::Executed),
        }])
    );
    assert_eq!(tx.leave(1, &todo, &call), Ok(()));

    let next_call = invocation(2);
    let next_calendar = tx.enter(1, &todo, 2, next_call.clone()).unwrap();
    assert_ne!(calendar, next_calendar);
    assert_eq!(tx.leave(1, &todo, &call), Err(Error::Inactive));
    assert_eq!(tx.execute(2, &calendar, 3), Err(Error::Inactive));
    assert_eq!(tx.leave(1, &todo, &next_call), Ok(()));
    let update = tx.execute(1, &todo, 3).unwrap();
    dispatch(&mut tx, update, now);
    assert_eq!(
        tx.acknowledge(insert, Ack::Executed),
        Err(Error::UnexpectedAck)
    );
    assert_eq!(
        tx.acknowledge(update, Ack::Executed),
        Ok(vec![Effect::Reply {
            ticket: 3,
            outcome: Ok(Reply::Executed),
        }])
    );
    let commit = tx.commit(1, &todo, 4).unwrap();
    dispatch(&mut tx, commit, now);
    assert_eq!(
        tx.acknowledge(commit, Ack::Committed),
        Ok(vec![Effect::Reply {
            ticket: 4,
            outcome: Ok(Reply::Committed),
        }])
    );
}

#[test]
fn depth_limit_counts_root_and_does_not_enlist_rejected_callee() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (_begin, mut handle) = open(&mut tx, 1, now);
    for peer in 1..32 {
        handle = tx
            .enter(
                peer,
                &handle,
                peer.checked_add(1).unwrap(),
                invocation(peer),
            )
            .unwrap();
    }
    assert_eq!(
        tx.enter(32, &handle, 33, invocation(32)),
        Err(Error::MustAbort)
    );
    assert_eq!(tx.disconnect(33), []);
    assert_eq!(tx.execute(32, &handle, 2), Err(Error::Inactive));
    let effects = tx.fail(32, &handle);
    assert_eq!(effects.len(), 32);
}

#[test]
fn returned_participant_disconnect_invalidates_once() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1, now);
    let call = invocation(1);
    tx.enter(1, &handle, 2, call.clone()).unwrap();
    tx.leave(1, &handle, &call).unwrap();
    assert_eq!(tx.disconnect(3), []);
    let job = rollback(tx.disconnect(2), begin.key());
    assert_eq!(tx.cancel_invocation(&call), []);
    assert_eq!(tx.disconnect(1), []);
    assert_eq!(tx.execute(1, &handle, 2), Err(Error::Inactive));
    dispatch(&mut tx, job, now);
    assert_eq!(tx.acknowledge(job, Ack::RolledBack), Ok(vec![]));
}

#[test]
fn nested_failure_drains_execution_then_rolls_back() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1, now);
    let middle_call = invocation(1);
    let middle = tx.enter(1, &handle, 2, middle_call.clone()).unwrap();
    let inner_call = invocation(2);
    let inner = tx.enter(2, &middle, 3, inner_call.clone()).unwrap();
    let execute = tx.execute(3, &inner, 2).unwrap();
    dispatch(&mut tx, execute, now);

    assert_eq!(
        tx.cancel_invocation(&middle_call),
        vec![
            Effect::Interrupt {
                invocation: inner_call.clone()
            },
            Effect::Interrupt {
                invocation: middle_call
            },
            Effect::Reply {
                ticket: 2,
                outcome: Err(Error::Aborted)
            },
        ]
    );
    assert_eq!(tx.cancel_invocation(&inner_call), []);
    assert_eq!(tx.leave(2, &middle, &inner_call), Err(Error::Inactive));
    let job = rollback(tx.acknowledge(execute, Ack::Executed).unwrap(), begin.key());
    assert_eq!(
        tx.acknowledge(execute, Ack::Executed),
        Err(Error::UnexpectedAck)
    );
    dispatch(&mut tx, job, now);
    assert_eq!(tx.acknowledge(job, Ack::RolledBack), Ok(vec![]));
}

#[test]
fn rejected_statement_already_closed_by_storage() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1, now);
    let execute = tx.execute(1, &handle, 2).unwrap();
    dispatch(&mut tx, execute, now);
    assert_eq!(
        tx.acknowledge(execute, Ack::ExecuteRejected),
        Ok(vec![Effect::Reply {
            ticket: 2,
            outcome: Err(Error::Storage),
        }])
    );
    assert_eq!(tx.commit(1, &handle, 3), Err(Error::Inactive));
    let replace = tx.begin(1, 4, None, now).unwrap();
    assert!(replace.key() > begin.key());
}

#[test]
fn owning_invocation_cancels_staged_begin_without_storage_work() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let owner = invocation(1);
    let job = tx.begin(1, 1, Some(owner.clone()), now).unwrap();
    assert_eq!(tx.cancel_invocation(&invocation(2)), []);
    assert_eq!(
        tx.cancel_invocation(&owner),
        vec![Effect::Reply {
            ticket: 1,
            outcome: Err(Error::Cancelled),
        }]
    );
    assert!(!tx.current(job, now));
    assert_eq!(tx.dispatched(job), Err(Error::Inactive));
    assert_eq!(tx.acknowledge(job, Ack::Began), Err(Error::UnexpectedAck));
}

#[test]
fn cancelled_staged_execution_and_commit_never_dispatch() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1, now);
    let execute = tx.execute(1, &handle, 2).unwrap();
    let another_begin = tx.begin(2, 3, None, now).unwrap();
    let another = begun(&mut tx, another_begin, 3, now);
    let commit = tx.commit(2, &another, 4).unwrap();
    for (job, ticket, root) in [(execute, 2, begin.key()), (commit, 4, another_begin.key())] {
        let effects = tx.cancel_request(ticket);
        let effects: [_; 2] = effects.try_into().unwrap();
        let [reply, Effect::Storage(rollback)] = effects else {
            panic!("expected cancellation and rollback");
        };
        assert_eq!(
            reply,
            Effect::Reply {
                ticket,
                outcome: Err(Error::Cancelled)
            }
        );
        assert_eq!(rollback.key(), root);
        assert_eq!(rollback.operation(), Operation::Rollback);
        assert_eq!(tx.dispatched(job), Err(Error::Inactive));
        dispatch(&mut tx, rollback, now);
        assert_eq!(tx.acknowledge(rollback, Ack::RolledBack), Ok(vec![]));
    }
}

#[test]
fn deadlines_cover_start_execution_and_irrevocable_commit() {
    let now = Instant::now();
    let deadline = now.checked_add(Duration::from_secs(30)).unwrap();
    let mut tx = Manager::new();
    let start = tx.begin(3, 10, None, now).unwrap();
    assert_eq!(start.operation(), Operation::Begin);
    assert_eq!(start.deadline(), deadline);
    dispatch(&mut tx, start, now);
    let (_, exec_handle) = open(&mut tx, 2, now);
    let execute = tx.execute(2, &exec_handle, 20).unwrap();
    dispatch(&mut tx, execute, now);
    let (_, commit_handle) = open(&mut tx, 1, now);
    let commit = tx.commit(1, &commit_handle, 30).unwrap();
    dispatch(&mut tx, commit, now);
    let staged = tx.begin(4, 40, None, now).unwrap();
    assert_eq!(tx.deadline(), Some(deadline));
    assert!(!tx.due(now));
    assert!(tx.due(deadline));
    assert!(!tx.current(staged, deadline));
    assert_eq!(
        tx.expire(deadline),
        vec![
            Effect::Reply {
                ticket: 10,
                outcome: Err(Error::Aborted)
            },
            Effect::Reply {
                ticket: 20,
                outcome: Err(Error::Aborted)
            },
            Effect::Reply {
                ticket: 40,
                outcome: Err(Error::Cancelled)
            },
        ]
    );
    assert_eq!(tx.deadline(), None);
    assert_eq!(tx.disconnect(1), []);
    assert_eq!(tx.cancel_request(30), []);
    assert_eq!(tx.veto_commit(1, &commit_handle), []);
    assert_eq!(
        tx.acknowledge(commit, Ack::Committed),
        Ok(vec![Effect::Reply {
            ticket: 30,
            outcome: Ok(Reply::Committed)
        }]),
    );
    let rollback_begin = rollback(tx.acknowledge(start, Ack::Began).unwrap(), start.key());
    let rollback_exec = rollback(
        tx.acknowledge(execute, Ack::Executed).unwrap(),
        execute.key(),
    );
    for job in [rollback_begin, rollback_exec] {
        dispatch(&mut tx, job, deadline);
        assert_eq!(tx.acknowledge(job, Ack::RolledBack), Ok(vec![]));
    }
}

#[test]
fn slots_stay_reserved_until_matching_proof_of_close() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1, now);
    for ticket in 2..=8 {
        tx.begin(ticket, ticket, None, now).unwrap();
    }
    let job = rollback(tx.fail(1, &handle), begin.key());
    assert_eq!(tx.begin(9, 9, None, now), Err(Error::Busy));
    assert_eq!(
        tx.acknowledge(job, Ack::RolledBack),
        Err(Error::UnexpectedAck)
    );
    dispatch(&mut tx, job, now);
    assert_eq!(
        tx.acknowledge(job, Ack::Committed),
        Err(Error::UnexpectedAck)
    );
    assert_eq!(tx.begin(9, 9, None, now), Err(Error::Busy));
    assert_eq!(tx.acknowledge(job, Ack::RolledBack), Ok(vec![]));
    let replacement = tx.begin(9, 9, None, now).unwrap();
    assert_eq!(replacement.key().get(), 9);
    assert_eq!(
        tx.acknowledge(job, Ack::RolledBack),
        Err(Error::UnexpectedAck)
    );
    assert_eq!(tx.begin(10, 10, None, now), Err(Error::Busy));
    dispatch(&mut tx, replacement, now);
    assert_eq!(
        tx.acknowledge(replacement, Ack::BeginRefused),
        Ok(vec![Effect::Reply {
            ticket: 9,
            outcome: Err(Error::Storage),
        }])
    );
    assert_eq!(tx.begin(10, 10, None, now).unwrap().key().get(), 10);
}

#[test]
fn unconfirmed_end_is_fatal_and_does_not_release_slot() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1, now);
    let job = tx.rollback(1, &handle, 9).unwrap();
    dispatch(&mut tx, job, now);
    assert_eq!(
        tx.acknowledge(job, Ack::Unconfirmed),
        Ok(vec![
            Effect::Unconfirmed(begin.root),
            Effect::Reply {
                ticket: 9,
                outcome: Err(Error::UnknownOutcome)
            },
        ])
    );
    assert_eq!(
        tx.acknowledge(job, Ack::EndRejected),
        Err(Error::UnexpectedAck)
    );
    for ticket in 2..=8 {
        tx.begin(ticket, ticket, None, now).unwrap();
    }
    assert_eq!(tx.begin(10, 10, None, now), Err(Error::Busy));
}

#[test]
fn premature_return_requires_exact_parent_and_unwinds_on_failure() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, root) = open(&mut tx, 1, now);
    let outer = invocation(1);
    let child = tx.enter(1, &root, 2, outer.clone()).unwrap();
    let inner = invocation(2);
    tx.enter(2, &child, 3, inner.clone()).unwrap();
    assert_eq!(tx.leave(4, &root, &outer), Err(Error::Inactive));
    assert_eq!(tx.leave(1, &root, &outer), Err(Error::MustAbort));
    assert_eq!(tx.fail(4, &root), []);
    let [first, second, storage]: [_; 3] = tx.fail(1, &root).try_into().unwrap();
    assert_eq!(first, Effect::Interrupt { invocation: inner });
    assert_eq!(second, Effect::Interrupt { invocation: outer });
    let job = rollback(vec![storage], begin.key());
    assert_eq!(tx.fail(1, &root), []);
    assert!(tx.current(job, now));
}

#[test]
fn participant_limit_applies_after_children_return() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, root) = open(&mut tx, 1, now);
    for peer in 2..=128 {
        let call = invocation(peer);
        tx.enter(1, &root, peer, call.clone()).unwrap();
        tx.leave(1, &root, &call).unwrap();
    }
    let repeat = invocation(129);
    tx.enter(1, &root, 2, repeat.clone()).unwrap();
    tx.leave(1, &root, &repeat).unwrap();
    assert_eq!(
        tx.enter(1, &root, 129, invocation(130)),
        Err(Error::MustAbort)
    );
    assert_eq!(tx.cancel_invocation(&repeat), []);
    let job = rollback(tx.fail(1, &root), begin.key());
    assert!(tx.current(job, now));
}

#[test]
fn reject_unsent_is_not_proof_of_sql_close() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, root) = open(&mut tx, 1, now);
    let job = tx.commit(1, &root, 2).unwrap();
    assert_eq!(job.deadline(), begin.deadline());
    let [reply, storage]: [_; 2] = tx.reject_unsent(job).unwrap().try_into().unwrap();
    assert_eq!(
        reply,
        Effect::Reply {
            ticket: 2,
            outcome: Err(Error::Cancelled)
        }
    );
    let cleanup = rollback(vec![storage], begin.key());
    assert_eq!(tx.reject_unsent(job), Ok(vec![]));
    assert_eq!(
        tx.acknowledge(job, Ack::EndRejected),
        Err(Error::UnexpectedAck)
    );
    assert_eq!(
        tx.reject_unsent(cleanup),
        Ok(vec![Effect::Unconfirmed(begin.root)])
    );
    assert!(!tx.current(cleanup, now));
}

#[test]
fn statement_rejection_unwinds_child_without_second_sql_end() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (_, root) = open(&mut tx, 1, now);
    let call = invocation(1);
    let child = tx.enter(1, &root, 2, call.clone()).unwrap();
    let job = tx.execute(2, &child, 2).unwrap();
    dispatch(&mut tx, job, now);
    assert_eq!(
        tx.acknowledge(job, Ack::ExecuteRejected),
        Ok(vec![
            Effect::Interrupt { invocation: call },
            Effect::Reply {
                ticket: 2,
                outcome: Err(Error::Storage)
            },
        ])
    );
    assert_eq!(tx.commit(1, &root, 3), Err(Error::Inactive));
    assert_eq!(
        tx.acknowledge(job, Ack::ExecuteRejected),
        Err(Error::UnexpectedAck)
    );
}

#[test]
fn premature_return_during_execution_cannot_resume_after_ack() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin, root) = open(&mut tx, 1, now);
    let call = invocation(1);
    let child = tx.enter(1, &root, 2, call.clone()).unwrap();
    let job = tx.execute(2, &child, 2).unwrap();
    dispatch(&mut tx, job, now);
    assert_eq!(tx.leave(1, &root, &call), Err(Error::MustAbort));
    let [interrupt, storage, reply]: [_; 3] = tx
        .acknowledge(job, Ack::Executed)
        .unwrap()
        .try_into()
        .unwrap();
    assert_eq!(
        interrupt,
        Effect::Interrupt {
            invocation: call.clone()
        }
    );
    assert_eq!(
        reply,
        Effect::Reply {
            ticket: 2,
            outcome: Err(Error::Aborted)
        }
    );
    assert_eq!(tx.leave(1, &root, &call), Err(Error::Inactive));
    assert_eq!(tx.commit(1, &root, 3), Err(Error::Inactive));
    let cleanup = rollback(vec![storage], begin.key());
    dispatch(&mut tx, cleanup, now);
    assert_eq!(tx.acknowledge(cleanup, Ack::RolledBack), Ok(vec![]));
}

#[test]
fn successful_owning_return_preserves_only_dispatched_commit() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let staged_owner = invocation(1);
    let staged_begin = tx.begin(1, 1, Some(staged_owner.clone()), now).unwrap();
    assert_eq!(
        tx.finish_invocation(&staged_owner),
        vec![Effect::Reply {
            ticket: 1,
            outcome: Err(Error::Cancelled)
        }]
    );
    assert!(!tx.current(staged_begin, now));
    let staged_begin = tx.begin(1, 2, Some(staged_owner.clone()), now).unwrap();
    let staged = begun(&mut tx, staged_begin, 2, now);
    let staged_commit = tx.commit(1, &staged, 3).unwrap();
    let [reply, storage]: [_; 2] = tx.finish_invocation(&staged_owner).try_into().unwrap();
    assert_eq!(
        reply,
        Effect::Reply {
            ticket: 3,
            outcome: Err(Error::Cancelled)
        }
    );
    assert!(!tx.current(staged_commit, now));
    let cleanup = rollback(vec![storage], staged_begin.key());
    dispatch(&mut tx, cleanup, now);
    assert_eq!(tx.acknowledge(cleanup, Ack::RolledBack), Ok(vec![]));

    let sent_owner = invocation(2);
    let sent_begin = tx.begin(2, 4, Some(sent_owner.clone()), now).unwrap();
    let sent = begun(&mut tx, sent_begin, 4, now);
    let sent_commit = tx.commit(2, &sent, 5).unwrap();
    dispatch(&mut tx, sent_commit, now);
    assert_eq!(tx.finish_invocation(&sent_owner), []);
    assert_eq!(
        tx.acknowledge(sent_commit, Ack::Committed),
        Ok(vec![Effect::Reply {
            ticket: 5,
            outcome: Ok(Reply::Committed)
        }])
    );
}

#[test]
fn rejected_unsent_execute_and_commit_hold_slots_until_cleanup_ack() {
    let now = Instant::now();
    let mut tx = Manager::new();
    let (begin_exec, root_exec) = open(&mut tx, 1, now);
    let (begin_commit, root_commit) = open(&mut tx, 2, now);
    for ticket in 3..=8 {
        tx.begin(ticket, ticket, None, now).unwrap();
    }
    let exec = tx.execute(1, &root_exec, 9).unwrap();
    let commit = tx.commit(2, &root_commit, 10).unwrap();
    for (job, begin, ticket) in [(exec, begin_exec, 9), (commit, begin_commit, 10)] {
        let [reply, storage]: [_; 2] = tx.reject_unsent(job).unwrap().try_into().unwrap();
        assert_eq!(
            reply,
            Effect::Reply {
                ticket,
                outcome: Err(Error::Cancelled)
            }
        );
        assert_eq!(tx.reject_unsent(job), Ok(vec![]));
        let cleanup = rollback(vec![storage], begin.key());
        dispatch(&mut tx, cleanup, now);
        assert_eq!(tx.begin(11, 11, None, now), Err(Error::Busy));
        assert_eq!(tx.acknowledge(cleanup, Ack::RolledBack), Ok(vec![]));
        tx.begin(11, 11, None, now).unwrap();
    }
}
