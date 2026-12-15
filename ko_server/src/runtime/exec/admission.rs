use vstd::prelude::*;

verus! {

broadcast use {
    vstd::map::group_map_lemmas,
    vstd::set::group_set_lemmas,
    vstd::seq::group_seq_lemmas,
    vstd::seq_lib::group_seq_properties,
    Seq::to_set_ensures,
    Seq::lemma_push_to_set_commute,
};

const MAX_SESSIONS: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Attempt { First { started: u64 }, Retry }

#[derive(Debug)]
pub(crate) struct Permit<T> {
    ticket: T,
    attempt: Attempt,
}

impl<T: Copy> Permit<T> {
    pub(crate) closed spec fn identity(&self) -> T { self.ticket }

    pub(crate) fn ticket(&self) -> (ticket: T)
        ensures ticket == self.identity(),
    {
        self.ticket
    }
}

#[derive(Debug)]
pub(crate) enum Admit<T> { Run(Permit<T>), Wait }

#[derive(Debug)]
pub(crate) enum Refusal<T> { Final(Permit<T>), Now(Permit<T>), Later(Option<Permit<T>>) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Queue { Waiting, Parked }

pub(crate) struct Limiter<T> {
    cap: usize,
    running: usize,
    ends: u64,
    waiting: Vec<T>,
    parked: Vec<T>,
    active: Ghost<Map<T, Attempt>>,
}

impl<T: Copy> Limiter<T> {
    closed spec fn first(&self) -> Attempt { Attempt::First { started: self.ends } }

    pub(crate) closed spec fn queues(&self, queue: Queue) -> Seq<T> {
        match queue { Queue::Waiting => self.waiting@, Queue::Parked => self.parked@ }
    }

    pub(crate) closed spec fn live(&self) -> Set<T> {
        self.active@.dom().union(self.waiting@.to_set()).union(self.parked@.to_set())
    }

    closed spec fn slots(&self) -> bool {
        1 <= self.cap <= MAX_SESSIONS && self.running <= self.cap
        && self.active@.dom().len() == self.running
        && self.waiting@.no_duplicates() && self.parked@.no_duplicates()
        && self.waiting@.to_set().disjoint(self.parked@.to_set())
        && self.active@.dom().disjoint(self.waiting@.to_set())
        && self.active@.dom().disjoint(self.parked@.to_set())
    }

    pub(crate) closed spec fn wf(&self) -> bool {
        self.slots() && (self.waiting@.len() > 0 ==> self.running == self.cap)
        && (self.parked@.len() > 0 ==> self.running > 0)
    }

    pub(crate) closed spec fn owns(&self, p: Permit<T>) -> bool {
        self.active@.contains_pair(p.ticket, p.attempt)
    }

    pub(crate) closed spec fn cap(&self) -> usize { self.cap }
    pub(crate) closed spec fn at_max_cap(&self) -> bool { self.cap == MAX_SESSIONS }
    pub(crate) closed spec fn ends(&self) -> u64 { self.ends }

    pub(crate) fn new() -> (limiter: Self)
        ensures limiter.wf(), limiter.at_max_cap(), limiter.ends() == 0,
            limiter.live() == Set::<T>::empty(),
    {
        Self::with_cap(MAX_SESSIONS)
    }

    fn with_cap(cap: usize) -> (limiter: Self)
        requires 1 <= cap <= MAX_SESSIONS,
        ensures limiter.wf(), limiter.cap() == cap, limiter.ends() == 0, limiter.live() == Set::<T>::empty(),
    {
        let limiter = Self { cap, running: 0, ends: 0, waiting: Vec::new(), parked: Vec::new(),
            active: Ghost(Map::empty()) };
        proof { assert(limiter.live() =~= Set::<T>::empty()); }
        limiter
    }

    pub(crate) fn queue(&self, queue: Queue) -> (tickets: &[T])
        ensures tickets@ == self.queues(queue),
    {
        match queue { Queue::Waiting => self.waiting.as_slice(), Queue::Parked => self.parked.as_slice() }
    }

    fn activate(&mut self, ticket: T, attempt: Attempt) -> (permit: Permit<T>)
        requires old(self).slots(), old(self).running < old(self).cap,
            !old(self).live().contains(ticket),
        ensures final(self).slots(), final(self).running == old(self).running + 1,
            final(self).cap == old(self).cap, final(self).ends == old(self).ends,
            final(self).waiting@ == old(self).waiting@, final(self).parked@ == old(self).parked@,
            final(self).active@ == old(self).active@.insert(ticket, attempt),
            final(self).live() =~= old(self).live().insert(ticket),
            permit == (Permit { ticket, attempt }),
    {
        self.running += 1;
        self.active = Ghost(self.active@.insert(ticket, attempt));
        proof { assert(self.live() =~= old(self).live().insert(ticket)); }
        Permit { ticket, attempt }
    }

    pub(crate) closed spec fn joined(&self, before: &Self, ticket: T, admission: Admit<T>) -> bool {
        self.parked@ == before.parked@ && if before.running < before.cap {
            admission == Admit::Run(Permit { ticket, attempt: before.first() })
            && self.active@ == before.active@.insert(ticket, before.first())
            && self.waiting@ == before.waiting@
        } else {
            admission is Wait && self.active@ == before.active@
            && self.waiting@ == before.waiting@.push(ticket)
        }
    }

    pub(crate) fn join(&mut self, ticket: T) -> (admission: Admit<T>)
        requires old(self).wf(), !old(self).live().contains(ticket),
        ensures final(self).wf(), final(self).cap() == old(self).cap(), final(self).ends() == old(self).ends(),
            final(self).live() =~= old(self).live().insert(ticket), final(self).joined(old(self), ticket, admission),
    {
        if self.running < self.cap {
            Admit::Run(self.activate(ticket, Attempt::First { started: self.ends }))
        } else {
            self.waiting.push(ticket);
            proof { assert(self.live() =~= old(self).live().insert(ticket)); }
            Admit::Wait
        }
    }

    fn take(&mut self, queue: Queue, index: usize) -> (ticket: T)
        requires old(self).slots(), index < old(self).queues(queue).len(),
        ensures final(self).slots(), final(self).cap == old(self).cap, final(self).ends == old(self).ends,
            final(self).running == old(self).running, final(self).active@ == old(self).active@,
            final(self).live() =~= old(self).live().remove(ticket),
            ticket == old(self).queues(queue)[index as int],
            final(self).queues(queue) == old(self).queues(queue).remove(index as int),
            final(self).queues(if queue is Waiting { Queue::Parked } else { Queue::Waiting })
                == old(self).queues(if queue is Waiting { Queue::Parked } else { Queue::Waiting }),
    {
        let ticket = match queue {
            Queue::Waiting => self.waiting.remove(index),
            Queue::Parked => self.parked.remove(index),
        };
        proof {
            let before = old(self).queues(queue);
            let after = self.queues(queue);
            assert(after.no_duplicates()) by {
                assert forall|i: int, j: int| 0 <= i < j < after.len()
                    implies #[trigger] after[i] != #[trigger] after[j] by {
                    let a = if i < index { i } else { i + 1 };
                    let b = if j < index { j } else { j + 1 };
                    assert(after[i] == before[a] && after[j] == before[b]);
                }
            }
            assert(after.to_set() =~= before.to_set().remove(ticket)) by {
                assert forall|t: T| #[trigger] after.to_set().contains(t) <==>
                    before.to_set().remove(ticket).contains(t) by {
                    if after.contains(t) {
                        let i = choose|i: int| 0 <= i < after.len() && after[i] == t;
                        let j = if i < index { i } else { i + 1 };
                        assert(before[j] == t);
                        assert(t != ticket);
                    }
                    if before.contains(t) && t != ticket {
                        let j = choose|j: int| 0 <= j < before.len() && before[j] == t;
                        let i = if j < index { j } else { j - 1 };
                        assert(after[i] == t);
                    }
                }
            }
            assert(self.live() =~= old(self).live().remove(ticket));
        }
        ticket
    }

    pub(crate) closed spec fn same_active(&self, before: &Self) -> bool { self.active@ == before.active@ }

    pub(crate) fn cancel(&mut self, queue: Queue, index: usize) -> (ticket: T)
        requires old(self).wf(), index < old(self).queues(queue).len(),
        ensures final(self).wf(), final(self).cap() == old(self).cap(), final(self).ends() == old(self).ends(),
            final(self).same_active(old(self)), final(self).live() =~= old(self).live().remove(ticket),
            ticket == old(self).queues(queue)[index as int],
            final(self).queues(queue) == old(self).queues(queue).remove(index as int),
            final(self).queues(if queue is Waiting { Queue::Parked } else { Queue::Waiting })
                == old(self).queues(if queue is Waiting { Queue::Parked } else { Queue::Waiting }),
    {
        self.take(queue, index)
    }

    fn deactivate(&mut self, _permit: Permit<T>)
        requires old(self).slots(), old(self).owns(_permit),
        ensures final(self).slots(), final(self).cap == old(self).cap, final(self).ends == old(self).ends,
            final(self).running + 1 == old(self).running,
            final(self).waiting@ == old(self).waiting@, final(self).parked@ == old(self).parked@,
            final(self).active@ == old(self).active@.remove(_permit.ticket),
            final(self).live() =~= old(self).live().remove(_permit.ticket),
    {
        proof {
            vstd::set::lemma_set_remove_len(self.active@.dom(), _permit.ticket);
            assert(self.running > 0);
        }
        self.running -= 1;
        self.active = Ghost(self.active@.remove(_permit.ticket));
        proof { assert(self.live() =~= old(self).live().remove(_permit.ticket)); }
    }

    fn promote(&mut self, queue: Queue) -> (permit: Permit<T>)
        requires old(self).slots(), old(self).running < old(self).cap, old(self).queues(queue).len() > 0,
        ensures final(self).slots(), final(self).cap == old(self).cap, final(self).ends == old(self).ends,
            final(self).running == old(self).running + 1, final(self).live() =~= old(self).live(),
            permit == (Permit { ticket: old(self).queues(queue)[0],
                attempt: if queue is Parked { Attempt::Retry } else { old(self).first() } }),
            final(self).queues(queue) == old(self).queues(queue).skip(1),
            final(self).queues(if queue is Waiting { Queue::Parked } else { Queue::Waiting })
                == old(self).queues(if queue is Waiting { Queue::Parked } else { Queue::Waiting }),
            final(self).active@ == old(self).active@.insert(permit.ticket, permit.attempt),
    {
        let ticket = self.take(queue, 0);
        proof { assert(self.queues(queue) =~= old(self).queues(queue).skip(1)); }
        let permit = self.activate(ticket, match queue {
            Queue::Parked => Attempt::Retry,
            Queue::Waiting => Attempt::First { started: self.ends },
        });
        proof { assert(self.live() =~= old(self).live()); }
        permit
    }

    closed spec fn filled(&self, before: &Self, base: Map<T, Attempt>, permits: Seq<Permit<T>>) -> bool {
        let n = permits.len() as int;
        let parked = if n < before.parked@.len() { n } else { before.parked@.len() as int };
        let waiting = n - parked;
        let tickets = permits.map_values(|p: Permit<T>| p.ticket);
        waiting <= before.waiting@.len()
        && self.parked@ == before.parked@.skip(parked)
        && self.waiting@ == before.waiting@.skip(waiting)
        && (forall|i: int| 0 <= i < n ==> #[trigger] permits[i] == if i < parked {
            Permit { ticket: before.parked@[i], attempt: Attempt::Retry }
        } else {
            Permit { ticket: before.waiting@[i - parked], attempt: self.first() }
        })
        && tickets.no_duplicates() && base.dom().disjoint(tickets.to_set())
        && self.active@.dom() =~= base.dom().union(tickets.to_set())
        && (forall|t: T| base.contains_key(t) ==> #[trigger] self.active@[t] == base[t])
        && (forall|i: int| 0 <= i < n ==> self.owns(#[trigger] permits[i]))
    }

    fn fill(&mut self) -> (permits: Vec<Permit<T>>)
        requires old(self).slots(),
        ensures final(self).wf(), final(self).cap == old(self).cap, final(self).ends == old(self).ends,
            final(self).live() =~= old(self).live(),
            final(self).filled(old(self), old(self).active@, permits@),
            final(self).running == old(self).running + permits@.len(),
            final(self).running == final(self).cap || (final(self).parked@.len() == 0 && final(self).waiting@.len() == 0),
    {
        let mut permits = Vec::new();
        proof {
            assert(self.parked@ =~= old(self).parked@.skip(0));
            assert(self.waiting@ =~= old(self).waiting@.skip(0));
        }
        while self.running < self.cap && (!self.parked.is_empty() || !self.waiting.is_empty())
            invariant self.slots(), self.cap == old(self).cap, self.ends == old(self).ends,
                self.live() =~= old(self).live(), self.filled(old(self), old(self).active@, permits@),
                self.running == old(self).running + permits@.len(),
            decreases self.cap - self.running,
        {
            let ghost prior = *self;
            let ghost issued = permits@;
            let queue = if !self.parked.is_empty() { Queue::Parked } else { Queue::Waiting };
            let permit = self.promote(queue);
            permits.push(permit);
            proof {
                let n = issued.len() as int;
                let base = old(self).active@;
                let original = old(self);
                let tickets = issued.map_values(|p: Permit<T>| p.ticket);
                let next = permits@.map_values(|p: Permit<T>| p.ticket);
                assert(next =~= tickets.push(permit.ticket));
                assert(prior.queues(queue).to_set().contains(permit.ticket));
                assert(!prior.active@.contains_key(permit.ticket));
                assert(next.to_set() =~= tickets.to_set().insert(permit.ticket));
                assert(self.active@.dom() =~= base.dom().union(next.to_set()));
                if queue is Parked {
                    assert(self.parked@ =~= original.parked@.skip(n + 1));
                } else {
                    assert(self.waiting@ =~= original.waiting@.skip(n - original.parked@.len() + 1));
                }
            }
        }
        permits
    }

    pub(crate) closed spec fn released(&self, before: &Self, permit: Permit<T>, permits: Seq<Permit<T>>) -> bool {
        self.filled(before, before.active@.remove(permit.ticket), permits)
        && self.running + 1 == before.running + permits.len()
        && (self.running == self.cap || (self.parked@.len() == 0 && self.waiting@.len() == 0))
    }

    pub(crate) fn release(&mut self, permit: Permit<T>) -> (permits: Vec<Permit<T>>)
        requires old(self).wf(), old(self).owns(permit),
        ensures final(self).wf(), final(self).cap() == old(self).cap(),
            final(self).ends() == if old(self).ends() < u64::MAX { old(self).ends() + 1 } else { u64::MAX as int },
            final(self).live() =~= old(self).live().remove(permit.identity()),
            final(self).released(old(self), permit, permits@),
    {
        self.deactivate(permit);
        self.ends = self.ends.saturating_add(1);
        self.fill()
    }

    pub(crate) closed spec fn refusal(&self, before: &Self, permit: Permit<T>, command: bool,
        stdout: bool, fed: bool, refusal: Refusal<T>) -> bool {
            (match permit.attempt {
                Attempt::Retry => refusal == Refusal::Final(permit),
                Attempt::First { started } => if !command || stdout || fed {
                    refusal == Refusal::Final(permit)
                } else if before.running == 1 || before.ends > started {
                    refusal == Refusal::Now(Permit { ticket: permit.ticket, attempt: Attempt::Retry })
                } else { refusal is Later },
            }) && match refusal {
                Refusal::Final(_) => self.active@ == before.active@
                    && self.waiting@ == before.waiting@ && self.parked@ == before.parked@,
                Refusal::Now(p) => self.owns(p)
                    && self.active@ == before.active@.insert(p.ticket, p.attempt)
                    && self.waiting@ == before.waiting@ && self.parked@ == before.parked@,
                Refusal::Later(p) => self.parked@ == before.parked@.push(permit.ticket)
                    && if before.waiting@.len() == 0 {
                        p is None && self.waiting@ == before.waiting@
                        && self.active@ == before.active@.remove(permit.ticket)
                    } else {
                        p == Some(Permit { ticket: before.waiting@[0], attempt: before.first() })
                        && self.owns(p->0) && self.waiting@ == before.waiting@.skip(1)
                        && self.active@ == before.active@.remove(permit.ticket).insert((p->0).ticket, (p->0).attempt)
                    },
            }
    }

    pub(crate) fn refused(&mut self, permit: Permit<T>, command: bool, stdout: bool, fed: bool)
        -> (refusal: Refusal<T>)
        requires old(self).wf(), old(self).owns(permit),
        ensures final(self).wf(), final(self).cap() == old(self).cap(), final(self).ends() == old(self).ends(),
            final(self).live() =~= old(self).live(), final(self).refusal(old(self), permit, command, stdout, fed, refusal),
    {
        let Attempt::First { started: first_start } = permit.attempt else { return Refusal::Final(permit); };
        if !command || stdout || fed {
            return Refusal::Final(permit);
        }
        let ticket = permit.ticket;
        if self.running == 1 || self.ends > first_start {
            self.active = Ghost(self.active@.insert(ticket, Attempt::Retry));
            proof { assert(self.active@.dom() =~= old(self).active@.dom()); }
            return Refusal::Now(Permit { ticket, attempt: Attempt::Retry });
        }
        self.deactivate(permit);
        self.parked.push(ticket);
        proof { assert(self.live() =~= old(self).live()); }
        Refusal::Later(if self.waiting.is_empty() { None } else { Some(self.promote(Queue::Waiting)) })
    }
}

}

#[cfg(test)]
impl<T: Copy> Limiter<T> {
    pub(crate) fn for_test(cap: usize) -> Self {
        assert!((1..=MAX_SESSIONS).contains(&cap));
        Self::with_cap(cap)
    }

    pub(crate) fn completed(&self) -> u64 {
        self.ends
    }
}

impl<T: std::fmt::Debug> std::fmt::Debug for Limiter<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Limiter")
            .field("cap", &self.cap)
            .field("running", &self.running)
            .field("ends", &self.ends)
            .field("waiting", &self.waiting)
            .field("parked", &self.parked)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(admission: Admit<u32>) -> Permit<u32> {
        let Admit::Run(permit) = admission else {
            panic!("expected a permit")
        };
        permit
    }

    #[test]
    fn sessions_past_the_cap_wait_in_order_and_start_when_one_ends() {
        let mut limiter = Limiter::for_test(2);
        let first = run(limiter.join(1));
        let second = run(limiter.join(2));
        assert!(matches!(limiter.join(3), Admit::Wait));
        assert!(matches!(limiter.join(4), Admit::Wait));
        let [third]: [_; 1] = limiter.release(first).try_into().unwrap();
        assert_eq!(third.ticket(), 3);
        assert!(matches!(limiter.join(5), Admit::Wait));
        let [fourth]: [_; 1] = limiter.release(second).try_into().unwrap();
        assert_eq!(fourth.ticket(), 4);
        let [fifth]: [_; 1] = limiter.release(third).try_into().unwrap();
        assert_eq!(fifth.ticket(), 5);
        assert_eq!(limiter.release(fourth).len(), 0);
        assert_eq!(limiter.release(fifth).len(), 0);
        assert_eq!(run(limiter.join(1)).ticket(), 1);
    }

    #[test]
    fn cancellation_keeps_the_order_of_the_other_waiters() {
        let mut limiter = Limiter::for_test(1);
        let first = run(limiter.join(1));
        for ticket in [2, 3, 4] {
            assert!(matches!(limiter.join(ticket), Admit::Wait));
        }
        assert_eq!(limiter.cancel(Queue::Waiting, 1), 3);
        assert_eq!(limiter.queue(Queue::Waiting), &[2, 4]);
        let [second]: [_; 1] = limiter.release(first).try_into().unwrap();
        let [fourth]: [_; 1] = limiter.release(second).try_into().unwrap();
        assert_eq!(fourth.ticket(), 4);
    }

    #[test]
    fn a_refusal_promotes_the_waiting_head_and_retries_after_the_next_end() {
        let mut limiter = Limiter::for_test(2);
        let first = run(limiter.join(1));
        let second = run(limiter.join(2));
        assert!(matches!(limiter.join(3), Admit::Wait));
        assert!(matches!(limiter.join(4), Admit::Wait));
        let Refusal::Later(Some(third)) = limiter.refused(first, true, false, false) else {
            panic!("expected a waiting permit");
        };
        assert_eq!(third.ticket(), 3);
        assert_eq!(limiter.queue(Queue::Waiting), &[4]);
        let [retry]: [_; 1] = limiter.release(second).try_into().unwrap();
        assert_eq!((retry.ticket(), retry.attempt), (1, Attempt::Retry));
    }

    #[test]
    fn a_refusal_retries_at_once_when_alone_or_after_an_end() {
        let mut limiter = Limiter::for_test(3);
        let first = run(limiter.join(1));
        let second = run(limiter.join(2));
        let third = run(limiter.join(3));
        assert_eq!(limiter.release(first).len(), 0);
        let Refusal::Now(retry) = limiter.refused(second, true, false, false) else {
            panic!("expected an immediate retry after an end");
        };
        assert_eq!((retry.ticket(), retry.attempt), (2, Attempt::Retry));
        let Refusal::Final(retry) = limiter.refused(retry, true, false, false) else {
            panic!("expected a final refusal on the second attempt");
        };
        assert_eq!((retry.ticket(), retry.attempt), (2, Attempt::Retry));
        assert_eq!(limiter.release(retry).len(), 0);
        assert_eq!(limiter.release(third).len(), 0);
        let lone = run(limiter.join(4));
        let Refusal::Now(retry) = limiter.refused(lone, true, false, false) else {
            panic!("expected an immediate retry while alone");
        };
        assert_eq!(retry.ticket(), 4);
    }

    #[test]
    fn release_prefers_parked_tickets_in_order_then_waiting_tickets() {
        let mut limiter = Limiter::for_test(3);
        let first = run(limiter.join(1));
        let second = run(limiter.join(2));
        let third = run(limiter.join(3));
        assert!(matches!(
            limiter.refused(second, true, false, false),
            Refusal::Later(None)
        ));
        assert!(matches!(
            limiter.refused(first, true, false, false),
            Refusal::Later(None)
        ));
        let fourth = run(limiter.join(4));
        let fifth = run(limiter.join(5));
        assert!(matches!(limiter.join(6), Admit::Wait));
        assert!(matches!(limiter.join(7), Admit::Wait));
        let [retry]: [_; 1] = limiter.release(third).try_into().unwrap();
        assert_eq!((retry.ticket(), retry.attempt), (2, Attempt::Retry));
        let [retry]: [_; 1] = limiter.release(fourth).try_into().unwrap();
        assert_eq!((retry.ticket(), retry.attempt), (1, Attempt::Retry));
        let [sixth]: [_; 1] = limiter.release(fifth).try_into().unwrap();
        assert_eq!(
            (sixth.ticket(), sixth.attempt),
            (6, Attempt::First { started: 3 })
        );
        assert_eq!(limiter.queue(Queue::Waiting), &[7]);
    }

    #[test]
    fn release_fills_all_free_slots_and_ignores_a_cancelled_parked_ticket() {
        let mut limiter = Limiter::for_test(4);
        let [first, second, third, fourth] = [1, 2, 3, 4].map(|ticket| run(limiter.join(ticket)));
        for permit in [first, second, third] {
            assert!(matches!(
                limiter.refused(permit, true, false, false),
                Refusal::Later(None)
            ));
        }
        assert_eq!(limiter.cancel(Queue::Parked, 1), 2);
        let permits = limiter.release(fourth);
        assert_eq!(
            permits.iter().map(Permit::ticket).collect::<Vec<_>>(),
            [1, 3]
        );
    }
}
