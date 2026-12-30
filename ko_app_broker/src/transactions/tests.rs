use super::*;
use ko_wire::protocol::tools::ErrorKind;

type Manager = Transactions<u32, u32>;

fn invocation(n: u32) -> InvocationId {
    InvocationId::try_from(format!("{n:032x}")).unwrap()
}

fn dispatch(tx: &mut Manager, job: Job) {
    assert!(tx.current(job));
    assert_eq!(tx.dispatched(job), Ok(()));
    assert!(!tx.current(job));
}

fn open(tx: &mut Manager, owner: u32) -> (Job, Handle) {
    let begin = tx.begin(owner, 1, None, false).unwrap();
    (begin, begun(tx, begin, 1))
}

fn begun(tx: &mut Manager, begin: Job, expected: u32) -> Handle {
    dispatch(tx, begin);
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
    let mut tx = Manager::new();
    let (begin, todo) = open(&mut tx, 1);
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
    dispatch(&mut tx, insert);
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
    dispatch(&mut tx, update);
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
    let commit = tx.commit(1, &todo, 4).unwrap().0.unwrap();
    dispatch(&mut tx, commit);
    assert_eq!(
        tx.acknowledge(commit, Ack::Committed),
        Ok(vec![Effect::Reply {
            ticket: 4,
            outcome: Ok(Reply::Committed),
        }])
    );
}

#[test]
fn an_invocation_has_one_transaction_at_a_time_and_its_return_ends_it() {
    let mut tx = Manager::new();
    let call = invocation(1);
    let mut ended = None;
    for ticket in 1..=2 {
        let begin = tx.begin(1, ticket, Some(call.clone()), false).unwrap();
        assert_eq!(
            tx.begin(1, 9, Some(call.clone()), false),
            Err(Error::Inactive)
        );
        let handle = begun(&mut tx, begin, ticket);
        assert_eq!(
            tx.begin(1, 9, Some(call.clone()), false),
            Err(Error::Inactive)
        );
        if ticket == 1 {
            let commit = tx.commit(1, &handle, 3).unwrap().0.unwrap();
            dispatch(&mut tx, commit);
            tx.acknowledge(commit, Ack::Committed).unwrap();
        } else {
            ended = Some((begin, handle));
        }
    }
    let (begin, handle) = ended.unwrap();
    let job = rollback(tx.finish_invocation(&call), begin.key());
    assert_eq!(
        tx.execute(1, &handle, 4),
        Err(Error::Closed(ErrorKind::Cancelled))
    );
    dispatch(&mut tx, job);
    assert_eq!(tx.acknowledge(job, Ack::RolledBack), Ok(vec![]));
}

#[test]
fn one_connection_has_a_bounded_number_of_open_transactions() {
    let mut tx = Manager::new();
    tx.limit = 3;
    let mut jobs = Vec::new();
    for ticket in 1..=3 {
        jobs.push(tx.begin(1, ticket, None, false).unwrap());
    }
    assert_eq!(tx.begin(1, 0, None, false), Err(Error::Busy));
    tx.begin(2, 0, None, false).unwrap();
    let handle = begun(&mut tx, jobs[0], 1);
    let commit = tx.commit(1, &handle, 4).unwrap().0.unwrap();
    dispatch(&mut tx, commit);
    tx.acknowledge(commit, Ack::Committed).unwrap();
    tx.begin(1, 5, None, false).unwrap();
    assert_eq!(tx.begin(1, 0, None, false), Err(Error::Busy));
}

#[test]
fn depth_limit_counts_root_and_does_not_enlist_rejected_callee() {
    let mut tx = Manager::new();
    let (_begin, mut handle) = open(&mut tx, 1);
    for peer in 1..257 {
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
        tx.enter(257, &handle, 258, invocation(257)),
        Err(Error::MustAbort)
    );
    assert_eq!(tx.disconnect(258), []);
    assert_eq!(tx.execute(257, &handle, 2), Err(Error::Inactive));
    let effects = tx.fail(257, &handle);
    assert_eq!(effects.len(), 257);
}

#[test]
fn returned_participant_disconnect_invalidates_once() {
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1);
    let call = invocation(1);
    tx.enter(1, &handle, 2, call.clone()).unwrap();
    tx.leave(1, &handle, &call).unwrap();
    assert_eq!(tx.disconnect(3), []);
    let job = rollback(tx.disconnect(2), begin.key());
    assert_eq!(tx.cancel_invocation(&call), []);
    assert_eq!(tx.disconnect(1), []);
    assert_eq!(
        tx.execute(1, &handle, 2),
        Err(Error::Closed(ErrorKind::Cancelled))
    );
    dispatch(&mut tx, job);
    assert_eq!(tx.acknowledge(job, Ack::RolledBack), Ok(vec![]));
}

#[test]
fn nested_failure_drains_execution_then_rolls_back() {
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1);
    let middle_call = invocation(1);
    let middle = tx.enter(1, &handle, 2, middle_call.clone()).unwrap();
    let inner_call = invocation(2);
    let inner = tx.enter(2, &middle, 3, inner_call.clone()).unwrap();
    let execute = tx.execute(3, &inner, 2).unwrap();
    dispatch(&mut tx, execute);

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
            Effect::Cancel(execute),
        ]
    );
    assert_eq!(tx.cancel_invocation(&inner_call), []);
    assert_eq!(tx.leave(2, &middle, &inner_call), Err(Error::Inactive));
    let job = rollback(tx.acknowledge(execute, Ack::Executed).unwrap(), begin.key());
    assert_eq!(
        tx.acknowledge(execute, Ack::Executed),
        Err(Error::UnexpectedAck)
    );
    dispatch(&mut tx, job);
    assert_eq!(tx.acknowledge(job, Ack::RolledBack), Ok(vec![]));
}

#[test]
fn rejected_statement_already_closed_by_storage() {
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1);
    let execute = tx.execute(1, &handle, 2).unwrap();
    dispatch(&mut tx, execute);
    assert_eq!(
        tx.acknowledge(execute, Ack::ExecuteRejected(ErrorKind::Invalid)),
        Ok(vec![Effect::Reply {
            ticket: 2,
            outcome: Err(Error::Storage),
        }])
    );
    assert_eq!(
        tx.commit(1, &handle, 3),
        Ok((
            None,
            vec![Effect::Reply {
                ticket: 3,
                outcome: Err(Error::Closed(ErrorKind::Invalid)),
            }]
        ))
    );
    let replace = tx.begin(1, 4, None, false).unwrap();
    assert!(replace.key() > begin.key());
}

#[test]
fn owning_invocation_cancels_staged_begin_without_storage_work() {
    let mut tx = Manager::new();
    let owner = invocation(1);
    let job = tx.begin(1, 1, Some(owner.clone()), false).unwrap();
    assert_eq!(tx.cancel_invocation(&invocation(2)), []);
    assert_eq!(
        tx.cancel_invocation(&owner),
        vec![Effect::Reply {
            ticket: 1,
            outcome: Err(Error::Cancelled),
        }]
    );
    assert!(!tx.current(job));
    assert_eq!(tx.dispatched(job), Err(Error::Inactive));
    assert_eq!(tx.acknowledge(job, Ack::Began), Err(Error::UnexpectedAck));
}

#[test]
fn cancelled_staged_execution_and_commit_never_dispatch() {
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1);
    let execute = tx.execute(1, &handle, 2).unwrap();
    let another_begin = tx.begin(2, 3, None, false).unwrap();
    let another = begun(&mut tx, another_begin, 3);
    let commit = tx.commit(2, &another, 4).unwrap().0.unwrap();
    let [reply, Effect::Storage(cleanup)]: [_; 2] = tx.cancel_request(2).try_into().unwrap() else {
        panic!("expected cancellation and rollback");
    };
    let cancelled = |ticket, error| Effect::Reply {
        ticket,
        outcome: Err(error),
    };
    assert_eq!(reply, cancelled(2, Error::Cancelled));
    assert_eq!(cleanup.key(), begin.key());
    assert_eq!(tx.dispatched(execute), Err(Error::Inactive));
    dispatch(&mut tx, cleanup);
    assert_eq!(tx.acknowledge(cleanup, Ack::RolledBack), Ok(vec![]));

    let cleanup = rollback(tx.cancel_request(4), another_begin.key());
    assert_eq!(tx.dispatched(commit), Err(Error::Inactive));
    dispatch(&mut tx, cleanup);
    assert_eq!(
        tx.acknowledge(cleanup, Ack::RolledBack),
        Ok(vec![cancelled(4, Error::Closed(ErrorKind::Cancelled))])
    );
}

#[test]
fn unconfirmed_end_is_fatal_and_does_not_release_slot() {
    let mut tx = Manager::new();
    let (begin, handle) = open(&mut tx, 1);
    let job = tx.rollback(1, &handle, 9).unwrap().0.unwrap();
    dispatch(&mut tx, job);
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
}

#[test]
fn premature_return_requires_exact_parent_and_unwinds_on_failure() {
    let mut tx = Manager::new();
    let (begin, root) = open(&mut tx, 1);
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
    assert!(tx.current(job));
}

#[test]
fn reject_unsent_is_not_proof_of_sql_close() {
    let mut tx = Manager::new();
    let (begin, root) = open(&mut tx, 1);
    let job = tx.commit(1, &root, 2).unwrap().0.unwrap();
    let cleanup = rollback(tx.reject_unsent(job).unwrap(), begin.key());
    assert_eq!(tx.reject_unsent(job), Ok(vec![]));
    assert_eq!(
        tx.acknowledge(job, Ack::EndRejected),
        Err(Error::UnexpectedAck)
    );
    assert_eq!(
        tx.reject_unsent(cleanup),
        Ok(vec![
            Effect::Reply {
                ticket: 2,
                outcome: Err(Error::UnknownOutcome)
            },
            Effect::Unconfirmed(begin.root)
        ])
    );
    assert!(!tx.current(cleanup));
}

#[test]
fn statement_rejection_unwinds_child_without_second_sql_end() {
    let mut tx = Manager::new();
    let (_, root) = open(&mut tx, 1);
    let call = invocation(1);
    let child = tx.enter(1, &root, 2, call.clone()).unwrap();
    let job = tx.execute(2, &child, 2).unwrap();
    dispatch(&mut tx, job);
    assert_eq!(
        tx.acknowledge(job, Ack::ExecuteRejected(ErrorKind::Invalid)),
        Ok(vec![
            Effect::Interrupt { invocation: call },
            Effect::Reply {
                ticket: 2,
                outcome: Err(Error::Storage)
            },
        ])
    );
    assert_eq!(
        tx.commit(1, &root, 3),
        Ok((
            None,
            vec![Effect::Reply {
                ticket: 3,
                outcome: Err(Error::Closed(ErrorKind::Invalid)),
            }]
        ))
    );
    assert_eq!(
        tx.acknowledge(job, Ack::ExecuteRejected(ErrorKind::Invalid)),
        Err(Error::UnexpectedAck)
    );
}

#[test]
fn premature_return_during_execution_cannot_resume_after_ack() {
    let mut tx = Manager::new();
    let (begin, root) = open(&mut tx, 1);
    let call = invocation(1);
    let child = tx.enter(1, &root, 2, call.clone()).unwrap();
    let job = tx.execute(2, &child, 2).unwrap();
    dispatch(&mut tx, job);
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
    assert_eq!(tx.commit(1, &root, 3), Ok((None, Vec::new())));
    let cleanup = rollback(vec![storage], begin.key());
    dispatch(&mut tx, cleanup);
    assert_eq!(
        tx.acknowledge(cleanup, Ack::RolledBack),
        Ok(vec![Effect::Reply {
            ticket: 3,
            outcome: Err(Error::Closed(ErrorKind::Cancelled)),
        }])
    );
}

#[test]
fn successful_owning_return_preserves_only_dispatched_commit() {
    let mut tx = Manager::new();
    let staged_owner = invocation(1);
    let staged_begin = tx.begin(1, 1, Some(staged_owner.clone()), false).unwrap();
    assert_eq!(
        tx.finish_invocation(&staged_owner),
        vec![Effect::Reply {
            ticket: 1,
            outcome: Err(Error::Cancelled)
        }]
    );
    assert!(!tx.current(staged_begin));
    let staged_begin = tx.begin(1, 2, Some(staged_owner.clone()), false).unwrap();
    let staged = begun(&mut tx, staged_begin, 2);
    let staged_commit = tx.commit(1, &staged, 3).unwrap().0.unwrap();
    let cleanup = rollback(tx.finish_invocation(&staged_owner), staged_begin.key());
    assert!(!tx.current(staged_commit));
    dispatch(&mut tx, cleanup);
    assert_eq!(
        tx.acknowledge(cleanup, Ack::RolledBack),
        Ok(vec![Effect::Reply {
            ticket: 3,
            outcome: Err(Error::Closed(ErrorKind::Cancelled)),
        }])
    );

    let sent_owner = invocation(2);
    let sent_begin = tx.begin(2, 4, Some(sent_owner.clone()), false).unwrap();
    let sent = begun(&mut tx, sent_begin, 4);
    let sent_commit = tx.commit(2, &sent, 5).unwrap().0.unwrap();
    dispatch(&mut tx, sent_commit);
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
    let mut tx = Manager::new();
    let (begin_exec, root_exec) = open(&mut tx, 1);
    let (begin_commit, root_commit) = open(&mut tx, 2);
    let exec = tx.execute(1, &root_exec, 9).unwrap();
    let commit = tx.commit(2, &root_commit, 10).unwrap().0.unwrap();
    let [reply, storage]: [_; 2] = tx.reject_unsent(exec).unwrap().try_into().unwrap();
    let cancelled = |ticket, error| Effect::Reply {
        ticket,
        outcome: Err(error),
    };
    assert_eq!(reply, cancelled(9, Error::Cancelled));
    assert_eq!(tx.reject_unsent(exec), Ok(vec![]));
    let cleanup = rollback(vec![storage], begin_exec.key());
    dispatch(&mut tx, cleanup);
    assert_eq!(tx.acknowledge(cleanup, Ack::RolledBack), Ok(vec![]));

    let cleanup = rollback(tx.reject_unsent(commit).unwrap(), begin_commit.key());
    assert_eq!(tx.reject_unsent(commit), Ok(vec![]));
    dispatch(&mut tx, cleanup);
    assert_eq!(
        tx.acknowledge(cleanup, Ack::RolledBack),
        Ok(vec![cancelled(10, Error::Closed(ErrorKind::Cancelled))])
    );
}

#[test]
fn a_cancelled_dispatched_begin_replies_after_storage_confirms() {
    for (ack, unconfirmed) in [
        (Ack::BeginRefused, false),
        (Ack::Began, false),
        (Ack::Unconfirmed, true),
    ] {
        let mut tx = Manager::new();
        let call = invocation(1);
        let begin = tx.begin(1, 1, Some(call.clone()), false).unwrap();
        dispatch(&mut tx, begin);
        assert_eq!(tx.cancel_request(1), [Effect::Cancel(begin)]);
        let mut effects = tx.acknowledge(begin, ack).unwrap();
        if ack == Ack::Began {
            assert!(!effects.iter().any(|e| matches!(e, Effect::Reply { .. })));
            effects = clean(&mut tx, effects);
        }
        let error = if unconfirmed {
            Error::UnknownOutcome
        } else {
            Error::Aborted
        };
        assert!(effects.contains(&reply(1, Err(error))), "{effects:?}");
        if !unconfirmed {
            assert!(tx.begin(1, 2, Some(call), false).is_ok());
        }
    }
}

#[test]
fn a_failed_call_has_the_kind_of_the_close_of_its_transaction() {
    let mut tx = Manager::new();
    let (_, root) = open(&mut tx, 1);
    assert_eq!(tx.call_close(1, &root), None);
    let child = tx.enter(1, &root, 2, invocation(1)).unwrap();
    let job = tx.execute(2, &child, 2).unwrap();
    dispatch(&mut tx, job);
    tx.cancel_request(2);
    // The close still runs, and then is confirmed.
    assert_eq!(tx.call_close(1, &root), Some(ErrorKind::Cancelled));
    let effects = tx.acknowledge(job, Ack::ExecuteRejected(ErrorKind::Invalid));
    assert!(effects.is_ok());
    assert_eq!(tx.call_close(1, &root), Some(ErrorKind::Cancelled));
    assert_eq!(tx.call_close(2, &child), Some(ErrorKind::Cancelled));

    let (_, root) = open(&mut tx, 3);
    let job = tx.execute(3, &root, 4).unwrap();
    dispatch(&mut tx, job);
    tx.acknowledge(job, Ack::Unconfirmed).unwrap();
    assert_eq!(tx.call_close(3, &root), None);
}

/// Runs the cleanup of a closed root and returns what follows it.
fn clean(tx: &mut Manager, effects: Vec<Effect<u32>>) -> Vec<Effect<u32>> {
    let job = effects
        .into_iter()
        .find_map(|effect| match effect {
            Effect::Storage(job) => Some(job),
            _ => None,
        })
        .unwrap();
    dispatch(tx, job);
    tx.acknowledge(job, Ack::RolledBack).unwrap()
}

fn reply(ticket: u32, outcome: Result<Reply, Error>) -> Effect<u32> {
    Effect::Reply { ticket, outcome }
}

#[test]
fn a_root_closed_without_its_owner_stays_until_the_one_end() {
    let kinds = [
        ErrorKind::Invalid,
        ErrorKind::Conflict,
        ErrorKind::Expired,
        ErrorKind::Busy,
        ErrorKind::Cancelled,
    ];
    let mut tx = Manager::new();
    for kind in kinds {
        for child in [false, true] {
            for commit in [false, true] {
                let (_, root) = open(&mut tx, 1);
                let (peer, frame) = if child {
                    (2, tx.enter(1, &root, 2, invocation(1)).unwrap())
                } else {
                    (1, root.clone())
                };
                let job = tx.execute(peer, &frame, 2).unwrap();
                dispatch(&mut tx, job);
                tx.acknowledge(job, Ack::ExecuteRejected(kind)).unwrap();
                let closed = Err(Error::Closed(kind));
                assert_eq!(tx.execute(1, &root, 3), closed);
                assert_eq!(tx.execute(1, &root, 3), closed);
                if child {
                    assert_eq!(tx.execute(2, &frame, 3), Err(Error::Inactive));
                }
                let (end, expected) = if commit {
                    (tx.commit(1, &root, 4), Err(Error::Closed(kind)))
                } else {
                    (tx.rollback(1, &root, 4), Ok(Reply::RolledBack))
                };
                assert_eq!(end, Ok((None, vec![reply(4, expected)])));
                assert_eq!(tx.rollback(1, &root, 5), Err(Error::Inactive));
            }
        }
    }
    assert!(tx.roots.is_empty());
}

#[test]
fn an_end_which_arrives_before_the_close_waits_for_its_confirmation() {
    for commit in [false, true] {
        let mut tx = Manager::new();
        let (_, root) = open(&mut tx, 1);
        let job = tx.execute(1, &root, 2).unwrap();
        dispatch(&mut tx, job);
        let cancelled = tx.cancel_request(2);
        assert_eq!(cancelled[0], reply(2, Err(Error::Aborted)));
        let (end, expected) = if commit {
            (
                tx.commit(1, &root, 3),
                Err(Error::Closed(ErrorKind::Cancelled)),
            )
        } else {
            (tx.rollback(1, &root, 3), Ok(Reply::RolledBack))
        };
        assert_eq!(end, Ok((None, Vec::new())));
        let effects = tx.acknowledge(job, Ack::Executed).unwrap();
        let effects = effects
            .into_iter()
            .filter(|effect| matches!(effect, Effect::Storage(_)))
            .collect();
        assert_eq!(clean(&mut tx, effects), [reply(3, expected)]);
        assert!(tx.roots.is_empty());
    }
}

#[test]
fn the_end_of_the_owner_stops_children_and_statements() {
    for commit in [false, true] {
        let mut tx = Manager::new();
        let (_, root) = open(&mut tx, 1);
        let call = invocation(1);
        let child = tx.enter(1, &root, 2, call.clone()).unwrap();
        let job = tx.execute(2, &child, 2).unwrap();
        dispatch(&mut tx, job);
        let (end, expected) = if commit {
            (
                tx.commit(1, &root, 3),
                Err(Error::Closed(ErrorKind::Refused)),
            )
        } else {
            (tx.rollback(1, &root, 3), Ok(Reply::RolledBack))
        };
        let (none, effects) = end.unwrap();
        assert_eq!(none, None);
        assert_eq!(
            effects,
            [
                Effect::Interrupt { invocation: call },
                reply(2, Err(Error::Aborted)),
                Effect::Cancel(job),
            ]
        );
        let effects = tx.acknowledge(job, Ack::ExecuteRejected(ErrorKind::Cancelled));
        assert_eq!(effects, Ok(vec![reply(3, expected)]));
        assert!(tx.roots.is_empty());
    }
}

#[test]
fn a_kept_root_goes_with_its_owner_and_its_invocation() {
    let mut tx = Manager::new();
    for end in 0..3 {
        let owner = invocation(end);
        let begin = tx.begin(1, 1, Some(owner.clone()), false).unwrap();
        let root = begun(&mut tx, begin, 1);
        let job = tx.execute(1, &root, 2).unwrap();
        dispatch(&mut tx, job);
        tx.acknowledge(job, Ack::ExecuteRejected(ErrorKind::Invalid))
            .unwrap();
        assert_eq!(tx.roots.len(), 1);
        let effects = match end {
            0 => tx.disconnect(1),
            1 => tx.finish_invocation(&owner),
            _ => tx.cancel_invocation(&owner),
        };
        assert_eq!(effects, []);
        assert!(tx.roots.is_empty());
    }
}

#[test]
fn failed_transactions_which_the_owner_ends_leave_nothing() {
    let mut tx = Manager::new();
    for _ in 0..20_000 {
        let (_, root) = open(&mut tx, 1);
        let job = tx.execute(1, &root, 2).unwrap();
        dispatch(&mut tx, job);
        tx.acknowledge(job, Ack::ExecuteRejected(ErrorKind::Conflict))
            .unwrap();
        tx.rollback(1, &root, 3).unwrap();
    }
    assert!(tx.roots.is_empty());
}
