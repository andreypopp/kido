use crate::TableName;
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet, btree_set};
use std::ops::ControlFlow;
use std::rc::Rc;
use std::time::{Duration, Instant};

use rusqlite::{Row, Rows, types::ValueRef};

use crate::ivm::{BatchMode, Error};
use crate::ivm_plan::{
    INTEGERS, Kind, SourceSpec,
    execute::{Change, Edits, Executable, Failure, Limits, Live, Real, Seed, Value, near},
};

use super::super::{
    function_error,
    sql::{
        Evaluator, PrepareError, Projection, QueryContext, QueryError, QueryResult, RowSink,
        Scalar, Statement,
    },
};
use super::{
    Room, WatchStats,
    dirty::{DirtyKeys, Image},
    fallback::Why,
    near_tie::{self, Agreement},
    sqlite::source_specs,
};

/// The plan reads the same tables as SQLite, and each column that SQLite reported.
pub(super) fn covers(
    plan: &[SourceSpec],
    reported: &BTreeMap<TableName, BTreeSet<String>>,
) -> bool {
    let tables = plan
        .iter()
        .map(|source| &source.name)
        .collect::<BTreeSet<_>>();
    tables.into_iter().eq(reported.keys())
        && reported.iter().all(|(table, columns)| {
            columns.iter().all(|column| {
                plan.iter()
                    .filter(|source| source.name == *table)
                    .flat_map(|source| &source.columns)
                    .any(|planned| planned.name.eq_ignore_ascii_case(column))
            })
        })
}

/// Whether a plan can use what the statement reads, and counts the times it cannot.
pub(super) fn accepts(
    plan: &[SourceSpec],
    reads: Option<&BTreeMap<TableName, BTreeSet<String>>>,
    stats: &mut WatchStats,
) -> bool {
    let accepted = reads.is_some_and(|reads| covers(plan, reads));
    if !accepted {
        stats.read_misses = stats.read_misses.saturating_add(1);
    }
    accepted
}

#[derive(Debug)]
pub(super) struct Incremental {
    pub(super) sources: Vec<SourceSpec>,
    pub(super) live: Live,
    /// The work of the seed, and the rows that it read.
    work: usize,
    rows: usize,
    /// The bytes that all watches can hold.
    memory: usize,
    /// The time of the seed, and the plans of this view that failed before it.
    pub(super) cost: Duration,
    pub(super) failures: u32,
    /// The steps that succeeded since a step needed more than its work limit.
    pub(super) since_work: Option<u32>,
}

/// After this many steps that succeeded, a step that needs more work than its
/// limit seeds again at once.
const FORGET_WORK_STEPS: u32 = 64;

/// The least work limit of a step and of a portion. Work is short-lived, so the
/// memory of the watches does not limit it below this.
const MIN_SCRATCH: usize = 64 * 1024 * 1024;

/// A step can use four times the work of the seed, scaled by the number of
/// rows: a change of every row is about twice the seed.
fn scratch(work: usize, seeded: usize, rows: usize, memory: usize) -> usize {
    let scaled = (work as u128)
        .saturating_mul(4)
        .saturating_mul(rows as u128)
        .checked_div(seeded.max(1) as u128)
        .unwrap_or(0);
    usize::try_from(scaled)
        .unwrap_or(usize::MAX)
        .min(memory)
        .max(MIN_SCRATCH)
}

/// A compiled statement that a plan can run.
#[derive(Debug)]
pub(super) struct Prepared {
    pub(super) executable: Executable,
    pub(super) sources: Vec<SourceSpec>,
}

pub(super) fn params(statement: &Statement) -> Option<Vec<Value>> {
    statement.params.iter().map(value).collect()
}

/// Whether the statement compiles to a plan, and then whether its compared
/// text has an insert for a LIMIT.
#[cfg(test)]
pub(in crate::storage) fn planned_limit(
    context: &QueryContext<'_, '_>,
    statement: &Statement,
) -> rusqlite::Result<Option<bool>> {
    let Some(params) = params(statement) else {
        return Ok(None);
    };
    let room = 1 << 30;
    let prepared = prepare(
        context,
        statement,
        &params,
        room,
        room,
        &mut WatchStats::default(),
    )?;
    Ok(prepared.ok().map(|prepared| {
        prepared
            .executable
            .compared()
            .is_some_and(|(_, limit)| limit)
    }))
}

/// Compiles the statement and checks what it reads. It reads no row.
pub(super) fn prepare(
    context: &QueryContext<'_, '_>,
    statement: &Statement,
    params: &[Value],
    available: usize,
    memory: usize,
    stats: &mut WatchStats,
) -> rusqlite::Result<Result<Prepared, Why>> {
    let specs = source_specs(context.definitions());
    let limits = Limits {
        retained_bytes: available,
        scratch_bytes: memory.max(MIN_SCRATCH),
        ..Limits::default()
    };
    let Some(mut executable) = Executable::compile(&statement.sql, params, &specs, limits) else {
        return Ok(Err(Why::Unsupported));
    };
    let sources = executable
        .inputs()
        .iter()
        .map(|input| {
            let spec = specs.get(input.schema)?;
            let primary_key = input.required.binary_search(&spec.primary_key).ok()?;
            let columns = input
                .required
                .iter()
                .map(|&index| spec.columns.get(index).cloned())
                .collect::<Option<Vec<_>>>()?;
            Some(SourceSpec {
                name: spec.name.clone(),
                columns,
                primary_key,
            })
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| function_error("invalid compiled watch sources"))?;
    let reads = context.reads(statement).map_err(QueryError::into_sql)?;
    if !accepts(&sources, reads.as_ref(), stats) {
        return Ok(Err(Why::Unsupported));
    }
    // The changed text of the comparison can read more than the statement.
    if let Some((sql, _)) = executable.compared() {
        let compared = Statement {
            sql: sql.to_owned(),
            params: statement.params.clone(),
        };
        let reads = context.reads(&compared).map_err(QueryError::into_sql)?;
        if !accepts(&sources, reads.as_ref(), stats) {
            return Ok(Err(Why::Unsupported));
        }
    }
    if !executable.programs().is_empty() {
        // Each user of the plan sets the deadline that it has.
        let now = Instant::now();
        let deadline = now.checked_add(Duration::from_secs(60)).unwrap_or(now);
        match Evaluator::new(executable.programs(), deadline) {
            Ok(evaluator) => executable.set_scalars(Box::new(evaluator)),
            Err(PrepareError::Refused) => return Ok(Err(Why::Unsupported)),
            Err(PrepareError::Storage(error)) => {
                return Err(rusqlite::Error::UserFunctionError(error));
            }
        }
    }
    Ok(Ok(Prepared {
        executable,
        sources,
    }))
}

/// Whether `theirs`, the window of SQLite, is one that sums of reals which are
/// near allow. `available` is what the plan can hold.
pub(super) fn near_rows(
    live: &mut Live,
    theirs: &[Vec<Scalar>],
    approximate: &[bool],
    available: usize,
) -> Result<bool, Failure> {
    let room = available.saturating_sub(live.retained_bytes());
    Ok(live.candidates(room)?.is_some_and(|candidates| {
        let rows = candidates
            .rows
            .iter()
            .map(|candidate| (&*candidate.row, candidate.optional))
            .collect::<Vec<_>>();
        near_tie::accepts(
            &rows,
            |i, j| candidates.precedes(i, j),
            candidates.window,
            theirs,
            approximate,
        )
    }))
}

impl Incremental {
    /// A plan that has the rows of its seed.
    pub(super) fn new(sources: Vec<SourceSpec>, live: Live, memory: usize) -> Self {
        Self {
            sources,
            work: live.work(),
            rows: live.source_rows(),
            live,
            memory,
            cost: Duration::ZERO,
            failures: 0,
            since_work: None,
        }
    }

    /// `room.available` is what the plan can hold.
    pub(super) fn seed(
        context: &QueryContext<'_, '_>,
        statement: &Statement,
        oracle: &QueryResult,
        room: Room,
        deadline: &Deadline,
        stats: &mut WatchStats,
        last_key: u64,
    ) -> rusqlite::Result<Result<Self, Why>> {
        let Room {
            available, memory, ..
        } = room;
        if !context.is_utf8()? {
            return Ok(Err(Why::Unsupported));
        }
        let Some(params) = params(statement) else {
            return Ok(Err(Why::Unsupported));
        };
        if deadline.expired() {
            return Ok(Err(Why::Time));
        }
        let Prepared {
            mut executable,
            sources,
        } = match prepare(context, statement, &params, available, memory, stats)? {
            Ok(prepared) => prepared,
            Err(why) => return Ok(Err(why)),
        };
        if !executable
            .columns()
            .iter()
            .eq(oracle.columns.iter().map(|column| &column.name))
        {
            return Ok(Err(Why::Unsupported));
        }
        executable.set_deadline(deadline.at());
        executable.set_last_key(last_key);
        let approximate = executable.approximate().to_vec();
        let changed = executable
            .compared()
            .map(|(sql, limit)| (sql.to_owned(), limit));
        let order = executable.seed_order();
        let mut portions = 0;
        let live = read_changes(
            context,
            &sources,
            &order,
            None,
            deadline,
            &mut WatchStats::default(),
            |changes| seed_in_portions(executable, changes, &mut portions),
        )?;
        stats.seed_portions = stats.seed_portions.saturating_add(portions);
        let mut live = match live {
            Ok(live) => live,
            Err(failure) => return deadline.why(failure).map(Err),
        };
        let len = live.rows().count();
        // The plan is compared with the rows of the changed text, if it has one.
        let compared = match changed {
            Some((sql, limit)) => {
                let statement = Statement {
                    sql,
                    params: statement.params.clone(),
                };
                let mut rows = Vec::new();
                context
                    .watch_rows(&statement, &mut |row| {
                        rows.push(row.to_vec());
                        if rows.len() > len || deadline.expired() {
                            return ControlFlow::Break(());
                        }
                        ControlFlow::Continue(())
                    })
                    .map_err(QueryError::into_sql)?;
                let width = oracle.columns.len();
                if deadline.expired() {
                    return Ok(Err(Why::Time));
                }
                // Only a LIMIT can change the number of the rows.
                if rows.len() != len
                    || !limit && len != oracle.rows.len()
                    || rows.iter().any(|row| row.len() != width)
                {
                    return Ok(Err(Why::Unsupported));
                }
                Some(rows)
            }
            None => None,
        };
        let theirs = compared.as_ref().unwrap_or(&oracle.rows);
        let strict = len == theirs.len()
            && live.rows().zip(theirs).all(|((_, row), expected)| {
                row.len() == expected.len()
                    && row
                        .iter()
                        .zip(expected)
                        .zip(&approximate)
                        .all(|((value, expected), &sum)| same(value, expected, sum))
            });
        // Rows that are tied in the order of the statement can have any order.
        let tied = !strict && {
            let room = available.saturating_sub(live.retained_bytes());
            let full = |sink: RowSink<'_>| {
                let Some(sql) = live.unwindowed() else {
                    return Ok(());
                };
                let full = Statement {
                    sql: sql.to_owned(),
                    params: statement.params.clone(),
                };
                let mut rows = 0_u32;
                context
                    .watch_rows(&full, &mut |row| {
                        rows = rows.wrapping_add(1);
                        if rows.is_multiple_of(256) && deadline.expired() {
                            return ControlFlow::Break(());
                        }
                        sink(row)
                    })
                    .map(drop)
                    .map_err(QueryError::into_sql)
            };
            match near_tie::agree(
                live.tied_rows(),
                live.window(),
                theirs,
                &approximate,
                room,
                full,
            )? {
                Agreement::Yes => true,
                Agreement::No => false,
                Agreement::NoMemory => return Ok(Err(Why::Memory)),
            }
        };
        if !strict && !tied {
            if deadline.expired() {
                return Ok(Err(Why::Time));
            }
            match near_rows(&mut live, theirs, &approximate, available) {
                Ok(true) => {}
                Ok(false) => return Ok(Err(Why::Unsupported)),
                Err(failure) => return Why::of(failure).map(Err),
            }
        }
        let incremental = Self::new(sources, live, memory);
        if incremental.retained_bytes() > available {
            return Ok(Err(Why::Memory));
        }
        if !strict && !tied {
            stats.near_ties = stats.near_ties.saturating_add(1);
        }
        Ok(Ok(incremental))
    }

    pub(super) fn fully_projected(&self, dirty: &DirtyKeys) -> bool {
        !self
            .sources
            .iter()
            .enumerate()
            .any(|(slot, spec)| dirty.needs_probe(slot, &spec.name))
    }

    pub(super) fn step(
        self,
        context: Option<&QueryContext<'_, '_>>,
        dirty: &DirtyKeys,
        available: usize,
        deadline: &Deadline,
        stats: &mut WatchStats,
    ) -> rusqlite::Result<Result<(Self, Edits), Why>> {
        let Self {
            sources,
            mut live,
            work,
            rows,
            memory,
            cost,
            failures,
            since_work,
        } = self;
        let limit = scratch(work, rows, live.source_rows(), memory);
        live.set_limits(available, limit, deadline.at());
        let result = match context {
            Some(context) => {
                let order = (0..sources.len()).collect::<Vec<_>>();
                read_changes(
                    context,
                    &sources,
                    &order,
                    Some(dirty),
                    deadline,
                    stats,
                    |changes| live.try_step(changes, BatchMode::Tree),
                )?
            }
            None => {
                let changes = dirty
                    .images()
                    .map(|(slot, id, image)| direct(slot, id, image, deadline, stats));
                live.try_step(changes, dirty.batch_mode())
            }
        };
        Ok(match result {
            Ok((live, edits)) => Ok((
                Self {
                    sources,
                    live,
                    work,
                    rows,
                    memory,
                    cost,
                    failures: match since_work {
                        Some(steps) if steps.saturating_add(1) >= FORGET_WORK_STEPS => 0,
                        _ => failures,
                    },
                    since_work: since_work
                        .map(|steps| steps.saturating_add(1))
                        .filter(|&steps| steps < FORGET_WORK_STEPS),
                },
                edits,
            )),
            Err(failure) => Err(deadline.why(failure)?),
        })
    }

    pub(super) fn retained_bytes(&self) -> usize {
        self.sources
            .iter()
            .fold(self.live.retained_bytes(), |bytes, source| {
                source.columns.iter().fold(
                    bytes
                        .saturating_add(128)
                        .saturating_add(source.name.as_str().len()),
                    |bytes, column| bytes.saturating_add(64).saturating_add(column.name.len()),
                )
            })
    }
}

pub(super) fn value(scalar: &Scalar) -> Option<Value> {
    Some(match scalar {
        Scalar::Null => Value::Null,
        Scalar::Boolean(value) => Value::Bool(*value),
        Scalar::Integer(value) => Value::Integer(*value),
        Scalar::Text(value) => Value::Text(Rc::from(value.as_str())),
        Scalar::Real(value) => Value::Real(Real::new(*value)?),
    })
}

enum Cursor<'stmt, 'tx, 'keys> {
    Scan(Rows<'stmt>),
    Keys(
        Option<&'stmt mut rusqlite::Statement<'tx>>,
        btree_set::Iter<'keys, String>,
        &'keys DirtyKeys,
    ),
    Empty,
}

/// The time that a seed or a step can take before SQLite answers instead.
#[derive(Debug)]
pub(super) struct Deadline {
    start: Instant,
    limit: Option<Duration>,
    passed: Cell<bool>,
}

impl Deadline {
    pub(super) fn start(limit: Option<Duration>) -> Self {
        Self {
            start: Instant::now(),
            limit,
            passed: Cell::new(false),
        }
    }

    pub(super) fn elapsed(&self) -> Duration {
        self.start.elapsed()
    }

    fn at(&self) -> Option<Instant> {
        self.limit.and_then(|limit| self.start.checked_add(limit))
    }

    fn expired(&self) -> bool {
        let expired = self
            .limit
            .is_some_and(|limit| self.start.elapsed() >= limit);
        self.passed.set(self.passed.get() || expired);
        expired
    }

    /// The error only stops the plan; [`Deadline::why`] names the reason.
    fn check(&self) -> Result<(), Error> {
        if self.expired() {
            return Err(Error::WorkLimit);
        }
        Ok(())
    }

    fn why(&self, failure: Failure) -> rusqlite::Result<Why> {
        // An evaluator that failed stays an error, however late it is.
        if self.passed.get() && !matches!(failure, Failure::Storage(_)) {
            Ok(Why::Time)
        } else {
            Why::of(failure)
        }
    }
}

fn direct(
    slot: usize,
    id: &Rc<str>,
    image: &Image,
    deadline: &Deadline,
    stats: &mut WatchStats,
) -> Result<Change, Error> {
    deadline.check()?;
    stats.direct_rows = stats.direct_rows.saturating_add(1);
    Ok(Change {
        source: slot,
        id: id.clone(),
        current: image.current.clone(),
    })
}

/// A portion of a seed ends at the first of these two bounds.
const PORTION_ROWS: usize = 4_096;
const PORTION_BYTES: usize = 1024 * 1024;

/// A plan that has a part of the rows. It borrows nothing, so it can be dropped
/// between two portions.
#[derive(Debug)]
pub(super) struct Seeding(Seed);

impl Seeding {
    pub(super) fn new(executable: Executable) -> Result<Self, Failure> {
        executable.seeding().map(Self)
    }

    pub(super) fn set_deadline(&mut self, deadline: Option<Instant>) {
        self.0.set_deadline(deadline);
    }

    pub(super) fn portion(self, rows: Vec<Change>) -> Result<Self, Failure> {
        self.0.portion(rows.into_iter().map(Ok)).map(Self)
    }

    pub(super) fn pending(&self, next: Option<usize>) -> bool {
        self.0.pending(next)
    }

    pub(super) fn flush(self, next: Option<usize>) -> Result<Self, Failure> {
        self.0.flush(next).map(Self)
    }

    fn work(&self) -> usize {
        self.0.work()
    }

    pub(super) fn retained_bytes(&self) -> usize {
        self.0.retained_bytes()
    }

    pub(super) fn finish(self) -> Result<Live, Failure> {
        self.0.finish()
    }
}

fn seed_in_portions(
    executable: Executable,
    changes: &mut dyn Iterator<Item = Result<Change, Error>>,
    portions: &mut u64,
) -> Result<Live, Failure> {
    let mut seeding = Seeding::new(executable)?;
    // Fewer rows after a portion that needed much work.
    let mut size = PORTION_ROWS;
    let mut changes = changes.peekable();
    loop {
        let mut rows: Vec<Change> = Vec::new();
        let mut bytes = 0_usize;
        // A portion has the rows of one source.
        while let Some(change) = changes.next_if(|change| {
            rows.first().is_none_or(|first| {
                change
                    .as_ref()
                    .is_ok_and(|change| change.source == first.source)
            })
        }) {
            let change = change?;
            bytes = bytes.saturating_add(change_bytes(&change));
            rows.push(change);
            if rows.len() >= size || bytes >= PORTION_BYTES {
                break;
            }
        }
        let Some(source) = rows.first().map(|change| change.source) else {
            // An error of a row ends the portion before it.
            if let Some(change) = changes.next() {
                change?;
            }
            return seeding.finish();
        };
        while seeding.pending(Some(source)) {
            seeding = seeding.flush(Some(source))?;
        }
        let before = seeding.work();
        seeding = seeding.portion(rows)?;
        size = if seeding.work().saturating_sub(before) > MIN_SCRATCH {
            (size / 2).max(1)
        } else {
            size.saturating_mul(2).min(PORTION_ROWS)
        };
        *portions = portions.saturating_add(1);
    }
}

fn change_bytes(change: &Change) -> usize {
    change
        .current
        .iter()
        .flat_map(|row| row.iter())
        .fold(128, |bytes, value| {
            bytes.saturating_add(64).saturating_add(match value {
                Value::Text(text) => text.len(),
                _ => 0,
            })
        })
}

fn read_changes<T, E>(
    context: &QueryContext<'_, '_>,
    sources: &[SourceSpec],
    order: &[usize],
    dirty: Option<&DirtyKeys>,
    deadline: &Deadline,
    stats: &mut WatchStats,
    consume: impl FnOnce(&mut dyn Iterator<Item = Result<Change, Error>>) -> Result<T, E>,
) -> rusqlite::Result<Result<T, E>> {
    let projection = if dirty.is_some() {
        Projection::Probe
    } else {
        Projection::Scan
    };
    let projected = sources.iter().enumerate().map(|(slot, spec)| {
        dirty
            .is_none_or(|keys| keys.needs_probe(slot, &spec.name))
            .then_some(spec)
    });
    context.with_projections(projected, projection, |statements| {
        let mut cursors = statements
            .iter_mut()
            .zip(sources)
            .map(|(stmt, spec)| match (stmt, dirty) {
                (Some(stmt), None) => Cursor::Scan(stmt.raw_query()),
                (stmt, Some(dirty)) => dirty.get(&spec.name).map_or(Cursor::Empty, |keys| {
                    Cursor::Keys(stmt.as_mut(), keys.iter(), dirty)
                }),
                (None, None) => Cursor::Empty,
            })
            .collect::<Vec<_>>();
        let mut next_source = 0_usize;
        let mut storage_error = None;
        let mut changes = std::iter::from_fn(|| {
            loop {
                let slot = *order.get(next_source)?;
                let cursor = cursors.get_mut(slot)?;
                let spec = sources.get(slot)?;
                let next = match cursor {
                    Cursor::Scan(rows) => rows.next().and_then(|row| {
                        row.map(|row| decode(row, slot, spec, deadline)).transpose()
                    }),
                    Cursor::Keys(stmt, keys, dirty) => keys
                        .next()
                        .map(|key| {
                            if let Some((id, image)) = dirty.image(slot, key) {
                                return Ok(direct(slot, id, image, deadline, stats));
                            }
                            let stmt = stmt
                                .as_mut()
                                .ok_or_else(|| function_error("missing watch projection"))?;
                            if deadline.expired() {
                                return Ok(Err(Error::WorkLimit));
                            }
                            stats.key_probes = stats.key_probes.saturating_add(1);
                            let mut rows = stmt.query([key])?;
                            if let Some(row) = rows.next()? {
                                let decoded = decode(row, slot, spec, deadline)?;
                                if decoded
                                    .as_ref()
                                    .is_ok_and(|change| change.id.as_ref() != key)
                                    || rows.next()?.is_some()
                                {
                                    return Err(function_error("invalid watch projection key"));
                                }
                                Ok(decoded)
                            } else {
                                Ok(deadline.check().map(|()| Change {
                                    source: slot,
                                    id: Rc::from(key.as_str()),
                                    current: None,
                                }))
                            }
                        })
                        .transpose(),
                    Cursor::Empty => Ok(None),
                };
                match next {
                    Ok(Some(item)) => return Some(item),
                    Ok(None) => next_source = next_source.saturating_add(1),
                    Err(error) => {
                        storage_error = Some(error);
                        return Some(Err(Error::InvalidValue));
                    }
                }
            }
        });
        let result = consume(&mut changes);
        match storage_error {
            Some(error) => Err(error),
            None => Ok(result),
        }
    })
}

/// A stored value that fits its column.
#[derive(Debug, Clone, Copy)]
pub(super) enum Stored<'a> {
    Null,
    Bool(bool),
    Integer(i64),
    Real(Real),
    Text(&'a str),
}

/// The cells of a row of `spec`, or `None` if a value does not fit.
pub(super) fn cells<T>(
    row: &Row<'_>,
    spec: &SourceSpec,
    make: impl Fn(Stored<'_>) -> T,
) -> rusqlite::Result<Option<Vec<T>>> {
    let mut values = Vec::with_capacity(spec.columns.len());
    for (index, column) in spec.columns.iter().enumerate() {
        let cell = match (row.get_ref(index)?, column.kind) {
            (ValueRef::Null, _) if column.nullable => Some(Stored::Null),
            (ValueRef::Integer(n @ (0 | 1)), Kind::Bool) => Some(Stored::Bool(n == 1)),
            (ValueRef::Integer(n), Kind::Integer) if INTEGERS.contains(&n) => {
                Some(Stored::Integer(n))
            }
            (ValueRef::Real(n), Kind::Real) => Real::new(n).map(Stored::Real),
            (ValueRef::Text(text), Kind::Text) => std::str::from_utf8(text).ok().map(Stored::Text),
            _ => None,
        };
        match cell {
            // The id is a text.
            Some(cell) if index != spec.primary_key || matches!(cell, Stored::Text(_)) => {
                values.push(make(cell));
            }
            _ => return Ok(None),
        }
    }
    Ok((spec.primary_key < values.len()).then_some(values))
}

pub(super) fn scalar(cell: Stored<'_>) -> Scalar {
    match cell {
        Stored::Null => Scalar::Null,
        Stored::Bool(value) => Scalar::Boolean(value),
        Stored::Integer(value) => Scalar::Integer(value),
        Stored::Real(value) => Scalar::Real(value.get()),
        Stored::Text(value) => Scalar::Text(value.to_owned()),
    }
}

fn decode(
    row: &Row<'_>,
    source: usize,
    spec: &SourceSpec,
    deadline: &Deadline,
) -> rusqlite::Result<Result<Change, Error>> {
    let invalid = || function_error("invalid watch source value");
    if let Err(error) = deadline.check() {
        return Ok(Err(error));
    }
    let values = cells(row, spec, |cell| match cell {
        Stored::Null => Value::Null,
        Stored::Bool(value) => Value::Bool(value),
        Stored::Integer(value) => Value::Integer(value),
        Stored::Real(value) => Value::Real(value),
        Stored::Text(value) => Value::Text(Rc::from(value)),
    })?
    .ok_or_else(invalid)?;
    let Some(Value::Text(id)) = values.get(spec.primary_key) else {
        return Err(invalid());
    };
    Ok(Ok(Change {
        source,
        id: id.clone(),
        current: Some(values.into()),
    }))
}

/// Compares a cell of the seed with SQLite's cell.
pub(super) fn same(value: &Value, expected: &Scalar, sum: bool) -> bool {
    match (value, expected) {
        (Value::Null, Scalar::Null) => true,
        (Value::Bool(a), Scalar::Boolean(b)) => a == b,
        (Value::Integer(a), Scalar::Integer(b)) => a == b,
        (Value::Real(a), Scalar::Real(b)) => {
            let a = a.get();
            // SQLite's compensated sum depends on the scan order.
            a.to_bits() == b.to_bits() || sum && near(a, *b)
        }
        (Value::Text(a), Scalar::Text(b)) => a.as_ref() == b,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ivm_plan::execute::Real;

    #[test]
    fn a_step_has_the_scaled_work_of_the_seed() {
        const MIB: usize = 1 << 20;
        let memory = 1024 * MIB;
        assert_eq!(scratch(0, 0, 0, memory), 64 * MIB);
        assert_eq!(scratch(50 * MIB, 10, 30, memory), 600 * MIB);
        assert_eq!(scratch(100 * MIB, 10, 1, memory), 64 * MIB);
        assert_eq!(scratch(usize::MAX, 1, 3, memory), memory);
        // The floor does not depend on the memory of the watches.
        assert_eq!(scratch(10 * MIB, 1, 1, MIB), 64 * MIB);
    }

    #[test]
    fn only_a_sum_of_reals_may_differ_a_little_from_sqlite() {
        let value = Value::Real(Real::new(1.0).unwrap());
        let near = Scalar::Real(1.0_f64.next_up());
        assert!(same(&value, &near, true));
        assert!(!same(&value, &near, false));
        assert!(!same(&value, &Scalar::Real(1.0 + 1e-11), true));
    }

    #[test]
    fn a_passed_deadline_does_not_hide_a_failure_of_the_evaluator() {
        let deadline = Deadline::start(Some(Duration::ZERO));
        assert!(deadline.expired());
        assert!(deadline.why(Failure::Storage("broken".into())).is_err());
        assert_eq!(deadline.why(Failure::Work).unwrap(), Why::Time);
    }
}
