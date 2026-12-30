use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::num::NonZeroU64;

use ko_wire::protocol::tools::{
    Service,
    data::{Outcome, Version, Watch},
};
use rusqlite::{ErrorCode, Transaction};
use uuid::Uuid;

use crate::ivm_plan::execute::{Edits, Value};

use super::function_error;

use super::sql::{
    Allowance, Changes, Compiled, QueryContext, QueryError, QueryResult, Recorded, Scalar,
    SchemaVersion, Statement, TableChanges,
};

mod dirty;
mod incremental;
mod near_tie;
mod projected;
mod sqlite;
mod wire;

#[cfg(test)]
mod tests;

use dirty::DirtyKeys;
use incremental::Incremental;
use sqlite::{same_result, same_values};

const MAX_PEER_SUBSCRIPTIONS: usize = 16;
const MAX_SUBSCRIPTIONS: usize = 128;
const MAX_RETAINED: usize = 256 * 1024 * 1024;
const MAX_STAGE_WORK: usize = 8 * 1024 * 1024;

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
    pub retained_bytes: usize,
}

#[derive(Debug)]
pub struct Registry {
    database: Uuid,
    observed: Option<SchemaVersion>,
    sqlite_only: bool,
    last_token: Option<NonZeroU64>,
    peers: BTreeMap<Peer, BTreeMap<Watch, Watch>>,
    views: BTreeMap<Watch, View>,
    stats: WatchStats,
    allowance: Allowance,
    #[cfg(test)]
    record_old: bool,
    #[cfg(test)]
    committed: Option<Vec<Changes>>,
}

#[derive(Debug)]
struct View {
    service: Service,
    statement: Statement,
    version: NonZeroU64,
    members: usize,
    statement_bytes: usize,
    state_bytes: usize,
    state: State,
}

#[derive(Debug)]
enum State {
    Sqlite {
        result: QueryResult,
        dirty: bool,
    },
    Incremental {
        plan: Box<Incremental>,
        columns: Vec<String>,
        sources: BTreeSet<String>,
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
            observed: None,
            sqlite_only: false,
            last_token: None,
            peers: BTreeMap::new(),
            views: BTreeMap::new(),
            stats: WatchStats::default(),
            allowance,
            #[cfg(test)]
            record_old: false,
            #[cfg(test)]
            committed: None,
        }
    }

    pub(in crate::storage) fn allowance(&self) -> &Allowance {
        &self.allowance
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
    fn records_old(&self) -> bool {
        false
    }

    fn room(&self) -> usize {
        self.allowance
            .view_limit()
            .saturating_sub(self.stats().retained_bytes)
    }

    fn account(&self) {
        self.allowance.set_views(self.stats().retained_bytes);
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
        let retained_bytes = self.views.values().map(View::retained_bytes).sum();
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
        if tx.is_autocommit() || compiled.database != self.database {
            self.invalidate();
            return Err(function_error("watch database identity changed"));
        }
        if self
            .observed
            .is_some_and(|observed| observed != compiled.version)
        {
            self.invalidate();
        }
        self.observed = Some(compiled.version);
        Ok(())
    }

    pub fn invalidate(&mut self) {
        for view in self.views.values_mut() {
            view.state = State::Recover;
            view.state_bytes = 0;
        }
        self.account();
    }

    pub fn capture_projection(&self) -> Vec<Recorded> {
        let old = self.records_old();
        projected::union(self.views.values().flat_map(|view| match &view.state {
            State::Incremental { plan, .. } => plan.sources.as_slice(),
            _ => &[],
        }))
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
        self.recover_readers(&tables);
        let mut available = self.room();
        let mut work = MAX_STAGE_WORK;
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
                Some((
                    name.as_str(),
                    projected::Layout::new(name, &recorded.spec, keys, &mut work)?,
                ))
            })
            .collect();
        for view in self.views.values_mut() {
            let old = view.state_bytes;
            match &mut view.state {
                State::Recover => continue,
                State::Sqlite { result, dirty } => {
                    *dirty |= tables.keys().any(|source| result.sources.contains(source));
                }
                State::Incremental {
                    plan,
                    sources,
                    dirty,
                    ..
                } => {
                    let before = dirty.retained_bytes();
                    if dirty.stage(
                        sources,
                        &plan.sources,
                        &tables,
                        &layouts,
                        available,
                        &mut work,
                    ) {
                        view.state_bytes = old
                            .saturating_sub(before)
                            .saturating_add(dirty.retained_bytes());
                    } else {
                        view.state = State::Recover;
                        view.state_bytes = 0;
                    }
                }
            }
            available = available
                .saturating_add(old)
                .saturating_sub(view.state_bytes);
        }
        self.account();
    }

    fn recover_readers(&mut self, tables: &BTreeMap<String, TableChanges>) {
        for view in self.views.values_mut() {
            if let State::Incremental { sources, .. } = &view.state
                && sources
                    .iter()
                    .any(|source| matches!(tables.get(source), Some(TableChanges::All)))
            {
                view.state = State::Recover;
                view.state_bytes = 0;
            }
        }
    }

    pub(in crate::storage) fn watch(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        peer: Peer,
        service: &Service,
        statement: Statement,
    ) -> Result<Outcome, WatchError> {
        if self
            .peers
            .get(&peer)
            .is_some_and(|subs| subs.len() >= MAX_PEER_SUBSCRIPTIONS)
            || self.peers.values().map(BTreeMap::len).sum::<usize>() >= MAX_SUBSCRIPTIONS
        {
            return Err(WatchError::Limit);
        }
        let token = match self.last_token {
            None => NonZeroU64::MIN,
            Some(last) => last.checked_add(1).ok_or(WatchError::Exhausted)?,
        };
        let watch = token.into();
        self.sample(tx, compiled).map_err(WatchError::Storage)?;
        let existing = self.views.iter().find_map(|(&key, view)| {
            (view.service == *service
                && view.statement.sql == statement.sql
                && same_values(&view.statement.params, &statement.params))
            .then_some(key)
        });
        let (key, result) = if let Some(key) = existing {
            self.refresh(tx, compiled, key)?;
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
                members: 1,
                state: State::Recover,
            };
            let available = available
                .checked_sub(view.retained_bytes())
                .ok_or(WatchError::Limit)?;
            let context = QueryContext::reading(tx, compiled).map_err(WatchError::Storage)?;
            (view.state, view.state_bytes) = rebuild(
                &context,
                &view.statement,
                self.sqlite_only,
                available,
                &mut self.stats,
            )?;
            let reset = view.reset(watch)?;
            self.views.insert(watch, view);
            self.stats.seeds = self.stats.seeds.saturating_add(1);
            (watch, reset)
        };
        self.stats.resets = self.stats.resets.saturating_add(1);
        self.peers.entry(peer).or_default().insert(watch, key);
        self.last_token = Some(token);
        self.account();
        Ok(result)
    }

    pub(in crate::storage) fn next(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        peer: Peer,
        watch: Watch,
        after: Option<Version>,
    ) -> Result<Next, WatchError> {
        let key = self.view_id(peer, watch)?;
        self.view(key)?.check_version(after)?;
        self.sample(tx, compiled).map_err(WatchError::Storage)?;
        if let Err(error) = self.refresh(tx, compiled, key) {
            if matches!(
                error,
                WatchError::Rejected | WatchError::Limit | WatchError::Exhausted
            ) {
                self.unwatch(peer, watch);
            }
            return Err(error);
        }
        let view = self.view(key)?;
        let version = view.version.into();
        if after == Some(version) {
            return Ok(Next::Current(version));
        }
        if let State::Incremental {
            latest: Some(edits),
            ..
        } = &view.state
            && let Some(after) = after
            && NonZeroU64::from(after).checked_add(1) == Some(view.version)
        {
            let patch = wire::patch(watch, after, version, edits)?;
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
        Ok(view.state.is_dirty() || after != Some(view.version.into()))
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
        self.release(key);
        true
    }

    pub fn retire_peer(&mut self, peer: Peer) {
        if let Some(subs) = self.peers.remove(&peer) {
            for key in subs.into_values() {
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
                entry.remove();
            } else {
                let view = entry.get_mut();
                view.members = view.members.saturating_sub(1);
            }
        }
        self.account();
    }

    fn refresh(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: Watch,
    ) -> Result<(), WatchError> {
        let result = self.refresh_view(tx, compiled, key);
        self.account();
        result
    }

    fn refresh_view(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: Watch,
    ) -> Result<(), WatchError> {
        let view = self.view(key)?;
        if !view.state.is_dirty() {
            return Ok(());
        }
        let available = self.room().saturating_add(view.state_bytes);
        let context = if matches!(&view.state, State::Incremental { plan, dirty, .. } if plan.fully_projected(dirty))
        {
            None
        } else {
            Some(QueryContext::reading(tx, compiled).map_err(WatchError::Storage)?)
        };
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        let old_bytes = std::mem::take(&mut view.state_bytes);
        let old = std::mem::replace(&mut view.state, State::Recover);
        self.stats.refreshes = self.stats.refreshes.saturating_add(1);
        let ((state, bytes), changed) = match old {
            State::Sqlite { result, .. } => {
                let context = context.as_ref().ok_or(WatchError::Rejected)?;
                let updated = query(context, &view.statement, &mut self.stats)?;
                if same_result(&result, &updated) {
                    (
                        (
                            State::Sqlite {
                                result,
                                dirty: false,
                            },
                            old_bytes,
                        ),
                        false,
                    )
                } else {
                    (
                        State::Sqlite {
                            result: updated,
                            dirty: false,
                        }
                        .bounded(available)?,
                        true,
                    )
                }
            }
            State::Incremental {
                plan,
                columns,
                sources,
                dirty,
                latest,
            } => {
                let applied = if let Some((plan, edits)) =
                    plan.step(context.as_ref(), &dirty, &mut self.stats)?
                {
                    let changed = !edits.remove.is_empty() || !edits.put.is_empty();
                    let latest = if changed { Some(edits) } else { latest };
                    let updated = State::Incremental {
                        plan: Box::new(plan),
                        columns,
                        sources,
                        dirty: DirtyKeys::default(),
                        latest,
                    };
                    updated
                        .bounded(available)
                        .ok()
                        .map(|state| (state, changed))
                } else {
                    None
                };
                match applied {
                    Some(state) => state,
                    None => {
                        let context = match context {
                            Some(context) => context,
                            None => {
                                QueryContext::reading(tx, compiled).map_err(WatchError::Storage)?
                            }
                        };
                        (
                            rebuild(&context, &view.statement, true, available, &mut self.stats)?,
                            true,
                        )
                    }
                }
            }
            State::Recover => {
                self.stats.reseeds = self.stats.reseeds.saturating_add(1);
                (
                    rebuild(
                        context.as_ref().ok_or(WatchError::Rejected)?,
                        &view.statement,
                        self.sqlite_only,
                        available,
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
        Ok(())
    }
}

impl View {
    fn check_version(&self, after: Option<Version>) -> Result<(), WatchError> {
        if after.is_some_and(|after| NonZeroU64::from(after) > self.version) {
            return Err(WatchError::Future);
        }
        Ok(())
    }

    fn reset(&self, watch: Watch) -> Result<Outcome, WatchError> {
        let (columns, items) = match &self.state {
            State::Sqlite { result, .. } => (&result.columns, wire::sqlite_items(result)?),
            State::Incremental { plan, columns, .. } => (columns, wire::live_items(&plan.live)?),
            State::Recover => return Err(WatchError::Rejected),
        };
        let reset = Outcome::Reset {
            watch,
            version: self.version.into(),
            columns: columns.clone(),
            items,
        };
        reset.validate().map_err(|_| WatchError::Rejected)?;
        Ok(reset)
    }

    fn retained_bytes(&self) -> usize {
        self.statement_bytes.saturating_add(self.state_bytes)
    }
}

fn statement_bytes(statement: &Statement) -> usize {
    let bytes = 1024_usize.saturating_add(statement.sql.capacity());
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
        let labels = |columns: &[String], sources: &BTreeSet<String>| {
            columns.iter().chain(sources).fold(0_usize, |bytes, name| {
                bytes.saturating_add(64).saturating_add(name.capacity())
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

fn rebuild(
    context: &QueryContext<'_, '_>,
    statement: &Statement,
    sqlite_only: bool,
    available: usize,
    stats: &mut WatchStats,
) -> Result<(State, usize), WatchError> {
    let oracle = query(context, statement, stats)?;
    if !sqlite_only
        && let Some(plan) = Incremental::seed(context, statement, &oracle, available, stats)?
    {
        let state = State::Incremental {
            plan: Box::new(plan),
            columns: oracle.columns.clone(),
            sources: oracle.sources.clone(),
            dirty: DirtyKeys::default(),
            latest: None,
        };
        if let Ok(accepted) = state.bounded(available) {
            return Ok(accepted);
        }
    }
    State::Sqlite {
        result: oracle,
        dirty: false,
    }
    .bounded(available)
}
