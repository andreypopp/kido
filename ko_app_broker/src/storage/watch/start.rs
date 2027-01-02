//! A watch whose SQL runs on read connections. The registry starts no SQL: it
//! numbers each read, and the caller reports what the reader did.

use crate::TableName;
use crate::storage::hooks::Transaction;
use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;
use std::ops::ControlFlow;
use std::sync::Arc;
use std::time::Instant;

use ko_wire::protocol::tools::{Service, data::Watch};

use crate::ivm_plan::SourceSpec;

use super::super::{
    function_error,
    sql::{Compiled, Projection, QueryContext, QueryResult, Rows, Scalar, Statement},
};
use super::{
    Caller, Fallback, Kept, Peer, RESEED_KEYS, Registry, STEP_LIMIT, Staging, State, View,
    WatchError, Why, dirty::DirtyKeys, incremental, incremental::Deadline, projected::Layout,
    same_result, statement_bytes,
};

mod calls;
mod seed;
mod step;

use seed::{Ended, Pending};

/// One read of one view. A number is never used again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::storage) struct Run(NonZeroU64);

/// The work of a reader.
#[derive(Debug)]
pub(in crate::storage) struct Read {
    pub(in crate::storage) run: Run,
    pub(in crate::storage) statement: Statement,
    /// In the order to read them. Without scans the run is only the query.
    pub(in crate::storage) scans: Vec<Scan>,
    /// For a run with scans: the rows that accept the plan, read with
    /// [`QueryContext::watch_rows`].
    pub(in crate::storage) check: Statement,
    /// The rows of the table functions that the view has.
    pub(in crate::storage) rows: Vec<Arc<Rows>>,
}

#[derive(Debug)]
pub(in crate::storage) enum Opened {
    /// Take the rows at once with [`Registry::outcome`].
    Ready,
    /// Start this read.
    Read(Read),
    /// A live plan has many changed keys. The run has no reader and owes an
    /// answer: call [`Registry::finish`] until it does not give `Continue`.
    Step(Run),
    /// Join this run.
    Wait(Run),
    /// Call [`Registry::refresh`] after this run has ended.
    Later(Run),
    /// The service has to answer first. Nothing to do.
    Call,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum Progress {
    Continue,
    /// Only from [`Registry::check`]: stop the check statement.
    Enough,
    Live,
    Sqlite,
    Again,
    Gone,
}

/// The rows of one source of a plan.
#[derive(Debug)]
pub(in crate::storage) struct Scan {
    slot: usize,
    source: SourceSpec,
}

/// A portion ends at the first of these two bounds.
const PORTION_ROWS: usize = 4_096;
const PORTION_BYTES: usize = 256 * 1024;

#[derive(Debug, Default)]
struct RowList {
    rows: Vec<Vec<Scalar>>,
    bytes: usize,
}

impl RowList {
    fn push(&mut self, row: Vec<Scalar>) {
        self.bytes = self.bytes.saturating_add(row_bytes(&row));
        self.rows.push(row);
    }

    /// Takes the first `rows` rows.
    fn split(&mut self, rows: usize) -> Self {
        let rest = self.rows.split_off(rows.min(self.rows.len()));
        let mut first = Self::default();
        for row in std::mem::replace(&mut self.rows, rest) {
            first.push(row);
        }
        self.bytes = self.bytes.saturating_sub(first.bytes);
        first
    }
}

fn row_bytes(row: &[Scalar]) -> usize {
    row.iter().fold(128, |bytes, value| {
        bytes.saturating_add(64).saturating_add(match value {
            Scalar::Text(text) => text.len(),
            _ => 0,
        })
    })
}

/// Rows of one scan, with the columns of its source.
#[derive(Debug)]
pub(in crate::storage) struct Portion {
    slot: usize,
    list: RowList,
}

impl Portion {
    pub(in crate::storage) fn rows(&self) -> usize {
        self.list.rows.len()
    }

    pub(in crate::storage) fn slot(&self) -> usize {
        self.slot
    }

    #[cfg(test)]
    pub(in crate::storage) fn bytes(&self) -> usize {
        self.list.bytes
    }

    /// Takes the first `rows` rows out of this portion.
    pub(in crate::storage) fn split(&mut self, rows: usize) -> Self {
        Self {
            slot: self.slot,
            list: self.list.split(rows),
        }
    }
}

/// Rows of the second run of the query.
#[derive(Debug)]
pub(in crate::storage) struct CheckRows(RowList);

impl CheckRows {
    pub(in crate::storage) fn new(rows: Vec<Vec<Scalar>>) -> Self {
        let mut list = RowList::default();
        for row in rows {
            list.push(row);
        }
        Self(list)
    }

    pub(in crate::storage) fn rows(&self) -> usize {
        self.0.rows.len()
    }

    #[cfg(test)]
    pub(in crate::storage) fn bytes(&self) -> usize {
        self.0.bytes
    }

    pub(in crate::storage) fn split(&mut self, rows: usize) -> Self {
        Self(self.0.split(rows))
    }
}

const _: fn() = || {
    fn send<T: Send>() {}
    send::<Read>();
    send::<Scan>();
    send::<Portion>();
    send::<CheckRows>();
};

#[derive(Debug)]
pub(in crate::storage) enum ScanError {
    Storage(rusqlite::Error),
    /// A stored value does not fit its column.
    Value,
}

impl From<rusqlite::Error> for ScanError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error)
    }
}

impl Scan {
    pub(in crate::storage) fn new(slot: usize, source: SourceSpec) -> Self {
        Self { slot, source }
    }

    /// Runs on a reader. `context` is from the transaction of the snapshot.
    /// The call sets the authorizer of a watch on the connection and removes it
    /// at its end, so the caller can have none of its own there. `Break` from
    /// `sink` stops the scan.
    pub(in crate::storage) fn read(
        &self,
        context: &QueryContext<'_, '_>,
        mut sink: impl FnMut(Portion) -> ControlFlow<()>,
    ) -> Result<ControlFlow<()>, ScanError> {
        let portion = |list| Portion {
            slot: self.slot,
            list,
        };
        context.with_projections([Some(&self.source)], Projection::Scan, |statements| {
            let Some(Some(statement)) = statements.first_mut() else {
                return Err(function_error("missing watch projection"));
            };
            let mut rows = statement.raw_query();
            let mut list = RowList::default();
            while let Some(row) = rows.next()? {
                let Some(values) = incremental::cells(row, &self.source, incremental::scalar)?
                else {
                    return Ok(Err(ScanError::Value));
                };
                list.push(values);
                if (list.rows.len() >= PORTION_ROWS || list.bytes >= PORTION_BYTES)
                    && sink(portion(std::mem::take(&mut list))).is_break()
                {
                    return Ok(Ok(ControlFlow::Break(())));
                }
            }
            if list.rows.is_empty() {
                return Ok(Ok(ControlFlow::Continue(())));
            }
            Ok(Ok(sink(portion(list))))
        })?
    }
}

/// What a run still has to do.
#[derive(Debug)]
pub(super) struct Flight {
    key: Watch,
    owes: Option<Owed>,
    seed: Option<Box<Pending>>,
    /// The view's plan steps in parts.
    step: Option<Box<step::Stepping>>,
}

/// The answer of a run.
#[derive(Debug, Default)]
struct Owed {
    /// When the reader had its snapshot.
    acknowledged: Option<Instant>,
    /// The tables that commits changed since then.
    changed: BTreeSet<TableName>,
}

impl Flight {
    pub(super) fn committed<'a>(&mut self, tables: impl Iterator<Item = &'a TableName>) {
        if let Some(owed) = &mut self.owes
            && owed.acknowledged.is_some()
        {
            owed.changed.extend(tables.cloned());
        }
    }
}

impl Owed {
    /// Whether a commit since the snapshot can have changed the rows.
    fn stale(&self, view: &View) -> bool {
        match &view.state {
            State::Sqlite { result, .. } => self
                .changed
                .iter()
                .any(|table| result.sources.contains(table)),
            State::Incremental { .. } | State::Recover => !self.changed.is_empty(),
        }
    }
}

impl View {
    pub(super) fn fallback(&self) -> Option<Fallback> {
        match &self.state {
            State::Sqlite { fallback, .. } => Some(*fallback),
            _ => self.kept.map(|kept| match kept {
                Kept::Plan {
                    failures,
                    since_work,
                } => Fallback::of_plan(failures, since_work.is_some()),
                Kept::Sqlite(fallback) => fallback,
            }),
        }
    }

    pub(super) fn fail(&mut self, fallback: Fallback) {
        match &mut self.state {
            State::Sqlite { fallback: held, .. } => *held = fallback,
            _ => self.kept = Some(Kept::Sqlite(fallback)),
        }
    }
}

fn next_run(last: &mut Option<NonZeroU64>) -> Result<Run, WatchError> {
    let run = match *last {
        None => NonZeroU64::MIN,
        Some(last) => last.checked_add(1).ok_or(WatchError::Exhausted)?,
    };
    *last = Some(run);
    Ok(Run(run))
}

impl Registry {
    pub(in crate::storage) fn open(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        peer: Peer,
        service: &Service,
        statement: Statement,
    ) -> Result<(Watch, Opened), WatchError> {
        self.caller(Caller::Readers)?;
        self.admit(peer)?;
        let token = match self.last_token {
            None => NonZeroU64::MIN,
            Some(last) => last.checked_add(1).ok_or(WatchError::Exhausted)?,
        };
        let watch = token.into();
        self.observe(compiled)?;
        let existing = self.existing(service, &statement);
        let key = if let Some(key) = existing {
            // A new watch tries a failed function again.
            let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
            if matches!(view.state, State::Recover) {
                for kept in &mut view.calls {
                    kept.due |= kept.rows.is_none() && kept.fetch.is_none();
                }
            }
            key
        } else {
            let view = View {
                service: service.clone(),
                statement_bytes: statement_bytes(&statement),
                state_bytes: 0,
                statement,
                version: NonZeroU64::MIN,
                keys: 0,
                answered: false,
                members: 0,
                state: State::Recover,
                kept: None,
                calls: Vec::new(),
                waits: false,
            };
            if view.retained_bytes() > self.room() {
                return Err(WatchError::Limit);
            }
            self.views.insert(watch, view);
            self.reindex(watch);
            watch
        };
        let opened = self.join(tx, compiled, key);
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        // A run that cannot start leaves no view without a member.
        let opened = match opened {
            Ok(opened) => opened,
            Err(error) => {
                if view.members == 0 {
                    self.remove_view(key);
                }
                return Err(error);
            }
        };
        view.members = view.members.saturating_add(1);
        self.peers.entry(peer).or_default().insert(watch, key);
        self.index.subscribe(key, peer, watch);
        self.last_token = Some(token);
        self.account();
        Ok((watch, opened))
    }

    pub(in crate::storage) fn refresh(
        &mut self,
        peer: Peer,
        watch: Watch,
        tx: &Transaction<'_>,
        compiled: &Compiled,
    ) -> Result<Opened, WatchError> {
        self.caller(Caller::Readers)?;
        let key = self.view_id(peer, watch)?;
        self.observe(compiled)?;
        self.join(tx, compiled, key)
    }

    fn join(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: Watch,
    ) -> Result<Opened, WatchError> {
        self.ask(key)?;
        let view = self.view(key)?;
        for run in self.index.runs(key) {
            let Some(flight) = self.runs.get(&run) else {
                continue;
            };
            if flight.step.is_some() {
                return Ok(Opened::Wait(run));
            }
            if let Some(owed) = &flight.owes {
                return Ok(if owed.stale(view) {
                    Opened::Later(run)
                } else {
                    Opened::Wait(run)
                });
            }
        }
        if !view.state.is_dirty() {
            return Ok(Opened::Ready);
        }
        if view.waits {
            // The last rows, if there are some.
            return Ok(match view.state {
                State::Recover => Opened::Call,
                _ => Opened::Ready,
            });
        }
        if let Some(opened) = self.live(tx, compiled, key)? {
            return Ok(opened);
        }
        let view = self.view(key)?;
        let statement = view.statement.clone();
        let seeding = self.index.runs(key).any(|run| {
            self.runs
                .get(&run)
                .is_some_and(|flight| flight.seed.is_some())
        });
        let due =
            !self.sqlite_only && !seeding && view.fallback().is_none_or(|f| f.due(self.room()));
        let run = next_run(&mut self.last_run)?;
        let seed = if due {
            self.pending(tx, compiled, key)?
        } else {
            None
        };
        let scans = seed.as_ref().map_or_else(Vec::new, |seed| seed.scans());
        let check = seed
            .as_ref()
            .and_then(|seed| seed.check_statement(&statement))
            .unwrap_or_else(|| statement.clone());
        self.add_run(
            run,
            Flight {
                key,
                owes: Some(Owed::default()),
                seed,
                step: None,
            },
        );
        self.make_room();
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        view.waits = false;
        let rows = view.calls.iter().filter_map(|kept| kept.rows.clone());
        let rows = rows.collect();
        self.reindex(key);
        Ok(Opened::Read(Read {
            run,
            statement,
            scans,
            check,
            rows,
        }))
    }

    /// The reader has its snapshot, and there was no commit since.
    pub(in crate::storage) fn acknowledged(&mut self, run: Run) -> Progress {
        let Some(flight) = self.runs.get_mut(&run) else {
            return Progress::Gone;
        };
        if let Some(owed) = &mut flight.owes {
            self.index.acknowledge(run);
            owed.acknowledged.get_or_insert_with(Instant::now);
        }
        if let Some(seed) = &mut flight.seed {
            self.index.acknowledge(run);
            seed.start_staging();
        }
        Progress::Continue
    }

    /// The rows of the query, from the snapshot of the run. On an error the
    /// caller calls `unwatch` for each waiter; a view without rows is gone.
    pub(in crate::storage) fn answered(
        &mut self,
        run: Run,
        answer: QueryResult,
    ) -> Result<Progress, WatchError> {
        let Some(flight) = self.runs.get_mut(&run) else {
            return Ok(Progress::Gone);
        };
        let Some(owed) = flight.owes.take() else {
            return Ok(Progress::Gone);
        };
        let key = flight.key;
        let fits = flight
            .seed
            .as_mut()
            .map(|seed| seed.answered(&answer.columns, answer.rows.len(), &answer.sources));
        if fits != Some(true) {
            flight.seed = None;
        }
        let seeding = flight.seed.is_some();
        if !seeding {
            self.remove_run(run);
        }
        let available = self.available_to(key)?;
        let took = owed.acknowledged.map(|at| at.elapsed()).unwrap_or_default();
        let took = self.room_for(0).took(took);
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        let changed = !matches!(
            &view.state,
            State::Sqlite { result, .. } if same_result(result, &answer)
        );
        let dirty = owed.acknowledged.is_none()
            || owed
                .changed
                .iter()
                .any(|table| answer.sources.contains(table));
        let mut fallback = view.fallback().unwrap_or(Fallback::fresh());
        if !seeding {
            fallback.requeried(took);
        }
        // The plan and the statement do not agree on the columns.
        if fits == Some(false) {
            fallback = Fallback::new(Why::Unsupported, took, 0, 0);
            self.stats.unsupported = self.stats.unsupported.saturating_add(1);
        }
        let answered = view.answered;
        let version = if changed && view.answered {
            view.version.checked_add(1).ok_or(WatchError::Exhausted)
        } else {
            Ok(view.version)
        };
        let next = version.and_then(|version| {
            let state = State::Sqlite {
                result: answer,
                dirty,
                fallback,
            };
            Ok((version, state.bounded(available)?))
        });
        self.stats.sqlite_queries = self.stats.sqlite_queries.saturating_add(1);
        match next {
            Ok((version, (state, bytes))) => {
                view.keep_keys();
                view.version = version;
                view.answered = true;
                view.state = state;
                view.state_bytes = bytes;
                view.kept = None;
                self.reindex(key);
                if answered && changed || dirty {
                    self.index.mark(key);
                }
                self.make_room();
                self.account();
                Ok(if seeding {
                    Progress::Continue
                } else {
                    Progress::Sqlite
                })
            }
            Err(error) => {
                self.remove_run(run);
                self.drop_unanswered(key);
                Err(error)
            }
        }
    }

    /// The rows for a watch that a run or [`Opened::Ready`] served.
    pub(in crate::storage) fn outcome(
        &mut self,
        peer: Peer,
        watch: Watch,
        after: Option<super::Version>,
    ) -> Result<super::Next, WatchError> {
        let key = self.view_id(peer, watch)?;
        self.view(key)?.check_version(after)?;
        // A plan between two parts of its step is no result.
        if self.index.runs(key).any(|run| {
            self.runs
                .get(&run)
                .is_some_and(|flight| flight.step.is_some())
        }) {
            return Err(WatchError::Busy);
        }
        self.deliver(key, watch, after)
    }

    /// The reader failed. A view that has rows stays and is dirty. After the
    /// answer only the seed ends.
    pub(in crate::storage) fn cancel(&mut self, run: Run) {
        if let Some((key, owed)) = self.end_read(run)
            && owed
        {
            self.drop_unanswered(key);
        }
    }

    /// The broker ended the read. The view stays.
    pub(in crate::storage) fn stopped(&mut self, run: Run) {
        self.end_read(run);
    }

    /// The view of the run, and whether it still owed an answer.
    fn end_read(&mut self, run: Run) -> Option<(Watch, bool)> {
        let flight = self.remove_run(run)?;
        let owed = flight.owes.is_some();
        if flight.step.is_some() {
            self.drop_plan(flight.key);
        }
        if let Some(age) = flight.seed.and_then(|seed| seed.age()) {
            self.wait(flight.key, age);
        }
        self.account();
        Some((flight.key, owed))
    }

    fn drop_unanswered(&mut self, key: Watch) {
        if self.views.get(&key).is_some_and(|view| !view.answered) {
            self.remove_view(key);
            for (peer, watch) in self.index.subscribers(key).collect::<Vec<_>>() {
                if let Some(subs) = self.peers.get_mut(&peer) {
                    subs.remove(&watch);
                    if subs.is_empty() {
                        self.peers.remove(&peer);
                    }
                }
                self.index.unsubscribe(key, peer, watch);
            }
            self.account();
        }
    }

    #[cfg(test)]
    pub(super) fn keys(&self, peer: Peer, watch: Watch) -> Result<u64, WatchError> {
        Ok(self.view(self.view_id(peer, watch)?)?.keys)
    }

    /// Each subscription once, whose view changed since the last call.
    pub(in crate::storage) fn take_changed(&mut self) -> Vec<(Peer, Watch)> {
        self.index.take_changed()
    }

    /// Adds a view on SQLite, past the guard of the subscriptions.
    #[cfg(test)]
    pub(super) fn insert_sqlite(
        &mut self,
        key: Watch,
        peer: Peer,
        service: &Service,
        result: QueryResult,
    ) {
        let statement = Statement {
            sql: format!("view {key:?}"),
            params: Vec::new(),
        };
        let state = State::Sqlite {
            result,
            dirty: false,
            fallback: Fallback::fresh(),
        };
        let view = View {
            service: service.clone(),
            statement_bytes: statement_bytes(&statement),
            state_bytes: 0,
            statement,
            version: NonZeroU64::MIN,
            keys: 0,
            answered: true,
            members: 1,
            state,
            kept: None,
            calls: Vec::new(),
            waits: false,
        };
        self.views.insert(key, view);
        self.reindex(key);
        self.peers.entry(peer).or_default().insert(key, key);
        self.index.subscribe(key, peer, key);
    }

    /// The runs that the registry ended.
    pub(in crate::storage) fn take_ended(&mut self) -> Vec<Run> {
        std::mem::take(&mut self.ended)
    }

    pub(super) fn end_runs(&mut self, key: Option<Watch>) {
        let runs = match key {
            Some(key) => self.index.runs(key).collect::<Vec<_>>(),
            None => self.runs.keys().copied().collect(),
        };
        for run in runs {
            self.remove_run(run);
            self.ended.push(run);
        }
    }

    fn add_run(&mut self, run: Run, flight: Flight) {
        let working = flight.seed.is_some() || flight.step.is_some();
        self.index.add_run(flight.key, run, working);
        self.runs.insert(run, flight);
    }

    fn remove_run(&mut self, run: Run) -> Option<Flight> {
        let flight = self.runs.remove(&run)?;
        self.index.remove_run(flight.key, run);
        Some(flight)
    }

    /// Live plans have priority: the largest seeds go until all fits.
    pub(super) fn make_room(&mut self) {
        while self.retained() > self.allowance.view_limit() {
            let largest = self
                .index
                .working()
                .filter_map(|run| {
                    let seed = self.runs.get(&run)?.seed.as_ref()?;
                    Some((seed.retained_bytes(), run))
                })
                .max();
            let Some((_, run)) = largest else {
                return;
            };
            if let Some(flight) = self.remove_run(run) {
                self.stats.no_memory = self.stats.no_memory.saturating_add(1);
                let age = flight.seed.and_then(|seed| seed.age());
                self.fail(flight.key, Why::Memory, age.unwrap_or_default());
                self.ended.push(run);
            }
        }
    }

    pub(in crate::storage) fn portion(
        &mut self,
        run: Run,
        _slot: usize,
        portion: Portion,
    ) -> Progress {
        let limit = self.time_limit;
        self.advance(run, |seed, _, _| seed.portion(portion, limit))
    }

    /// Whether the run has work to do with [`Registry::flush`] before the rows
    /// of the source `next`, or before its check if there are none.
    pub(in crate::storage) fn flushing(&self, run: Run, next: Option<usize>) -> bool {
        self.runs
            .get(&run)
            .and_then(|flight| flight.seed.as_ref())
            .is_some_and(|seed| seed.flushing(next))
    }

    pub(in crate::storage) fn flush(&mut self, run: Run, next: Option<usize>) -> Progress {
        let limit = self.time_limit.map(|limit| limit.min(STEP_LIMIT));
        self.advance(run, |seed, _, _| seed.flush(next, limit))
    }

    pub(in crate::storage) fn check(&mut self, run: Run, rows: CheckRows) -> Progress {
        self.advance(run, |seed, available, _| seed.check(rows, available))
    }

    /// Applies at most `keys` staged keys. The first call says that the scans
    /// and the check are complete.
    pub(in crate::storage) fn finish(
        &mut self,
        run: Run,
        keys: usize,
        tx: &Transaction<'_>,
        compiled: &Compiled,
    ) -> Result<Progress, WatchError> {
        self.observe(compiled)?;
        if self
            .runs
            .get(&run)
            .is_some_and(|flight| flight.step.is_some())
        {
            return self.finish_step(run, keys, tx, compiled);
        }
        // A view cannot take a plan before it has the rows of the query.
        if let Some(flight) = self.runs.get_mut(&run)
            && flight.owes.is_some()
            && flight.seed.take().is_some()
        {
            self.index.rest(run);
            self.stats.seed_restarts = self.stats.seed_restarts.saturating_add(1);
            self.account();
            return Ok(Progress::Again);
        }
        let limit = self.time_limit.map(|limit| limit.min(STEP_LIMIT));
        let mut storage = None;
        let progress = self.advance(run, |seed, available, stats| {
            seed.finish(keys, tx, compiled, available, limit, stats)
                .unwrap_or_else(|error| {
                    storage = Some(error);
                    Err(Ended::Storage)
                })
        });
        if let Some(error) = storage {
            return Err(error.into());
        }
        if progress == Progress::Live {
            self.take_over(run)
        } else {
            Ok(progress)
        }
    }

    /// Runs one call of a seed, and ends the seed if the call says so.
    fn advance(
        &mut self,
        run: Run,
        call: impl FnOnce(&mut Pending, usize, &mut super::WatchStats) -> Result<Progress, Ended>,
    ) -> Progress {
        let room = self.room();
        let Some(flight) = self.runs.get_mut(&run) else {
            return Progress::Gone;
        };
        let Some(seed) = &mut flight.seed else {
            return Progress::Gone;
        };
        let available = room.saturating_add(seed.retained_bytes());
        let done = call(seed, available, &mut self.stats);
        let done = match done {
            Ok(progress) if self.retained() <= self.allowance.view_limit() => {
                self.account();
                return progress;
            }
            Ok(_) => Ended::Sqlite(Why::Memory),
            Err(done) => done,
        };
        let Some(flight) = self.runs.get_mut(&run) else {
            return Progress::Gone;
        };
        let (key, age) = (flight.key, flight.seed.take().and_then(|seed| seed.age()));
        if flight.owes.is_none() {
            self.remove_run(run);
        } else {
            self.index.rest(run);
        }
        let progress = match done {
            Ended::Sqlite(why) => {
                super::count(&mut self.stats, why);
                self.fail(key, why, age.unwrap_or_default());
                Progress::Sqlite
            }
            Ended::Again => {
                self.stats.seed_restarts = self.stats.seed_restarts.saturating_add(1);
                // Without a snapshot there was no try.
                if let Some(age) = age {
                    self.wait(key, age);
                }
                Progress::Again
            }
            // The caller has the error.
            Ended::Storage => Progress::Gone,
        };
        self.account();
        progress
    }

    fn fail(&mut self, key: Watch, why: Why, spent: std::time::Duration) {
        let room = self.room();
        let cost = self.room_for(0).took(spent);
        if let Some(view) = self.views.get_mut(&key) {
            let failures = view.fallback().map_or(0, |fallback| fallback.failures());
            view.fail(Fallback::new(why, cost, room, failures));
        }
    }

    /// The next plan of the view waits. A stop does not forget that the last
    /// plan needed too much work.
    fn wait(&mut self, key: Watch, spent: std::time::Duration) {
        let fallback = self.views.get(&key).and_then(View::fallback);
        let why = if fallback.is_some_and(|fallback| fallback.after_work()) {
            Why::Work
        } else {
            Why::Time
        };
        self.fail(key, why, spent);
    }

    pub(super) fn seed_bytes(&self) -> usize {
        self.index
            .working()
            .filter_map(|run| self.runs.get(&run))
            .map(|flight| {
                let seed = flight.seed.as_ref().map_or(0, |seed| seed.retained_bytes());
                let step = flight.step.as_ref().map_or(0, |step| step.retained_bytes());
                seed.saturating_add(step)
            })
            .sum()
    }

    pub(super) fn seeded_sources(&self) -> impl Iterator<Item = &SourceSpec> {
        self.index
            .working()
            .filter_map(|run| self.runs.get(&run)?.seed.as_ref())
            .flat_map(|seed| seed.sources())
    }

    pub(super) fn stage_seeds(
        &mut self,
        tables: &BTreeMap<TableName, super::TableChanges>,
        layouts: &BTreeMap<&TableName, Layout<'_>>,
        mut staging: Staging,
    ) {
        for run in self.index.working() {
            let Some(seed) = self
                .runs
                .get_mut(&run)
                .and_then(|flight| flight.seed.as_mut())
            else {
                continue;
            };
            let used = seed.stage(tables, layouts, staging);
            staging.keys = staging.keys.saturating_sub(used);
            staging.images = staging.images.saturating_sub(used);
        }
    }
}
