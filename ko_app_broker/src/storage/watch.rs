use crate::TableName;
use crate::storage::hooks::Transaction;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ko_wire::protocol::tools::{
    Service,
    data::{Outcome, Version, Watch},
};
use rusqlite::ErrorCode;
use uuid::Uuid;

use crate::ivm_plan::execute::{Edits, Value};

use super::function_error;

use super::sql::{
    Allowance, Call, Changes, Column, Compiled, QueryContext, QueryError, QueryResult, Recorded,
    Rows, Scalar, SchemaVersion, Statement, TableChanges,
};

mod dirty;
mod fallback;
mod incremental;
#[cfg(test)]
pub(in crate::storage) use incremental::planned_limit;
mod index;
mod near_tie;
mod projected;
mod sqlite;
mod start;
mod wire;

#[cfg(test)]
mod tests;

use dirty::{DirtyKeys, Staging};
use fallback::{Fallback, Why};
use incremental::{Deadline, Incremental};
use index::Index;
use sqlite::{same_result, same_values};
pub(in crate::storage) use start::{CheckRows, Opened, Portion, Progress, Read, Run, ScanError};

/// A guard against a faulty client.
const MAX_PEER_SUBSCRIPTIONS: usize = 16_384;
const MAX_RETAINED: usize = 256 * 1024 * 1024;
/// Changed keys over this number and over a third of a plan's rows seed it
/// again instead of a step.
const RESEED_KEYS: usize = 4_096;
/// A test does not depend on the speed of the machine.
const TIME_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 600 } else { 1 });
/// The time that one call can step a plan on the storage thread for a reader.
const STEP_LIMIT: Duration = Duration::from_millis(if cfg!(test) { 600_000 } else { 500 });

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Peer(NonZeroU64);

impl Peer {
    pub fn new(generation: NonZeroU64) -> Self {
        Self(generation)
    }
}

#[derive(Debug)]
pub enum WatchError {
    Limit,
    /// The connection has this many open watches.
    Full(usize),
    Unknown,
    Future,
    Exhausted,
    Rejected,
    Busy,
    Interrupted,
    Storage(rusqlite::Error),
}

impl From<rusqlite::Error> for WatchError {
    fn from(error: rusqlite::Error) -> Self {
        match sqlite_code(&error) {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::Busy,
            Some(ErrorCode::OperationInterrupted) => Self::Interrupted,
            _ => Self::Storage(error),
        }
    }
}

impl fmt::Display for WatchError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Full(limit) => {
                return write!(
                    out,
                    "this connection has {limit} open watches, which is the limit; close some"
                );
            }
            Self::Limit => "watch capacity exceeded",
            Self::Unknown => "unknown watch",
            Self::Future => "future watch version",
            Self::Exhausted => "watch counter exhausted",
            Self::Rejected => "watch query refused",
            Self::Busy => "watch query blocked by another transaction",
            Self::Interrupted => "watch query interrupted",
            Self::Storage(_) => "watch storage failure",
        })
    }
}

impl std::error::Error for WatchError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Storage(error) => Some(error),
            _ => None,
        }
    }
}

#[derive(Debug)]
pub enum Next {
    Current(Version),
    Ready(Outcome),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchPlan {
    Incremental,
    Sqlite,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct WatchStats {
    pub seeds: u64,
    pub near_ties: u64,
    pub refreshes: u64,
    pub key_probes: u64,
    pub direct_rows: u64,
    pub sqlite_queries: u64,
    pub reseeds: u64,
    pub resets: u64,
    pub read_misses: u64,
    pub seed_portions: u64,
    /// Seeds in place of a step, because of the number of changed keys or
    /// because the step needed more work.
    pub changed_reseeds: u64,
    pub work_reseeds: u64,
    /// The plans that gave their view to SQLite, by reason.
    pub unsupported: u64,
    pub no_memory: u64,
    pub work_errors: u64,
    pub value_errors: u64,
    pub timeouts: u64,
    /// Seeds beside a view that commits stopped.
    pub seed_restarts: u64,
    /// The views that commits and the count of memory read.
    pub views_visited: u64,
    pub retained_bytes: usize,
}

#[derive(Debug)]
pub struct Registry {
    database: Uuid,
    /// The calls that made the views. One registry has only one kind.
    caller: Option<Caller>,
    last_run: Option<NonZeroU64>,
    runs: BTreeMap<start::Run, start::Flight>,
    ended: Vec<start::Run>,
    observed: Option<SchemaVersion>,
    sqlite_only: bool,
    last_token: Option<NonZeroU64>,
    peers: BTreeMap<Peer, BTreeMap<Watch, Watch>>,
    views: BTreeMap<Watch, View>,
    index: Index,
    /// The calls to send: the number, the caller and the call.
    asked: Vec<(NonZeroU64, Service, Call)>,
    stopped: Vec<NonZeroU64>,
    stats: WatchStats,
    allowance: Allowance,
    watch_guard: usize,
    /// `None` gives a seed and a step all the time that they need.
    time_limit: Option<Duration>,
    /// A step of more changed keys than this runs in parts.
    step_keys: usize,
    #[cfg(test)]
    record_old: bool,
    #[cfg(test)]
    cost: Option<Duration>,
    #[cfg(test)]
    committed: Option<Vec<Changes>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Caller {
    /// [`Registry::watch`] and [`Registry::next`] run SQL themselves.
    Watch,
    /// [`Registry::open`] and [`Registry::refresh`] leave SQL to readers.
    Readers,
}

#[derive(Debug)]
struct View {
    service: Service,
    statement: Statement,
    version: NonZeroU64,
    /// The view had rows once.
    answered: bool,
    /// The highest row key that a plan or a SQLite result of the view had.
    keys: u64,
    members: usize,
    statement_bytes: usize,
    state_bytes: usize,
    state: State,
    /// What a dropped state leaves of the plans that failed. Only a new schema
    /// version clears it.
    kept: Option<Kept>,
    /// The calls of table functions that the query reached. They stay until the view ends.
    calls: Vec<KeptCall>,
    /// The last run missed a call, and the query does not run before something changes.
    waits: bool,
}

#[derive(Debug)]
struct KeptCall {
    call: Call,
    rows: Option<Arc<Rows>>,
    /// The service has to be asked (again).
    due: bool,
    fetch: Option<NonZeroU64>,
}

impl KeptCall {
    fn wanted(&self) -> bool {
        self.due && self.fetch.is_none()
    }
}

#[derive(Debug, Clone, Copy)]
enum Kept {
    /// Of a live plan.
    Plan {
        failures: u32,
        since_work: Option<u32>,
    },
    /// Of a view on SQLite.
    Sqlite(Fallback),
}

#[derive(Debug)]
enum State {
    Sqlite {
        result: QueryResult,
        dirty: bool,
        fallback: Fallback,
    },
    Incremental {
        plan: Box<Incremental>,
        columns: Vec<Column>,
        sources: BTreeSet<TableName>,
        dirty: DirtyKeys,
        latest: Option<Edits>,
    },
    Recover,
}

impl Registry {
    pub fn new(database: Uuid) -> Self {
        Self::with_allowance(database, Allowance::new(MAX_RETAINED))
    }

    pub(in crate::storage) fn with_allowance(database: Uuid, allowance: Allowance) -> Self {
        Self {
            database,
            caller: None,
            last_run: None,
            runs: BTreeMap::new(),
            ended: Vec::new(),
            observed: None,
            sqlite_only: false,
            last_token: None,
            peers: BTreeMap::new(),
            views: BTreeMap::new(),
            index: Index::default(),
            asked: Vec::new(),
            stopped: Vec::new(),
            stats: WatchStats::default(),
            allowance,
            watch_guard: MAX_PEER_SUBSCRIPTIONS,
            time_limit: Some(TIME_LIMIT),
            step_keys: RESEED_KEYS,
            #[cfg(test)]
            record_old: true,
            #[cfg(test)]
            cost: None,
            #[cfg(test)]
            committed: None,
        }
    }

    pub(in crate::storage) fn allowance(&self) -> &Allowance {
        &self.allowance
    }

    #[cfg(test)]
    pub(in crate::storage) fn time_limit(&mut self, limit: Option<Duration>) {
        self.time_limit = limit;
    }

    #[cfg(test)]
    pub(in crate::storage) fn watch_guard(&mut self, watches: usize) {
        self.watch_guard = watches;
    }

    fn admit(&self, peer: Peer) -> Result<(), WatchError> {
        match self.peers.get(&peer) {
            Some(subs) if subs.len() >= self.watch_guard => Err(WatchError::Full(self.watch_guard)),
            _ => Ok(()),
        }
    }

    #[cfg(test)]
    pub(in crate::storage) fn step_keys(&mut self, keys: usize) {
        self.step_keys = keys;
    }

    #[cfg(test)]
    fn cost(&mut self, cost: Duration) {
        self.cost = Some(cost);
    }

    #[cfg(test)]
    pub(in crate::storage) fn record_old(&mut self, old: bool) {
        self.record_old = old;
    }

    #[cfg(test)]
    pub(in crate::storage) fn observe_commits(&mut self) {
        self.committed = Some(Vec::new());
    }

    #[cfg(test)]
    pub(in crate::storage) fn take_committed(&mut self) -> Option<Changes> {
        self.committed.as_mut()?.pop()
    }

    #[cfg(test)]
    fn records_old(&self) -> bool {
        self.record_old
    }

    #[cfg(not(test))]
    #[expect(clippy::unused_self, reason = "a test can turn it off")]
    fn records_old(&self) -> bool {
        true
    }

    fn room_for(&self, available: usize) -> Room {
        Room {
            available,
            memory: self.allowance.view_limit(),
            #[cfg(test)]
            cost: self.cost,
            #[cfg(not(test))]
            cost: None,
        }
    }

    /// What a seed can take.
    fn room(&self) -> usize {
        self.allowance.view_limit().saturating_sub(self.retained())
    }

    /// The bytes of all views and runs.
    fn retained(&self) -> usize {
        self.index.held().saturating_add(self.seed_bytes())
    }

    fn account(&self) {
        #[cfg(test)]
        assert_eq!(
            self.index.held(),
            self.views.values().map(View::retained_bytes).sum::<usize>(),
            "a change of a view without reindex"
        );
        self.allowance.set_views(self.retained());
    }

    /// Call it after each change of a view.
    fn reindex(&mut self, key: Watch) {
        self.index.set(key, self.views.get(&key));
    }

    pub fn sqlite_only(database: Uuid) -> Self {
        Self {
            sqlite_only: true,
            ..Self::new(database)
        }
    }

    pub fn has_watches(&self) -> bool {
        !self.views.is_empty()
    }

    pub fn stats(&self) -> WatchStats {
        let retained_bytes = self.retained();
        WatchStats {
            retained_bytes,
            ..self.stats
        }
    }

    pub fn plan(&self, peer: Peer, watch: Watch) -> Result<WatchPlan, WatchError> {
        let view = self.view(self.view_id(peer, watch)?)?;
        Ok(match view.state {
            State::Incremental { .. } => WatchPlan::Incremental,
            State::Sqlite { .. } | State::Recover => WatchPlan::Sqlite,
        })
    }

    /// `compiled` is from the snapshot of `tx`.
    pub(in crate::storage) fn sample(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
    ) -> rusqlite::Result<()> {
        if tx.is_autocommit() {
            self.invalidate();
            return Err(function_error("watch database identity changed"));
        }
        self.observe(compiled)
    }

    /// Ends what an older schema made.
    fn observe(&mut self, compiled: &Compiled) -> rusqlite::Result<()> {
        if compiled.database != self.database {
            self.invalidate();
            return Err(function_error("watch database identity changed"));
        }
        if self
            .observed
            .is_some_and(|observed| observed != compiled.version)
        {
            for view in self.views.values_mut() {
                view.calls.retain(|kept| {
                    let keeps = compiled.defines(&kept.call);
                    if !keeps {
                        self.stopped.extend(kept.fetch);
                    }
                    keeps
                });
            }
            self.invalidate();
            // The new schema can let each statement have a plan.
            for view in self.views.values_mut() {
                view.kept = None;
            }
        }
        self.observed = Some(compiled.version);
        Ok(())
    }

    fn caller(&mut self, caller: Caller) -> Result<(), WatchError> {
        if *self.caller.get_or_insert(caller) == caller {
            Ok(())
        } else {
            Err(WatchError::Rejected)
        }
    }

    pub fn invalidate(&mut self) {
        self.end_runs(None);
        let keys = self.views.keys().copied().collect::<Vec<_>>();
        for key in keys {
            if let Some(view) = self.views.get_mut(&key) {
                view.recover();
                self.reindex(key);
                self.index.mark(key);
            }
        }
        self.account();
    }

    pub fn capture_projection(&self) -> Vec<Recorded> {
        let old = self.records_old();
        let live =
            self.index.specs(|live| {
                projected::union(live.iter().filter_map(|key| self.views.get(key)).flat_map(
                    |view| match &view.state {
                        State::Incremental { plan, .. } => plan.sources.as_slice(),
                        _ => &[],
                    },
                ))
            });
        projected::union(live.iter().chain(self.seeded_sources()))
            .into_iter()
            .map(|spec| Recorded { spec, old })
            .collect()
    }

    pub fn commit(&mut self, changes: Changes) {
        #[cfg(test)]
        if let Some(committed) = &mut self.committed {
            committed.push(changes.clone());
        }
        let Changes::Tables(tables) = changes else {
            self.invalidate();
            return;
        };
        if tables.is_empty() {
            return;
        }
        for run in self.index.acknowledged() {
            if let Some(flight) = self.runs.get_mut(&run) {
                flight.committed(tables.keys());
            }
        }
        // A plan at its limit still has a small room for the keys of a commit.
        // A live plan has the memory before a seed.
        let limit = self.allowance.view_limit();
        let key_limit = limit.saturating_add(limit / 64);
        let mut total = self.index.held();
        let layouts = tables
            .iter()
            .filter_map(|(name, table)| {
                let TableChanges::Keys {
                    recorded: Some(recorded),
                    keys,
                } = table
                else {
                    return None;
                };
                Some((name, projected::Layout::new(name, &recorded.spec, keys)?))
            })
            .collect();
        for key in self.index.readers(tables.keys()) {
            let Some(view) = self.views.get_mut(&key) else {
                continue;
            };
            self.stats.views_visited = self.stats.views_visited.saturating_add(1);
            let old = view.state_bytes;
            match &mut view.state {
                State::Recover => continue,
                State::Sqlite { result, dirty, .. } => {
                    if tables.keys().any(|source| result.sources.contains(source)) {
                        *dirty = true;
                        // The new rows can make the missing call unnecessary.
                        view.waits = false;
                    }
                }
                State::Incremental {
                    plan,
                    sources,
                    dirty,
                    ..
                } => {
                    let all = sources
                        .iter()
                        .any(|source| matches!(tables.get(source), Some(TableChanges::All)));
                    let before = dirty.retained_bytes();
                    let staging = Staging {
                        keys: key_limit.saturating_sub(total),
                        images: limit.saturating_sub(total),
                    };
                    if !all && dirty.stage(sources, &plan.sources, &tables, &layouts, staging) {
                        view.state_bytes = old
                            .saturating_sub(before)
                            .saturating_add(dirty.retained_bytes());
                    } else {
                        view.recover();
                    }
                }
            }
            total = total.saturating_sub(old).saturating_add(view.state_bytes);
            let dirty = view.state.is_dirty();
            self.reindex(key);
            if dirty {
                self.index.mark(key);
            }
        }
        // A view without a result names no table: a commit lets it run again.
        for key in self.index.waiting() {
            if let Some(view) = self.views.get_mut(&key) {
                view.waits = false;
            }
            self.reindex(key);
            self.index.mark(key);
        }
        total = total.saturating_add(self.seed_bytes());
        let staging = Staging {
            keys: key_limit.saturating_sub(total),
            images: limit.saturating_sub(total),
        };
        self.stage_seeds(&tables, &layouts, staging);
        self.make_room();
        self.account();
    }

    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "only tests use this; the readers run the watches")
    )]
    pub(in crate::storage) fn watch(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        peer: Peer,
        service: &Service,
        statement: Statement,
    ) -> Result<Outcome, WatchError> {
        self.caller(Caller::Watch)?;
        self.admit(peer)?;
        let token = match self.last_token {
            None => NonZeroU64::MIN,
            Some(last) => last.checked_add(1).ok_or(WatchError::Exhausted)?,
        };
        let watch = token.into();
        self.sample(tx, compiled).map_err(WatchError::Storage)?;
        let existing = self.existing(service, &statement);
        let (key, result) = if let Some(key) = existing {
            self.refresh_key(tx, compiled, key)?;
            let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
            let reset = view.reset(watch)?;
            view.members = view.members.saturating_add(1);
            (key, reset)
        } else {
            let available = self.room();
            let mut view = View {
                service: service.clone(),
                statement_bytes: statement_bytes(&statement),
                state_bytes: 0,
                statement,
                version: NonZeroU64::MIN,
                answered: true,
                keys: 0,
                members: 1,
                state: State::Recover,
                kept: None,
                calls: Vec::new(),
                waits: false,
            };
            let available = available
                .checked_sub(view.retained_bytes())
                .ok_or(WatchError::Limit)?;
            let context = QueryContext::reading(tx, compiled).map_err(WatchError::Storage)?;
            let skip = self.sqlite_only.then(unsupported);
            let room = self.room_for(available);
            let deadline = Deadline::start(self.time_limit);
            (view.state, view.state_bytes) = rebuild(
                &context,
                &view.statement,
                skip,
                History::default(),
                room,
                &deadline,
                &mut self.stats,
            )?;
            let reset = view.reset(watch)?;
            self.views.insert(watch, view);
            self.reindex(watch);
            self.stats.seeds = self.stats.seeds.saturating_add(1);
            (watch, reset)
        };
        self.stats.resets = self.stats.resets.saturating_add(1);
        self.peers.entry(peer).or_default().insert(watch, key);
        self.index.subscribe(key, peer, watch);
        self.last_token = Some(token);
        self.account();
        Ok(result)
    }

    fn existing(&self, service: &Service, statement: &Statement) -> Option<Watch> {
        self.index.statement(service, statement).find(|key| {
            self.views.get(key).is_some_and(|view| {
                view.service == *service
                    && view.statement.sql == statement.sql
                    && same_values(&view.statement.params, &statement.params)
            })
        })
    }

    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "only tests use this; the readers run the watches")
    )]
    pub(in crate::storage) fn next(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        peer: Peer,
        watch: Watch,
        after: Option<Version>,
    ) -> Result<Next, WatchError> {
        self.caller(Caller::Watch)?;
        let key = self.view_id(peer, watch)?;
        self.view(key)?.check_version(after)?;
        self.sample(tx, compiled).map_err(WatchError::Storage)?;
        if let Err(error) = self.refresh_key(tx, compiled, key) {
            if matches!(
                error,
                WatchError::Rejected | WatchError::Limit | WatchError::Exhausted
            ) {
                self.unwatch(peer, watch);
            }
            return Err(error);
        }
        self.deliver(key, watch, after)
    }

    fn deliver(
        &mut self,
        key: Watch,
        watch: Watch,
        after: Option<Version>,
    ) -> Result<Next, WatchError> {
        let view = self.view(key)?;
        let version = view.version.into();
        if after == Some(version) {
            return Ok(Next::Current(version));
        }
        if let State::Incremental {
            columns,
            latest: Some(edits),
            ..
        } = &view.state
            && let Some(after) = after
            && NonZeroU64::from(after).checked_add(1) == Some(view.version)
        {
            let patch = wire::patch(watch, after, version, edits, columns)?;
            if patch.validate().is_ok() {
                return Ok(Next::Ready(patch));
            }
        }
        let reset = view.reset(watch)?;
        self.stats.resets = self.stats.resets.saturating_add(1);
        Ok(Next::Ready(reset))
    }

    pub fn needs_refresh(
        &self,
        peer: Peer,
        watch: Watch,
        after: Option<Version>,
    ) -> Result<bool, WatchError> {
        let view = self.view(self.view_id(peer, watch)?)?;
        view.check_version(after)?;
        Ok(view.calls.iter().any(KeptCall::wanted)
            || view.state.is_dirty() && !view.waits
            || after != Some(view.version.into()))
    }

    pub fn unwatch(&mut self, peer: Peer, watch: Watch) -> bool {
        let Some(subs) = self.peers.get_mut(&peer) else {
            return false;
        };
        let Some(key) = subs.remove(&watch) else {
            return false;
        };
        if subs.is_empty() {
            self.peers.remove(&peer);
        }
        self.index.unsubscribe(key, peer, watch);
        self.release(key);
        true
    }

    pub fn retire_peer(&mut self, peer: Peer) {
        if let Some(subs) = self.peers.remove(&peer) {
            for (watch, key) in subs {
                self.index.unsubscribe(key, peer, watch);
                self.release(key);
            }
        }
    }

    fn view_id(&self, peer: Peer, watch: Watch) -> Result<Watch, WatchError> {
        self.peers
            .get(&peer)
            .and_then(|subs| subs.get(&watch))
            .copied()
            .ok_or(WatchError::Unknown)
    }

    fn view(&self, key: Watch) -> Result<&View, WatchError> {
        self.views.get(&key).ok_or(WatchError::Unknown)
    }

    fn release(&mut self, key: Watch) {
        if let std::collections::btree_map::Entry::Occupied(mut entry) = self.views.entry(key) {
            if entry.get().members == 1 {
                self.remove_view(key);
                self.end_runs(Some(key));
            } else {
                let view = entry.get_mut();
                view.members = view.members.saturating_sub(1);
            }
        }
        self.account();
    }

    fn remove_view(&mut self, key: Watch) {
        let calls = self.views.remove(&key).map(|view| view.calls);
        self.stopped
            .extend(calls.into_iter().flatten().filter_map(|kept| kept.fetch));
        self.reindex(key);
    }

    fn refresh_key(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: Watch,
    ) -> Result<(), WatchError> {
        let version = self.view(key)?.version;
        let result = self.refresh_view(tx, compiled, key);
        self.reindex(key);
        if self
            .views
            .get(&key)
            .is_some_and(|view| view.version != version)
        {
            self.index.mark(key);
        }
        self.make_room();
        self.account();
        result
    }

    /// What the live state of a view can take. The other views count without
    /// their staged keys, which go when they refresh, and seeds do not count.
    fn available_to(&self, key: Watch) -> Result<usize, WatchError> {
        let others = self
            .index
            .held()
            .saturating_sub(self.view(key)?.state_bytes)
            .saturating_sub(self.index.staged_beside(key));
        Ok(self.allowance.view_limit().saturating_sub(others))
    }

    fn refresh_view(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: Watch,
    ) -> Result<(), WatchError> {
        let deadline = Deadline::start(self.time_limit);
        let view = self.view(key)?;
        if !view.state.is_dirty() {
            return Ok(());
        }
        let available = self.available_to(key)?;
        let room = self.room_for(available);
        let context = if matches!(&view.state, State::Incremental { plan, dirty, .. } if plan.fully_projected(dirty))
        {
            None
        } else {
            Some(QueryContext::reading(tx, compiled).map_err(WatchError::Storage)?)
        };
        let sqlite_only = self.sqlite_only;
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        view.keep_keys();
        let last_key = view.keys;
        view.kept = view.keeps();
        let old_bytes = std::mem::take(&mut view.state_bytes);
        let old = std::mem::replace(&mut view.state, State::Recover);
        self.stats.refreshes = self.stats.refreshes.saturating_add(1);
        // The result of SQLite that the view has, and why it has no plan.
        let (old, on_sqlite) = match old {
            State::Sqlite {
                result, fallback, ..
            } => (State::Recover, Some((Some(result), fallback))),
            State::Recover => match view.kept {
                Some(Kept::Sqlite(fallback)) => (State::Recover, Some((None, fallback))),
                _ => (State::Recover, None),
            },
            plan => (plan, None),
        };
        let ((state, bytes), changed) = match (old, on_sqlite) {
            (_, Some((result, mut fallback))) => {
                let context = context.as_ref().ok_or(WatchError::Rejected)?;
                if !sqlite_only && fallback.due(room.available) {
                    let (state, bytes) = rebuild(
                        context,
                        &view.statement,
                        None,
                        History {
                            failures: fallback.failures(),
                            since_work: fallback.after_work().then_some(0),
                            last_key,
                        },
                        room,
                        &deadline,
                        &mut self.stats,
                    )?;
                    let changed = !matches!(
                        (&result, &state),
                        (Some(result), State::Sqlite { result: updated, .. })
                            if same_result(result, updated)
                    );
                    ((state, bytes), changed)
                } else {
                    let start = Instant::now();
                    let updated = query(context, &view.statement, &mut self.stats)?;
                    fallback.requeried(room.took(start.elapsed()));
                    match result {
                        Some(result) if same_result(&result, &updated) => {
                            let state = State::Sqlite {
                                result,
                                dirty: false,
                                fallback,
                            };
                            ((state, old_bytes), false)
                        }
                        _ => {
                            let state = State::Sqlite {
                                result: updated,
                                dirty: false,
                                fallback,
                            };
                            (state.bounded(available)?, true)
                        }
                    }
                }
            }
            (
                State::Incremental {
                    plan,
                    columns,
                    sources,
                    dirty,
                    latest,
                },
                None,
            ) => {
                let (cost, failures, since_work) = (plan.cost, plan.failures, plan.since_work);
                // What a new seed of this plan keeps.
                let mut kept = since_work;
                let changes = dirty.count();
                // `None` seeds again, a reason uses SQLite.
                let mut skip = None;
                let mut applied = None;
                if changes > RESEED_KEYS && changes > plan.live.source_rows() / 3 {
                    self.stats.changed_reseeds = self.stats.changed_reseeds.saturating_add(1);
                } else {
                    match plan.step(
                        context.as_ref(),
                        &dirty,
                        room.available,
                        &deadline,
                        &mut self.stats,
                    )? {
                        Ok((plan, edits)) => {
                            let changed = !edits.remove.is_empty() || !edits.put.is_empty();
                            let latest = if changed { Some(edits) } else { latest };
                            let updated = State::Incremental {
                                plan: Box::new(plan),
                                columns,
                                sources,
                                dirty: DirtyKeys::default(),
                                latest,
                            };
                            applied = updated
                                .bounded(available)
                                .ok()
                                .map(|state| (state, changed));
                            if applied.is_none() {
                                skip = Some(Why::Memory);
                            }
                        }
                        // A second time soon after the first, the seed is of
                        // no use.
                        Err(Why::Work) if since_work.is_none() => {
                            self.stats.work_reseeds = self.stats.work_reseeds.saturating_add(1);
                            kept = Some(0);
                        }
                        Err(why) => skip = Some(why),
                    }
                }
                match applied {
                    Some(state) => state,
                    None => {
                        let context = match context {
                            Some(context) => context,
                            None => {
                                QueryContext::reading(tx, compiled).map_err(WatchError::Storage)?
                            }
                        };
                        let skip = skip.map(|why| {
                            count(&mut self.stats, why);
                            Fallback::new(why, cost, room.available, failures)
                        });
                        (
                            rebuild(
                                &context,
                                &view.statement,
                                skip,
                                History {
                                    failures,
                                    since_work: kept,
                                    last_key,
                                },
                                room,
                                &deadline,
                                &mut self.stats,
                            )?,
                            true,
                        )
                    }
                }
            }
            (State::Recover | State::Sqlite { .. }, None) => {
                let (failures, since_work) = match view.kept {
                    Some(Kept::Plan {
                        failures,
                        since_work,
                    }) => (failures, since_work),
                    _ => (0, None),
                };
                self.stats.reseeds = self.stats.reseeds.saturating_add(1);
                (
                    rebuild(
                        context.as_ref().ok_or(WatchError::Rejected)?,
                        &view.statement,
                        sqlite_only.then(unsupported),
                        History {
                            failures,
                            since_work,
                            last_key,
                        },
                        room,
                        &deadline,
                        &mut self.stats,
                    )?,
                    true,
                )
            }
        };
        if changed {
            view.version = view.version.checked_add(1).ok_or(WatchError::Exhausted)?;
        }
        view.state = state;
        view.state_bytes = bytes;
        view.kept = None;
        Ok(())
    }
}

/// The failed plans before a seed.
#[derive(Debug, Clone, Copy, Default)]
struct History {
    failures: u32,
    /// The steps since one needed more than the work limit.
    since_work: Option<u32>,
    /// The view's highest row key.
    last_key: u64,
}

/// The limits of a seed.
#[derive(Debug, Clone, Copy)]
struct Room {
    available: usize,
    memory: usize,
    /// A test gives the time of each query and seed.
    cost: Option<Duration>,
}

impl Room {
    fn took(self, measured: Duration) -> Duration {
        self.cost.unwrap_or(measured)
    }
}

fn unsupported() -> Fallback {
    Fallback::new(Why::Unsupported, Duration::ZERO, 0, 0)
}

fn count(stats: &mut WatchStats, why: Why) {
    let counter = match why {
        Why::Unsupported => &mut stats.unsupported,
        Why::Memory => &mut stats.no_memory,
        Why::Work => &mut stats.work_errors,
        Why::Value => &mut stats.value_errors,
        Why::Time => &mut stats.timeouts,
    };
    *counter = counter.saturating_add(1);
}

impl View {
    fn keep_keys(&mut self) {
        self.keys = self.keys.max(match &self.state {
            State::Incremental { plan, .. } => plan.live.last_key(),
            State::Sqlite { result, .. } => u64::try_from(result.rows.len()).unwrap_or(u64::MAX),
            State::Recover => 0,
        });
    }

    /// What stays if the state is dropped.
    fn keeps(&self) -> Option<Kept> {
        match &self.state {
            State::Incremental { plan, .. } => Some(Kept::Plan {
                failures: plan.failures,
                since_work: plan.since_work,
            }),
            State::Sqlite { fallback, .. } => Some(Kept::Sqlite(*fallback)),
            State::Recover => self.kept,
        }
    }

    /// Drops the state of the view.
    fn recover(&mut self) {
        self.keep_keys();
        self.kept = self.keeps();
        self.state = State::Recover;
        self.state_bytes = 0;
        self.waits = false;
    }

    fn check_version(&self, after: Option<Version>) -> Result<(), WatchError> {
        if after.is_some_and(|after| NonZeroU64::from(after) > self.version) {
            return Err(WatchError::Future);
        }
        Ok(())
    }

    fn reset(&self, watch: Watch) -> Result<Outcome, WatchError> {
        let (columns, items) = match &self.state {
            State::Sqlite { result, .. } => (&result.columns, wire::sqlite_items(result)?),
            State::Incremental { plan, columns, .. } => {
                (columns, wire::live_items(&plan.live, columns)?)
            }
            State::Recover => return Err(WatchError::Rejected),
        };
        let reset = Outcome::Reset {
            watch,
            version: self.version.into(),
            columns: columns.iter().map(|column| column.name.clone()).collect(),
            items,
        };
        reset.validate().map_err(|_| WatchError::Rejected)?;
        Ok(reset)
    }

    fn retained_bytes(&self) -> usize {
        self.calls.iter().fold(
            self.statement_bytes.saturating_add(self.state_bytes),
            |bytes, kept| {
                let rows = kept.rows.as_ref().map_or(0, |rows| rows.bytes());
                bytes.saturating_add(kept.call.bytes()).saturating_add(rows)
            },
        )
    }
}

fn statement_bytes(statement: &Statement) -> usize {
    // The index holds the text and the parameters two more times.
    let key = statement
        .sql
        .len()
        .saturating_add(format!("{:?}", statement.params).len());
    let bytes = 1024_usize
        .saturating_add(statement.sql.capacity())
        .saturating_add(key.saturating_mul(2));
    statement.params.iter().fold(bytes, |bytes, value| {
        bytes.saturating_add(64).saturating_add(match value {
            Scalar::Text(text) => text.capacity(),
            _ => 0,
        })
    })
}

impl State {
    fn bounded(self, available: usize) -> Result<(Self, usize), WatchError> {
        let bytes = self.retained_bytes();
        if bytes > available {
            return Err(WatchError::Limit);
        }
        Ok((self, bytes))
    }

    fn is_dirty(&self) -> bool {
        match self {
            Self::Sqlite { dirty, .. } => *dirty,
            Self::Incremental { dirty, .. } => dirty.retained_bytes() != 0,
            Self::Recover => true,
        }
    }

    fn retained_bytes(&self) -> usize {
        let labels = |columns: &[Column], sources: &BTreeSet<TableName>| {
            let columns = columns.iter().map(|column| column.name.capacity());
            let sources = sources.iter().map(|name| name.as_str().len());
            columns.chain(sources).fold(0_usize, |bytes, length| {
                bytes.saturating_add(64).saturating_add(length)
            })
        };
        match self {
            Self::Sqlite { result, .. } => {
                result
                    .rows
                    .iter()
                    .fold(labels(&result.columns, &result.sources), |bytes, row| {
                        row.iter().fold(bytes.saturating_add(64), |bytes, value| {
                            bytes.saturating_add(64).saturating_add(match value {
                                Scalar::Text(text) => text.capacity(),
                                _ => 0,
                            })
                        })
                    })
            }
            Self::Incremental {
                plan,
                columns,
                sources,
                dirty,
                latest,
            } => {
                let bytes = plan
                    .retained_bytes()
                    .saturating_add(labels(columns, sources))
                    .saturating_add(dirty.retained_bytes());
                if let Some(edits) = latest {
                    edits.put.iter().fold(
                        bytes.saturating_add(edits.remove.capacity().saturating_mul(16)),
                        |bytes, put| {
                            put.row
                                .iter()
                                .fold(bytes.saturating_add(128), |bytes, value| {
                                    bytes.saturating_add(64).saturating_add(match value {
                                        Value::Text(text) => text.len(),
                                        _ => 0,
                                    })
                                })
                        },
                    )
                } else {
                    bytes
                }
            }
            Self::Recover => 0,
        }
    }
}

fn query(
    context: &QueryContext<'_, '_>,
    statement: &Statement,
    stats: &mut WatchStats,
) -> Result<QueryResult, WatchError> {
    stats.sqlite_queries = stats.sqlite_queries.saturating_add(1);
    context.watch(statement).map_err(|error| match error {
        QueryError::Storage(error) => WatchError::Storage(error),
        QueryError::Statement(error) => statement_error(error),
        // A watch cannot write.
        QueryError::Held | QueryError::Refused(_) => WatchError::Rejected,
    })
}

fn statement_error(error: rusqlite::Error) -> WatchError {
    if matches!(
        error,
        rusqlite::Error::UserFunctionError(_) | rusqlite::Error::NulError(_)
    ) {
        return WatchError::Rejected;
    }
    match sqlite_code(&error) {
        Some(
            ErrorCode::Unknown
            | ErrorCode::TooBig
            | ErrorCode::AuthorizationForStatementDenied
            | ErrorCode::TypeMismatch
            | ErrorCode::ParameterOutOfRange,
        ) => WatchError::Rejected,
        _ => WatchError::from(error),
    }
}

fn sqlite_code(error: &rusqlite::Error) -> Option<ErrorCode> {
    match error {
        rusqlite::Error::SqlInputError { error, .. } => Some(error.code),
        error => error.sqlite_error_code(),
    }
}

/// Queries SQLite, then seeds a plan unless `skip` says why not or the time of
/// the call has passed.
fn rebuild(
    context: &QueryContext<'_, '_>,
    statement: &Statement,
    skip: Option<Fallback>,
    history: History,
    room: Room,
    deadline: &Deadline,
    stats: &mut WatchStats,
) -> Result<(State, usize), WatchError> {
    let oracle = query(context, statement, stats)?;
    let fallback = if let Some(fallback) = skip {
        fallback
    } else {
        let start = Instant::now();
        let seeded = Incremental::seed(
            context,
            statement,
            &oracle,
            room,
            deadline,
            stats,
            history.last_key,
        )?;
        let why = match seeded {
            Ok(mut plan) => {
                plan.cost = room.took(start.elapsed());
                plan.failures = history.failures;
                plan.since_work = history.since_work;
                let state = State::Incremental {
                    plan: Box::new(plan),
                    columns: oracle.columns.clone(),
                    sources: oracle.sources.clone(),
                    dirty: DirtyKeys::default(),
                    latest: None,
                };
                match state.bounded(room.available) {
                    Ok(accepted) => return Ok(accepted),
                    Err(_) => Why::Memory,
                }
            }
            Err(why) => why,
        };
        count(stats, why);
        // A plan that had no time waits for the whole time of the call.
        let cost = if why == Why::Time {
            deadline.elapsed()
        } else {
            start.elapsed()
        };
        Fallback::new(why, room.took(cost), room.available, history.failures)
    };
    State::Sqlite {
        result: oracle,
        dirty: false,
        fallback,
    }
    .bounded(room.available)
}
