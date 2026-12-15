use vstd::prelude::*;

verus! {

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct At(u64);

impl At {
    pub(crate) closed spec fn ns(self) -> u64 { self.0 }

    pub(crate) fn new(ns: u64) -> (at: Self)
        ensures at.ns() == ns,
    {
        Self(ns)
    }

    pub(crate) fn nanos(self) -> (ns: u64)
        ensures ns == self.ns(),
    {
        self.0
    }

    pub(crate) open spec fn end(self, limit: u64) -> int {
        if self.ns() + limit <= u64::MAX { self.ns() + limit } else { u64::MAX as int }
    }

    fn after(self, limit: u64) -> (at: Self)
        ensures at.ns() as int == self.end(limit),
    {
        Self(self.0.saturating_add(limit))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Limits {
    pub(crate) watchdog: u64,
    pub(crate) probe: u64,
}

#[derive(Debug)]
pub(crate) struct Watch {
    heard: At,
    probe: Option<At>,
}

impl Watch {
    pub(crate) closed spec fn last(&self) -> At { self.heard }

    pub(crate) closed spec fn pending(&self) -> Option<At> { self.probe }

    pub(crate) fn new(at: At) -> (watch: Self)
        ensures watch.last() == at, watch.pending() is None,
    {
        Self { heard: at, probe: None }
    }

    pub(crate) fn heard(&mut self, at: At)
        ensures
            final(self).last() == if at.ns() > old(self).last().ns() { at } else { old(self).last() },
            final(self).pending() == if at.ns() > old(self).last().ns() { None } else { old(self).pending() },
    {
        if at.0 > self.heard.0 {
            self.heard = at;
            self.clear_probe();
        }
    }

    pub(crate) fn probe(&mut self, now: At, limits: Limits)
        ensures
            final(self).last() == old(self).last(),
            final(self).pending() matches Some(at) && at.ns() as int == match old(self).pending() {
                Some(earlier) if earlier.ns() <= now.end(limits.probe) => earlier.ns() as int,
                _ => now.end(limits.probe),
            },
    {
        let next = now.after(limits.probe);
        self.probe = Some(match self.probe {
            Some(at) if at.0 <= next.0 => at,
            _ => next,
        });
    }

    pub(crate) fn clear_probe(&mut self)
        ensures final(self).last() == old(self).last(), final(self).pending() is None,
    {
        self.probe = None;
    }

    pub(crate) fn probe_deadline(&self) -> (deadline: Option<At>)
        ensures deadline == self.pending(),
    {
        self.probe
    }

    pub(crate) fn silent(&self, now: At, limits: Limits) -> (silent: bool)
        ensures
            silent == (now.ns() >= self.last().end(limits.watchdog)
                || (self.pending() matches Some(at) && now.ns() >= at.ns())),
            !silent ==> now.ns() < self.last().ns() + limits.watchdog,
    {
        now.0 >= self.heard.after(limits.watchdog).0
            || match self.probe {
                Some(at) => now.0 >= at.0,
                None => false,
            }
    }
}

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_hints_watch_live_and_stalled_links() {
        let limits = Limits {
            watchdog: 60,
            probe: 3,
        };
        let mut live = Watch::new(At::new(10));
        let mut stalled = Watch::new(At::new(10));
        live.probe(At::new(20), limits);
        stalled.probe(At::new(20), limits);

        stalled.heard(At::new(10));
        stalled.heard(At::new(9));
        stalled.probe(At::new(21), limits);
        assert_eq!(stalled.probe_deadline().map(At::nanos), Some(23));
        assert_eq!(
            [22, 23].map(|now| stalled.silent(At::new(now), limits)),
            [false, true],
        );

        live.heard(At::new(21));
        assert_eq!(live.probe_deadline(), None);
        assert_eq!(
            [23, 80, 81].map(|now| live.silent(At::new(now), limits)),
            [false, false, true],
        );
    }

    #[test]
    fn clearing_a_probe_keeps_the_watchdog() {
        let limits = Limits {
            watchdog: 60,
            probe: 3,
        };
        let mut watch = Watch::new(At::new(10));
        watch.probe(At::new(19), limits);
        assert_eq!(watch.probe_deadline(), Some(At::new(22)));
        watch.clear_probe();
        assert_eq!(watch.probe_deadline(), None);
        assert_eq!(
            [22, 69, 70].map(|now| watch.silent(At::new(now), limits)),
            [false, false, true],
        );
    }
}
