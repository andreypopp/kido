use vstd::prelude::*;

use crate::connect::Backoff;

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

    spec fn end(self, limit: u64) -> int {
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
    pub(crate) join: u64,
    pub(crate) watchdog: u64,
    pub(crate) probe: u64,
}

#[derive(Debug)]
struct Watch {
    heard: At,
    probe: Option<At>,
}

impl Watch {
    fn new(at: At) -> (watch: Self)
        ensures watch.heard == at, watch.probe is None,
    {
        Self { heard: at, probe: None }
    }

    spec fn after_heard(&self, at: At) -> Self {
        if at.ns() > self.heard.ns() { Self { heard: at, probe: None } } else { *self }
    }

    fn heard(&mut self, at: At)
        ensures *final(self) == old(self).after_heard(at),
    {
        if at.0 > self.heard.0 {
            self.heard = at;
            self.probe = None;
        }
    }

    fn probe(&mut self, now: At, limits: Limits) -> (ping: bool)
        ensures
            ping == (old(self).probe is None),
            final(self).heard == old(self).heard,
            final(self).probe matches Some(at) && at.ns() as int == old(self).probe_of(now, limits),
    {
        let ping = self.probe.is_none();
        let next = now.after(limits.probe);
        self.probe = Some(match self.probe {
            Some(at) if at.0 <= next.0 => at,
            _ => next,
        });
        ping
    }

    spec fn probe_of(&self, now: At, limits: Limits) -> int {
        match self.probe {
            Some(at) if at.ns() <= now.end(limits.probe) => at.ns() as int,
            _ => now.end(limits.probe),
        }
    }

    spec fn expires(&self, limits: Limits) -> int {
        let idle = self.heard.end(limits.watchdog);
        match self.probe {
            Some(at) if at.ns() < idle => at.ns() as int,
            _ => idle,
        }
    }

    fn deadline(&self, limits: Limits) -> (deadline: At)
        ensures deadline.ns() as int == self.expires(limits),
    {
        let idle = self.heard.after(limits.watchdog);
        match self.probe {
            Some(at) if at.0 < idle.0 => at,
            _ => idle,
        }
    }

    fn silent(&self, now: At, limits: Limits) -> (silent: bool)
        ensures
            silent == (now.ns() >= self.heard.end(limits.watchdog)
                || (self.probe matches Some(at) && now.ns() >= at.ns())),
            !silent ==> now.ns() < self.heard.ns() + limits.watchdog,
            silent == (now.ns() >= self.expires(limits)),
    {
        now.0 >= self.deadline(limits).0
    }
}


#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Class { Terminal, NoServer, Other }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reported { Nothing, Other, NoServer }

#[derive(Debug)]
enum Client {
    Waiting { retry: At },
    Joining { due: At },
    Probing { due: At },
    Up(Watch),
    Stopped,
}

#[derive(Debug)]
enum Reads { Reading(Watch), Paused }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Retry { Fresh, Again(Backoff) }

impl Retry {
    spec fn wf(self) -> bool {
        self matches Retry::Again(backoff) ==> backoff.wf()
    }
}

#[derive(Debug)]
enum Wire { Waiting { from: At }, Connecting, Open(Reads) }

#[derive(Debug)]
struct ViewState { id: u64, wire: Wire, retry: Retry, refused: bool }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Lost { Outage { report: bool, down: Vec<u64> }, Stop { closed: Vec<u64> } }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Failed { Probe, Lost(Lost) }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Probed { Mismatch { closed: Vec<u64> }, Lost(Lost) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Due { None, Dial, Join, Probe, Silent, View(u64) }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Rejoin { Ignore, Rejoin { down: Vec<u64> } }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Carrier { Quic, Stream { moved: bool } }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Hint { Ignore, Migrate, Rejoin, Probe { client: bool, views: Vec<u64> } }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Opened { Kept, Stale, Stopped }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Verdict { Admission, Gone, Stream, Refused, Fault(Class) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum End { Gone, Fault(Class) }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Step { Ignore, Retry, Down, End, Client(Lost) }

#[derive(Debug)]
pub(crate) struct Links {
    limits: Limits,
    client: Client,
    backoff: Backoff,
    reported: Reported,
    views: Vec<ViewState>,
    floor: u64,
}

impl Links {
    pub(crate) closed spec fn joining(&self) -> bool {
        self.client is Joining
    }

    pub(crate) closed spec fn probing(&self) -> bool {
        self.client is Probing
    }

    pub(crate) closed spec fn stable_client(&self, next: &Self) -> bool {
        next.client == self.client && self.stable_outage(next)
    }

    spec fn stable_outage(&self, next: &Self) -> bool {
        next.backoff == self.backoff && next.reported == self.reported && next.limits == self.limits
    }

    spec fn fresh_outage(&self) -> bool {
        self.backoff.value() == 100 && self.reported is Nothing
    }

    pub(crate) closed spec fn starts_join(&self, now: At, limits: Limits) -> bool {
        self.client matches Client::Joining { due } && due.ns() == now.end(limits.join)
            && self.limits == limits
    }

    pub(crate) closed spec fn join_step(&self, next: &Self, now: At) -> bool {
        next.views@ == self.views@ && self.stable_outage(next)
            && match self.client {
                Client::Waiting { retry } if now.ns() >= retry.ns() => next.starts_join(now, self.limits),
                _ => self.stable_client(next),
            }
    }

    pub(crate) closed spec fn join_deadline(&self, due: Option<At>) -> bool {
        due == match self.client { Client::Joining { due } => Some(due), _ => None }
    }

    pub(crate) closed spec fn greeting(&self, next: &Self, heard: At) -> bool {
        next.client matches Client::Up(w) && w.heard == heard && w.probe is None
            && next.fresh_outage() && next.views@ == self.views@
    }

    pub(crate) closed spec fn join_failure(&self, next: &Self, now: At, class: Class, failed: Failed) -> bool {
        if class is Other {
            failed is Probe && (next.client matches Client::Probing { due }
                && due.ns() == now.end(self.limits.join))
                && self.stable_outage(next) && next.views@ == self.views@
        } else {
            failed matches Failed::Lost(lost) && self.outcome(self.views@, next, now, class, lost)
        }
    }

    pub(crate) closed spec fn probe_result(&self, next: &Self, now: At, mismatch: bool, class: Class, probed: Probed) -> bool {
        if mismatch {
            probed matches Probed::Mismatch { closed }
                && Self::stopped_with(self.views@, next, closed@) && self.stable_outage(next)
        } else {
            probed matches Probed::Lost(lost) && self.outcome(self.views@, next, now, class, lost)
        }
    }

    pub(crate) closed spec fn rejoined(&self, next: &Self, now: At, result: Rejoin) -> bool {
        self.stable_outage(next) && if self.client is Stopped {
                next.client is Stopped && next.views@ == self.views@ && result is Ignore
            } else {
                next.starts_join(now, self.limits)
                    && Self::reset(self.views@, next.views@, now)
                    && (result matches Rejoin::Rejoin { down } && down@ == Self::ids(self.views@, self.views@.len(), false))
            }
    }

    pub(crate) closed spec fn heard_at(&self, next: &Self, at: At) -> bool {
        self.stable_outage(next) && next.views@ == self.views@ && match self.client {
            Client::Up(w) => next.client matches Client::Up(watch) && watch == w.after_heard(at),
            _ => next.client == self.client,
        }
    }

    pub(crate) closed spec fn deadline_is(&self, deadline: Option<At>) -> bool {
        Self::time(deadline) == self.minimum(self.views@.len(), true)
            && (!(self.client is Stopped) ==> deadline is Some)
            && (self.client is Up ==> forall|i: int| 0 <= i < self.views@.len()
                ==> Self::before_waiting(#[trigger] self.views@[i], deadline))
    }

    pub(crate) closed spec fn due_is(&self, now: At, due: Due) -> bool {
        ((due is None) <==> Self::future(self.minimum(self.views@.len(), false), now)) &&
            match due {
                Due::Dial => self.client matches Client::Waiting { retry } && now.ns() >= retry.ns(),
                Due::Join => self.client matches Client::Joining { due } && now.ns() >= due.ns(),
                Due::Probe => self.client matches Client::Probing { due } && now.ns() >= due.ns(),
                Due::Silent => self.client matches Client::Up(watch) && now.ns() >= watch.expires(self.limits),
                Due::View(id) => Self::future(self.client_expiry(), now) && exists|i: int|
                    0 <= i < self.views@.len() && (#[trigger] self.views@[i]).id == id
                    && !Self::future(Self::view_expiry(self.views@[i], self.limits), now)
                    && forall|j: int| 0 <= j < i ==> Self::future(Self::view_expiry(#[trigger] self.views@[j], self.limits), now),
                Due::None => Self::future(self.client_expiry(), now)
                    && forall|j: int| 0 <= j < self.views@.len() ==>
                        Self::future(Self::view_expiry(#[trigger] self.views@[j], self.limits), now),
            }
    }

    pub(crate) closed spec fn hint_is(&self, next: &Self, now: At, carrier: Carrier, hint: Hint) -> bool {
        self.stable_outage(next) && if self.client is Stopped {
                hint is Ignore && next.client == self.client && next.views@ == self.views@
            } else if carrier is Quic {
                hint is Migrate && next.client == self.client && next.views@ == self.views@
            } else if !(self.client is Up) || carrier == (Carrier::Stream { moved: true }) {
                hint is Rejoin && next.client == self.client && next.views@ == self.views@
            } else {
                let w = self.client->Up_0;
                hint matches Hint::Probe { client, views } && client == (w.probe is None)
                    && (next.client matches Client::Up(p) && p.heard == w.heard
                    && (p.probe matches Some(at) && at.ns() == w.probe_of(now, self.limits)))
                    && views@ == Self::ping_ids(self.views@, self.views@.len())
                    && next.views@.len() == self.views@.len()
                    && forall|i: int| 0 <= i < self.views@.len() ==>
                        #[trigger] Self::probed_view(self.views@[i], next.views@[i], now, self.limits)
            }
    }

    closed spec fn waiting_views(&self) -> bool {
        forall|i: int| 0 <= i < self.views@.len() ==> (#[trigger] self.views@[i]).wire is Waiting
    }

    closed spec fn distinct(rows: Seq<ViewState>) -> bool {
        forall|i: int, j: int| #![trigger rows[i], rows[j]]
            0 <= i < j < rows.len() ==> rows[i].id != rows[j].id
    }

    closed spec fn below(rows: Seq<ViewState>, floor: u64) -> bool {
        forall|i: int| 0 <= i < rows.len() ==> (#[trigger] rows[i]).id < floor
    }

    closed spec fn same_ids(rows: Seq<ViewState>, next: Seq<ViewState>) -> bool {
        rows.len() == next.len() &&
            forall|i: int| 0 <= i < next.len() ==> (#[trigger] next[i]).id == rows[i].id
    }

    spec fn reset_row(v: ViewState, now: At) -> ViewState {
        if v.wire is Waiting { v } else { ViewState { wire: Wire::Waiting { from: now }, ..v } }
    }

    spec fn reset(rows: Seq<ViewState>, next: Seq<ViewState>, now: At) -> bool {
        rows.len() == next.len() &&
            forall|i: int| 0 <= i < next.len() ==> #[trigger] next[i] == Self::reset_row(rows[i], now)
    }

    spec fn retries(rows: Seq<ViewState>) -> bool {
        forall|i: int| 0 <= i < rows.len() ==> (#[trigger] rows[i]).retry.wf()
    }

    closed spec fn contains(rows: Seq<ViewState>, id: u64) -> bool {
        exists|i: int| 0 <= i < rows.len() && (#[trigger] rows[i]).id == id
    }

    closed spec fn retained(rows: Seq<ViewState>, next: Seq<ViewState>) -> bool {
        forall|id: u64| #[trigger] Self::contains(next, id) ==> Self::contains(rows, id)
    }

    pub(crate) closed spec fn preserves_ids(&self, next: &Self) -> bool {
        self.floor == next.floor && Self::retained(self.views@, next.views@)
    }

    proof fn id_invariants(rows: Seq<ViewState>, next: Seq<ViewState>, floor: u64)
        requires Self::same_ids(rows, next), Self::distinct(rows), Self::below(rows, floor),
        ensures Self::distinct(next), Self::below(next, floor), Self::retained(rows, next),
    {
        assert forall|i: int, j: int| #![trigger next[i], next[j]]
            0 <= i < j < next.len() implies next[i].id != next[j].id by {
            assert(rows[i].id != rows[j].id);
        }
        assert forall|id: u64| #[trigger] Self::contains(next, id) implies Self::contains(rows, id) by {
            let i = choose|i: int| 0 <= i < next.len() && (#[trigger] next[i]).id == id;
            assert(rows[i].id == id);
        }
    }

    proof fn retained_through(a: Seq<ViewState>, b: Seq<ViewState>, c: Seq<ViewState>)
        requires Self::retained(a, b), Self::retained(b, c),
        ensures Self::retained(a, c),
    {
        assert forall|id: u64| #[trigger] Self::contains(c, id) implies Self::contains(a, id) by {
            assert(Self::contains(b, id));
        }
    }

    pub(crate) closed spec fn wf(&self) -> bool {
        self.backoff.wf() && (!(self.client is Up) ==> self.waiting_views())
            && (self.client is Stopped ==> self.views@.len() == 0)
            && Self::distinct(self.views@) && Self::below(self.views@, self.floor)
            && Self::retries(self.views@)
    }

    pub(crate) closed spec fn initial(&self) -> bool {
        self.fresh_outage() && self.views@.len() == 0 && self.floor == 0
    }

    pub(crate) fn new(now: At, limits: Limits) -> (links: Self)
        ensures links.wf(), links.starts_join(now, limits), links.initial(),
    {
        Self {
            limits,
            client: Client::Joining { due: now.after(limits.join) },
            backoff: Backoff::first(),
            reported: Reported::Nothing,
            views: Vec::new(),
            floor: 0,
        }
    }

    pub(crate) fn join(&mut self, now: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).join_step(final(self), now),
    {
        match self.client {
            Client::Waiting { retry } if now.0 >= retry.0 => {
                self.client = Client::Joining { due: now.after(self.limits.join) };
            }
            _ => {}
        }
    }

    pub(crate) fn join_due(&self) -> (due: Option<At>)
        requires self.wf(),
        ensures self.join_deadline(due),
    {
        match self.client { Client::Joining { due } => Some(due), _ => None }
    }

    pub(crate) fn greeted(&mut self, heard: At)
        requires old(self).wf(), old(self).joining(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).greeting(final(self), heard),
    {
        self.client = Client::Up(Watch::new(heard));
        self.backoff = Backoff::first();
        self.reported = Reported::Nothing;
    }

    pub(crate) fn join_failed(&mut self, now: At, class: Class) -> (failed: Failed)
        requires old(self).wf(), old(self).joining(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).join_failure(final(self), now, class, failed),
    {
        if matches!(class, Class::Other) {
            self.client = Client::Probing { due: now.after(self.limits.join) };
            Failed::Probe
        } else {
            Failed::Lost(self.lost(now, class))
        }
    }

    pub(crate) fn probed(&mut self, now: At, mismatch: bool, class: Class) -> (probed: Probed)
        requires old(self).wf(), old(self).probing(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).probe_result(final(self), now, mismatch, class, probed),
    {
        if mismatch {
            let closed = self.reset_views(true, now);
            self.client = Client::Stopped;
            Probed::Mismatch { closed }
        } else {
            Probed::Lost(self.lost(now, class))
        }
    }

    pub(crate) closed spec fn loss_step(&self, next: &Self, now: At, class: Class, lost: Lost) -> bool {
        if self.client is Stopped || self.client is Waiting {
            self.stable_client(next) && next.views@ == self.views@
                && (lost matches Lost::Outage { report, down } && !report && down@.len() == 0)
        } else {
            self.outcome(self.views@, next, now, class, lost)
        }
    }

    spec fn stopped_with(rows: Seq<ViewState>, next: &Self, closed: Seq<u64>) -> bool {
        next.client is Stopped && next.views@.len() == 0 && closed == Self::ids(rows, rows.len(), true)
    }

    spec fn outcome(&self, rows: Seq<ViewState>, next: &Self, now: At, class: Class, lost: Lost) -> bool {
        let report = class is Terminal || self.reported is Nothing
            || (class is NoServer && !(self.reported is NoServer));
        next.reported == if report {
            if class is NoServer { Reported::NoServer } else { Reported::Other }
        } else { self.reported }
        && if class is Terminal {
            lost matches Lost::Stop { closed } && Self::stopped_with(rows, next, closed@)
        } else {
            lost matches Lost::Outage { report: reported, down } && reported == report
                && (next.client matches Client::Waiting { retry }
                && retry.ns() == now.end(self.backoff.nanoseconds()))
                && Self::reset(rows, next.views@, now)
                && next.backoff.value() == self.backoff.next_value()
                && down@ == Self::ids(rows, rows.len(), false)
        }
    }

    pub(crate) fn lost(&mut self, now: At, class: Class) -> (lost: Lost)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).loss_step(final(self), now, class, lost),
    {
        if matches!(self.client, Client::Waiting { .. } | Client::Stopped) {
            return Lost::Outage { report: false, down: Vec::new() };
        }
        let report = matches!(class, Class::Terminal) || matches!(self.reported, Reported::Nothing)
            || (matches!(class, Class::NoServer) && !matches!(self.reported, Reported::NoServer));
        if report {
            self.reported = if matches!(class, Class::NoServer) { Reported::NoServer } else { Reported::Other };
        }
        let terminal = matches!(class, Class::Terminal);
        let ids = self.reset_views(terminal, now);
        if terminal {
            self.client = Client::Stopped;
            Lost::Stop { closed: ids }
        } else {
            self.client = Client::Waiting { retry: now.after(self.backoff.nanos()) };
            self.backoff = self.backoff.after();
            Lost::Outage { report, down: ids }
        }
    }

    spec fn ids(rows: Seq<ViewState>, n: nat, all: bool) -> Seq<u64>
        decreases n,
    {
        if n == 0 { Seq::empty() } else {
            let v = rows[n - 1];
            let prefix = Self::ids(rows, (n - 1) as nat, all);
            if all || !(v.wire is Waiting) { prefix.push(v.id) } else { prefix }
        }
    }

    fn reset_views(&mut self, remove: bool, now: At) -> (ids: Vec<u64>)
        requires old(self).wf(),
        ensures old(self).preserves_ids(final(self)),
            Self::distinct(final(self).views@), Self::below(final(self).views@, final(self).floor),
            final(self).waiting_views(), Self::retries(final(self).views@),
            ids@ == Self::ids(old(self).views@, old(self).views@.len(), remove),
            if remove { final(self).views@.len() == 0 } else { Self::reset(old(self).views@, final(self).views@, now) },
            old(self).stable_client(final(self)),
    {
        let ghost rows = self.views@;
        let mut ids = Vec::new();
        let mut i = 0;
        while i < self.views.len()
            invariant
                i <= rows.len(), rows == old(self).views@,
                self.views@.len() == rows.len(), self.floor == old(self).floor,
                forall|j: int| 0 <= j < rows.len() ==> (#[trigger] self.views@[j]).id == rows[j].id,
                ids@ == Self::ids(rows, i as nat, remove),
                forall|j: int| 0 <= j < i ==> (#[trigger] self.views@[j]).wire is Waiting,
                forall|j: int| 0 <= j < i ==> #[trigger] self.views@[j] == Self::reset_row(rows[j], now),
                forall|j: int| i <= j < rows.len() ==> #[trigger] self.views@[j] == rows[j],
                old(self).stable_client(self),
            decreases rows.len() - i,
        {
            let v = &self.views[i];
            if remove || !matches!(v.wire, Wire::Waiting { .. }) {
                ids.push(v.id);
            }
            assert(Self::ids(rows, (i + 1) as nat, remove) ==
                if remove || !(rows[i as int].wire is Waiting) {
                    Self::ids(rows, i as nat, remove).push(rows[i as int].id)
                } else { Self::ids(rows, i as nat, remove) });
            if !matches!(v.wire, Wire::Waiting { .. }) {
                self.views[i].wire = Wire::Waiting { from: now };
            }
            i += 1;
        }
        if remove {
            self.views.clear();
        } else {
            proof { Self::id_invariants(rows, self.views@, self.floor); }
        }
        ids
    }

    pub(crate) fn rejoin(&mut self, now: At) -> (result: Rejoin)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).rejoined(final(self), now, result),
    {
        if matches!(self.client, Client::Stopped) {
            return Rejoin::Ignore;
        }
        let down = self.reset_views(false, now);
        self.client = Client::Joining { due: now.after(self.limits.join) };
        Rejoin::Rejoin { down }
    }

    pub(crate) fn heard(&mut self, at: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).heard_at(final(self), at),
    {
        if let Client::Up(watch) = &mut self.client {
            watch.heard(at);
        }
    }

    spec fn first_at(&self, id: u64, i: int) -> bool {
        0 <= i < self.views@.len() && self.views@[i].id == id
            && forall|j: int| 0 <= j < i ==> (#[trigger] self.views@[j]).id != id
    }

    closed spec fn has_no_view(&self, id: u64) -> bool {
        !Self::contains(self.views@, id)
    }

    fn index(&self, id: u64) -> (index: Option<usize>)
        ensures match index {
            Some(i) => self.first_at(id, i as int),
            None => self.has_no_view(id),
        },
    {
        let mut i = 0;
        while i < self.views.len()
            invariant i <= self.views@.len(),
                forall|j: int| 0 <= j < i ==> (#[trigger] self.views@[j]).id != id,
            decreases self.views@.len() - i,
        {
            if self.views[i].id == id {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    pub(crate) fn open(&mut self, id: u64) -> (opened: Opened)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)),
            old(self).open_step(final(self), id, opened),
    {
        if matches!(self.client, Client::Stopped) {
            return Opened::Stopped;
        }
        if id < self.floor || id == u64::MAX {
            return Opened::Stale;
        }
        self.views.push(ViewState { id, wire: Wire::Waiting { from: At(0) }, retry: Retry::Fresh, refused: false });
        self.floor = id + 1;
        proof {
            let rows = old(self).views@;
            let next = self.views@;
            assert forall|i: int, j: int| #![trigger next[i], next[j]]
                0 <= i < j < next.len() implies next[i].id != next[j].id by {
                if j == rows.len() {
                    assert(rows[i].id < old(self).floor);
                } else {
                    assert(rows[i].id != rows[j].id);
                }
            }
        }
        Opened::Kept
    }

    pub(crate) closed spec fn open_step(&self, next: &Self, id: u64, opened: Opened) -> bool {
        self.floor <= next.floor && ((opened is Kept) <==> (!(self.client is Stopped) && self.floor <= id < u64::MAX)) &&
            ((opened is Stopped) <==> (self.client is Stopped)) &&
            if opened is Kept {
                next.views@ == self.views@.push(ViewState { id, wire: Wire::Waiting { from: At(0) }, retry: Retry::Fresh, refused: false })
                    && next.floor == id + 1
            } else {
                next.views@ == self.views@ && next.floor == self.floor
            }
    }

    closed spec fn removed(&self, next: &Self, id: u64) -> bool {
        next.has_no_view(id) && exists|i: int|
            #[trigger] self.first_at(id, i) && next.views@ == self.views@.remove(i)
    }

    pub(crate) closed spec fn close_step(&self, next: &Self, id: u64, removed: bool) -> bool {
        removed == !self.has_no_view(id) &&
            if removed { self.removed(next, id) } else { next.views@ == self.views@ }
    }

    pub(crate) fn close(&mut self, id: u64) -> (removed: bool)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)),
            old(self).preserves_ids(final(self)),
            old(self).close_step(final(self), id, removed),
    {
        let Some(i) = self.index(id) else { return false; };
        self.remove_at(i);
        true
    }

    fn remove_at(&mut self, i: usize)
        requires old(self).wf(), i < old(self).views@.len(),
            old(self).first_at(old(self).views@[i as int].id, i as int),
        ensures final(self).wf(), old(self).stable_client(final(self)),
            old(self).preserves_ids(final(self)),
            old(self).removed(final(self), old(self).views@[i as int].id),
    {
        let ghost id = self.views@[i as int].id;
        self.views.remove(i);
        proof {
            let rows = old(self).views@;
            let next = self.views@;
            assert forall|j: int, k: int| #![trigger next[j], next[k]]
                0 <= j < k < next.len() implies next[j].id != next[k].id by {
                let a = if j < i { j } else { j + 1 };
                let b = if k < i { k } else { k + 1 };
                assert(rows[a].id != rows[b].id);
            }
            assert forall|j: int| 0 <= j < next.len() implies (#[trigger] next[j]).id != id by {
                let k = if j < i { j } else { j + 1 };
                assert(rows[k].id != rows[i as int].id);
            }
            assert forall|key: u64| #[trigger] Self::contains(next, key) implies Self::contains(rows, key) by {
                let j = choose|j: int| 0 <= j < next.len() && (#[trigger] next[j]).id == key;
                let k = if j < i { j } else { j + 1 };
                assert(rows[k].id == key);
            }
            assert(old(self).first_at(id, i as int));
        }
    }

    spec fn waiting(rows: Seq<ViewState>, n: nat, now: At) -> Seq<u64>
        decreases n,
    {
        if n == 0 { Seq::empty() } else {
            let v = rows[n - 1];
            let prefix = Self::waiting(rows, (n - 1) as nat, now);
            if v.wire matches Wire::Waiting { from } && from.ns() <= now.ns() { prefix.push(v.id) } else { prefix }
        }
    }

    pub(crate) closed spec fn pending_ids(&self, now: At, ids: Seq<u64>) -> bool {
        ids == if self.client is Up { Self::waiting(self.views@, self.views@.len(), now) } else { Seq::<u64>::empty() }
    }

    pub(crate) fn pending(&self, now: At) -> (ids: Vec<u64>)
        requires self.wf(),
        ensures self.pending_ids(now, ids@),
    {
        let mut ids = Vec::new();
        if !matches!(self.client, Client::Up(_)) {
            return ids;
        }
        let mut i = 0;
        while i < self.views.len()
            invariant i <= self.views@.len(), ids@ == Self::waiting(self.views@, i as nat, now),
            decreases self.views@.len() - i,
        {
            if matches!(self.views[i].wire, Wire::Waiting { from } if from.0 <= now.0) {
                ids.push(self.views[i].id);
            }
            assert(ids@ == Self::waiting(self.views@, (i + 1) as nat, now));
            i += 1;
        }
        ids
    }

    pub(crate) closed spec fn view_dialing(&self, next: &Self, id: u64) -> bool {
        self.view_updated(next, id, |wire: Wire|
            if self.client is Up && wire is Waiting { Wire::Connecting } else { wire })
    }

    pub(crate) fn dialing(&mut self, id: u64)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)), old(self).preserves_ids(final(self)),
            old(self).view_dialing(final(self), id),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.client, Client::Up(_)) && matches!(self.views[i].wire, Wire::Waiting { .. }) {
            self.views[i].wire = Wire::Connecting;
            proof { Self::id_invariants(old(self).views@, self.views@, self.floor); }
        }
    }

    pub(crate) closed spec fn view_upgraded(&self, next: &Self, id: u64, heard: At) -> bool {
        self.row_updated(next, id, |row: ViewState|
            if row.wire is Connecting {
                ViewState { wire: Wire::Open(Reads::Reading(Watch { heard, probe: None })), refused: false, ..row }
            } else { row })
    }

    pub(crate) fn upgraded(&mut self, id: u64, heard: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)), old(self).preserves_ids(final(self)),
            old(self).view_upgraded(final(self), id, heard),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Connecting) {
            assert(self.client is Up);
            self.views[i].wire = Wire::Open(Reads::Reading(Watch::new(heard)));
            self.views[i].refused = false;
            proof { Self::id_invariants(old(self).views@, self.views@, self.floor); }
        }
    }

    spec fn waited(v: ViewState, next: ViewState, now: At) -> bool {
        v.id == next.id && v.refused == next.refused && match (next.wire, next.retry) {
            (Wire::Waiting { from }, Retry::Again(backoff)) => match v.retry {
                Retry::Fresh => from == now && backoff.value() == 100,
                Retry::Again(prior) => from.ns() == now.end(prior.nanoseconds()) && backoff.value() == prior.next_value(),
            },
            _ => false,
        }
    }

    spec fn waited_at(&self, next: &Self, id: u64, now: At) -> bool {
        exists|i: int| #[trigger] self.first_at(id, i)
            && Self::waited(self.views@[i], next.views@[i], now)
            && next.views@ == self.views@.update(i, next.views@[i])
    }

    fn wait(&mut self, i: usize, now: At)
        requires old(self).wf(), old(self).client is Up, i < old(self).views@.len(),
            old(self).first_at(old(self).views@[i as int].id, i as int),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).stable_client(final(self)),
            old(self).waited_at(final(self), old(self).views@[i as int].id, now),
    {
        let (from, retry) = match self.views[i].retry {
            Retry::Fresh => (now, Backoff::first()),
            Retry::Again(backoff) => (now.after(backoff.nanos()), backoff.after()),
        };
        self.views[i].wire = Wire::Waiting { from };
        self.views[i].retry = Retry::Again(retry);
        proof {
            let j = i as int;
            let rows = old(self).views@;
            let next = self.views@;
            Self::id_invariants(rows, next, self.floor);
            assert(next =~= rows.update(j, next[j]));
            assert(Self::waited(rows[j], next[j], now));
            assert(old(self).first_at(rows[j].id, j));
        }
    }

    spec fn upgrade_reset(row: ViewState, now: At, verdict: Verdict) -> ViewState {
        ViewState { wire: Wire::Waiting { from: now }, refused: row.refused || verdict is Refused, ..row }
    }

    pub(crate) closed spec fn upgrade_step(&self, next: &Self, id: u64, now: At, verdict: Verdict, step: Step) -> bool {
        if exists|i: int| #[trigger] self.first_at(id, i) && self.views@[i].wire is Connecting {
            let i = choose|i: int| #[trigger] self.first_at(id, i) && self.views@[i].wire is Connecting;
            let row = self.views@[i];
            match verdict {
                Verdict::Admission | Verdict::Gone => step is End && self.stable_client(next) && self.removed(next, id),
                Verdict::Stream => step is Retry && self.stable_client(next) && self.waited_at(next, id, now),
                Verdict::Refused if row.refused => step is End && self.stable_client(next) && self.removed(next, id),
                _ => step matches Step::Client(lost) && self.outcome(
                    self.views@.update(i, Self::upgrade_reset(row, now, verdict)), next, now,
                    match verdict { Verdict::Fault(class) => class, _ => Class::Other }, lost),
            }
        } else {
            step is Ignore && self.stable_client(next) && next.views@ == self.views@
        }
    }

    pub(crate) fn upgrade_failed(&mut self, id: u64, now: At, verdict: Verdict) -> (step: Step)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)),
            old(self).upgrade_step(final(self), id, now, verdict, step),
    {
        let Some(i) = self.index(id) else { return Step::Ignore; };
        if !matches!(self.views[i].wire, Wire::Connecting) {
            return Step::Ignore;
        }
        assert(self.client is Up);
        let class = match verdict {
            Verdict::Admission | Verdict::Gone => {
                self.remove_at(i);
                return Step::End;
            }
            Verdict::Stream => {
                self.wait(i, now);
                return Step::Retry;
            }
            Verdict::Refused if self.views[i].refused => {
                self.remove_at(i);
                return Step::End;
            }
            Verdict::Refused => {
                self.views[i].refused = true;
                Class::Other
            }
            Verdict::Fault(class) => class,
        };
        self.views[i].wire = Wire::Waiting { from: now };
        let ghost prior = old(self).views@[i as int];
        let ghost rows = self.views@;
        proof {
            Self::id_invariants(old(self).views@, rows, self.floor);
            assert(rows =~= old(self).views@.update(i as int, Self::upgrade_reset(prior, now, verdict)));
        }
        let ghost before = *self;
        let lost = self.lost(now, class);
        proof {
            Self::retained_through(old(self).views@, rows, self.views@);
            assert(before.outcome(rows, self, now, class, lost));
            assert(old(self).outcome(rows, self, now, class, lost));
            assert(old(self).first_at(id, i as int));
        }
        Step::Client(lost)
    }

    pub(crate) closed spec fn end_step(&self, next: &Self, id: u64, now: At, end: End, step: Step) -> bool {
        if exists|i: int| #[trigger] self.first_at(id, i) && self.views@[i].wire is Open {
            match end {
                End::Gone => step is End && self.stable_client(next) && self.removed(next, id),
                End::Fault(Class::Terminal) => step matches Step::Client(lost)
                    && self.loss_step(next, now, Class::Terminal, lost),
                End::Fault(_) => step is Down && self.stable_client(next) && self.waited_at(next, id, now),
            }
        } else {
            step is Ignore && self.stable_client(next) && next.views@ == self.views@
        }
    }

    pub(crate) fn view_ended(&mut self, id: u64, now: At, end: End) -> (step: Step)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)),
            old(self).end_step(final(self), id, now, end, step),
    {
        let Some(i) = self.index(id) else { return Step::Ignore; };
        if !matches!(self.views[i].wire, Wire::Open(_)) {
            return Step::Ignore;
        }
        match end {
            End::Gone => {
                self.remove_at(i);
                Step::End
            }
            End::Fault(Class::Terminal) => Step::Client(self.lost(now, Class::Terminal)),
            End::Fault(_) => {
                assert(self.client is Up);
                self.wait(i, now);
                Step::Down
            }
        }
    }

    spec fn view_updated(&self, next: &Self, id: u64, update: spec_fn(Wire) -> Wire) -> bool {
        self.row_updated(next, id, |row: ViewState| ViewState { wire: update(row.wire), ..row })
    }

    spec fn row_updated(&self, next: &Self, id: u64, update: spec_fn(ViewState) -> ViewState) -> bool {
        next.views@.len() == self.views@.len() && forall|i: int| 0 <= i < self.views@.len() ==>
            #[trigger] next.views@[i] == if self.first_at(id, i) { update(self.views@[i]) } else { self.views@[i] }
    }

    pub(crate) closed spec fn view_paused(&self, next: &Self, id: u64) -> bool {
        self.view_updated(next, id, |wire: Wire| match wire {
            Wire::Open(Reads::Reading(_)) => Wire::Open(Reads::Paused),
            _ => wire,
        })
    }

    pub(crate) closed spec fn view_resumed(&self, next: &Self, id: u64, now: At) -> bool {
        self.view_updated(next, id, |wire: Wire| match wire {
            Wire::Open(Reads::Paused) => Wire::Open(Reads::Reading(Watch { heard: now, probe: None })),
            _ => wire,
        })
    }

    pub(crate) closed spec fn view_heard_at(&self, next: &Self, id: u64, at: At, fed: bool) -> bool {
        self.row_updated(next, id, |row: ViewState| ViewState {
            wire: match row.wire {
                Wire::Open(Reads::Reading(watch)) => Wire::Open(Reads::Reading(watch.after_heard(at))),
                wire => wire,
            },
            retry: if fed && row.wire is Open { Retry::Fresh } else { row.retry },
            ..row
        })
    }

    pub(crate) closed spec fn reads_as(&self, id: u64, reads: Option<bool>) -> bool {
        if self.has_no_view(id) {
            reads is None
        } else {
            exists|i: int| #[trigger] self.first_at(id, i) && reads == match self.views@[i].wire {
                Wire::Open(Reads::Reading(_)) => Some(true),
                Wire::Open(Reads::Paused) => Some(false),
                _ => None,
            }
        }
    }

    pub(crate) fn paused(&mut self, id: u64)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).stable_client(final(self)), old(self).view_paused(final(self), id),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Open(Reads::Reading(_))) {
            assert(self.client is Up);
            self.views[i].wire = Wire::Open(Reads::Paused);
            proof { Self::id_invariants(old(self).views@, self.views@, self.floor); }
        }
    }

    pub(crate) fn resumed(&mut self, id: u64, now: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).stable_client(final(self)), old(self).view_resumed(final(self), id, now),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Open(Reads::Paused)) {
            assert(self.client is Up);
            self.views[i].wire = Wire::Open(Reads::Reading(Watch::new(now)));
            proof { Self::id_invariants(old(self).views@, self.views@, self.floor); }
        }
    }

    pub(crate) fn view_heard(&mut self, id: u64, at: At, fed: bool)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).stable_client(final(self)), old(self).view_heard_at(final(self), id, at, fed),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Open(_)) {
            assert(self.client is Up);
            if let Wire::Open(Reads::Reading(watch)) = &mut self.views[i].wire {
                watch.heard(at);
            }
            if fed { self.views[i].retry = Retry::Fresh; }
            proof { Self::id_invariants(old(self).views@, self.views@, self.floor); }
        }
    }

    pub(crate) fn reads(&self, id: u64) -> (reads: Option<bool>)
        requires self.wf(),
        ensures self.reads_as(id, reads),
    {
        match self.index(id) {
            Some(i) => match self.views[i].wire {
                Wire::Open(Reads::Reading(_)) => Some(true),
                Wire::Open(Reads::Paused) => Some(false),
                _ => None,
            },
            None => None,
        }
    }
}


impl Links {
    spec fn client_expiry(&self) -> Option<int> {
        match self.client {
            Client::Waiting { retry } => Some(retry.ns() as int),
            Client::Joining { due } | Client::Probing { due } => Some(due.ns() as int),
            Client::Up(watch) => Some(watch.expires(self.limits)),
            Client::Stopped => None,
        }
    }

    spec fn view_expiry(v: ViewState, limits: Limits) -> Option<int> {
        match v.wire {
            Wire::Open(Reads::Reading(watch)) => Some(watch.expires(limits)),
            _ => None,
        }
    }

    spec fn earlier(a: Option<int>, b: Option<int>) -> Option<int> {
        match (a, b) {
            (Some(a), Some(b)) => Some(if a <= b { a } else { b }),
            (None, b) => b,
            (a, None) => a,
        }
    }

    spec fn view_wake(&self, v: ViewState, waiting: bool) -> Option<int> {
        match v.wire {
            Wire::Waiting { from } if waiting && self.client is Up => Some(from.ns() as int),
            _ => Self::view_expiry(v, self.limits),
        }
    }

    spec fn before_waiting(v: ViewState, deadline: Option<At>) -> bool {
        v.wire matches Wire::Waiting { from } ==> deadline matches Some(at) && at.ns() <= from.ns()
    }

    spec fn minimum(&self, n: nat, waiting: bool) -> Option<int>
        decreases n,
    {
        if n == 0 { self.client_expiry() } else {
            Self::earlier(self.minimum((n - 1) as nat, waiting), self.view_wake(self.views@[n - 1], waiting))
        }
    }

    spec fn time(at: Option<At>) -> Option<int> {
        match at { Some(at) => Some(at.ns() as int), None => None }
    }

    pub(crate) fn deadline(&self) -> (deadline: Option<At>)
        requires self.wf(),
        ensures self.deadline_is(deadline),
    {
        let mut next = match &self.client {
            Client::Waiting { retry } => Some(*retry),
            Client::Joining { due } | Client::Probing { due } => Some(*due),
            Client::Up(watch) => Some(watch.deadline(self.limits)),
            Client::Stopped => None,
        };
        assert(Self::time(next) == self.minimum(0, true));
        let mut i = 0;
        while i < self.views.len()
            invariant i <= self.views@.len(), Self::time(next) == self.minimum(i as nat, true),
                !(self.client is Stopped) ==> next is Some,
                self.client is Up ==> forall|j: int| 0 <= j < i
                    ==> Self::before_waiting(#[trigger] self.views@[j], next),
            decreases self.views@.len() - i,
        {
            let ghost prior = next;
            let at = match &self.views[i].wire {
                Wire::Open(Reads::Reading(watch)) => Some(watch.deadline(self.limits)),
                Wire::Waiting { from } if matches!(self.client, Client::Up(_)) => Some(*from),
                _ => None,
            };
            next = match (next, at) {
                (None, at) => at,
                (Some(earlier), Some(at)) if at.0 < earlier.0 => Some(at),
                (next, _) => next,
            };
            assert(Self::time(next) == Self::earlier(Self::time(prior),
                self.view_wake(self.views@[i as int], true)));
            i += 1;
        }
        next
    }

    spec fn future(expiry: Option<int>, now: At) -> bool {
        expiry matches Some(at) ==> now.ns() < at
    }

    pub(crate) fn due(&self, now: At) -> (due: Due)
        requires self.wf(),
        ensures self.due_is(now, due),
    {
        let client = match &self.client {
            Client::Waiting { retry } if now.0 >= retry.0 => Due::Dial,
            Client::Joining { due } if now.0 >= due.0 => Due::Join,
            Client::Probing { due } if now.0 >= due.0 => Due::Probe,
            Client::Up(watch) if watch.silent(now, self.limits) => Due::Silent,
            _ => Due::None,
        };
        if !matches!(client, Due::None) {
            proof { self.past_minimum(0, now, self.views@.len()); }
            return client;
        }
        assert(Self::future(self.client_expiry(), now));
        let mut i = 0;
        while i < self.views.len()
            invariant
                i <= self.views@.len(), Self::future(self.client_expiry(), now),
                Self::future(self.minimum(i as nat, false), now),
                forall|j: int| 0 <= j < i ==> Self::future(Self::view_expiry(#[trigger] self.views@[j], self.limits), now),
            decreases self.views@.len() - i,
        {
            let v = &self.views[i];
            let silent = match &v.wire {
                Wire::Open(Reads::Reading(w)) => w.silent(now, self.limits),
                _ => false,
            };
            if silent {
                proof { self.past_minimum((i + 1) as nat, now, self.views@.len()); }
                return Due::View(v.id);
            }
            assert(Self::future(Self::view_expiry(self.views@[i as int], self.limits), now));
            assert(Self::future(self.minimum((i + 1) as nat, false), now));
            i += 1;
        }
        Due::None
    }

    proof fn past_minimum(&self, first: nat, now: At, n: nat)
        requires first <= n, !Self::future(self.minimum(first, false), now),
        ensures !Self::future(self.minimum(n, false), now),
        decreases n,
    {
        if first < n {
            self.past_minimum(first, now, (n - 1) as nat);
        }
    }

    spec fn probed_view(old: ViewState, next: ViewState, now: At, limits: Limits) -> bool {
        old.id == next.id && old.retry == next.retry && old.refused == next.refused && match old.wire {
            Wire::Open(Reads::Reading(w)) => next.wire matches Wire::Open(Reads::Reading(p))
                && p.heard == w.heard
                && (p.probe matches Some(at) && at.ns() == w.probe_of(now, limits)),
            _ => next.wire == old.wire,
        }
    }

    spec fn ping_ids(rows: Seq<ViewState>, n: nat) -> Seq<u64>
        decreases n,
    {
        if n == 0 { Seq::empty() } else {
            let v = rows[n - 1];
            let prefix = Self::ping_ids(rows, (n - 1) as nat);
            if v.wire matches Wire::Open(Reads::Reading(w)) && w.probe is None {
                prefix.push(v.id)
            } else { prefix }
        }
    }

    pub(crate) fn hint(&mut self, now: At, carrier: Carrier) -> (hint: Hint)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).preserves_ids(final(self)), old(self).hint_is(final(self), now, carrier, hint),
    {
        if matches!(self.client, Client::Stopped) {
            return Hint::Ignore;
        }
        if matches!(carrier, Carrier::Quic) {
            return Hint::Migrate;
        }
        let Client::Up(watch) = &mut self.client else { return Hint::Rejoin; };
        if matches!(carrier, Carrier::Stream { moved: true }) {
            return Hint::Rejoin;
        }
        let client = watch.probe(now, self.limits);
        let ghost phase = self.client;
        let ghost rows = self.views@;
        let mut views = Vec::new();
        let mut i = 0;
        while i < self.views.len()
            invariant i <= rows.len(), self.views@.len() == rows.len(), rows == old(self).views@,
                self.client == phase, phase is Up, self.floor == old(self).floor,
                forall|j: int| 0 <= j < rows.len() ==> (#[trigger] self.views@[j]).id == rows[j].id,
                self.limits == old(self).limits, self.backoff == old(self).backoff,
                Self::retries(self.views@),
                views@ == Self::ping_ids(rows, i as nat),
                forall|j: int| 0 <= j < i ==> #[trigger] Self::probed_view(rows[j], self.views@[j], now, self.limits),
                forall|j: int| i <= j < rows.len() ==> #[trigger] self.views@[j] == rows[j],
            decreases rows.len() - i,
        {
            let v = &mut self.views[i];
            let ping = match &mut v.wire {
                Wire::Open(Reads::Reading(watch)) => watch.probe(now, self.limits),
                _ => false,
            };
            if ping {
                views.push(v.id);
            }
            assert(Self::probed_view(rows[i as int], self.views@[i as int], now, self.limits));
            i += 1;
        }
        proof { Self::id_invariants(rows, self.views@, self.floor); }
        Hint::Probe { client, views }
    }
}

}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits {
        join: 40,
        watchdog: 60,
        probe: 3,
    };
    const STREAM: Carrier = Carrier::Stream { moved: false };

    #[test]
    fn joins_probe_only_other_failures_and_report_an_outage_once_per_class() {
        let start = At::new(1);
        let mut links = Links::new(start, LIMITS);
        links.open(12);
        links.dialing(12);
        assert_eq!(links.reads(12), None);
        assert_eq!(links.join_due(), Some(At::new(41)));
        assert_eq!(links.due(At::new(40)), Due::None);
        assert_eq!(links.due(At::new(41)), Due::Join);
        assert_eq!(links.join_failed(At::new(41), Class::Other), Failed::Probe);
        assert_eq!(links.deadline(), Some(At::new(81)));
        assert_eq!(links.due(At::new(81)), Due::Probe);
        assert_eq!(
            links.probed(At::new(81), false, Class::Other),
            Probed::Lost(Lost::Outage {
                report: true,
                down: vec![]
            })
        );

        let retry = At::new(100_000_081);
        assert_eq!(
            links.lost(start, Class::Terminal),
            Lost::Outage {
                report: false,
                down: vec![]
            }
        );
        assert_eq!(links.deadline(), Some(retry));
        assert_eq!(links.due(At::new(100_000_080)), Due::None);
        assert_eq!(links.due(retry), Due::Dial);
        links.join(retry);
        assert_eq!(links.join_due(), Some(At::new(100_000_121)));
        assert_eq!(
            links.join_failed(retry, Class::NoServer),
            Failed::Lost(Lost::Outage {
                report: true,
                down: vec![]
            })
        );
        assert_eq!(links.deadline(), Some(At::new(300_000_081)));
        let retry = At::new(300_000_081);
        links.join(retry);
        assert_eq!(
            links.join_failed(retry, Class::NoServer),
            Failed::Lost(Lost::Outage {
                report: false,
                down: vec![]
            })
        );
        assert_eq!(links.deadline(), Some(At::new(700_000_081)));

        let joined = At::new(700_000_081);
        links.join(joined);
        links.greeted(joined);
        links.dialing(12);
        links.upgraded(12, joined);
        assert_eq!(
            links.lost(joined, Class::NoServer),
            Lost::Outage {
                report: true,
                down: vec![12]
            }
        );
        assert_eq!(links.deadline(), Some(At::new(800_000_081)));
        links.join(At::new(800_000_081));
        assert_eq!(
            links.join_failed(At::new(800_000_081), Class::Terminal),
            Failed::Lost(Lost::Stop { closed: vec![12] })
        );
        assert_eq!(links.deadline(), None);
    }

    #[test]
    fn mismatch_stops_retry_and_closes_waiting_views() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.open(12);
        assert_eq!(links.join_failed(now, Class::Other), Failed::Probe);
        assert_eq!(links.hint(now, STREAM), Hint::Rejoin);
        assert_eq!(links.hint(now, Carrier::Quic), Hint::Migrate);
        assert_eq!(
            links.probed(now, true, Class::Other),
            Probed::Mismatch { closed: vec![12] }
        );
        assert_eq!(links.hint(now, Carrier::Quic), Hint::Ignore);
        assert_eq!(links.hint(now, STREAM), Hint::Ignore);
        links.join(now);
        assert_eq!(links.rejoin(now), Rejoin::Ignore);
        assert_eq!(
            links.lost(now, Class::Terminal),
            Lost::Outage {
                report: false,
                down: vec![]
            }
        );
        assert_eq!(links.due(At::new(u64::MAX)), Due::None);
        assert_eq!(links.open(13), Opened::Stopped);
    }

    #[test]
    fn a_rejoin_drops_each_link_without_reporting_or_waiting() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        assert_eq!(links.hint(now, STREAM), Hint::Rejoin);
        assert_eq!(links.hint(now, Carrier::Quic), Hint::Migrate);
        links.greeted(now);
        links.open(10);
        links.open(11);
        links.open(12);
        links.dialing(11);
        links.dialing(12);
        links.upgraded(12, now);
        assert_eq!(links.hint(now, Carrier::Quic), Hint::Migrate);
        assert_eq!(
            links.hint(now, Carrier::Stream { moved: true }),
            Hint::Rejoin
        );
        assert_eq!(links.rejoin(now), Rejoin::Rejoin { down: vec![11, 12] });
        assert_eq!(links.deadline(), Some(At::new(41)));
        assert_eq!(links.reads(12), None);
        links.greeted(now);
        links.close(11);
        assert_eq!(
            links.lost(now, Class::Other),
            Lost::Outage {
                report: true,
                down: vec![]
            }
        );
        assert_eq!(links.hint(now, STREAM), Hint::Rejoin);
        assert_eq!(links.rejoin(now), Rejoin::Rejoin { down: vec![] });
        links.greeted(now);
        assert_eq!(
            links.lost(now, Class::Terminal),
            Lost::Stop {
                closed: vec![10, 12]
            }
        );
    }

    #[test]
    fn probes_wait_for_reading_views_in_order_and_prefer_the_client() {
        let mut links = Links::new(At::new(1), LIMITS);
        links.greeted(At::new(1));
        for id in [8, 9, 10] {
            links.open(id);
            links.dialing(id);
            links.upgraded(id, At::new(1));
        }
        links.paused(9);
        links.open(11);
        links.dialing(11);
        links.open(12);
        assert_eq!(
            links.hint(At::new(10), STREAM),
            Hint::Probe {
                client: true,
                views: vec![8, 10]
            }
        );
        assert_eq!(
            links.hint(At::new(11), STREAM),
            Hint::Probe {
                client: false,
                views: vec![]
            }
        );
        assert_eq!(links.deadline(), Some(At::new(0)));
        links.close(12);
        assert_eq!(links.deadline(), Some(At::new(13)));
        assert_eq!(links.due(At::new(12)), Due::None);
        assert_eq!(links.due(At::new(13)), Due::Silent);
        links.heard(At::new(12));
        assert_eq!(links.due(At::new(13)), Due::View(8));
        links.view_ended(8, At::new(13), End::Fault(Class::Other));
        assert_eq!(links.due(At::new(13)), Due::View(10));
        assert_eq!(links.deadline(), Some(At::new(13)));
        links.close(8);
        links.view_heard(10, At::new(14), false);
        assert_eq!(links.deadline(), Some(At::new(72)));
        links.resumed(9, At::new(15));
        assert_eq!(links.reads(9), Some(true));
        links.heard(At::new(16));
        assert_eq!(links.due(At::new(74)), Due::View(10));
        links.view_ended(10, At::new(74), End::Fault(Class::Other));
        assert_eq!(links.due(At::new(75)), Due::View(9));
    }

    #[test]
    fn a_view_whose_link_ends_is_pending_again() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.greeted(now);
        links.open(1);
        links.dialing(1);
        links.upgraded(1, now);
        links.heard(At::new(2));
        let expired = At::new(61);
        assert_eq!(links.due(expired), Due::View(1));
        assert_eq!(
            links.view_ended(1, expired, End::Fault(Class::Other)),
            Step::Down
        );
        assert_eq!(links.due(expired), Due::None);
        assert_eq!(links.pending(expired), vec![1]);
    }

    #[test]
    fn a_view_that_fails_again_waits_for_its_backoff() {
        let now = At::new(1);
        let mut links = Links::new(
            now,
            Limits {
                watchdog: u64::MAX,
                ..LIMITS
            },
        );
        links.greeted(now);
        links.open(1);
        links.dialing(1);
        links.upgraded(1, now);
        let fault = End::Fault(Class::Other);
        assert_eq!(links.view_ended(1, now, fault), Step::Down);
        assert_eq!(links.pending(now), vec![1]);

        assert!(matches!(links.lost(now, Class::Other), Lost::Outage { .. }));
        let mut ns = 100_000_001;
        links.join(At::new(ns));
        links.greeted(At::new(ns));
        for delay in [100, 200, 400, 800, 1600, 2000, 2000] {
            let at = At::new(ns);
            links.dialing(1);
            links.upgraded(1, at);
            assert_eq!(links.view_ended(1, at, fault), Step::Down);
            ns += delay * 1_000_000;
            assert_eq!(links.pending(At::new(ns - 1)), Vec::<u64>::new());
            assert_eq!(links.deadline(), Some(At::new(ns)));
            assert_eq!(links.pending(At::new(ns)), vec![1]);
        }
        let at = At::new(ns);
        links.dialing(1);
        links.upgraded(1, at);
        links.view_heard(1, at, true);
        assert_eq!(links.view_ended(1, at, fault), Step::Down);
        assert_eq!(links.pending(at), vec![1]);
    }

    #[test]
    fn a_stalled_view_upgrade_does_not_move_the_client_deadline() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.greeted(now);
        links.open(1);
        links.dialing(1);
        assert_eq!(links.pending(now), Vec::<u64>::new());
        assert_eq!(links.deadline(), Some(At::new(61)));
        assert_eq!(links.due(At::new(61)), Due::Silent);
        assert_eq!(
            links.upgrade_failed(1, At::new(61), Verdict::Stream),
            Step::Retry
        );
        assert_eq!(links.pending(At::new(61)), vec![1]);
    }

    #[test]
    fn a_client_loss_puts_each_view_back_and_the_next_welcome_opens_them() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.greeted(now);
        for id in 1..=3 {
            links.open(id);
        }
        links.dialing(1);
        links.upgraded(1, now);
        links.dialing(2);
        assert_eq!(
            links.lost(now, Class::Other),
            Lost::Outage {
                report: true,
                down: vec![1, 2]
            }
        );
        assert_eq!(links.pending(now), Vec::<u64>::new());
        let retry = At::new(100_000_001);
        links.join(retry);
        links.greeted(retry);
        assert_eq!(links.pending(retry), vec![1, 2, 3]);
    }

    #[test]
    fn an_ended_view_never_returns() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.greeted(now);
        assert_eq!(links.open(1), Opened::Kept);
        links.dialing(1);
        links.upgraded(1, now);
        assert_eq!(links.view_ended(1, now, End::Gone), Step::End);
        assert_eq!(links.open(2), Opened::Kept);
        links.dialing(2);
        assert_eq!(links.upgrade_failed(2, now, Verdict::Admission), Step::End);
        for id in [1, 2] {
            assert_eq!(links.open(id), Opened::Stale);
            assert_eq!((links.close(id), links.pending(now)), (false, vec![]));
            assert_eq!(
                links.upgrade_failed(id, now, Verdict::Admission),
                Step::Ignore
            );
            assert_eq!(links.view_ended(id, now, End::Gone), Step::Ignore);
        }
        assert_eq!(links.open(u64::MAX), Opened::Stale);
        assert_eq!(links.open(3), Opened::Kept);
        assert_eq!(
            (links.close(3), links.close(3), links.open(3)),
            (true, false, Opened::Stale)
        );
    }

    #[test]
    fn a_refused_upgrade_loses_the_client_and_is_not_in_down() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.greeted(now);
        for id in [1, 2] {
            links.open(id);
            links.dialing(id);
        }
        links.upgraded(1, now);
        assert_eq!(
            links.upgrade_failed(2, now, Verdict::Fault(Class::Other)),
            Step::Client(Lost::Outage {
                report: true,
                down: vec![1],
            })
        );
        assert_eq!(links.pending(now), Vec::<u64>::new());
    }

    #[test]
    fn a_view_costs_one_client_loss_by_refusal_between_two_upgrades() {
        let mut now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.greeted(now);
        for id in [1, 2, 3] {
            links.open(id);
            links.dialing(id);
        }
        assert_eq!(links.upgrade_failed(3, now, Verdict::Gone), Step::End);
        let loses = |links: &mut Links, id, now| {
            matches!(
                links.upgrade_failed(id, now, Verdict::Refused),
                Step::Client(Lost::Outage { .. })
            )
        };
        let rejoin = |links: &mut Links| {
            let at = links.deadline().unwrap();
            links.join(at);
            links.greeted(at);
            assert_eq!(links.pending(at), vec![1, 2]);
            links.dialing(1);
            links.dialing(2);
            at
        };
        assert!(loses(&mut links, 1, now));
        now = rejoin(&mut links);
        links.upgraded(1, now);
        assert!(loses(&mut links, 2, now));
        now = rejoin(&mut links);
        assert_eq!(links.upgrade_failed(2, now, Verdict::Refused), Step::End);
        assert!(loses(&mut links, 1, now));
    }

    #[test]
    fn path_hints_watch_live_and_stalled_links() {
        let limits = LIMITS;
        let mut live = Watch::new(At::new(10));
        let mut stalled = Watch::new(At::new(10));
        live.probe(At::new(20), limits);
        stalled.probe(At::new(20), limits);

        stalled.heard(At::new(10));
        stalled.heard(At::new(9));
        stalled.probe(At::new(21), limits);
        assert_eq!(stalled.deadline(limits).nanos(), 23);
        assert_eq!(
            [22, 23].map(|now| stalled.silent(At::new(now), limits)),
            [false, true],
        );

        live.heard(At::new(21));
        assert_eq!(live.deadline(limits).nanos(), 81);
        assert_eq!(
            [23, 80, 81].map(|now| live.silent(At::new(now), limits)),
            [false, false, true],
        );
    }

    #[test]
    fn a_probe_does_not_extend_the_idle_deadline() {
        let limits = LIMITS;
        let mut watch = Watch::new(At::new(10));
        assert_eq!(
            [69, 70].map(|now| watch.probe(At::new(now), limits)),
            [true, false]
        );
        assert_eq!(watch.deadline(limits), At::new(70));
    }
}
