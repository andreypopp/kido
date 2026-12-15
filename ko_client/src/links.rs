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

#[derive(Debug)]
enum Wire { Waiting, Connecting, Open(Reads) }

#[derive(Debug)]
struct ViewState { id: u64, wire: Wire }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Lost { Outage { report: bool, down: Vec<u64> }, Stop { closed: Vec<u64> } }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Failed { Probe, Lost(Lost) }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Probed { Mismatch, Lost(Lost) }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Due { None, Dial, Join, Probe, Silent, View(u64) }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Rejoin { Ignore, Rejoin { down: Vec<u64> } }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Carrier { Quic, Stream { moved: bool } }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Hint { Ignore, Migrate, Rejoin, Probe { client: bool, views: Vec<u64> } }

#[derive(Debug)]
pub(crate) struct Links {
    limits: Limits,
    client: Client,
    backoff: Backoff,
    reported: Reported,
    views: Vec<ViewState>,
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

    pub(crate) closed spec fn greeting(&self, heard: At) -> bool {
        self.client matches Client::Up(w) && w.heard == heard && w.probe is None
            && self.fresh_outage()
    }

    pub(crate) closed spec fn join_failure(&self, next: &Self, now: At, class: Class, failed: Failed) -> bool {
        if class is Other {
            failed is Probe && (next.client matches Client::Probing { due }
                && due.ns() == now.end(self.limits.join))
                && self.stable_outage(next) && next.views@ == self.views@
        } else {
            failed matches Failed::Lost(lost) && self.outcome(next, now, class, lost)
        }
    }

    pub(crate) closed spec fn probe_result(&self, next: &Self, now: At, mismatch: bool, class: Class, probed: Probed) -> bool {
        if mismatch {
            probed is Mismatch && next.client is Stopped
                && next.views@ == self.views@ && self.stable_outage(next)
        } else {
            probed matches Probed::Lost(lost) && self.outcome(next, now, class, lost)
        }
    }

    pub(crate) closed spec fn rejoined(&self, next: &Self, now: At, result: Rejoin) -> bool {
        self.stable_outage(next) && if self.client is Stopped {
                next.client is Stopped && next.views@ == self.views@ && result is Ignore
            } else {
                next.starts_join(now, self.limits)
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
        Self::time(deadline) == self.minimum(self.views@.len())
    }

    pub(crate) closed spec fn due_is(&self, now: At, due: Due) -> bool {
        ((due is None) <==> Self::future(self.minimum(self.views@.len()), now)) &&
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
            } else if self.client is Waiting
                || (self.client is Up && carrier == (Carrier::Stream { moved: true }))
            {
                hint is Rejoin && next.client == self.client && next.views@ == self.views@
            } else if self.client is Up {
                let w = self.client->Up_0;
                hint matches Hint::Probe { client, views } && client == (w.probe is None)
                    && (next.client matches Client::Up(p) && p.heard == w.heard
                    && (p.probe matches Some(at) && at.ns() == w.probe_of(now, self.limits)))
                    && views@ == Self::ping_ids(self.views@, self.views@.len())
                    && next.views@.len() == self.views@.len()
                    && forall|i: int| 0 <= i < self.views@.len() ==>
                        #[trigger] Self::probed_view(self.views@[i], next.views@[i], now, self.limits)
            } else {
                hint is Ignore && next.client == self.client && next.views@ == self.views@
            }
    }

    closed spec fn waiting_views(&self) -> bool {
        forall|i: int| 0 <= i < self.views@.len() ==> (#[trigger] self.views@[i]).wire is Waiting
    }

    pub(crate) closed spec fn wf(&self) -> bool {
        self.backoff.wf() && (!(self.client is Up) ==> self.waiting_views())
    }

    pub(crate) closed spec fn initial(&self) -> bool {
        self.fresh_outage() && self.views@.len() == 0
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
        }
    }

    pub(crate) fn join(&mut self, now: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).join_step(final(self), now),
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
        ensures final(self).wf(), final(self).greeting(heard),
    {
        self.client = Client::Up(Watch::new(heard));
        self.backoff = Backoff::first();
        self.reported = Reported::Nothing;
    }

    pub(crate) fn join_failed(&mut self, now: At, class: Class) -> (failed: Failed)
        requires old(self).wf(), old(self).joining(),
        ensures final(self).wf(), old(self).join_failure(final(self), now, class, failed),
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
        ensures final(self).wf(), old(self).probe_result(final(self), now, mismatch, class, probed),
    {
        if mismatch {
            self.client = Client::Stopped;
            Probed::Mismatch
        } else {
            Probed::Lost(self.lost(now, class))
        }
    }

    pub(crate) closed spec fn loss_step(&self, next: &Self, now: At, class: Class, lost: Lost) -> bool {
        if self.client is Stopped || self.client is Waiting {
            self.stable_client(next) && next.views@ == self.views@
                && (lost matches Lost::Outage { report, down } && !report && down@.len() == 0)
        } else {
            self.outcome(next, now, class, lost)
        }
    }

    spec fn outcome(&self, next: &Self, now: At, class: Class, lost: Lost) -> bool {
        let report = class is Terminal || self.reported is Nothing
            || (class is NoServer && !(self.reported is NoServer));
        next.reported == if report {
            if class is NoServer { Reported::NoServer } else { Reported::Other }
        } else { self.reported }
        && if class is Terminal {
            lost matches Lost::Stop { closed } && next.client is Stopped
                && next.views@.len() == 0 && closed@ == Self::ids(self.views@, self.views@.len(), true)
        } else {
            lost matches Lost::Outage { report: reported, down } && reported == report
                && (next.client matches Client::Waiting { retry }
                && retry.ns() == now.end(self.backoff.nanoseconds()))
                && next.backoff.value() == self.backoff.next_value()
                && down@ == Self::ids(self.views@, self.views@.len(), false)
        }
    }

    pub(crate) fn lost(&mut self, now: At, class: Class) -> (lost: Lost)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).loss_step(final(self), now, class, lost),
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
        let ids = self.reset_views(terminal);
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

    fn reset_views(&mut self, remove: bool) -> (ids: Vec<u64>)
        ensures final(self).waiting_views(),
            ids@ == Self::ids(old(self).views@, old(self).views@.len(), remove),
            remove ==> final(self).views@.len() == 0,
            old(self).stable_client(final(self)),
    {
        let ghost rows = self.views@;
        let mut ids = Vec::new();
        let mut i = 0;
        while i < self.views.len()
            invariant
                i <= rows.len(), self.views@.len() == rows.len(),
                ids@ == Self::ids(rows, i as nat, remove),
                forall|j: int| 0 <= j < i ==> (#[trigger] self.views@[j]).wire is Waiting,
                forall|j: int| i <= j < rows.len() ==> #[trigger] self.views@[j] == rows[j],
                old(self).stable_client(self),
            decreases rows.len() - i,
        {
            let v = &self.views[i];
            if remove || !matches!(v.wire, Wire::Waiting) {
                ids.push(v.id);
            }
            assert(Self::ids(rows, (i + 1) as nat, remove) ==
                if remove || !(rows[i as int].wire is Waiting) {
                    Self::ids(rows, i as nat, remove).push(rows[i as int].id)
                } else { Self::ids(rows, i as nat, remove) });
            let id = v.id;
            self.views.set(i, ViewState { id, wire: Wire::Waiting });
            i += 1;
        }
        if remove {
            self.views.clear();
        }
        ids
    }

    pub(crate) fn rejoin(&mut self, now: At) -> (result: Rejoin)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).rejoined(final(self), now, result),
    {
        if matches!(self.client, Client::Stopped) {
            return Rejoin::Ignore;
        }
        let down = self.reset_views(false);
        self.client = Client::Joining { due: now.after(self.limits.join) };
        Rejoin::Rejoin { down }
    }

    pub(crate) fn heard(&mut self, at: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).heard_at(final(self), at),
    {
        if let Client::Up(watch) = &mut self.client {
            watch.heard(at);
        }
    }

    spec fn first_at(&self, id: u64, i: int) -> bool {
        0 <= i < self.views@.len() && self.views@[i].id == id
            && forall|j: int| 0 <= j < i ==> (#[trigger] self.views@[j]).id != id
    }

    spec fn has_no_view(&self, id: u64) -> bool {
        forall|i: int| 0 <= i < self.views@.len() ==> (#[trigger] self.views@[i]).id != id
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

    pub(crate) fn open(&mut self, id: u64)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)),
    {
        self.views.push(ViewState { id, wire: Wire::Waiting });
    }

    pub(crate) fn close(&mut self, id: u64)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)),
    {
        if let Some(i) = self.index(id) {
            self.views.remove(i);
        }
    }

    pub(crate) fn dialing(&mut self, id: u64)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.client, Client::Up(_)) && matches!(self.views[i].wire, Wire::Waiting) {
            self.views.set(i, ViewState { id, wire: Wire::Connecting });
        }
    }

    pub(crate) fn upgraded(&mut self, id: u64, heard: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Connecting) {
            assert(self.client is Up);
            self.views.set(i, ViewState { id, wire: Wire::Open(Reads::Reading(Watch::new(heard))) });
        }
    }

    pub(crate) fn view_down(&mut self, id: u64)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)),
    {
        if let Some(i) = self.index(id) {
            self.views.set(i, ViewState { id, wire: Wire::Waiting });
        }
    }

    spec fn view_updated(&self, next: &Self, id: u64, update: spec_fn(Wire) -> Wire) -> bool {
        next.views@.len() == self.views@.len() && forall|i: int| 0 <= i < self.views@.len() ==>
            #[trigger] next.views@[i] == if self.first_at(id, i) {
                ViewState { id, wire: update(self.views@[i].wire) }
            } else {
                self.views@[i]
            }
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

    pub(crate) closed spec fn view_heard_at(&self, next: &Self, id: u64, at: At) -> bool {
        self.view_updated(next, id, |wire: Wire| match wire {
            Wire::Open(Reads::Reading(watch)) => Wire::Open(Reads::Reading(watch.after_heard(at))),
            _ => wire,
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
        ensures final(self).wf(), old(self).stable_client(final(self)), old(self).view_paused(final(self), id),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Open(Reads::Reading(_))) {
            assert(self.client is Up);
            self.views.set(i, ViewState { id, wire: Wire::Open(Reads::Paused) });
        }
    }

    pub(crate) fn resumed(&mut self, id: u64, now: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)), old(self).view_resumed(final(self), id, now),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Open(Reads::Paused)) {
            assert(self.client is Up);
            self.views.set(i, ViewState { id, wire: Wire::Open(Reads::Reading(Watch::new(now))) });
        }
    }

    pub(crate) fn view_heard(&mut self, id: u64, at: At)
        requires old(self).wf(),
        ensures final(self).wf(), old(self).stable_client(final(self)), old(self).view_heard_at(final(self), id, at),
    {
        let Some(i) = self.index(id) else { return; };
        if matches!(self.views[i].wire, Wire::Open(Reads::Reading(_))) {
            assert(self.client is Up);
            if let Wire::Open(Reads::Reading(watch)) = &mut self.views[i].wire {
                watch.heard(at);
            }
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

    spec fn minimum(&self, n: nat) -> Option<int>
        decreases n,
    {
        if n == 0 { self.client_expiry() } else {
            Self::earlier(self.minimum((n - 1) as nat), Self::view_expiry(self.views@[n - 1], self.limits))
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
        assert(Self::time(next) == self.minimum(0));
        let mut i = 0;
        while i < self.views.len()
            invariant i <= self.views@.len(), Self::time(next) == self.minimum(i as nat),
            decreases self.views@.len() - i,
        {
            let ghost prior = next;
            if let Wire::Open(Reads::Reading(watch)) = &self.views[i].wire {
                let at = watch.deadline(self.limits);
                if !matches!(next, Some(earlier) if earlier.0 <= at.0) {
                    next = Some(at);
                }
            }
            assert(Self::time(next) == Self::earlier(Self::time(prior),
                Self::view_expiry(self.views@[i as int], self.limits)));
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
                Self::future(self.minimum(i as nat), now),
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
            assert(Self::future(self.minimum((i + 1) as nat), now));
            i += 1;
        }
        Due::None
    }

    proof fn past_minimum(&self, first: nat, now: At, n: nat)
        requires first <= n, !Self::future(self.minimum(first), now),
        ensures !Self::future(self.minimum(n), now),
        decreases n,
    {
        if first < n {
            self.past_minimum(first, now, (n - 1) as nat);
        }
    }

    spec fn probed_view(old: ViewState, next: ViewState, now: At, limits: Limits) -> bool {
        old.id == next.id && match old.wire {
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
        ensures final(self).wf(), old(self).hint_is(final(self), now, carrier, hint),
    {
        if matches!(self.client, Client::Stopped) {
            return Hint::Ignore;
        }
        if matches!(carrier, Carrier::Quic) {
            return Hint::Migrate;
        }
        if matches!(self.client, Client::Waiting { .. }) {
            return Hint::Rejoin;
        }
        let Client::Up(watch) = &mut self.client else { return Hint::Ignore; };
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
                self.client == phase, phase is Up,
                self.limits == old(self).limits, self.backoff == old(self).backoff,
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
    fn mismatch_stops_retry_but_keeps_waiting_views() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        links.open(12);
        assert_eq!(links.join_failed(now, Class::Other), Failed::Probe);
        assert_eq!(links.hint(now, STREAM), Hint::Ignore);
        assert_eq!(links.hint(now, Carrier::Quic), Hint::Migrate);
        assert_eq!(links.probed(now, true, Class::Other), Probed::Mismatch);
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
        assert_eq!(
            links.views.iter().map(|view| view.id).collect::<Vec<_>>(),
            vec![12]
        );
    }

    #[test]
    fn a_rejoin_drops_each_link_without_reporting_or_waiting() {
        let now = At::new(1);
        let mut links = Links::new(now, LIMITS);
        assert_eq!(links.hint(now, STREAM), Hint::Ignore);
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
        for id in [8, 3, 5] {
            links.open(id);
            links.dialing(id);
            links.upgraded(id, At::new(1));
        }
        links.paused(3);
        links.open(4);
        links.dialing(4);
        assert_eq!(
            links.hint(At::new(10), STREAM),
            Hint::Probe {
                client: true,
                views: vec![8, 5]
            }
        );
        assert_eq!(
            links.hint(At::new(11), STREAM),
            Hint::Probe {
                client: false,
                views: vec![]
            }
        );
        assert_eq!(links.deadline(), Some(At::new(13)));
        assert_eq!(links.due(At::new(12)), Due::None);
        assert_eq!(links.due(At::new(13)), Due::Silent);
        links.heard(At::new(12));
        assert_eq!(links.due(At::new(13)), Due::View(8));
        links.view_down(8);
        assert_eq!(links.due(At::new(13)), Due::View(5));
        links.view_heard(5, At::new(14));
        assert_eq!(links.deadline(), Some(At::new(72)));
        links.resumed(3, At::new(15));
        assert_eq!(links.reads(3), Some(true));
        links.heard(At::new(16));
        assert_eq!(links.due(At::new(74)), Due::View(5));
        links.view_down(5);
        assert_eq!(links.due(At::new(75)), Due::View(3));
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
