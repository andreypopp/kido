//! The plan that a run seeds beside its view, from the rows that a reader sends.

use crate::storage::hooks::Transaction;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use crate::{
    TableName,
    ivm_plan::{
        SourceSpec,
        execute::{Change, Failure},
    },
};

use super::super::super::sql::{Column, Compiled, QueryContext, Statement};
use super::super::{
    Registry, Staging, TableChanges, Why,
    dirty::DirtyKeys,
    incremental::{self, Deadline, Incremental, Prepared, Seeding},
    near_tie::Check,
    projected::Layout,
};
use super::{CheckRows, Portion, Progress, Scan};
use crate::storage::watch::{State, WatchError};

/// The keys that arrive while the staged ones are applied make a new round.
const ROUNDS: u32 = 16;

/// Why a seed ends without a plan.
#[derive(Debug, Clone, Copy)]
pub(super) enum Ended {
    Sqlite(Why),
    /// Commits made it useless.
    Again,
    /// The call gives the error of the storage.
    Storage,
}

#[derive(Debug)]
enum Phase {
    Scanning(Seeding),
    Checking(Incremental, Check),
    Applying(Incremental),
}

#[derive(Debug)]
pub(super) struct Pending {
    sources: Vec<SourceSpec>,
    tables: BTreeSet<TableName>,
    /// The names are those of the plan until the query answered.
    columns: Vec<Column>,
    /// Without the window, if the statement has one.
    unwindowed: Option<String>,
    /// The changed text of the comparison, if the statement has one.
    compared: Option<(String, bool)>,
    /// The number of rows of the answer.
    answered: usize,
    approximate: Vec<bool>,
    real_sums: bool,
    order: Vec<usize>,
    /// The bytes that all watches can hold.
    memory: usize,
    /// `None` only during a call, and after a call that ended the seed.
    phase: Option<Phase>,
    /// When the reader had its snapshot, from which changes are staged.
    since: Option<Instant>,
    /// A commit made the seed useless.
    stopped: bool,
    staged: DirtyKeys,
    /// The staged keys of this round that no call applied.
    current: DirtyKeys,
    rounds: u32,
}

impl Registry {
    /// A seed for the view, if a plan can run its statement. It reads no row.
    pub(super) fn pending(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: ko_wire::protocol::tools::data::Watch,
    ) -> Result<Option<Box<Pending>>, WatchError> {
        let room = self.room();
        let memory = self.allowance.view_limit();
        let context = QueryContext::reading(tx, compiled).map_err(WatchError::Storage)?;
        let view = self.views.get(&key).ok_or(WatchError::Unknown)?;
        let prepared = match incremental::params(&view.statement) {
            Some(params) if context.is_utf8().map_err(WatchError::Storage)? => {
                incremental::prepare(
                    &context,
                    &view.statement,
                    &params,
                    room,
                    memory,
                    &mut self.stats,
                )
                .map_err(WatchError::Storage)?
            }
            _ => Err(Why::Unsupported),
        };
        // No later result of SQLite has a key over the most rows of one.
        let last_key = view.keys.max(crate::storage::sql::MAX_ROWS as u64);
        let Prepared {
            mut executable,
            sources,
        } = match prepared {
            Ok(prepared) => prepared,
            Err(why) => {
                self.fail_view(key, why);
                return Ok(None);
            }
        };
        executable.set_last_key(last_key);
        let unwindowed = executable.unwindowed().map(str::to_owned);
        let compared = executable
            .compared()
            .map(|(sql, limit)| (sql.to_owned(), limit));
        let approximate = executable.approximate().to_vec();
        let real_sums = executable.real_sums();
        let order = executable.seed_order();
        let columns = executable
            .columns()
            .iter()
            .map(|name| Column {
                name: name.clone(),
                json: false,
            })
            .collect();
        let seeding = match Seeding::new(executable) {
            Ok(seeding) => seeding,
            Err(failure) => {
                let why = Why::of(failure).map_err(WatchError::Storage)?;
                self.fail_view(key, why);
                return Ok(None);
            }
        };
        Ok(Some(Box::new(Pending {
            tables: sources.iter().map(|source| source.name.clone()).collect(),
            sources,
            columns,
            unwindowed,
            compared,
            answered: 0,
            approximate,
            real_sums,
            order,
            memory,
            phase: Some(Phase::Scanning(seeding)),
            since: None,
            stopped: false,
            staged: DirtyKeys::default(),
            current: DirtyKeys::default(),
            rounds: 0,
        })))
    }

    /// Takes the view over with the plan of the run, which has no staged key left.
    pub(super) fn take_over(&mut self, run: super::Run) -> Result<Progress, WatchError> {
        let Some(flight) = self.remove_run(run) else {
            return Ok(Progress::Gone);
        };
        let key = flight.key;
        let Some(seed) = flight.seed else {
            return Ok(Progress::Gone);
        };
        let since = seed.since;
        let Some(Phase::Applying(mut plan)) = seed.phase else {
            return Ok(Progress::Gone);
        };
        let available = self.available_to(key)?;
        let cost = self
            .room_for(0)
            .took(since.map(|since| since.elapsed()).unwrap_or_default());
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        let fallback = view.fallback();
        plan.cost = cost;
        plan.failures = fallback.map_or(0, |fallback| fallback.failures());
        plan.since_work = fallback
            .is_some_and(|fallback| fallback.after_work())
            .then_some(0);
        // A client has SQLite's rows, whose keys are their places.
        let changed = !matches!(
            &view.state,
            State::Sqlite { result, .. } if result.rows.is_empty()
        ) || plan.live.rows().next().is_some();
        let state = State::Incremental {
            plan: Box::new(plan),
            columns: seed.columns,
            sources: seed.tables,
            dirty: DirtyKeys::default(),
            latest: None,
        };
        let Ok((state, bytes)) = state.bounded(available) else {
            self.fail_view(key, Why::Memory);
            return Ok(Progress::Sqlite);
        };
        view.keep_keys();
        if changed && view.answered {
            view.version = view.version.checked_add(1).ok_or(WatchError::Exhausted)?;
        }
        view.state = state;
        view.state_bytes = bytes;
        view.kept = None;
        self.reindex(key);
        if changed {
            self.index.mark(key);
        }
        self.stats.seeds = self.stats.seeds.saturating_add(1);
        // A query run that owes an answer has nothing to add.
        self.end_runs(Some(key));
        self.make_room();
        self.account();
        Ok(Progress::Live)
    }

    fn fail_view(&mut self, key: ko_wire::protocol::tools::data::Watch, why: Why) {
        super::super::count(&mut self.stats, why);
        let room = self.room();
        if let Some(view) = self.views.get_mut(&key) {
            let failures = view.fallback().map_or(0, |fallback| fallback.failures());
            view.fail(super::super::Fallback::new(
                why,
                Duration::ZERO,
                room,
                failures,
            ));
        }
    }
}

/// A failure of the storage gives no fallback.
fn ended(failure: Failure) -> Ended {
    Why::of(failure).map_or(Ended::Storage, Ended::Sqlite)
}

impl Pending {
    pub(super) fn scans(&self) -> Vec<Scan> {
        self.order
            .iter()
            .filter_map(|&slot| Some(Scan::new(slot, self.sources.get(slot)?.clone())))
            .collect()
    }

    /// A cut tie group or a near sum needs the rows without the window, and the
    /// check reads them in one stream.
    pub(super) fn check_statement(&self, statement: &Statement) -> Option<Statement> {
        Some(Statement {
            sql: self
                .unwindowed
                .clone()
                .or_else(|| Some(self.compared.as_ref()?.0.clone()))?,
            params: statement.params.clone(),
        })
    }

    pub(super) fn sources(&self) -> &[SourceSpec] {
        &self.sources
    }

    /// The time since the reader had its snapshot, if it had one.
    pub(super) fn age(&self) -> Option<Duration> {
        self.since.map(|since| since.elapsed())
    }

    pub(super) fn start_staging(&mut self) {
        self.since.get_or_insert_with(Instant::now);
    }

    /// Commits can be missing from a plan that did not stage, or are too many.
    fn useless(&self) -> bool {
        self.stopped || self.since.is_none()
    }

    /// Whether the query has the columns of the plan, and only its tables.
    pub(super) fn answered(
        &mut self,
        columns: &[Column],
        rows: usize,
        tables: &BTreeSet<TableName>,
    ) -> bool {
        self.answered = rows;
        let planned = self.columns.iter().map(|column| &column.name);
        let fits = planned.eq(columns.iter().map(|column| &column.name)) && self.tables == *tables;
        if fits {
            self.columns = columns.to_vec();
        }
        fits
    }

    pub(super) fn retained_bytes(&self) -> usize {
        let plan = match &self.phase {
            Some(Phase::Scanning(seeding)) => seeding.retained_bytes(),
            Some(Phase::Checking(plan, check)) => {
                plan.retained_bytes().saturating_add(check.retained_bytes())
            }
            Some(Phase::Applying(plan)) => plan.retained_bytes(),
            None => 0,
        };
        plan.saturating_add(self.staged.retained_bytes())
            .saturating_add(self.current.retained_bytes())
    }

    /// Keeps the changes of a commit, and returns the bytes that they took.
    pub(super) fn stage(
        &mut self,
        changes: &BTreeMap<TableName, TableChanges>,
        layouts: &BTreeMap<&TableName, Layout<'_>>,
        staging: Staging,
    ) -> usize {
        if self.useless() {
            return 0;
        }
        let unknown = self
            .tables
            .iter()
            .any(|table| matches!(changes.get(table), Some(TableChanges::All)));
        let before = self.staged.retained_bytes();
        if unknown
            || !self
                .staged
                .stage(&self.tables, &self.sources, changes, layouts, staging)
        {
            self.stopped = true;
            self.phase = None;
            self.staged = DirtyKeys::default();
            self.current = DirtyKeys::default();
            return 0;
        }
        self.staged.retained_bytes().saturating_sub(before)
    }

    pub(super) fn portion(
        &mut self,
        portion: Portion,
        limit: Option<Duration>,
    ) -> Result<Progress, Ended> {
        if self.useless() {
            return Err(Ended::Again);
        }
        let Some(Phase::Scanning(mut seeding)) = self.phase.take() else {
            return Err(Ended::Sqlite(Why::Unsupported));
        };
        seeding.set_deadline(limit.and_then(|limit| Instant::now().checked_add(limit)));
        let slot = portion.slot;
        let spec = self
            .sources
            .get(slot)
            .ok_or(Ended::Sqlite(Why::Unsupported))?;
        let rows = portion
            .list
            .rows
            .into_iter()
            .map(|row| {
                let current = row
                    .iter()
                    .map(incremental::value)
                    .collect::<Option<Rc<[_]>>>()?;
                let crate::ivm_plan::execute::Value::Text(id) = current.get(spec.primary_key)?
                else {
                    return None;
                };
                Some(Change {
                    source: slot,
                    id: id.clone(),
                    current: Some(current),
                })
            })
            .collect::<Option<Vec<_>>>()
            .ok_or(Ended::Sqlite(Why::Value))?;
        let seeding = seeding.portion(rows).map_err(ended)?;
        self.phase = Some(Phase::Scanning(seeding));
        Ok(Progress::Continue)
    }

    /// Whether the plan has work of its scans left.
    pub(super) fn flushing(&self, next: Option<usize>) -> bool {
        matches!(&self.phase, Some(Phase::Scanning(seeding)) if seeding.pending(next))
    }

    /// Does one part of that work.
    pub(super) fn flush(
        &mut self,
        next: Option<usize>,
        limit: Option<Duration>,
    ) -> Result<Progress, Ended> {
        if self.useless() {
            return Err(Ended::Again);
        }
        let Some(Phase::Scanning(mut seeding)) = self.phase.take() else {
            return Err(Ended::Sqlite(Why::Unsupported));
        };
        seeding.set_deadline(limit.and_then(|limit| Instant::now().checked_add(limit)));
        let seeding = seeding.flush(next).map_err(ended)?;
        self.phase = Some(Phase::Scanning(seeding));
        Ok(Progress::Continue)
    }

    /// Makes the plan from the scanned rows, ready to be checked.
    fn seeded(&mut self, available: usize) -> Result<(), Ended> {
        match self.phase.take() {
            Some(Phase::Scanning(mut seeding)) => {
                // A portion set the deadline for work of its own size.
                seeding.set_deadline(None);
                let live = seeding.finish().map_err(ended)?;
                let room = available.saturating_sub(live.retained_bytes());
                let check = Check::new(
                    live.tied_rows(),
                    live.window(),
                    &self.approximate,
                    self.real_sums,
                    room,
                )
                .ok_or(Ended::Sqlite(Why::Memory))?;
                let plan = Incremental::new(self.sources.clone(), live, self.memory);
                self.phase = Some(Phase::Checking(plan, check));
                Ok(())
            }
            phase => {
                self.phase = phase;
                Ok(())
            }
        }
    }

    pub(super) fn check(&mut self, rows: CheckRows, available: usize) -> Result<Progress, Ended> {
        if self.useless() {
            return Err(Ended::Again);
        }
        self.seeded(available)?;
        let Some(Phase::Checking(_, check)) = &mut self.phase else {
            return Err(Ended::Sqlite(Why::Unsupported));
        };
        let changed = self.compared.is_some();
        for row in rows.0.rows {
            // The change of the text is wrong if it changes the columns.
            if changed && row.len() != self.columns.len() {
                return Err(Ended::Sqlite(Why::Unsupported));
            }
            // The rows after the answer is known are ignored.
            if check.settled() {
                break;
            }
            check.push(row).ok_or(Ended::Sqlite(Why::Memory))?;
        }
        if !check.settled() {
            return Ok(Progress::Continue);
        }
        if !check.agreed() && check.shown().is_none() {
            return Err(Ended::Sqlite(Why::Unsupported));
        }
        Ok(Progress::Enough)
    }

    /// `Live`: the plan has no staged key left, and the view can have it.
    pub(super) fn finish(
        &mut self,
        keys: usize,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        available: usize,
        limit: Option<Duration>,
        stats: &mut super::super::WatchStats,
    ) -> rusqlite::Result<Result<Progress, Ended>> {
        if self.useless() {
            return Ok(Err(Ended::Again));
        }
        if let Err(ended) = self.seeded(available) {
            return Ok(Err(ended));
        }
        let plan = match self.phase.take() {
            Some(Phase::Checking(mut plan, check)) => {
                // Only a LIMIT can change the number of the rows. The check
                // has compared the number of rows of the changed text.
                if self.compared.as_ref().is_some_and(|compared| !compared.1)
                    && plan.live.rows().count() != self.answered
                {
                    return Ok(Err(Ended::Sqlite(Why::Unsupported)));
                }
                if !check.agreed() {
                    let near = match check.shown() {
                        Some(shown) => incremental::near_rows(
                            &mut plan.live,
                            shown,
                            &self.approximate,
                            available,
                        ),
                        None => Ok(false),
                    };
                    match near {
                        Ok(true) => {
                            stats.near_ties = stats.near_ties.saturating_add(1);
                        }
                        Ok(false) => return Ok(Err(Ended::Sqlite(Why::Unsupported))),
                        Err(failure) => return Why::of(failure).map(|why| Err(Ended::Sqlite(why))),
                    }
                }
                plan
            }
            Some(Phase::Applying(plan)) => plan,
            _ => return Ok(Err(Ended::Sqlite(Why::Unsupported))),
        };
        if self.current.count() == 0 {
            if self.staged.count() == 0 {
                self.phase = Some(Phase::Applying(plan));
                return Ok(Ok(Progress::Live));
            }
            self.rounds = self.rounds.saturating_add(1);
            if self.rounds > ROUNDS {
                return Ok(Err(Ended::Again));
            }
            self.current = std::mem::take(&mut self.staged);
        }
        let part = self.current.take(keys.max(1), &self.sources);
        let context = if plan.fully_projected(&part) {
            None
        } else {
            Some(QueryContext::reading(tx, compiled)?)
        };
        let deadline = Deadline::start(limit);
        let plan = match plan.step(context.as_ref(), &part, available, &deadline, stats)? {
            Ok((plan, _)) => plan,
            Err(why) => return Ok(Err(Ended::Sqlite(why))),
        };
        self.phase = Some(Phase::Applying(plan));
        Ok(Ok(
            if self.current.count() == 0 && self.staged.count() == 0 {
                Progress::Live
            } else {
                Progress::Continue
            },
        ))
    }
}
