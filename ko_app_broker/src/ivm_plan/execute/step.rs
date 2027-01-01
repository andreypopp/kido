use std::collections::BTreeSet;
use std::time::Instant;

use super::sort::{Rows, SortKey, charge_groups, sum_value};
use super::{
    Aggregation, Aggregator, CACHE_ROW_BYTES, Change, Clock, Column, Consumer, Delta, Edits, Error,
    Failure, Field, Filters, Form, INDEX_KEY_BYTES, INDEX_ROW_BYTES, INPUT_DELTA_BYTES, Input,
    JOIN_STAGE_BYTES, Key, Limits, Live, Operator, Projection, Put, Row, SET_ROW_BYTES,
    SINK_ROW_BYTES, Seen, SetNode, Sorted, Stream, Value, allocate_key, chain, charge, spend,
    text_len,
};
use crate::ivm::{self, Batch, BatchBuilder, BatchMode, JoinIndex, JoinSide, Snapshot, join_sides};
use crate::ivm_plan::logical::Cell;
use crate::ivm_plan::scalar::{ScalarError, Scalars};

/// The work of one call of a program, apart from the bytes of its values.
const EVALUATION_WORK: usize = 256;

/// The parts of a step that the benchmark times.
#[derive(Clone, Copy)]
pub(super) enum Part {
    Scan,
    Join,
    Node,
    Sink,
    /// `Ordered::step` of the sink, apart from the rest of it.
    Ordered,
    Edits,
}

#[cfg(not(test))]
fn mark(_: Part) {}

#[cfg(test)]
use clock::mark;

/// Every charge of one step. A node charges before it does the work.
pub(super) struct Ledger {
    pub(super) scratch: usize,
    pub(super) retained: Delta,
    pub(super) used: usize,
    pub(super) limits: Limits,
    pub(super) clock: Clock,
    pub(super) scalars: Option<Box<dyn Scalars>>,
    /// Why the evaluator failed.
    pub(super) failed: Option<Failure>,
}

impl Ledger {
    pub(super) fn spend(&mut self, cost: usize) -> Result<(), ivm::Error> {
        self.clock.tick()?;
        spend(&mut self.scratch, cost)
    }

    /// The values of a program for one row, or `None` if its filter drops it.
    pub(super) fn compute(
        &mut self,
        program: usize,
        seen: &mut [Seen],
        args: &[&Value],
    ) -> Result<Option<Vec<Value>>, ivm::Error> {
        let bytes = args.iter().map(|arg| text_len(arg));
        self.spend(bytes.fold(EVALUATION_WORK, usize::saturating_add))?;
        let scalars = self.scalars.as_mut().ok_or(ivm::Error::InvalidValue)?;
        let mut values = Vec::with_capacity(seen.len());
        match scalars.eval(program, args, &mut self.scratch, &mut values) {
            Ok(true) => {
                for (seen, value) in seen.iter_mut().zip(&values) {
                    seen.see(value)?;
                }
                Ok(Some(values))
            }
            Ok(false) => Ok(None),
            Err(error) => Err(self.fail(error)),
        }
    }

    /// The rows of a program with a table function.
    pub(super) fn expand(
        &mut self,
        program: usize,
        args: &[&Value],
    ) -> Result<Vec<Vec<Value>>, ivm::Error> {
        let bytes = args.iter().map(|arg| text_len(arg));
        self.spend(bytes.fold(EVALUATION_WORK, usize::saturating_add))?;
        let scalars = self.scalars.as_mut().ok_or(ivm::Error::InvalidValue)?;
        scalars
            .rows(program, args, &mut self.scratch)
            .map_err(|error| self.fail(error))
    }

    fn fail(&mut self, error: ScalarError) -> ivm::Error {
        self.failed = Some(match error {
            ScalarError::Evaluation => Failure::Value(ivm::Error::InvalidValue),
            ScalarError::Budget => Failure::Work,
            ScalarError::Deadline => Failure::Time,
            ScalarError::Storage(error) => Failure::Storage(error.to_string()),
        });
        ivm::Error::InvalidValue
    }

    /// The retained bytes if the step ended now, without the limit.
    fn working(&mut self) -> Result<usize, ivm::Error> {
        self.retained.apply(self.used, usize::MAX)
    }

    /// Fails when the change needs the rows that are over the retained limit.
    fn spend_overdraft(
        &mut self,
        available: &mut usize,
        overdraft: usize,
    ) -> Result<(), ivm::Error> {
        spend(available, overdraft).inspect_err(|_| self.retained.full |= overdraft > 0)
    }
}

impl Filters {
    pub(super) fn is_empty(&self) -> bool {
        self.equal.is_empty() && self.terms.is_empty() && self.program.is_none()
    }

    /// The computed cells of a tuple, or `None` if a condition drops it.
    pub(super) fn apply(
        &mut self,
        rows: Rows<'_>,
        ledger: &mut Ledger,
    ) -> Result<Option<Vec<Value>>, ivm::Error> {
        ledger.spend(self.cost)?;
        for &(left, right) in &self.equal {
            let left = rows.get(left)?;
            if matches!(left, Value::Null) || left != rows.get(right)? {
                return Ok(None);
            }
        }
        for filter in &self.terms {
            if !filter.matches(&mut |atom| Ok(atom.test.accepts(rows.get(atom.column)?)))? {
                return Ok(None);
            }
        }
        let Some(program) = &mut self.program else {
            return Ok(Some(Vec::new()));
        };
        let args = program
            .args
            .iter()
            .map(|&column| rows.get(column))
            .collect::<Result<Vec<_>, _>>()?;
        ledger.compute(program.program, &mut program.seen, &args)
    }
}

/// The tuples that an aggregate reads in one step.
trait Feed {
    fn each(
        self,
        ledger: &mut Ledger,
        visit: impl FnMut(Rows<'_>, i64, &mut Ledger) -> Result<(), ivm::Error>,
    ) -> Result<(), ivm::Error>;
}

impl Feed for &Stream {
    fn each(
        self,
        ledger: &mut Ledger,
        mut visit: impl FnMut(Rows<'_>, i64, &mut Ledger) -> Result<(), ivm::Error>,
    ) -> Result<(), ivm::Error> {
        for (rows, weight) in self.tuples() {
            visit(rows, weight, ledger)?;
        }
        Ok(())
    }
}

/// A left side that already has the change of the step. The pairs are then
/// `dL x R_old + L_new x dR`, with no term for both changes that cancels.
struct Advanced<'a>(&'a mut JoinIndex<Value, Row>);

impl JoinSide<Value, Row, ivm::Error> for Advanced<'_> {
    fn snapshot(&self) -> Snapshot {
        Snapshot::After
    }

    fn read(
        &mut self,
        key: &Value,
        push: &mut dyn FnMut(&Row, i64) -> Result<(), ivm::Error>,
    ) -> Result<(), ivm::Error> {
        self.0.read(key, push)
    }
}

/// Applies a delta to an index and charges the keys that it adds or removes.
fn apply_keys(
    index: &mut JoinIndex<Value, Row>,
    delta: &Batch<(Value, Row)>,
    retained: &mut Delta,
) -> Result<(), ivm::Error> {
    let holds = |index: &mut JoinIndex<Value, Row>, key: &Value| {
        index.read(key, &mut |_, _| Err(())).is_err()
    };
    // A key can appear only if its weights sum to more than zero, and vanish
    // only if they sum to less: an update that keeps its key needs no lookup.
    let mut keys: Vec<(&Value, i64)> = Vec::new();
    for ((key, _), weight) in delta.iter() {
        match keys.last_mut() {
            Some((last, sum)) if *last == key => {
                *sum = sum.checked_add(weight).ok_or(ivm::Error::Overflow)?;
            }
            _ => keys.push((key, weight)),
        }
    }
    keys.retain(|&(key, sum)| sum < 0 || sum > 0 && !holds(index, key));
    index.apply_delta(delta)?;
    for (key, sum) in keys {
        if sum > 0 || !holds(index, key) {
            retained.record(sum.signum(), charge([key], INDEX_KEY_BYTES, 1)?)?;
        }
    }
    Ok(())
}

/// The change of a pair join, pair by pair. A pair can come in parts with
/// opposite weights.
struct Joined<'a> {
    left: &'a mut JoinIndex<Value, Row>,
    right: &'a mut JoinIndex<Value, Row>,
    deltas: [Batch<(Value, Row)>; 2],
    /// The rows of both deltas.
    rows: usize,
}

impl Feed for Joined<'_> {
    fn each(
        self,
        ledger: &mut Ledger,
        mut visit: impl FnMut(Rows<'_>, i64, &mut Ledger) -> Result<(), ivm::Error>,
    ) -> Result<(), ivm::Error> {
        let [left, right] = &self.deltas;
        let mut space = ledger.scratch;
        let stage = self
            .rows
            .checked_mul(JOIN_STAGE_BYTES)
            .ok_or(ivm::Error::Overflow)?;
        spend(&mut space, stage)?;
        // An error from here on leaves a part of the change in the indexes; the
        // step drops them.
        apply_keys(self.left, left, &mut ledger.retained)?;
        let advanced = &mut Advanced(self.left);
        join_sides(left, right, advanced, self.right, |l, r, weight| {
            let weight = i64::try_from(weight).map_err(|_| ivm::Error::Overflow)?;
            visit(Rows::Pair(l, r), weight, ledger)
        })?;
        apply_keys(self.right, right, &mut ledger.retained)?;
        let released = self
            .rows
            .checked_mul(INPUT_DELTA_BYTES)
            .ok_or(ivm::Error::Overflow)?;
        ledger.scratch = ledger
            .scratch
            .checked_add(released)
            .ok_or(ivm::Error::Overflow)?;
        Ok(())
    }
}

fn phase(seed: bool, flush: bool) -> Phase {
    match (seed, flush) {
        (_, true) => Phase::Flush,
        (true, false) => Phase::Seed,
        (false, false) => Phase::Change,
    }
}

/// What an aggregate does in a step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Change,
    Seed,
    /// Gives the output of rows that a seed kept.
    Flush,
}

impl Aggregation {
    fn step(
        &mut self,
        input: impl Feed,
        ledger: &mut Ledger,
        sink_cost: usize,
        mode: BatchMode,
        phase: Phase,
    ) -> Result<Batch<Sorted>, ivm::Error> {
        let Self {
            filters,
            keys,
            aggregator,
            having,
            program,
            outputs,
            sort,
            input_cost,
            state_cost,
        } = self;
        let mut projected =
            BatchBuilder::new(mode, sink_cost.checked_div(4).ok_or(ivm::Error::Overflow)?)?;
        let key = |rows: Rows<'_>| {
            keys.iter()
                .map(|&column| rows.get(column).cloned())
                .collect::<Result<Row, _>>()
        };
        let mut emit = |ledger: &mut Ledger,
                        key: &Row,
                        count: i64,
                        metric: &dyn Fn(usize) -> Result<Value, ivm::Error>,
                        weight: i64| {
            ledger
                .retained
                .record(weight, charge(key.iter(), *state_cost, 2)?)?;
            let group = |field| match field {
                Field::Key(index) => key.get(index).cloned().ok_or(ivm::Error::InvalidGroupKey),
                Field::Count => Ok(Value::Integer(count)),
                Field::Metric(index) => metric(index),
                Field::Computed(_) => Err(ivm::Error::InvalidGroupKey),
            };
            for filter in having.iter() {
                if !filter.matches(&mut |atom| Ok(atom.test.accepts(&group(atom.column)?)))? {
                    return Ok::<_, ivm::Error>(());
                }
            }
            let cells = match program {
                Some(program) => {
                    let args = program
                        .args
                        .iter()
                        .map(|&field| group(field))
                        .collect::<Result<Vec<_>, _>>()?;
                    let args: Vec<_> = args.iter().collect();
                    match ledger.compute(program.program, &mut program.seen, &args)? {
                        Some(cells) => cells,
                        None => return Ok(()),
                    }
                }
                None => Vec::new(),
            };
            let read = |field| match field {
                Field::Computed(index) => {
                    cells.get(index).cloned().ok_or(ivm::Error::InvalidGroupKey)
                }
                field => group(field),
            };
            let row = outputs
                .iter()
                .copied()
                .map(read)
                .collect::<Result<Row, _>>()?;
            projected.add((SortKey::new(sort, read)?, row), weight)
        };
        let global = keys.is_empty();
        match aggregator {
            Aggregator::Single { sum, state } => {
                let mut delta = BatchBuilder::new(mode, *input_cost)?;
                input.each(ledger, |rows, weight, ledger| {
                    let Some(cells) = filters.apply(rows, ledger)? else {
                        return Ok(());
                    };
                    let tuple = rows;
                    let rows = tuple.with(&cells);
                    ledger.spend(*input_cost)?;
                    let key = key(rows)?;
                    let value = match *sum {
                        Some(column) => sum_value(rows.get(column)?)?,
                        None => None,
                    };
                    delta.add((key, value), weight)
                })?;
                let delta = delta.finish()?;
                charge_groups(
                    delta.iter().map(|((key, _), _)| key),
                    global,
                    &mut ledger.scratch,
                    sink_cost,
                )?;
                for ((key, totals), weight) in state.step(&delta)?.iter() {
                    let sum = totals.sum.map_or(Value::Null, Value::Integer);
                    emit(ledger, key, totals.count, &|_| Ok(sum.clone()), weight)?;
                }
            }
            Aggregator::Multi { state, .. } if phase == Phase::Flush => {
                let output = state.flush(&mut ledger.retained)?;
                for _ in output.iter() {
                    ledger.spend(sink_cost)?;
                }
                for ((key, totals), weight) in output.iter() {
                    let metric = |index: usize| {
                        let (count, value) = totals
                            .metrics
                            .get(index)
                            .ok_or(ivm::Error::InvalidGroupKey)?;
                        Ok(state.value(index, *count, value))
                    };
                    ledger.spend(state.list_bytes(totals))?;
                    emit(ledger, key, totals.count, &metric, weight)?;
                }
            }
            Aggregator::Multi {
                metrics,
                read,
                state,
            } => {
                use super::multi_group::Aggregate;
                let mut delta = BatchBuilder::new(mode, *input_cost)?;
                input.each(ledger, |rows, weight, ledger| {
                    let Some(cells) = filters.apply(rows, ledger)? else {
                        return Ok(());
                    };
                    let tuple = rows;
                    let rows = tuple.with(&cells);
                    ledger.spend(*input_cost)?;
                    let key = key(rows)?;
                    let values = metrics
                        .iter()
                        .map(|&(column, kind)| {
                            let value = rows.get(column)?;
                            Ok(match kind {
                                // The groups check the type of a sum.
                                Aggregate::Sum(_) | Aggregate::RealSum(_) | Aggregate::Mixed(_) => {
                                    value.clone()
                                }
                                Aggregate::Count if matches!(value, Value::Null) => Value::Null,
                                Aggregate::Count => Value::Integer(0),
                                Aggregate::Extreme(_)
                                | Aggregate::Distinct
                                | Aggregate::List(_) => {
                                    let work = text_len(value)
                                        .checked_mul(16)
                                        .ok_or(ivm::Error::Overflow)?;
                                    ledger.spend(work)?;
                                    value.clone()
                                }
                            })
                        })
                        .chain(read.iter().map(|&column| rows.get(column).cloned()))
                        .collect::<Result<Vec<_>, ivm::Error>>()?;
                    let listed = values.iter().skip(metrics.len());
                    ledger.spend(listed.map(text_len).fold(0, usize::saturating_add))?;
                    delta.add((key, values), weight)
                })?;
                let delta = delta.finish()?;
                charge_groups(
                    delta.iter().map(|((key, _), _)| key),
                    global,
                    &mut ledger.scratch,
                    sink_cost,
                )?;
                let budget = (ledger.used, ledger.limits.retained_bytes);
                let seed = phase == Phase::Seed;
                let output = state.step(&delta, seed, &mut ledger.retained, budget)?;
                for ((key, totals), weight) in output.iter() {
                    let metric = |index: usize| {
                        let (count, value) = totals
                            .metrics
                            .get(index)
                            .ok_or(ivm::Error::InvalidGroupKey)?;
                        Ok(state.value(index, *count, value))
                    };
                    ledger.spend(state.list_bytes(totals))?;
                    emit(ledger, key, totals.count, &metric, weight)?;
                }
            }
        }
        projected.finish()
    }

    pub(super) fn pending(&self) -> bool {
        matches!(&self.aggregator, Aggregator::Multi { state, .. } if state.pending())
    }

    fn global(&self) -> bool {
        self.keys.is_empty()
    }
}

impl Projection {
    fn step(
        &mut self,
        input: impl Feed,
        ledger: &mut Ledger,
        sink_cost: usize,
        mode: BatchMode,
    ) -> Result<Batch<Sorted>, ivm::Error> {
        let mut projected =
            BatchBuilder::new(mode, sink_cost.checked_div(4).ok_or(ivm::Error::Overflow)?)?;
        input.each(ledger, |rows, weight, ledger| {
            let Some(cells) = self.filters.apply(rows, ledger)? else {
                return Ok(());
            };
            let tuple = rows;
            let rows = tuple.with(&cells);
            ledger.spend(sink_cost)?;
            let row = self
                .outputs
                .iter()
                .map(|&column| rows.get(column).cloned())
                .collect::<Result<Row, _>>()?;
            let sort = SortKey::new(&self.sort, |column| rows.get(column).cloned())?;
            projected.add((sort, row), weight)
        })?;
        projected.finish()
    }
}

impl SetNode {
    /// The change of the output for the changes of the inputs.
    fn step(&mut self, sides: Vec<Batch<Row>>, ledger: &mut Ledger) -> Result<Batch<Row>, Error> {
        let mut mapped = Vec::new();
        // UNION ALL has one output for all inputs, the others one side each.
        let mut rows = BatchBuilder::new(BatchMode::Tree, INPUT_DELTA_BYTES)?;
        for (side, cells) in sides.iter().zip(&self.cells) {
            for (row, weight) in side.iter() {
                let row = cells
                    .iter()
                    .map(|&cell| match cell {
                        Cell::Column(at) => row.get(at).cloned().ok_or(Error::InvalidValue),
                        Cell::Null => Ok(Value::Null),
                        Cell::Arm(arm) => Ok(Value::Integer(arm)),
                    })
                    .collect::<Result<Row, _>>()?;
                for (seen, value) in self.seen.iter_mut().zip(row.iter()) {
                    seen.see(value)?;
                }
                ledger.spend(charge(row.iter(), SET_ROW_BYTES, 1)?)?;
                rows.add(row, weight)?;
            }
            if self.state.is_some() {
                let empty = BatchBuilder::new(BatchMode::Tree, INPUT_DELTA_BYTES)?;
                mapped.push(std::mem::replace(&mut rows, empty).finish()?);
            }
        }
        let Some(state) = &mut self.state else {
            return rows.finish();
        };
        let [left, right] = mapped.as_slice() else {
            return Err(Error::InvalidValue);
        };
        // The state keeps one entry for a row, also one that no output has.
        let rows: BTreeSet<&Row> = left
            .iter()
            .chain(right.iter())
            .map(|(row, _)| row)
            .collect();
        let held: Vec<bool> = rows.iter().map(|row| state.holds(row)).collect();
        let output = state.step(left, right)?;
        for (row, held) in rows.into_iter().zip(held) {
            if state.holds(row) != held {
                let weight = if held { -1 } else { 1 };
                ledger
                    .retained
                    .record(weight, charge(row.iter(), SET_ROW_BYTES, 1)?)?;
            }
        }
        Ok(output)
    }
}

/// The row of a source that keeps no cache, with its filters and its program.
pub(super) fn source_row(
    spec: &mut Input,
    row: Row,
    ledger: &mut Ledger,
) -> Result<Option<Row>, ivm::Error> {
    ledger.spend(spec.filter_cost.saturating_add(INPUT_DELTA_BYTES))?;
    if !spec.filters.iter().all(|atom| {
        row.get(atom.column)
            .is_some_and(|value| atom.test.accepts(value))
    }) {
        return Ok(None);
    }
    let Some(program) = &mut spec.program else {
        return Ok(Some(row));
    };
    let args = program
        .args
        .iter()
        .map(|&at| row.get(at).ok_or(ivm::Error::InvalidValue))
        .collect::<Result<Vec<_>, _>>()?;
    let cells = ledger.compute(program.program, &mut program.seen, &args)?;
    Ok(cells.map(|cells| row.iter().cloned().chain(cells).collect()))
}

/// The delta of a nested plan as the rows of a source, with its filters and
/// its program. A join keeps them, so it pays for their memory.
fn source_rows(
    spec: &mut Input,
    form: Form,
    delta: &Batch<Sorted>,
    ledger: &mut Ledger,
) -> Result<Batch<Row>, ivm::Error> {
    let mut rows = BatchBuilder::new(BatchMode::Tree, INPUT_DELTA_BYTES)?;
    for ((_, row), weight) in delta.iter() {
        let Some(row) = source_row(spec, row.clone(), ledger)? else {
            continue;
        };
        if matches!(form, Form::Chain) {
            let fixed = INDEX_KEY_BYTES
                .checked_add(INDEX_ROW_BYTES)
                .ok_or(ivm::Error::Overflow)?;
            ledger
                .retained
                .record(weight, charge(row.iter(), fixed, 1)?)?;
            chain::charge_input(&mut ledger.scratch, &row)?;
        }
        rows.add(row, weight)?;
    }
    rows.finish()
}

/// The finished deltas of the two sides of a join.
fn keyed(left: &mut Stream, right: &mut Stream) -> Result<[Batch<(Value, Row)>; 2], ivm::Error> {
    let (Stream::CollectKeyed(left), Stream::CollectKeyed(right)) =
        (std::mem::take(left), std::mem::take(right))
    else {
        return Err(ivm::Error::InvalidValue);
    };
    Ok([left.finish()?, right.finish()?])
}

/// The mode of a node by the entries of its input delta: one changed key can
/// give it very many. A step which is sorted by its dirty keys stays so.
fn node_mode<T>(step: BatchMode, entries: impl Iterator<Item = T>) -> BatchMode {
    match step {
        BatchMode::Sorted => step,
        // The rule asks for no more than this.
        BatchMode::Tree => BatchMode::for_dirty_keys(entries.take(64).count()),
    }
}

impl Live {
    /// The result limits are those of the wire, so they count the rows that
    /// are visible. The wire itself checks the bytes of a window.
    pub(super) fn check_result(&self) -> Result<(), ivm::Error> {
        let limits = self.plan.limits;
        let prefix = self.plan.prefix.as_ref();
        let rows = prefix.map_or(self.result_rows, |prefix| prefix.shows(self.result_rows));
        let cells = rows
            .checked_mul(self.plan.columns.len())
            .ok_or(ivm::Error::Overflow)?;
        if rows > limits.result_rows
            || cells > limits.result_cells
            || prefix.is_none() && self.result_bytes > limits.result_bytes
        {
            return Err(ivm::Error::WorkLimit);
        }
        Ok(())
    }

    pub fn rows(&self) -> impl Iterator<Item = (Key, &Row)> {
        let prefix = self.plan.prefix.as_ref();
        self.ordered
            .iter()
            .skip(prefix.map_or(0, |prefix| prefix.offset))
            .take(prefix.map_or(usize::MAX, |prefix| prefix.limit))
            .filter_map(move |(sort, (key, row))| match prefix {
                Some(prefix) => prefix.key(sort).map(|key| (key, row)),
                None => Some((*key, row)),
            })
    }

    pub fn retained_bytes(&self) -> usize {
        self.retained
    }

    /// The highest row key that the plan has given.
    pub fn last_key(&self) -> u64 {
        self.next_key
    }

    /// All rows in their order, the hidden ones also, each with whether the
    /// statement's order does not tell it from the row before it.
    pub fn tied_rows(&self) -> impl Iterator<Item = (bool, &[Value])> {
        let mut previous: Option<&SortKey> = None;
        self.ordered.iter().map(move |(sort, (_, row))| {
            let tied = previous.is_some_and(|previous| previous.ties(sort, self.plan.ties));
            previous = Some(sort);
            (tied, &**row)
        })
    }

    /// The offset and the limit.
    pub fn window(&self) -> (usize, usize) {
        let prefix = self.plan.prefix.as_ref();
        prefix.map_or((0, usize::MAX), |prefix| (prefix.offset, prefix.limit))
    }

    pub fn unwindowed(&self) -> Option<&str> {
        self.plan.unwindowed.as_deref()
    }

    /// The rows that the plan holds of its sources.
    pub fn source_rows(&self) -> usize {
        self.cache.iter().map(|rows| rows.len()).sum()
    }

    /// The work of the last step or portion, in the units of the scratch limit.
    pub fn work(&self) -> usize {
        self.work
    }

    /// The limits of the steps from now on.
    pub fn set_limits(
        &mut self,
        retained_bytes: usize,
        scratch_bytes: usize,
        deadline: Option<Instant>,
    ) {
        self.plan.set_deadline(deadline);
        self.plan.limits.retained_bytes = retained_bytes;
        self.plan.limits.scratch_bytes = scratch_bytes;
    }

    pub fn step(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
    ) -> Result<(Self, Edits), ivm::Error> {
        self.step_with_mode(changes, BatchMode::Tree)
    }

    /// A step that names the reason of its failure.
    pub(crate) fn try_step(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        mode: BatchMode,
    ) -> Result<(Self, Edits), Failure> {
        self.apply(changes, false, mode)
    }

    pub(crate) fn step_with_mode(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        mode: BatchMode,
    ) -> Result<(Self, Edits), ivm::Error> {
        self.apply(changes, false, mode).map_err(Failure::into_ivm)
    }

    /// Runs one step. Any error drops the whole state.
    pub(super) fn apply(
        mut self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        seed: bool,
        mode: BatchMode,
    ) -> Result<(Self, Edits), Failure> {
        let limits = self.plan.limits;
        let mut ledger = Ledger {
            scratch: limits.scratch_bytes,
            retained: Delta::default(),
            used: self.retained,
            limits,
            clock: Clock::new(self.plan.deadline),
            scalars: self.plan.scalars.take(),
            failed: None,
        };
        let result = self.operate(changes, seed, mode, &mut ledger);
        self.plan.scalars = ledger.scalars.take();
        if let Some(failure) = ledger.failed.take() {
            return Err(failure);
        }
        match result {
            Ok(edits) => {
                // A part of the rows of a seed can show rows that the whole
                // does not, so a seed checks its result when it has all rows.
                if !seed {
                    self.check_result()
                        .map_err(|_| Failure::Value(ivm::Error::WorkLimit))?;
                }
                self.work = limits.scratch_bytes.saturating_sub(ledger.scratch);
                Ok((self, edits))
            }
            Err(_) if ledger.clock.passed => Err(Failure::Time),
            Err(_) if ledger.retained.full => Err(Failure::Memory),
            Err(error) => Err(error.into()),
        }
    }

    fn operate(
        &mut self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        seed: bool,
        mode: BatchMode,
        ledger: &mut Ledger,
    ) -> Result<Edits, ivm::Error> {
        let join_deltas = self.scan(changes, seed, mode, ledger)?;
        mark(Part::Scan);
        self.run(ledger, join_deltas, seed, mode)?;
        let delta = match self.streams.last_mut().map(std::mem::take) {
            Some(Stream::Sorted(delta)) => delta,
            Some(Stream::Empty) => Batch::new(),
            _ => return Err(ivm::Error::InvalidValue),
        };
        self.sink(&delta, ledger, seed, mode)
    }

    /// Moves the rows of the changed ids through the scans into their streams.
    /// Returns the number of rows that reach a pair join.
    fn scan(
        &mut self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        seed: bool,
        mode: BatchMode,
        ledger: &mut Ledger,
    ) -> Result<usize, ivm::Error> {
        let limits = ledger.limits;
        let (nodes, cache, streams) = (&mut self.plan.nodes, &mut self.cache, &mut self.streams);
        for (node, stream) in nodes.iter().zip(streams.iter_mut()) {
            if let Operator::Scan { form, .. } = &node.operator {
                *stream = match form {
                    Form::Rows => Stream::Collect(BatchBuilder::new(mode, INPUT_DELTA_BYTES)?),
                    Form::Keyed(_) => {
                        Stream::CollectKeyed(BatchBuilder::new(mode, INPUT_DELTA_BYTES)?)
                    }
                    Form::Chain => Stream::Rows(Batch::new()),
                };
            }
        }
        let mut seen_bytes = 0usize;
        let mut overdraft = 0usize;
        let mut join_deltas = 0usize;
        let mut seen = BTreeSet::new();
        for change in changes {
            let Change {
                source,
                id,
                current,
            } = change?;
            seen_bytes = seen_bytes
                .checked_add(256)
                .and_then(|size| size.checked_add(id.len()))
                .ok_or(ivm::Error::Overflow)?;
            let Some(Operator::Scan { input: spec, form }) =
                nodes.get_mut(source).map(|node| &mut node.operator)
            else {
                return Err(ivm::Error::InvalidValue);
            };
            ledger.spend(spec.filter_cost)?;
            let mut available = ledger.scratch;
            ledger.spend_overdraft(&mut available, overdraft)?;
            spend(&mut available, seen_bytes)?;
            if !seen.insert((source, id.clone())) || (seed && current.is_none()) {
                return Err(ivm::Error::InvalidValue);
            }
            let cache = cache.get_mut(source).ok_or(ivm::Error::InvalidValue)?;
            let current = match current {
                Some(row) if spec.accepts(&id, &row)? => Some(row),
                _ => None,
            };
            // The computed cells follow the columns, which decide them.
            let current = match &mut spec.program {
                Some(program) => {
                    if cache.get(&id).and_then(|row| row.get(..spec.columns.len()))
                        == current.as_deref()
                    {
                        continue;
                    }
                    match current {
                        Some(row) => {
                            let args = program
                                .args
                                .iter()
                                .map(|&at| row.get(at).ok_or(ivm::Error::InvalidValue))
                                .collect::<Result<Vec<_>, _>>()?;
                            ledger
                                .compute(program.program, &mut program.seen, &args)?
                                .map(|cells| row.iter().cloned().chain(cells).collect())
                        }
                        None => None,
                    }
                }
                None => current,
            };
            if cache.get(&id) == current.as_ref() {
                continue;
            }
            let old = cache.remove(&id);
            let stream = streams.get_mut(source).ok_or(ivm::Error::InvalidValue)?;
            for (row, weight) in old
                .iter()
                .map(|row| (row, -1))
                .chain(current.iter().map(|row| (row, 1)))
            {
                // A pair join charges its keys when it has them. A chain does
                // not show its keys, so each of its rows pays for one.
                let index = match *form {
                    Form::Rows => 0,
                    Form::Keyed(_) => INDEX_ROW_BYTES,
                    Form::Chain => INDEX_KEY_BYTES
                        .checked_add(INDEX_ROW_BYTES)
                        .ok_or(ivm::Error::Overflow)?,
                };
                let fixed = CACHE_ROW_BYTES
                    .checked_add(index)
                    .and_then(|bytes| bytes.checked_add(id.len()))
                    .ok_or(ivm::Error::Overflow)?;
                let bytes = charge(row.iter(), fixed, 1)?;
                ledger.spend(INPUT_DELTA_BYTES)?;
                if matches!(form, Form::Chain) {
                    chain::charge_input(&mut ledger.scratch, row)?;
                }
                if weight == -1 {
                    ledger.spend(bytes)?;
                }
                ledger.retained.record(weight, bytes)?;
                let working = ledger.working()?;
                let mut available = ledger.scratch;
                spend(&mut available, seen_bytes)?;
                overdraft = working.saturating_sub(limits.retained_bytes);
                ledger.spend_overdraft(&mut available, overdraft)?;
                match (&mut *stream, &*form) {
                    (Stream::Collect(rows), _) => rows.add(row.clone(), weight)?,
                    (Stream::Rows(rows), _) => rows.add(row.clone(), weight)?,
                    (Stream::CollectKeyed(rows), &Form::Keyed(at)) => {
                        // The first source is the left side.
                        let key = if source == 0 {
                            let column = Column {
                                source: 0,
                                index: at,
                            };
                            chain::left_key(Rows::Single(row), column)?
                        } else {
                            chain::right_key(row, at)?
                        };
                        if !matches!(key, Value::Null) {
                            join_deltas = join_deltas.checked_add(1).ok_or(ivm::Error::Overflow)?;
                            rows.add((key.clone(), row.clone()), weight)?;
                        }
                    }
                    _ => return Err(ivm::Error::InvalidValue),
                }
            }
            if let Some(row) = current {
                cache.insert(id, row);
            }
        }
        let mut scratch = ledger.scratch;
        ledger.spend_overdraft(&mut scratch, overdraft)?;
        ledger.scratch = scratch;
        for stream in streams {
            if matches!(stream, Stream::Collect(_))
                && let Stream::Collect(rows) = std::mem::take(stream)
            {
                *stream = Stream::Rows(rows.finish()?);
            }
        }
        Ok(join_deltas)
    }

    /// Runs the nodes after the scans, in order.
    fn run(
        &mut self,
        ledger: &mut Ledger,
        join_deltas: usize,
        seed: bool,
        mode: BatchMode,
    ) -> Result<(), ivm::Error> {
        let sources = self.plan.sources.len();
        let sink_cost = self.plan.sink_cost;
        for (at, node) in self.plan.nodes.iter_mut().enumerate().skip(sources) {
            let (before, rest) = self.streams.split_at_mut(at);
            let output = rest.first_mut().ok_or(ivm::Error::InvalidValue)?;
            let empty = |&from: &usize| before.get(from).is_some_and(Stream::is_empty);
            if !seed && node.inputs.iter().all(empty) {
                // A global aggregate charges its one group in every step.
                if matches!(&node.operator, Operator::Aggregate(aggregation) if aggregation.global())
                {
                    ledger.spend(sink_cost)?;
                }
                continue;
            }
            let mut inputs = node.inputs.iter();
            let mut take = || {
                inputs
                    .next()
                    .and_then(|&from| before.get_mut(from))
                    .map(std::mem::take)
            };
            *output = match &mut node.operator {
                Operator::Scan { .. } => return Err(ivm::Error::InvalidValue),
                Operator::Source { input: spec, form } => {
                    let delta = match take() {
                        Some(Stream::Sorted(delta)) => delta,
                        Some(Stream::Empty) => Batch::new(),
                        _ => return Err(ivm::Error::InvalidValue),
                    };
                    Stream::Rows(source_rows(spec, *form, &delta, ledger)?)
                }
                Operator::ChainJoin { stages, width } => {
                    let rows = std::iter::from_fn(&mut take)
                        .map(|stream| match stream {
                            Stream::Rows(rows) => Ok(rows),
                            Stream::Empty => Ok(Batch::new()),
                            _ => Err(ivm::Error::InvalidValue),
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    Stream::Tuples(chain::step(stages, rows, ledger, *width)?)
                }
                Operator::Aggregate(aggregation) => {
                    let input = take().unwrap_or_default();
                    // Not by the entries: an aggregate turns many tuples into
                    // few, which a tree does without a list of all of them.
                    let phase = phase(seed, self.plan.flushing == Some(at));
                    Stream::Sorted(aggregation.step(&input, ledger, sink_cost, mode, phase)?)
                }
                Operator::PairJoin {
                    left,
                    right,
                    consumer,
                } => {
                    let (Some(mut left_input), Some(mut right_input)) = (take(), take()) else {
                        return Err(ivm::Error::InvalidValue);
                    };
                    let joined = Joined {
                        left,
                        right,
                        deltas: keyed(&mut left_input, &mut right_input)?,
                        rows: join_deltas,
                    };
                    let phase = phase(seed, self.plan.flushing == Some(at));
                    Stream::Sorted(match consumer {
                        Consumer::Aggregate(aggregation) => {
                            aggregation.step(joined, ledger, sink_cost, mode, phase)?
                        }
                        // The number of pairs is not known before the join, and
                        // one changed key can give very many.
                        Consumer::Project(projection) => {
                            let mode = BatchMode::for_dirty_keys(usize::MAX);
                            projection.step(joined, ledger, sink_cost, mode)?
                        }
                    })
                }
                Operator::Set(set) => {
                    let sides = std::iter::from_fn(&mut take)
                        .map(|stream| match stream {
                            Stream::Rows(rows) => Ok(rows),
                            Stream::Empty => Ok(Batch::new()),
                            _ => Err(ivm::Error::InvalidValue),
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    Stream::Rows(set.step(sides, ledger)?)
                }
                Operator::Project(projection) => {
                    let input = take().unwrap_or_default();
                    let mode = node_mode(mode, input.tuples());
                    Stream::Sorted(projection.step(&input, ledger, sink_cost, mode)?)
                }
                Operator::Limit(limit) => {
                    let delta = match take() {
                        Some(Stream::Sorted(delta)) => delta,
                        Some(Stream::Empty) => Batch::new(),
                        _ => return Err(ivm::Error::InvalidValue),
                    };
                    Stream::Sorted(if self.plan.flushing == Some(at) {
                        limit.flush(ledger)?
                    } else {
                        limit.step(&delta, seed, ledger)?
                    })
                }
                Operator::Window(window) => {
                    let delta = match take() {
                        Some(Stream::Sorted(delta)) => delta,
                        Some(Stream::Empty) => Batch::new(),
                        _ => return Err(ivm::Error::InvalidValue),
                    };
                    Stream::Sorted(if self.plan.flushing == Some(at) {
                        window.flush(ledger)?
                    } else {
                        window.step(&delta, seed, ledger)?
                    })
                }
                Operator::Distinct { state } => {
                    let Some(Stream::Sorted(delta)) = take() else {
                        return Err(ivm::Error::InvalidValue);
                    };
                    let delta = state.step(&delta)?;
                    for ((sort, row), weight) in delta.iter() {
                        ledger.retained.record(
                            weight,
                            charge(row.iter(), 512, 2)?
                                .checked_add(sort.retained_bytes()?)
                                .ok_or(ivm::Error::Overflow)?,
                        )?;
                    }
                    Stream::Sorted(delta)
                }
            };
            mark(match node.operator {
                Operator::PairJoin { .. } | Operator::ChainJoin { .. } => Part::Join,
                _ => Part::Node,
            });
        }
        Ok(())
    }

    fn sink(
        &mut self,
        delta: &Batch<Sorted>,
        ledger: &mut Ledger,
        seed: bool,
        mode: BatchMode,
    ) -> Result<Edits, ivm::Error> {
        let limits = ledger.limits;
        let mut result_rows = Delta::default();
        let mut result_bytes = Delta::default();
        // The edits keep the mode of the step: a lookup for each row costs less
        // than a walk of all rows.
        let mut ordered = BatchBuilder::new(
            node_mode(mode, delta.iter()),
            self.plan
                .sink_cost
                .checked_div(4)
                .ok_or(ivm::Error::Overflow)?,
        )?;
        let mut remove = Vec::new();
        for ((sort, row), weight) in delta.iter() {
            result_rows.record(weight, 1)?;
            result_bytes.record(weight, charge(row.iter(), 32, 6)?)?;
            ledger.retained.record(
                weight,
                charge(row.iter(), SINK_ROW_BYTES, 1)?
                    .checked_add(sort.retained_bytes()?)
                    .ok_or(ivm::Error::Overflow)?,
            )?;
            let key = match weight {
                -1 => {
                    let (key, _) = self.ordered.get(sort).ok_or(ivm::Error::InvalidOrderKey)?;
                    if self.plan.prefix.is_none() {
                        remove.push(*key);
                    }
                    *key
                }
                1 => allocate_key(&mut self.next_key)?,
                _ => return Err(ivm::Error::InvalidOrderKey),
            };
            ordered.add((sort.clone(), (key, row.clone())), weight)?;
        }
        self.result_rows = result_rows.apply(self.result_rows, usize::MAX)?;
        self.result_bytes = result_bytes.apply(self.result_bytes, usize::MAX)?;
        self.retained = ledger
            .retained
            .apply(self.retained, limits.retained_bytes)?;
        let ordered = ordered.finish()?;
        mark(Part::Sink);
        self.ordered.step(&ordered)?;
        mark(Part::Ordered);
        // A seed walks its window once, when it has all rows.
        if seed && self.plan.prefix.is_some() {
            return Ok(Edits {
                remove: Vec::new(),
                put: Vec::new(),
            });
        }
        if let Some(prefix) = &mut self.plan.prefix {
            let before = prefix.retained_bytes()?;
            let edits = prefix.update(
                &self.ordered,
                &ordered,
                &mut self.next_key,
                &mut ledger.scratch,
            )?;
            let mut keys = Delta {
                remove: before,
                add: prefix.retained_bytes()?,
                full: false,
            };
            self.retained = keys
                .apply(self.retained, limits.retained_bytes)
                .inspect_err(|_| ledger.retained.full = true)?;
            return Ok(edits);
        }
        let put = if seed {
            Vec::new()
        } else {
            let inserted = || ordered.iter().filter(|(_, weight)| *weight == 1);
            let make_put = |(key, row): &(Key, Row), previous: Option<&(Key, Row)>| Put {
                key: *key,
                after: previous.map(|(key, _)| *key),
                row: row.clone(),
            };
            match mode {
                BatchMode::Tree => inserted()
                    .map(|((sort, row), _)| {
                        make_put(row, self.ordered.predecessor(sort).map(|(_, row)| row))
                    })
                    .collect(),
                BatchMode::Sorted => inserted()
                    .zip(
                        self.ordered
                            .merge_predecessors(inserted().map(|((sort, _), _)| sort)),
                    )
                    .map(|(((_, row), _), previous)| make_put(row, previous))
                    .collect(),
            }
        };
        mark(Part::Edits);
        Ok(Edits { remove, put })
    }
}

#[cfg(test)]
pub(super) mod clock {
    use std::cell::Cell;
    use std::time::Duration;

    use ko_sys::clock::thread_cpu_time;

    thread_local! {
        /// Off outside the stage benchmark: a read of the clock costs more
        /// than a small step.
        static ON: Cell<bool> = const { Cell::new(false) };
        static LAST: Cell<Duration> = const { Cell::new(Duration::ZERO) };
        static TIMES: Cell<[Duration; 6]> = const { Cell::new([Duration::ZERO; 6]) };
    }

    pub(in super::super) fn start() {
        TIMES.set([Duration::ZERO; 6]);
        LAST.set(thread_cpu_time());
        ON.set(true);
    }

    /// Adds the time since the last mark to this part.
    pub(super) fn mark(part: super::Part) {
        if !ON.get() {
            return;
        }
        let now = thread_cpu_time();
        let mut times = TIMES.get();
        if let Some(time) = times.get_mut(part as usize) {
            *time = time.saturating_add(now.saturating_sub(LAST.replace(now)));
        }
        TIMES.set(times);
    }

    pub(in super::super) fn times() -> [Duration; 6] {
        ON.set(false);
        TIMES.get()
    }
}
