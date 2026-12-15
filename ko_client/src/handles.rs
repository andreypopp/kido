use std::collections::BTreeMap;
use vstd::prelude::*;

verus! {

#[derive(Debug)]
pub(crate) struct Registry<T> {
    next: usize,
    entries: BTreeMap<usize, Option<T>>,
}

impl<T> Registry<T> {
    pub(crate) closed spec fn next(&self) -> usize { self.next }
    pub(crate) closed spec fn entries(&self) -> Map<usize, Option<T>> { self.entries@ }
    pub(crate) open spec fn wf(&self) -> bool {
        self.next() > 0 && forall|id: usize| #[trigger] self.entries().contains_key(id)
            ==> 0 < id < self.next()
    }
    pub(crate) open spec fn preserves_absences(&self, before: &Self) -> bool {
        self.next() >= before.next() && forall|id: usize| id < before.next()
            && !before.entries().contains_key(id) ==> !#[trigger] self.entries().contains_key(id)
    }
    pub(crate) open spec fn live(&self, id: usize) -> Option<T> {
        if self.entries().contains_key(id) { self.entries()[id] } else { None }
    }

    pub(crate) const fn new() -> (table: Self)
        ensures table.wf(), table.next() == 1, table.entries() == Map::<usize, Option<T>>::empty(),
    {
        Self { next: 1, entries: BTreeMap::new() }
    }

    pub(crate) fn reserve(&mut self) -> (id: Option<usize>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).preserves_absences(old(self)),
            id == if old(self).next() < usize::MAX { Some(old(self).next()) } else { None },
            final(self).next() == old(self).next() as int + if id is Some { 1int } else { 0int },
            final(self).entries() == if id is Some { old(self).entries().insert(id->0, None) }
                else { old(self).entries() },
    {
        let id = self.next;
        let next = id.checked_add(1)?;
        proof { assert(id == old(self).next()); assert(id > 0); }
        self.entries.insert(id, None);
        self.next = next;
        proof {
            assert(next as int == id as int + 1);
            assert forall|key: usize| #[trigger] self.entries().contains_key(key) implies 0 < key < self.next() by {
                if key != id {
                    assert(old(self).entries().contains_key(key));
                    assert(0 < key < old(self).next());
                }
            }
        }
        Some(id)
    }

    pub(crate) fn publish(&mut self, id: usize, value: T) -> (result: Result<(), T>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).preserves_absences(old(self)),
            final(self).next() == old(self).next(),
            result == if old(self).entries().contains_key(id) && old(self).entries()[id] is None
                { Ok(()) } else { Err(value) },
            final(self).entries() == if result is Ok { old(self).entries().insert(id, Some(value)) }
                else { old(self).entries() },
    {
        if matches!(self.entries.get(&id), Some(None)) {
            self.entries.insert(id, Some(value));
            Ok(())
        } else {
            Err(value)
        }
    }

    pub(crate) fn get(&self, id: usize) -> (value: Option<&T>)
        ensures match value { Some(value) => self.live(id) == Some(*value), None => self.live(id) is None },
    {
        match self.entries.get(&id) {
            Some(Some(value)) => Some(value),
            _ => None,
        }
    }

    pub(crate) fn remove(&mut self, id: usize) -> (value: Option<T>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).preserves_absences(old(self)),
            final(self).next() == old(self).next(),
            final(self).entries() == old(self).entries().remove(id), value == old(self).live(id),
    {
        self.entries.remove(&id)?
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Phase { Open, Overflow, Closed }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AcquireError { Closed, Exhausted }

#[derive(Debug)]
pub(crate) struct CallPermit(());

#[derive(Debug)]
pub(crate) struct DeliveryPermit(());

pub(crate) struct Gate {
    phase: Phase,
    calls: usize,
    running: bool,
    acquisitions: Ghost<nat>,
}

impl Gate {
    pub(crate) closed spec fn phase(&self) -> Phase { self.phase }
    pub(crate) closed spec fn calls(&self) -> usize { self.calls }
    pub(crate) closed spec fn acquisitions(&self) -> nat { self.acquisitions@ }
    pub(crate) closed spec fn running(&self) -> bool { self.running }
    pub(crate) open spec fn wf(&self) -> bool { self.calls() as nat == self.acquisitions() }

    pub(crate) fn new() -> (gate: Self)
        ensures gate.wf(), gate.phase() is Open, gate.calls() == 0, !gate.running(),
    {
        Self { phase: Phase::Open, calls: 0, running: false, acquisitions: Ghost(0) }
    }

    pub(crate) fn open(&self) -> (open: bool)
        ensures open == (self.phase() is Open),
    {
        matches!(self.phase, Phase::Open)
    }

    pub(crate) fn acquire(&mut self) -> (result: Result<CallPermit, AcquireError>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).phase() == old(self).phase(), final(self).running() == old(self).running(),
            (result is Ok) == (old(self).phase() is Open && old(self).calls() < usize::MAX),
            (!(old(self).phase() is Open)) == (result is Err && result->Err_0 is Closed),
            final(self).acquisitions() == old(self).acquisitions() as int + if result is Ok { 1int } else { 0int },
    {
        if !self.open() {
            return Err(AcquireError::Closed);
        }
        let calls = self.calls.checked_add(1).ok_or(AcquireError::Exhausted)?;
        self.calls = calls;
        self.acquisitions = Ghost(self.acquisitions@ + 1);
        Ok(CallPermit(()))
    }

    pub(crate) fn release(&mut self, permit: CallPermit) -> (last: bool)
        requires old(self).wf(), old(self).acquisitions() > 0,
        ensures final(self).wf(), final(self).phase() == old(self).phase(), final(self).running() == old(self).running(),
            final(self).acquisitions() == old(self).acquisitions() - 1,
            last == (final(self).acquisitions() == 0),
    {
        let CallPermit(()) = permit;
        self.calls -= 1;
        self.acquisitions = Ghost((self.acquisitions@ - 1) as nat);
        self.calls == 0
    }

    pub(crate) fn overflow(&mut self)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).calls() == old(self).calls(), final(self).running() == old(self).running(),
            final(self).phase() == if old(self).phase() is Open { Phase::Overflow } else { old(self).phase() },
    {
        if self.open() {
            self.phase = Phase::Overflow;
        }
    }

    pub(crate) fn cancel(&mut self) -> (was_open: bool)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).calls() == old(self).calls(), final(self).running() == old(self).running(),
            final(self).phase() is Closed, was_open == (old(self).phase() is Open),
    {
        let open = self.open();
        self.phase = Phase::Closed;
        open
    }

    pub(crate) fn admit(&mut self, child_live: bool) -> (permit: Option<DeliveryPermit>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).calls() == old(self).calls(), final(self).phase() == old(self).phase(),
            (permit is Some) == (!(old(self).phase() is Closed) && child_live && !old(self).running()),
            final(self).running() == (permit is Some || old(self).running()),
    {
        if matches!(self.phase, Phase::Closed) || !child_live || self.running {
            return None;
        }
        self.running = true;
        Some(DeliveryPermit(()))
    }

    pub(crate) fn finish(&mut self, permit: DeliveryPermit)
        requires old(self).wf(), old(self).running(),
        ensures final(self).wf(), final(self).calls() == old(self).calls(), final(self).phase() == old(self).phase(),
            !final(self).running(),
    {
        let DeliveryPermit(()) = permit;
        self.running = false;
    }

    pub(crate) fn callback_idle(&self, own: bool) -> (idle: bool)
        ensures idle == (!self.running() || own),
    {
        !self.running || own
    }

    pub(crate) fn drained(&self, own: bool) -> (drained: bool)
        ensures drained == (self.phase() is Closed && self.calls() == 0 && (!self.running() || own)),
    {
        matches!(self.phase, Phase::Closed) && self.calls == 0 && self.callback_idle(own)
    }
}

}

impl std::fmt::Debug for Gate {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Gate")
            .field("phase", &self.phase)
            .field("calls", &self.calls)
            .field("running", &self.running)
            .finish()
    }
}
