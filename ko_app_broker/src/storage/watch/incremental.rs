use std::collections::{BTreeMap, BTreeSet, btree_set};
use std::rc::Rc;
use std::time::{Duration, Instant};

use rusqlite::{Row, Rows, types::ValueRef};

use crate::ivm::Error;
use crate::ivm_plan::{
    INTEGERS, Kind, SourceSpec,
    execute::{Change, Edits, Executable, Limits, Live, Real, Value, near},
};

use super::super::{
    function_error,
    sql::{Projection, QueryContext, QueryError, QueryResult, Scalar, Statement},
};
use super::{
    WatchStats,
    dirty::{DirtyKeys, Image},
    near_tie,
    sqlite::source_specs,
};

/// The plan reads the same tables as SQLite, and each column that SQLite reported.
pub(super) fn covers(plan: &[SourceSpec], reported: &BTreeMap<String, BTreeSet<String>>) -> bool {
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
    reads: Option<&BTreeMap<String, BTreeSet<String>>>,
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
}

impl Incremental {
    pub(super) fn seed(
        context: &QueryContext<'_, '_>,
        statement: &Statement,
        oracle: &QueryResult,
        available: usize,
        stats: &mut WatchStats,
    ) -> rusqlite::Result<Option<Self>> {
        if !context.is_utf8()? {
            return Ok(None);
        }
        let Some(params) = statement
            .params
            .iter()
            .map(value)
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(None);
        };
        let specs = source_specs(context.definitions());
        let limits = Limits {
            retained_bytes: available.min(Limits::default().retained_bytes),
            ..Limits::default()
        };
        let Some(executable) = Executable::compile(&statement.sql, &params, &specs, limits) else {
            return Ok(None);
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
        if executable.columns() != oracle.columns {
            return Ok(None);
        }
        let reads = context.reads(statement).map_err(QueryError::into_sql)?;
        if !accepts(&sources, reads.as_ref(), stats) {
            return Ok(None);
        }
        let approximate = executable.approximate().to_vec();
        let Some(live) = read_changes(
            context,
            &sources,
            None,
            &mut WatchStats::default(),
            |changes| executable.seed(changes),
        )?
        else {
            return Ok(None);
        };
        let len = live.rows().count();
        let strict = len == oracle.rows.len()
            && live.rows().zip(&oracle.rows).all(|((_, row), expected)| {
                row.len() == expected.len()
                    && row
                        .iter()
                        .zip(expected)
                        .zip(&approximate)
                        .all(|((value, expected), &sum)| same(value, expected, sum))
            });
        if !strict {
            let near_tie = live.candidates().is_some_and(|candidates| {
                let rows = candidates
                    .rows
                    .iter()
                    .map(|candidate| (&*candidate.row, candidate.optional))
                    .collect::<Vec<_>>();
                near_tie::accepts(
                    &rows,
                    |i, j| candidates.precedes(i, j),
                    candidates.window,
                    &oracle.rows,
                    &approximate,
                )
            });
            if !near_tie {
                return Ok(None);
            }
        }
        let incremental = Self { sources, live };
        if incremental.retained_bytes() > available {
            return Ok(None);
        }
        if !strict {
            stats.near_ties = stats.near_ties.saturating_add(1);
        }
        Ok(Some(incremental))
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
        stats: &mut WatchStats,
    ) -> rusqlite::Result<Option<(Self, Edits)>> {
        let Self { sources, live } = self;
        let result = match context {
            Some(context) => read_changes(context, &sources, Some(dirty), stats, |changes| {
                live.step(changes)
            })?,
            None => {
                let mut budget = Budget::new();
                let changes = dirty
                    .images()
                    .map(|(slot, id, image)| budget.direct(slot, id, image, stats));
                live.step_with_mode(changes, dirty.batch_mode()).ok()
            }
        };
        Ok(result.map(|(live, edits)| (Self { sources, live }, edits)))
    }

    pub(super) fn retained_bytes(&self) -> usize {
        self.sources
            .iter()
            .fold(self.live.retained_bytes(), |bytes, source| {
                source.columns.iter().fold(
                    bytes.saturating_add(128).saturating_add(source.name.len()),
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

#[derive(Debug)]
struct Budget {
    rows: usize,
    bytes: usize,
    start: Instant,
}

impl Budget {
    fn new() -> Self {
        let limits = Limits::default();
        Self {
            rows: limits.input_rows,
            bytes: limits.scratch_bytes,
            start: Instant::now(),
        }
    }

    fn direct(
        &mut self,
        slot: usize,
        id: &Rc<str>,
        image: &Image,
        stats: &mut WatchStats,
    ) -> Result<Change, Error> {
        self.spend(image.bytes)?;
        stats.direct_rows = stats.direct_rows.saturating_add(1);
        Ok(Change {
            source: slot,
            id: id.clone(),
            current: image.current.clone(),
        })
    }

    fn expired(&self) -> bool {
        self.start.elapsed() >= Duration::from_secs(2)
    }

    fn spend(&mut self, bytes: usize) -> Result<(), Error> {
        if self.expired() {
            return Err(Error::WorkLimit);
        }
        self.rows = self.rows.checked_sub(1).ok_or(Error::WorkLimit)?;
        self.bytes = self.bytes.checked_sub(bytes).ok_or(Error::WorkLimit)?;
        Ok(())
    }
}

fn read_changes<T>(
    context: &QueryContext<'_, '_>,
    sources: &[SourceSpec],
    dirty: Option<&DirtyKeys>,
    stats: &mut WatchStats,
    consume: impl FnOnce(&mut dyn Iterator<Item = Result<Change, Error>>) -> Result<T, Error>,
) -> rusqlite::Result<Option<T>> {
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
        let mut budget = Budget::new();
        let mut slot = 0_usize;
        let mut storage_error = None;
        let mut changes = std::iter::from_fn(|| {
            loop {
                let cursor = cursors.get_mut(slot)?;
                let spec = sources.get(slot)?;
                let next = match cursor {
                    Cursor::Scan(rows) => rows.next().and_then(|row| {
                        row.map(|row| decode(row, slot, spec, &mut budget))
                            .transpose()
                    }),
                    Cursor::Keys(stmt, keys, dirty) => keys
                        .next()
                        .map(|key| {
                            if let Some((id, image)) = dirty.image(slot, key) {
                                return Ok(budget.direct(slot, id, image, stats));
                            }
                            let stmt = stmt
                                .as_mut()
                                .ok_or_else(|| function_error("missing watch projection"))?;
                            if budget.expired() {
                                return Ok(Err(Error::WorkLimit));
                            }
                            stats.key_probes = stats.key_probes.saturating_add(1);
                            let mut rows = stmt.query([key])?;
                            if let Some(row) = rows.next()? {
                                let decoded = decode(row, slot, spec, &mut budget)?;
                                if decoded
                                    .as_ref()
                                    .is_ok_and(|change| change.id.as_ref() != key)
                                    || rows.next()?.is_some()
                                {
                                    return Err(function_error("invalid watch projection key"));
                                }
                                Ok(decoded)
                            } else {
                                Ok(budget.spend(128_usize.saturating_add(key.len())).map(|()| {
                                    Change {
                                        source: slot,
                                        id: Rc::from(key.as_str()),
                                        current: None,
                                    }
                                }))
                            }
                        })
                        .transpose(),
                    Cursor::Empty => Ok(None),
                };
                match next {
                    Ok(Some(item)) => return Some(item),
                    Ok(None) => slot = slot.saturating_add(1),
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
            None => Ok(result.ok()),
        }
    })
}

fn decode(
    row: &Row<'_>,
    source: usize,
    spec: &SourceSpec,
    budget: &mut Budget,
) -> rusqlite::Result<Result<Change, Error>> {
    let invalid = || function_error("invalid watch source value");
    let mut bytes = 128_usize;
    for index in 0..spec.columns.len() {
        let text = match row.get_ref(index)? {
            ValueRef::Text(text) => text.len(),
            _ => 0,
        };
        bytes = bytes.saturating_add(64).saturating_add(text);
    }
    if let Err(error) = budget.spend(bytes) {
        return Ok(Err(error));
    }
    let values = spec
        .columns
        .iter()
        .enumerate()
        .map(|(index, column)| {
            Ok(match (row.get_ref(index)?, column.kind) {
                (ValueRef::Null, _) if column.nullable => Value::Null,
                (ValueRef::Integer(n @ (0 | 1)), Kind::Bool) => Value::Bool(n == 1),
                (ValueRef::Integer(n), Kind::Integer) if INTEGERS.contains(&n) => Value::Integer(n),
                (ValueRef::Real(n), Kind::Real) => Value::Real(Real::new(n).ok_or_else(invalid)?),
                (ValueRef::Text(text), Kind::Text) => {
                    Value::Text(Rc::from(std::str::from_utf8(text).map_err(|_| invalid())?))
                }
                _ => return Err(invalid()),
            })
        })
        .collect::<rusqlite::Result<Vec<_>>>()?;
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
    fn only_a_sum_of_reals_may_differ_a_little_from_sqlite() {
        let value = Value::Real(Real::new(1.0).unwrap());
        let near = Scalar::Real(1.0_f64.next_up());
        assert!(same(&value, &near, true));
        assert!(!same(&value, &near, false));
        assert!(!same(&value, &Scalar::Real(1.0 + 1e-11), true));
    }
}
