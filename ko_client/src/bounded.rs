use vstd::prelude::*;

verus! {

pub(crate) fn fits(used: usize, n: usize, cap: usize) -> (ok: bool)
    ensures ok == (used as int + n as int <= cap),
{
    used <= cap && n <= cap - used
}

pub(crate) fn append(v: &mut Vec<u8>, bytes: &[u8], cap: usize) -> (ok: bool)
    ensures
        ok == (old(v)@.len() + bytes@.len() <= cap),
        final(v)@ == if ok { old(v)@ + bytes@ } else { old(v)@ },
{
    if !fits(v.len(), bytes.len(), cap) {
        return false;
    }
    v.extend_from_slice(bytes);
    proof {
        assert(v@ =~= old(v)@ + bytes@);
    }
    true
}

}

#[cfg(any(all(target_vendor = "apple", feature = "tls"), verus_keep_ghost))]
use std::collections::VecDeque;

#[cfg(any(all(target_vendor = "apple", feature = "tls"), verus_keep_ghost))]
verus! {

#[derive(Debug)]
pub(crate) struct Budget {
    count: usize,
    bytes: usize,
    max_count: usize,
    max_bytes: usize,
}

impl Budget {
    pub(crate) closed spec fn count(&self) -> int { self.count as int }
    pub(crate) closed spec fn bytes(&self) -> int { self.bytes as int }
    pub(crate) closed spec fn limits(&self) -> (int, int) {
        (self.max_count as int, self.max_bytes as int)
    }
    pub(crate) open spec fn wf(&self) -> bool {
        self.count() <= self.limits().0 && self.bytes() <= self.limits().1
    }
    pub(crate) open spec fn room(&self, n: int) -> bool {
        self.count() < self.limits().0 && self.bytes() + n <= self.limits().1
    }

    pub(crate) fn new(max_count: usize, max_bytes: usize) -> (budget: Self)
        ensures budget.wf(), budget.count() == 0, budget.bytes() == 0,
            budget.limits() == (max_count as int, max_bytes as int),
    {
        Self { count: 0, bytes: 0, max_count, max_bytes }
    }

    pub(crate) fn reserve(&mut self, n: usize) -> (ok: bool)
        requires old(self).wf(),
        ensures
            final(self).wf(), final(self).limits() == old(self).limits(),
            ok == old(self).room(n as int),
            final(self).count() == old(self).count() + if ok { 1int } else { 0int },
            final(self).bytes() == old(self).bytes() + if ok { n as int } else { 0int },
    {
        if self.count >= self.max_count || !fits(self.bytes, n, self.max_bytes) {
            return false;
        }
        self.count += 1;
        self.bytes += n;
        true
    }

    pub(crate) fn release(&mut self, n: usize)
        requires old(self).wf(), old(self).count() > 0, old(self).bytes() >= n,
        ensures final(self).wf(), final(self).limits() == old(self).limits(),
            final(self).count() == old(self).count() - 1,
            final(self).bytes() == old(self).bytes() - n,
    {
        self.count -= 1;
        self.bytes -= n;
    }

    pub(crate) fn clear(&mut self)
        ensures final(self).wf(), final(self).limits() == old(self).limits(),
            final(self).count() == 0, final(self).bytes() == 0,
    {
        self.count = 0;
        self.bytes = 0;
    }

    pub(crate) fn high(&self, count: usize, bytes: usize) -> (yes: bool)
        ensures yes == (self.count() >= count || self.bytes() >= bytes),
    {
        self.count >= count || self.bytes >= bytes
    }

}

#[derive(Debug)]
pub(crate) struct Fifo<T> {
    entries: VecDeque<(T, usize)>,
    budget: Budget,
}

spec fn charge<T>(entries: Seq<(T, usize)>) -> nat
    decreases entries.len(),
{
    if entries.len() == 0 { 0 } else { entries[0].1 as nat + charge(entries.drop_first()) }
}

proof fn charge_push<T>(entries: Seq<(T, usize)>, item: (T, usize))
    ensures charge(entries.push(item)) == charge(entries) + item.1,
    decreases entries.len(),
{
    let pushed = entries.push(item);
    reveal_with_fuel(charge, 2);
    if entries.len() == 0 {
        assert(pushed[0] == item);
        assert(pushed.drop_first() =~= Seq::<(T, usize)>::empty());
    } else {
        assert(pushed[0] == entries[0]);
        assert(pushed.drop_first() =~= entries.drop_first().push(item));
        charge_push(entries.drop_first(), item);
    }
}

impl<T> Fifo<T> {
    pub(crate) closed spec fn entries(&self) -> Seq<(T, usize)> { self.entries@ }
    pub(crate) closed spec fn budget(&self) -> Budget { self.budget }
    pub(crate) closed spec fn wf(&self) -> bool {
        self.budget().wf() && self.entries().len() == self.budget().count()
            && charge(self.entries()) == self.budget().bytes()
    }

    pub(crate) fn new(max_count: usize, max_bytes: usize) -> (fifo: Self)
        ensures fifo.wf(), fifo.entries().len() == 0,
            fifo.budget().limits() == (max_count as int, max_bytes as int),
    {
        Self { entries: VecDeque::new(), budget: Budget::new(max_count, max_bytes) }
    }

    pub(crate) fn high(&self, count: usize, bytes: usize) -> (yes: bool)
        ensures yes == (self.budget().count() >= count || self.budget().bytes() >= bytes),
    {
        self.budget.high(count, bytes)
    }

    pub(crate) fn low(&self, count: usize, bytes: usize) -> (yes: bool)
        ensures yes == (self.budget().count() < count && self.budget().bytes() < bytes),
    {
        !self.budget.high(count, bytes)
    }

    #[cfg(any(test, verus_keep_ghost))]
    pub(crate) fn bytes(&self) -> (n: usize)
        ensures n == self.budget().bytes(),
    {
        self.budget.bytes
    }

    pub(crate) fn push(&mut self, item: T, n: usize) -> (result: Result<(), T>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).budget().limits() == old(self).budget().limits(),
            result == if old(self).budget().room(n as int) { Ok(()) } else { Err(item) },
            final(self).entries() == if result is Ok { old(self).entries().push((item, n)) }
                else { old(self).entries() },
    {
        let ghost before = self.entries@;
        if !self.budget.reserve(n) {
            return Err(item);
        }
        self.entries.push_back((item, n));
        proof { charge_push(before, (item, n)); }
        Ok(())
    }

    pub(crate) fn push_front(&mut self, item: T, n: usize) -> (result: Result<(), T>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).budget().limits() == old(self).budget().limits(),
            result == if old(self).budget().room(n as int) { Ok(()) } else { Err(item) },
            final(self).entries() == if result is Ok { seq![(item, n)] + old(self).entries() }
                else { old(self).entries() },
    {
        let ghost before = self.entries@;
        if !self.budget.reserve(n) {
            return Err(item);
        }
        self.entries.push_front((item, n));
        proof { assert(self.entries@.drop_first() =~= before); }
        Ok(())
    }

    pub(crate) fn pop_front(&mut self) -> (result: Option<T>)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).budget().limits() == old(self).budget().limits(),
            result == if old(self).entries().len() > 0 { Some(old(self).entries()[0].0) }
                else { None },
            final(self).entries() == if result is Some { old(self).entries().drop_first() }
                else { old(self).entries() },
    {
        let ghost before = self.entries@;
        let (item, n) = self.entries.pop_front()?;
        proof { assert(before.drop_first() =~= self.entries@); }
        self.budget.release(n);
        Some(item)
    }

    pub(crate) fn front(&self) -> (result: Option<&T>)
        ensures result == if self.entries().len() > 0 { Some(&self.entries()[0].0) } else { None },
    {
        match self.entries.len() {
            0 => None,
            _ => Some(&self.entries[0].0),
        }
    }

    pub(crate) fn clear(&mut self)
        ensures final(self).wf(), final(self).entries().len() == 0,
            final(self).budget().limits() == old(self).budget().limits(),
    {
        self.entries.clear();
        self.budget.clear();
    }
}

}
