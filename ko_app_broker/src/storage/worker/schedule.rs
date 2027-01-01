#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;
use std::ops::Bound::{Excluded, Unbounded};

use super::super::cancel::Cancel;

pub(super) type Sequence = NonZeroU64;

/// The read transactions that can be open at the same time.
const SNAPSHOTS: usize = 64;

/// A peer is one connection of one service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Owner<S> {
    pub(super) peer: NonZeroU64,
    pub(super) service: S,
}

/// The key of a write transaction differs from the key of each read transaction. Each job of a key
/// has the `Owner` of its first job, until `end_transaction`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Execute,
    Read,
    Write,
    /// A read that runs on the storage lane. It waits for earlier writes of its peer, and no job
    /// waits for it or for the write lock.
    Local,
    /// A run of a watch. It has a peer of its own, waits for no job, and no job waits for it.
    /// With scans it is long.
    Run {
        long: bool,
    },
    Begin {
        key: NonZeroU64,
    },
    Transaction {
        key: NonZeroU64,
    },
    /// The start of a read transaction. It waits while `SNAPSHOTS` of them are open.
    ReadBegin {
        key: NonZeroU64,
    },
    ReadTransaction {
        key: NonZeroU64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Lane {
    Storage,
    Read,
}

impl Kind {
    fn lane(self) -> Lane {
        match self {
            Self::Execute
            | Self::Read
            | Self::Run { .. }
            | Self::ReadBegin { .. }
            | Self::ReadTransaction { .. } => Lane::Read,
            Self::Write | Self::Local | Self::Begin { .. } | Self::Transaction { .. } => {
                Lane::Storage
            }
        }
    }

    fn blocks(self) -> bool {
        matches!(self, Self::Execute | Self::Write)
    }

    fn key(self) -> Option<NonZeroU64> {
        match self {
            Self::Begin { key }
            | Self::Transaction { key }
            | Self::ReadBegin { key }
            | Self::ReadTransaction { key } => Some(key),
            Self::Execute | Self::Read | Self::Write | Self::Local | Self::Run { .. } => None,
        }
    }
}

#[derive(Debug)]
pub(super) struct Start<T> {
    pub(super) sequence: Sequence,
    pub(super) payload: T,
    pub(super) cancel: Cancel,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Cancelled<T> {
    Queued(T),
    Running,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Rejected {
    /// The sequence is not greater than the one before it.
    OutOfOrder,
    /// The key belongs to another owner.
    ForeignKey,
}

#[derive(Debug)]
struct Job<S, T> {
    owner: Owner<S>,
    kind: Kind,
    /// `None` while the job runs.
    payload: Option<T>,
    cancel: Cancel,
}

#[derive(Debug)]
struct Peer<S> {
    service: S,
    jobs: BTreeSet<Sequence>,
    /// Unfinished jobs that later jobs of the peer wait for.
    blockers: BTreeSet<Sequence>,
    /// Queued `Write` and `Begin` jobs.
    storage: BTreeSet<Sequence>,
    /// Queued reads, and the next job of each idle read transaction.
    reads: BTreeSet<Sequence>,
    /// Queued `Local` jobs.
    local: BTreeSet<Sequence>,
    /// Queued `ReadBegin` jobs.
    begins: BTreeSet<Sequence>,
    ready_begin: Option<Sequence>,
    ready_local: Option<Sequence>,
    ready_storage: Option<Sequence>,
    ready_read: Option<Sequence>,
    ready_classify: Option<Sequence>,
}

#[derive(Debug)]
struct Key<S> {
    owner: Owner<S>,
    queued: BTreeSet<Sequence>,
    /// Only for a read transaction: the storage lane runs one job.
    reading: bool,
    /// Only for a read transaction: it has a snapshot.
    open: bool,
}

impl<S> Key<S> {
    fn next_read(&self) -> Option<Sequence> {
        (!self.reading)
            .then(|| self.queued.first().copied())
            .flatten()
    }
}

/// Which job starts next. Each call costs O(log n), with one exception: the start of a read on the
/// last free reader also skips the services that have a running read, at most the pool size.
/// `retire` and `end_transaction` cost O(log n) for each job that they remove.
#[derive(Debug)]
pub(super) struct Schedule<S, T> {
    readers: usize,
    previous: Option<Sequence>,
    jobs: BTreeMap<Sequence, Job<S, T>>,
    peers: BTreeMap<NonZeroU64, Peer<S>>,
    keys: BTreeMap<NonZeroU64, Key<S>>,
    /// The next `Write` or `Begin` of each peer that waits for nothing but the storage lane.
    storage: BTreeSet<Sequence>,
    /// The next `Local` job of each peer that waits for nothing but the storage lane.
    local: BTreeSet<Sequence>,
    /// The next read of each peer that waits for nothing but a reader.
    reads: BTreeSet<(S, Sequence)>,
    /// The queued `Run` jobs.
    runs: BTreeSet<(S, Sequence)>,
    /// The queued `Run` jobs with scans.
    long_runs: BTreeSet<(S, Sequence)>,
    running_runs: usize,
    running_long_runs: usize,
    service_runs: BTreeMap<S, usize>,
    /// The next `ReadBegin` of each peer that waits for nothing but a reader and a snapshot.
    begins: BTreeSet<Sequence>,
    /// The open read transactions.
    snapshots: usize,
    /// `SNAPSHOTS`, except in a test.
    limit: usize,
    /// The queued `Execute` of each peer that no earlier job of it holds back.
    classify: BTreeSet<Sequence>,
    /// The job on the thread that only classifies. It takes no reader.
    spare: Option<Sequence>,
    storage_running: bool,
    /// The queued jobs of the storage lane.
    storage_queued: usize,
    holder: Option<NonZeroU64>,
    running_reads: usize,
    service_reads: BTreeMap<S, usize>,
    served: Option<S>,
}

impl<S: Ord + Clone, T> Schedule<S, T> {
    pub(super) fn new(readers: usize) -> Self {
        Self {
            readers,
            previous: None,
            jobs: BTreeMap::new(),
            peers: BTreeMap::new(),
            keys: BTreeMap::new(),
            storage: BTreeSet::new(),
            local: BTreeSet::new(),
            reads: BTreeSet::new(),
            runs: BTreeSet::new(),
            long_runs: BTreeSet::new(),
            running_runs: 0,
            service_runs: BTreeMap::new(),
            running_long_runs: 0,
            begins: BTreeSet::new(),
            snapshots: 0,
            limit: SNAPSHOTS,
            classify: BTreeSet::new(),
            spare: None,
            storage_running: false,
            storage_queued: 0,
            holder: None,
            running_reads: 0,
            service_reads: BTreeMap::new(),
            served: None,
        }
    }

    pub(super) fn submit(
        &mut self,
        sequence: Sequence,
        owner: Owner<S>,
        kind: Kind,
        payload: T,
    ) -> Result<(), Rejected> {
        if Some(sequence) <= self.previous {
            return Err(Rejected::OutOfOrder);
        }
        if let Some(key) = kind.key() {
            let known = self.keys.entry(key).or_insert_with(|| Key {
                owner: owner.clone(),
                queued: BTreeSet::new(),
                reading: false,
                open: false,
            });
            if known.owner != owner {
                return Err(Rejected::ForeignKey);
            }
        }
        self.previous = Some(sequence);
        let id = owner.peer;
        let peer = self.peers.entry(id).or_insert_with(|| Peer {
            service: owner.service.clone(),
            jobs: BTreeSet::new(),
            blockers: BTreeSet::new(),
            storage: BTreeSet::new(),
            reads: BTreeSet::new(),
            local: BTreeSet::new(),
            begins: BTreeSet::new(),
            ready_begin: None,
            ready_local: None,
            ready_storage: None,
            ready_read: None,
            ready_classify: None,
        });
        peer.jobs.insert(sequence);
        if kind.blocks() {
            peer.blockers.insert(sequence);
        }
        self.jobs.insert(
            sequence,
            Job {
                owner,
                kind,
                payload: Some(payload),
                cancel: Cancel::new(),
            },
        );
        self.enqueue(sequence, id, kind);
        self.refresh(id);
        Ok(())
    }

    /// A `Begin` that starts takes the write lock until `end_transaction`.
    pub(super) fn next(&mut self, lane: Lane) -> Option<Start<T>> {
        let sequence = match lane {
            Lane::Storage if self.storage_running => None,
            // The jobs of the holder wait for nothing: a job before them can wait for the lock.
            Lane::Storage => {
                let locked = match self.holder {
                    // A held write has a key without queued jobs.
                    Some(key) => self.keys.get(&key).and_then(|key| key.queued.first()),
                    None => self.storage.first(),
                };
                locked.into_iter().chain(self.local.first()).min().copied()
            }
            Lane::Read => self.next_read(),
        }?;
        self.start(sequence, lane)
    }

    /// The next job of `peer` on the storage lane, also when the job of another peer is older.
    pub(super) fn next_of(&mut self, peer: NonZeroU64) -> Option<Start<T>> {
        if self.storage_running {
            return None;
        }
        let sequence = match self.holder {
            Some(key) => {
                let key = self.keys.get(&key).filter(|key| key.owner.peer == peer)?;
                *key.queued.first()?
            }
            None => self.peers.get(&peer)?.ready_storage?,
        };
        self.start(sequence, Lane::Storage)
    }

    /// The first queued `Execute` that no reader can take, for the thread that only
    /// classifies. It ends with `classified_read`, `move_to_storage` or `finish`.
    pub(super) fn next_classify(&mut self) -> Option<Start<T>> {
        if self.spare.is_some() {
            return None;
        }
        let sequence = self.classify.iter().copied().find(|sequence| {
            self.jobs
                .get(sequence)
                .is_some_and(|job| !self.usable(&job.owner.service))
        })?;
        let job = self.jobs.get_mut(&sequence)?;
        let payload = job.payload.take()?;
        let (id, kind, cancel) = (job.owner.peer, job.kind, job.cancel.clone());
        self.dequeue(sequence, id, kind);
        self.spare = Some(sequence);
        self.refresh(id);
        Some(Start {
            sequence,
            payload,
            cancel,
        })
    }

    /// The classified job only reads: it waits for a reader at its place.
    pub(super) fn classified_read(&mut self, sequence: Sequence, payload: T) {
        if self.spare != Some(sequence) {
            return;
        }
        let Some(job) = self.jobs.get_mut(&sequence) else {
            return;
        };
        self.spare = None;
        job.kind = Kind::Read;
        job.payload = Some(payload);
        let id = job.owner.peer;
        if let Some(peer) = self.peers.get_mut(&id) {
            peer.blockers.remove(&sequence);
        }
        self.enqueue(sequence, id, Kind::Read);
        self.refresh(id);
    }

    fn start(&mut self, sequence: Sequence, lane: Lane) -> Option<Start<T>> {
        let job = self.jobs.get_mut(&sequence)?;
        let payload = job.payload.take()?;
        let (id, kind, cancel) = (job.owner.peer, job.kind, job.cancel.clone());
        let service = job.owner.service.clone();
        self.dequeue(sequence, id, kind);
        match lane {
            Lane::Storage => {
                self.storage_running = true;
                if let Kind::Begin { key } = kind {
                    self.holder = Some(key);
                }
            }
            Lane::Read => {
                self.running_reads = self.running_reads.saturating_add(1);
                let count = self.service_reads.entry(service.clone()).or_default();
                *count = count.saturating_add(1);
                if let Kind::Run { .. } = kind {
                    let count = self.service_runs.entry(service.clone()).or_default();
                    *count = count.saturating_add(1);
                }
                self.served = Some(service);
                match kind {
                    Kind::Run { long } => {
                        self.running_runs = self.running_runs.saturating_add(1);
                        if long {
                            self.running_long_runs = self.running_long_runs.saturating_add(1);
                        }
                    }
                    Kind::ReadTransaction { key } => {
                        self.change_key(key, id, |key| key.reading = true);
                    }
                    Kind::ReadBegin { key } => {
                        self.snapshots = self.snapshots.saturating_add(1);
                        self.change_key(key, id, |key| {
                            key.reading = true;
                            key.open = true;
                        });
                    }
                    _ => (),
                }
            }
        }
        self.refresh(id);
        Some(Start {
            sequence,
            payload,
            cancel,
        })
    }

    /// A running `Execute` is a read.
    pub(super) fn classified(&mut self, sequence: Sequence) {
        let Some(job) = self.jobs.get_mut(&sequence) else {
            return;
        };
        if job.kind != Kind::Execute || job.payload.is_some() {
            return;
        }
        job.kind = Kind::Read;
        let id = job.owner.peer;
        if let Some(peer) = self.peers.get_mut(&id) {
            peer.blockers.remove(&sequence);
        }
        self.refresh(id);
    }

    /// A running `Execute` or `Read` writes: it waits for the storage lane at its place.
    pub(super) fn move_to_storage(&mut self, sequence: Sequence, payload: T) {
        let Some(job) = self.jobs.get_mut(&sequence) else {
            return;
        };
        if !matches!(job.kind, Kind::Execute | Kind::Read) || job.payload.is_some() {
            return;
        }
        job.kind = Kind::Write;
        job.payload = Some(payload);
        let id = job.owner.peer;
        let service = job.owner.service.clone();
        self.end_read(sequence, &service);
        if let Some(peer) = self.peers.get_mut(&id) {
            peer.blockers.insert(sequence);
        }
        self.enqueue(sequence, id, Kind::Write);
        self.refresh(id);
    }

    pub(super) fn finish(&mut self, sequence: Sequence) {
        if self
            .jobs
            .get(&sequence)
            .is_none_or(|job| job.payload.is_some())
        {
            return;
        }
        let Some(job) = self.jobs.remove(&sequence) else {
            return;
        };
        let id = job.owner.peer;
        match job.kind.lane() {
            Lane::Storage => self.storage_running = false,
            Lane::Read => {
                self.end_read(sequence, &job.owner.service);
                if let Kind::Run { long } = job.kind {
                    self.running_runs = self.running_runs.saturating_sub(1);
                    if let Some(count) = self.service_runs.get_mut(&job.owner.service) {
                        *count = count.saturating_sub(1);
                        if *count == 0 {
                            self.service_runs.remove(&job.owner.service);
                        }
                    }
                    if long {
                        self.running_long_runs = self.running_long_runs.saturating_sub(1);
                    }
                }
                if let Kind::ReadTransaction { key } | Kind::ReadBegin { key } = job.kind {
                    self.change_key(key, id, |key| key.reading = false);
                }
            }
        }
        self.forget(sequence, id);
    }

    pub(super) fn cancel(&mut self, sequence: Sequence) -> Cancelled<T> {
        let Some(job) = self.jobs.get_mut(&sequence) else {
            return Cancelled::Unknown;
        };
        let Some(payload) = job.payload.take() else {
            job.cancel.cancel();
            return Cancelled::Running;
        };
        let (id, kind) = (job.owner.peer, job.kind);
        self.jobs.remove(&sequence);
        self.dequeue(sequence, id, kind);
        self.forget(sequence, id);
        Cancelled::Queued(payload)
    }

    /// Cancels a queued job which must still run, so that it ends its transaction.
    pub(super) fn mark(&mut self, sequence: Sequence) {
        if let Some(job) = self.jobs.get(&sequence) {
            job.cancel.cancel();
        }
    }

    /// Gives the write lock to a job which ran in a transaction of `key` and left it open.
    pub(super) fn hold(&mut self, key: NonZeroU64) {
        self.holder = Some(key);
    }

    /// The transaction that holds the write lock.
    pub(super) fn holder(&self) -> Option<NonZeroU64> {
        self.holder
    }

    /// Returns the queued jobs of the peer. The caller still ends its transactions.
    pub(super) fn retire(&mut self, peer: NonZeroU64) -> Vec<(Sequence, T)> {
        let jobs: Vec<_> = self
            .peers
            .get(&peer)
            .map(|peer| peer.jobs.iter().copied().collect())
            .unwrap_or_default();
        self.drain(jobs)
    }

    /// Forgets the transaction and releases its lock. Returns its queued jobs.
    pub(super) fn end_transaction(&mut self, key: NonZeroU64) -> Vec<(Sequence, T)> {
        if self.holder == Some(key) {
            self.holder = None;
        }
        let jobs = self
            .keys
            .get(&key)
            .map(|key| key.queued.iter().copied().collect())
            .unwrap_or_default();
        let queued = self.drain(jobs);
        if self.keys.remove(&key).is_some_and(|key| key.open) {
            self.snapshots = self.snapshots.saturating_sub(1);
        }
        queued
    }

    /// Whether a `Write` or a `Begin` waits only for the write lock.
    pub(super) fn lock_waiting(&self) -> bool {
        self.holder.is_some() && !self.storage.is_empty()
    }

    fn drain(&mut self, jobs: Vec<Sequence>) -> Vec<(Sequence, T)> {
        // From the last job to the first, so that no removal makes another job of the list ready.
        let mut queued: Vec<_> = jobs
            .into_iter()
            .rev()
            .filter_map(|sequence| match self.cancel(sequence) {
                Cancelled::Queued(payload) => Some((sequence, payload)),
                Cancelled::Running | Cancelled::Unknown => None,
            })
            .collect();
        queued.reverse();
        queued
    }

    /// Whether a reader is free for a read of `service`. The last free reader is for a
    /// service that has no running read.
    fn usable(&self, service: &S) -> bool {
        let free = self.readers.saturating_sub(self.running_reads);
        free > 1 || (free == 1 && !self.service_reads.contains_key(service))
    }

    /// The older one of the next read and the next start of a read transaction.
    fn next_read(&self) -> Option<Sequence> {
        if self.running_reads >= self.readers {
            return None;
        }
        let begin = self
            .begins
            .iter()
            .copied()
            .find(|sequence| {
                self.jobs
                    .get(sequence)
                    .is_some_and(|job| self.usable(&job.owner.service))
            })
            .filter(|_| self.snapshots < self.limit);
        self.next_turn().into_iter().chain(begin).min()
    }

    fn next_turn(&self) -> Option<Sequence> {
        // At most half of the readers run a watch, and at most a quarter one with scans.
        // The last of these slots is for a service without a run.
        let slots = (self.readers / 2).max(1);
        let free = self.running_runs < slots;
        let last = self.running_runs.saturating_add(1) == slots;
        let runs = free.then_some(&self.runs);
        let long =
            (free && self.running_long_runs < (self.readers / 4).max(1)).then_some(&self.long_runs);
        let mut after = self.served.clone();
        let mut wrapped = after.is_none();
        loop {
            let first = |queue: &'_ BTreeSet<(S, Sequence)>, allowed: &dyn Fn(&S) -> bool| {
                let from = match &after {
                    Some(service) => Excluded((service.clone(), Sequence::MAX)),
                    None => Unbounded,
                };
                queue
                    .range((from, Unbounded))
                    .find(|(service, _)| allowed(service))
                    .cloned()
            };
            let any = |_: &S| true;
            let may_run = |service: &S| !last || !self.service_runs.contains_key(service);
            let found = [
                first(&self.reads, &any),
                runs.and_then(|queue| first(queue, &may_run)),
                long.and_then(|queue| first(queue, &may_run)),
            ]
            .into_iter()
            .flatten()
            .min();
            match found {
                Some((service, sequence)) => {
                    if wrapped && self.served.as_ref().is_some_and(|last| service > *last) {
                        return None;
                    }
                    if self.usable(&service) {
                        return Some(sequence);
                    }
                    after = Some(service);
                }
                None if wrapped => return None,
                None => {
                    wrapped = true;
                    after = None;
                }
            }
        }
    }

    /// The job leaves its reader, or the thread that only classifies.
    fn end_read(&mut self, sequence: Sequence, service: &S) {
        if self.spare == Some(sequence) {
            self.spare = None;
            return;
        }
        self.running_reads = self.running_reads.saturating_sub(1);
        if let Some(count) = self.service_reads.get_mut(service) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.service_reads.remove(service);
            }
        }
    }

    fn forget(&mut self, sequence: Sequence, id: NonZeroU64) {
        if let Some(peer) = self.peers.get_mut(&id) {
            peer.jobs.remove(&sequence);
            peer.blockers.remove(&sequence);
        }
        self.refresh(id);
    }

    /// Whether a job waits for the storage thread.
    pub(super) fn storage_waits(&self) -> bool {
        self.storage_queued > 0
    }

    fn enqueue(&mut self, sequence: Sequence, id: NonZeroU64, kind: Kind) {
        if kind.lane() == Lane::Storage {
            self.storage_queued = self.storage_queued.saturating_add(1);
        }
        if let Some(peer) = self.peers.get_mut(&id) {
            match kind {
                Kind::Execute | Kind::Read => {
                    peer.reads.insert(sequence);
                }
                Kind::Write | Kind::Begin { .. } => {
                    peer.storage.insert(sequence);
                }
                Kind::Local => {
                    peer.local.insert(sequence);
                }
                Kind::ReadBegin { .. } => {
                    peer.begins.insert(sequence);
                }
                Kind::Run { long } => {
                    let runs = if long {
                        &mut self.long_runs
                    } else {
                        &mut self.runs
                    };
                    runs.insert((peer.service.clone(), sequence));
                }
                Kind::Transaction { .. } | Kind::ReadTransaction { .. } => (),
            }
        }
        if let Some(key) = kind.key() {
            self.change_key(key, id, |key| {
                key.queued.insert(sequence);
            });
        }
    }

    fn dequeue(&mut self, sequence: Sequence, id: NonZeroU64, kind: Kind) {
        if kind.lane() == Lane::Storage {
            self.storage_queued = self.storage_queued.saturating_sub(1);
        }
        if let Some(peer) = self.peers.get_mut(&id) {
            match kind {
                Kind::Execute | Kind::Read => {
                    peer.reads.remove(&sequence);
                }
                Kind::Write | Kind::Begin { .. } => {
                    peer.storage.remove(&sequence);
                }
                Kind::Local => {
                    peer.local.remove(&sequence);
                }
                Kind::ReadBegin { .. } => {
                    peer.begins.remove(&sequence);
                }
                Kind::Run { long } => {
                    let runs = if long {
                        &mut self.long_runs
                    } else {
                        &mut self.runs
                    };
                    runs.remove(&(peer.service.clone(), sequence));
                }
                Kind::Transaction { .. } | Kind::ReadTransaction { .. } => (),
            }
        }
        if let Some(key) = kind.key() {
            self.change_key(key, id, |key| {
                key.queued.remove(&sequence);
            });
        }
    }

    /// Changes a transaction and keeps the next job of a read transaction in the reads of its peer.
    fn change_key(&mut self, name: NonZeroU64, id: NonZeroU64, change: impl FnOnce(&mut Key<S>)) {
        // A running job can outlive its transaction.
        let Some(key) = self.keys.get_mut(&name) else {
            return;
        };
        let before = key.next_read();
        change(key);
        let after = key.next_read();
        if before != after
            && let Some(peer) = self.peers.get_mut(&id)
        {
            if let Some(before) = before {
                peer.reads.remove(&before);
            }
            // A write transaction has no job in the reads.
            if let Some(after) = after.filter(|after| {
                self.jobs
                    .get(after)
                    .is_some_and(|job| matches!(job.kind, Kind::ReadTransaction { .. }))
            }) {
                peer.reads.insert(after);
            }
        }
    }

    /// Publishes the next jobs of a peer that no earlier job of it holds back.
    fn refresh(&mut self, id: NonZeroU64) {
        let Some(peer) = self.peers.get_mut(&id) else {
            return;
        };
        let barrier = peer.blockers.first().copied();
        let ready = |queue: &BTreeSet<Sequence>| {
            queue
                .first()
                .copied()
                .filter(|sequence| barrier.is_none_or(|barrier| *sequence <= barrier))
        };
        let storage = ready(&peer.storage);
        if storage != peer.ready_storage {
            if let Some(old) = peer.ready_storage {
                self.storage.remove(&old);
            }
            self.storage.extend(storage);
            peer.ready_storage = storage;
        }
        let local = ready(&peer.local);
        if local != peer.ready_local {
            if let Some(old) = peer.ready_local {
                self.local.remove(&old);
            }
            self.local.extend(local);
            peer.ready_local = local;
        }
        let begin = ready(&peer.begins);
        if begin != peer.ready_begin {
            if let Some(old) = peer.ready_begin {
                self.begins.remove(&old);
            }
            self.begins.extend(begin);
            peer.ready_begin = begin;
        }
        let read = ready(&peer.reads);
        if read != peer.ready_read {
            if let Some(old) = peer.ready_read {
                self.reads.remove(&(peer.service.clone(), old));
            }
            self.reads
                .extend(read.map(|read| (peer.service.clone(), read)));
            peer.ready_read = read;
        }
        // A blocker in the reads is an `Execute`.
        let classify = barrier.filter(|barrier| peer.reads.contains(barrier));
        if classify != peer.ready_classify {
            if let Some(old) = peer.ready_classify {
                self.classify.remove(&old);
            }
            self.classify.extend(classify);
            peer.ready_classify = classify;
        }
        if peer.jobs.is_empty() {
            self.peers.remove(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::unwrap_used,
        clippy::arithmetic_side_effects,
        clippy::indexing_slicing
    )]

    use std::collections::BTreeSet;

    use super::*;

    type Table = Schedule<u8, u64>;

    fn id(n: u64) -> NonZeroU64 {
        NonZeroU64::new(n).unwrap()
    }

    fn submit(table: &mut Table, sequence: u64, peer: u64, service: u8, kind: Kind) {
        let owner = Owner {
            peer: id(peer),
            service,
        };
        table.submit(id(sequence), owner, kind, sequence).unwrap();
    }

    fn next(table: &mut Table, lane: Lane) -> Option<u64> {
        table.next(lane).map(|start| start.payload)
    }

    #[test]
    fn runs_of_watches_take_at_most_half_of_the_readers() {
        let mut table = Table::new(4);
        for n in 1..=4 {
            // Each app has one run.
            let service = u8::try_from(n).unwrap();
            submit(&mut table, n, n, service, Kind::Run { long: false });
        }
        submit(&mut table, 5, 5, 9, Kind::Read);
        let started: Vec<_> = std::iter::from_fn(|| next(&mut table, Lane::Read)).collect();
        assert_eq!(started, [1, 2, 5]);
        table.finish(id(1));
        assert_eq!(next(&mut table, Lane::Read), Some(3));
    }

    #[test]
    fn the_last_slot_for_runs_is_for_a_service_without_one() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 0, Kind::Run { long: false });
        submit(&mut table, 2, 2, 0, Kind::Run { long: true });
        let started: Vec<_> = std::iter::from_fn(|| next(&mut table, Lane::Read)).collect();
        assert_eq!(started, [1]);
        submit(&mut table, 3, 3, 1, Kind::Run { long: false });
        assert_eq!(next(&mut table, Lane::Read), Some(3));
        table.finish(id(1));
        assert_eq!(next(&mut table, Lane::Read), Some(2));
    }

    #[test]
    fn runs_with_scans_take_at_most_a_quarter_of_the_readers() {
        let mut table = Table::new(8);
        for n in 1..=3 {
            submit(&mut table, n, n, 0, Kind::Run { long: true });
        }
        submit(&mut table, 4, 4, 0, Kind::Run { long: false });
        let started: Vec<_> = std::iter::from_fn(|| next(&mut table, Lane::Read)).collect();
        assert_eq!(started, [1, 2, 4]);
    }

    fn end_ids(table: &mut Table, key: u64) -> Vec<u64> {
        let ended = table.end_transaction(id(key));
        ended.into_iter().map(|(_, payload)| payload).collect()
    }

    fn finish(table: &mut Table, sequence: u64) {
        table.finish(id(sequence));
    }

    fn begin(key: u64) -> Kind {
        Kind::Begin { key: id(key) }
    }

    fn statement(key: u64) -> Kind {
        Kind::Transaction { key: id(key) }
    }

    fn snapshot(key: u64) -> Kind {
        Kind::ReadBegin { key: id(key) }
    }

    fn reading(key: u64) -> Kind {
        Kind::ReadTransaction { key: id(key) }
    }

    #[test]
    fn a_sequence_must_grow() {
        let mut table = Table::new(1);
        submit(&mut table, 2, 1, 1, Kind::Read);
        let owner = Owner {
            peer: id(1),
            service: 1,
        };
        assert_eq!(
            table.submit(id(2), owner, Kind::Read, 2),
            Err(Rejected::OutOfOrder)
        );
    }

    #[test]
    fn a_job_of_a_key_has_the_owner_that_began_it() {
        let mut table = Table::new(2);
        submit(&mut table, 1, 1, 1, begin(1));
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
        finish(&mut table, 1);
        let other = Owner {
            peer: id(2),
            service: 2,
        };
        assert_eq!(
            table.submit(id(2), other.clone(), statement(1), 2),
            Err(Rejected::ForeignKey)
        );
        assert_eq!(table.end_transaction(id(1)), []);
        assert_eq!(table.submit(id(2), other, reading(1), 2), Ok(()));
    }

    #[test]
    fn the_storage_lane_runs_one_job_in_order() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Write);
        submit(&mut table, 2, 2, 2, Kind::Write);
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
        assert_eq!(next(&mut table, Lane::Storage), None);
        finish(&mut table, 1);
        assert_eq!(next(&mut table, Lane::Storage), Some(2));
    }

    #[test]
    fn a_write_blocks_later_jobs_of_its_peer_only() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Write);
        submit(&mut table, 2, 1, 1, Kind::Read);
        submit(&mut table, 3, 2, 2, Kind::Read);
        assert_eq!(next(&mut table, Lane::Read), Some(3));
        assert_eq!(next(&mut table, Lane::Read), None);
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
        assert_eq!(next(&mut table, Lane::Read), None);
        finish(&mut table, 1);
        assert_eq!(next(&mut table, Lane::Read), Some(2));
    }

    #[test]
    fn a_read_blocks_nothing() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Read);
        submit(&mut table, 2, 1, 1, Kind::Write);
        assert_eq!(next(&mut table, Lane::Read), Some(1));
        assert_eq!(next(&mut table, Lane::Storage), Some(2));
    }

    #[test]
    fn a_select_waits_for_an_insert_that_is_not_classified() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Execute);
        submit(&mut table, 2, 1, 1, Kind::Execute);
        assert_eq!(next(&mut table, Lane::Read), Some(1));
        assert_eq!(next(&mut table, Lane::Read), None);
        table.move_to_storage(id(1), 1);
        assert_eq!(next(&mut table, Lane::Read), None);
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
        assert_eq!(next(&mut table, Lane::Read), None);
        finish(&mut table, 1);
        assert_eq!(next(&mut table, Lane::Read), Some(2));
    }

    #[test]
    fn a_classified_execute_is_a_read() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Execute);
        submit(&mut table, 2, 1, 1, Kind::Read);
        assert_eq!(next(&mut table, Lane::Read), Some(1));
        table.classified(id(1));
        assert_eq!(next(&mut table, Lane::Read), Some(2));
    }

    #[test]
    fn a_moved_job_keeps_its_place() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Execute);
        submit(&mut table, 2, 2, 2, Kind::Write);
        submit(&mut table, 3, 3, 3, Kind::Write);
        assert_eq!(next(&mut table, Lane::Read), Some(1));
        assert_eq!(next(&mut table, Lane::Storage), Some(2));
        table.move_to_storage(id(1), 1);
        finish(&mut table, 2);
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
    }

    #[test]
    fn the_holder_alone_uses_the_storage_lane() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, begin(1));
        submit(&mut table, 2, 2, 2, Kind::Write);
        submit(&mut table, 3, 3, 3, begin(2));
        submit(&mut table, 4, 1, 1, statement(1));
        assert!(!table.lock_waiting());
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
        assert!(table.lock_waiting());
        finish(&mut table, 1);
        assert_eq!(next(&mut table, Lane::Storage), Some(4));
        finish(&mut table, 4);
        assert_eq!(next(&mut table, Lane::Storage), None);
        assert_eq!(table.end_transaction(id(1)), []);
        assert_eq!(next(&mut table, Lane::Storage), Some(2));
        finish(&mut table, 2);
        assert_eq!(next(&mut table, Lane::Storage), Some(3));
        assert!(!table.lock_waiting());
    }

    #[test]
    fn a_statement_of_the_holder_does_not_wait_for_a_write_of_its_peer() {
        for waiting in [Kind::Write, begin(2), Kind::Execute] {
            let mut table = Table::new(4);
            submit(&mut table, 1, 1, 1, begin(1));
            assert_eq!(next(&mut table, Lane::Storage), Some(1));
            finish(&mut table, 1);
            submit(&mut table, 2, 1, 1, Kind::Write);
            submit(&mut table, 3, 1, 1, waiting);
            submit(&mut table, 4, 1, 1, Kind::Read);
            submit(&mut table, 5, 1, 1, statement(1));
            assert!(table.lock_waiting());
            assert_eq!(next(&mut table, Lane::Read), None);
            assert_eq!(next(&mut table, Lane::Storage), Some(5));
        }
    }

    #[test]
    fn the_end_of_a_transaction_returns_its_queued_jobs() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, begin(1));
        submit(&mut table, 2, 1, 1, statement(1));
        assert_eq!(table.cancel(id(1)), Cancelled::Queued(1));
        assert_eq!(next(&mut table, Lane::Storage), None);
        assert_eq!(table.end_transaction(id(1)), [(id(2), 2)]);
        assert!(table.jobs.is_empty() && table.keys.is_empty() && table.peers.is_empty());
    }

    #[test]
    fn a_read_transaction_runs_in_order_and_holds_no_reader() {
        let mut table = Table::new(2);
        submit(&mut table, 1, 1, 1, reading(1));
        submit(&mut table, 2, 1, 1, reading(1));
        submit(&mut table, 3, 2, 2, begin(2));
        assert_eq!(next(&mut table, Lane::Read), Some(1));
        assert_eq!(next(&mut table, Lane::Read), None);
        assert_eq!(next(&mut table, Lane::Storage), Some(3));
        finish(&mut table, 1);
        assert_eq!(table.running_reads, 0);
        assert_eq!(next(&mut table, Lane::Read), Some(2));
    }

    #[test]
    fn a_read_transaction_waits_while_too_many_are_open() {
        let mut table = Table::new(4);
        table.limit = 1;
        submit(&mut table, 1, 1, 1, snapshot(1));
        submit(&mut table, 2, 2, 2, snapshot(2));
        submit(&mut table, 3, 3, 3, Kind::Read);
        assert_eq!(next(&mut table, Lane::Read), Some(1));
        finish(&mut table, 1);
        assert_eq!(next(&mut table, Lane::Read), Some(3));
        assert_eq!(next(&mut table, Lane::Read), None);
        assert_eq!(table.end_transaction(id(1)), []);
        assert_eq!(next(&mut table, Lane::Read), Some(2));
    }

    #[test]
    fn the_last_reader_is_for_a_service_without_a_read() {
        let mut table = Table::new(4);
        for sequence in 1..=100 {
            submit(&mut table, sequence, sequence, 1, Kind::Read);
        }
        for sequence in 1..=3 {
            assert_eq!(next(&mut table, Lane::Read), Some(sequence));
        }
        assert_eq!(next(&mut table, Lane::Read), None);
        submit(&mut table, 101, 101, 2, Kind::Read);
        assert_eq!(next(&mut table, Lane::Read), Some(101));
    }

    #[test]
    fn services_take_turns() {
        let mut table = Table::new(8);
        for (sequence, service) in [(1, 1), (2, 1), (3, 2), (4, 3), (5, 2)] {
            submit(&mut table, sequence, sequence, service, Kind::Read);
        }
        let order: Vec<_> = std::iter::from_fn(|| next(&mut table, Lane::Read)).collect();
        assert_eq!(order, [1, 3, 4, 2, 5]);
    }

    #[test]
    fn cancel_and_retire() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Write);
        submit(&mut table, 2, 1, 1, Kind::Write);
        submit(&mut table, 3, 1, 1, Kind::Read);
        submit(&mut table, 4, 2, 2, Kind::Write);
        let running = table.next(Lane::Storage).unwrap();
        assert_eq!(running.sequence, id(1));
        assert_eq!(table.cancel(id(9)), Cancelled::Unknown);
        assert_eq!(table.retire(id(1)), [(id(2), 2), (id(3), 3)]);
        assert!(running.cancel.is_cancelled());
        assert_eq!(next(&mut table, Lane::Read), None);
        finish(&mut table, 1);
        assert_eq!(next(&mut table, Lane::Storage), Some(4));
        assert_eq!(table.cancel(id(4)), Cancelled::Running);
    }

    #[test]
    fn many_jobs_of_one_peer_drain_in_order() {
        let mut table = Table::new(4);
        for sequence in 1..=16_384 {
            let kind = if sequence % 2 == 0 {
                Kind::Write
            } else {
                Kind::Read
            };
            submit(&mut table, sequence, 1, 1, kind);
        }
        for expected in 1..=16_384 {
            let lane = if expected % 2 == 0 {
                Lane::Storage
            } else {
                Lane::Read
            };
            assert_eq!(next(&mut table, lane), Some(expected));
            finish(&mut table, expected);
        }
    }

    #[derive(Debug, Clone, Copy)]
    struct Entry {
        sequence: u64,
        peer: u64,
        service: u8,
        kind: Kind,
        running: bool,
    }

    /// The rules again, each as a scan of all jobs.
    #[derive(Default)]
    struct Model {
        jobs: Vec<Entry>,
        holder: Option<NonZeroU64>,
        served: Option<u8>,
        readers: usize,
        spare: Option<u64>,
        /// The open read transactions.
        open: BTreeSet<NonZeroU64>,
    }

    impl Model {
        fn ready(&self, job: &Entry) -> bool {
            !job.running
                && !self.jobs.iter().any(|other| {
                    other.peer == job.peer && other.sequence < job.sequence && other.kind.blocks()
                })
        }

        fn lock_waiting(&self) -> bool {
            self.holder.is_some()
                && self.jobs.iter().any(|job| {
                    matches!(job.kind, Kind::Write | Kind::Begin { .. }) && self.ready(job)
                })
        }

        fn next(&self, lane: Lane) -> Option<u64> {
            let jobs = self.jobs.iter();
            if lane == Lane::Storage {
                if jobs
                    .clone()
                    .any(|job| job.running && job.kind.lane() == Lane::Storage)
                {
                    return None;
                }
                return jobs
                    .filter(|job| match self.holder {
                        _ if job.kind == Kind::Local => self.ready(job),
                        Some(key) => !job.running && job.kind.key() == Some(key),
                        None => {
                            matches!(job.kind, Kind::Write | Kind::Begin { .. }) && self.ready(job)
                        }
                    })
                    .map(|job| job.sequence)
                    .min();
            }
            let running = |service: u8| {
                self.jobs
                    .iter()
                    .filter(|job| {
                        job.running
                            && job.kind.lane() == Lane::Read
                            && job.service == service
                            && Some(job.sequence) != self.spare
                    })
                    .count()
            };
            let free = self.readers - self.busy();
            let found = jobs
                .filter(|job| job.kind.lane() == Lane::Read && self.ready(job))
                .filter(|job| match job.kind {
                    Kind::ReadTransaction { .. } => !self.jobs.iter().any(|other| {
                        other.kind.key() == job.kind.key()
                            && (other.running || other.sequence < job.sequence)
                    }),
                    Kind::ReadBegin { .. } => self.open.len() < SNAPSHOTS_OF_MODEL,
                    _ => true,
                })
                .filter(|job| free > 1 || (free == 1 && running(job.service) == 0));
            let (begins, reads): (Vec<&Entry>, Vec<&Entry>) =
                found.partition(|job| matches!(job.kind, Kind::ReadBegin { .. }));
            let read = reads
                .into_iter()
                .map(|job| {
                    let turn = self.served.is_some_and(|last| job.service <= last);
                    (turn, job.service, job.sequence)
                })
                .min()
                .map(|(_, _, sequence)| sequence);
            let begin = begins.into_iter().map(|job| job.sequence).min();
            read.into_iter().chain(begin).min()
        }
    }

    impl Model {
        fn busy(&self) -> usize {
            let reading = |job: &&Entry| {
                job.running && job.kind.lane() == Lane::Read && Some(job.sequence) != self.spare
            };
            self.jobs.iter().filter(reading).count()
        }

        fn next_classify(&self) -> Option<u64> {
            if self.spare.is_some() {
                return None;
            }
            let free = self.readers - self.busy();
            let has_read = |service: u8| {
                self.jobs.iter().any(|job| {
                    job.running
                        && job.kind.lane() == Lane::Read
                        && job.service == service
                        && Some(job.sequence) != self.spare
                })
            };
            self.jobs
                .iter()
                .filter(|job| job.kind == Kind::Execute && self.ready(job))
                .filter(|job| !(free > 1 || (free == 1 && !has_read(job.service))))
                .map(|job| job.sequence)
                .min()
        }

        fn leave(&mut self, sequence: u64) {
            if self.spare == Some(sequence) {
                self.spare = None;
            }
        }
    }

    const SNAPSHOTS_OF_MODEL: usize = 2;

    struct Random(u64);

    impl Random {
        fn below(&mut self, limit: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % limit
        }
    }

    fn start(table: &mut Table, model: &mut Model, lane: Lane) -> bool {
        let expected = model.next(lane);
        assert_eq!(next(table, lane), expected, "{lane:?} {:?}", model.jobs);
        let Some(sequence) = expected else {
            return false;
        };
        let job = model
            .jobs
            .iter_mut()
            .find(|job| job.sequence == sequence)
            .unwrap();
        job.running = true;
        if lane == Lane::Read {
            model.served = Some(job.service);
            if let Kind::ReadBegin { key } = job.kind {
                model.open.insert(key);
            }
        } else if let Kind::Begin { key } = job.kind {
            model.holder = Some(key);
        }
        true
    }

    fn end(table: &mut Table, model: &mut Model, key: NonZeroU64) {
        let ended: Vec<_> = table
            .end_transaction(key)
            .into_iter()
            .map(|(_, payload)| payload)
            .collect();
        let gone = |job: &Entry| !job.running && job.kind.key() == Some(key);
        let expected: Vec<_> = model
            .jobs
            .iter()
            .filter(|job| gone(job))
            .map(|job| job.sequence)
            .collect();
        assert_eq!(ended, expected);
        model.jobs.retain(|job| !gone(job));
        model.open.remove(&key);
        if model.holder == Some(key) {
            model.holder = None;
        }
    }

    #[test]
    fn a_local_job_runs_while_a_transaction_holds_the_lock() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, begin(1));
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
        finish(&mut table, 1);
        submit(&mut table, 2, 2, 2, Kind::Write);
        submit(&mut table, 3, 3, 3, Kind::Local);
        submit(&mut table, 4, 2, 2, Kind::Local);
        assert_eq!(next(&mut table, Lane::Storage), Some(3));
        finish(&mut table, 3);
        // The write of peer 2 waits for the lock, and its `Local` job for that write.
        assert_eq!(next(&mut table, Lane::Storage), None);
        assert!(table.lock_waiting());
        assert_eq!(end_ids(&mut table, 1), Vec::<u64>::new());
        assert_eq!(next(&mut table, Lane::Storage), Some(2));
        finish(&mut table, 2);
        assert_eq!(next(&mut table, Lane::Storage), Some(4));
    }

    #[test]
    fn no_job_waits_for_a_local_job() {
        let mut table = Table::new(4);
        submit(&mut table, 1, 1, 1, Kind::Local);
        submit(&mut table, 2, 1, 1, Kind::Read);
        assert_eq!(next(&mut table, Lane::Read), Some(2));
        assert_eq!(next(&mut table, Lane::Storage), Some(1));
    }

    #[test]
    fn random_operations_match_the_model() {
        for seed in 1..=100_u64 {
            let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
            let readers = 1 + random.below(4) as usize;
            let mut table = Table::new(readers);
            table.limit = SNAPSHOTS_OF_MODEL;
            let mut model = Model {
                readers,
                ..Model::default()
            };
            let mut sequence = 0;
            for _ in 0..600 {
                let pick = |random: &mut Random, model: &Model, running: bool| {
                    let found: Vec<_> = model
                        .jobs
                        .iter()
                        .filter(|job| job.running == running)
                        .map(|job| job.sequence)
                        .collect();
                    (!found.is_empty()).then(|| found[random.below(found.len() as u64) as usize])
                };
                let position = |model: &Model, sequence: u64| {
                    model
                        .jobs
                        .iter()
                        .position(|job| job.sequence == sequence)
                        .unwrap()
                };
                match random.below(14) {
                    0..=2 => {
                        sequence += 1;
                        let peer = 1 + random.below(5);
                        let service = (peer % 3) as u8;
                        let key = peer * 10 + random.below(2);
                        let kind = match random.below(8) {
                            0 => Kind::Execute,
                            1 => Kind::Read,
                            2 => Kind::Write,
                            3 => begin(key),
                            4 => statement(key),
                            5 => Kind::Local,
                            6 if model.open.contains(&id(key + 100))
                                || model
                                    .jobs
                                    .iter()
                                    .any(|job| job.kind.key() == Some(id(key + 100))) =>
                            {
                                reading(key + 100)
                            }
                            6 => snapshot(key + 100),
                            _ => reading(key + 100),
                        };
                        submit(&mut table, sequence, peer, service, kind);
                        model.jobs.push(Entry {
                            sequence,
                            peer,
                            service,
                            kind,
                            running: false,
                        });
                    }
                    3 => {
                        start(&mut table, &mut model, Lane::Storage);
                    }
                    4 => {
                        start(&mut table, &mut model, Lane::Read);
                    }
                    5 => {
                        if let Some(job) = pick(&mut random, &model, true) {
                            finish(&mut table, job);
                            model.leave(job);
                            let entry = model.jobs.remove(position(&model, job));
                            // A write which waits for its source keeps the lock.
                            if entry.kind == Kind::Write
                                && model.holder.is_none()
                                && random.below(2) == 0
                            {
                                table.hold(id(1000 + job));
                                model.holder = Some(id(1000 + job));
                            }
                        }
                    }
                    6 => {
                        let queued = random.below(2) == 0;
                        if let Some(job) = pick(&mut random, &model, !queued) {
                            let at = position(&model, job);
                            if queued {
                                assert_eq!(table.cancel(id(job)), Cancelled::Queued(job));
                                model.jobs.remove(at);
                            } else {
                                assert_eq!(table.cancel(id(job)), Cancelled::Running);
                            }
                        }
                    }
                    7 => {
                        if random.below(8) == 0 {
                            let peer = 1 + random.below(5);
                            let gone = |job: &Entry| job.peer == peer && !job.running;
                            let expected: Vec<_> = model
                                .jobs
                                .iter()
                                .filter(|job| gone(job))
                                .map(|job| (id(job.sequence), job.sequence))
                                .collect();
                            assert_eq!(table.retire(id(peer)), expected);
                            model.jobs.retain(|job| !gone(job));
                        }
                    }
                    8 | 9 => {
                        if let Some(job) = pick(&mut random, &model, true) {
                            let at = position(&model, job);
                            let kind = model.jobs[at].kind;
                            if model.spare == Some(job) {
                                if random.below(2) == 0 {
                                    table.classified_read(id(job), job);
                                    model.jobs[at].kind = Kind::Read;
                                    model.jobs[at].running = false;
                                } else {
                                    table.move_to_storage(id(job), job);
                                    model.jobs[at].kind = Kind::Write;
                                    model.jobs[at].running = false;
                                }
                                model.spare = None;
                            } else if random.below(2) == 0 {
                                table.classified(id(job));
                                if kind == Kind::Execute {
                                    model.jobs[at].kind = Kind::Read;
                                }
                            } else if matches!(kind, Kind::Execute | Kind::Read) {
                                table.move_to_storage(id(job), job);
                                model.jobs[at].kind = Kind::Write;
                                model.jobs[at].running = false;
                            }
                        }
                    }
                    10 | 11 => {
                        let expected = model.next_classify();
                        let found = table.next_classify().map(|start| start.sequence.get());
                        assert_eq!(found, expected, "{:?}", model.jobs);
                        if let Some(sequence) = expected {
                            let job = model.jobs.iter_mut().find(|job| job.sequence == sequence);
                            job.unwrap().running = true;
                            model.spare = Some(sequence);
                        }
                    }
                    _ => {
                        let peer = 1 + random.below(5);
                        let mut key = id(peer * 10 + random.below(2) + 100 * random.below(2));
                        if let Some(held) = model.holder.filter(|held| held.get() > 1000)
                            && random.below(2) == 0
                        {
                            key = held;
                        }
                        // The relay ends no key whose job runs.
                        let busy = |job: &Entry| job.running && job.kind.key() == Some(key);
                        if !model.jobs.iter().any(busy) {
                            end(&mut table, &mut model, key);
                        }
                    }
                }
                assert_eq!(table.lock_waiting(), model.lock_waiting());
            }
            loop {
                let mut progress = start(&mut table, &mut model, Lane::Storage);
                while start(&mut table, &mut model, Lane::Read) {
                    progress = true;
                }
                for job in model.jobs.iter().filter(|job| job.running) {
                    finish(&mut table, job.sequence);
                    progress = true;
                }
                model.jobs.retain(|job| !job.running);
                model.spare = None;
                if let Some(key) = model.holder
                    && !model.jobs.iter().any(|job| job.kind.key() == Some(key))
                {
                    end(&mut table, &mut model, key);
                    progress = true;
                }
                if !progress {
                    // Only jobs of transactions that never began are left.
                    let Some(key) = model.jobs.iter().find_map(|job| job.kind.key()) else {
                        break;
                    };
                    end(&mut table, &mut model, key);
                }
            }
            assert!(model.jobs.is_empty(), "seed {seed}: {:?}", model.jobs);
            for key in (1..=5).flat_map(|peer| [0, 1, 100, 101].map(|key| peer * 10 + key)) {
                end(&mut table, &mut model, id(key));
            }
            assert!(table.jobs.is_empty() && table.peers.is_empty() && table.keys.is_empty());
            assert!(table.storage.is_empty() && table.reads.is_empty());
            assert!(table.local.is_empty());
            assert!(table.classify.is_empty() && table.spare.is_none());
            assert!(!table.storage_waits());
            assert!(table.service_reads.is_empty() && table.holder.is_none());
            assert!(table.begins.is_empty() && table.snapshots == 0);
        }
    }
}
