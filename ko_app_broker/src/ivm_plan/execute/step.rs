use std::collections::BTreeSet;

use super::sort::{Rows, SortKey, charge_groups, sum_value};
use super::{
    Aggregation, Aggregator, Change, Column, Consumer, Delta, Edits, Field, Filters, Form,
    INPUT_DELTA_BYTES, JOIN_STAGE_BYTES, Key, Limits, Live, Operator, Projection, Put, Row, Sorted,
    StepError, Stream, Value, allocate_key, chain, charge, spend, text_len,
};
use crate::ivm::{self, Batch, BatchBuilder, BatchMode, JoinIndex, JoinSide, Snapshot, join_sides};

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
struct Ledger {
    scratch: usize,
    retained: Delta,
    used: usize,
    limits: Limits,
}

impl Ledger {
    fn spend(&mut self, cost: usize) -> Result<(), ivm::Error> {
        spend(&mut self.scratch, cost)
    }

    /// The retained bytes if the step ended now, without the limit.
    fn working(&self) -> Result<usize, ivm::Error> {
        self.retained.apply(self.used, usize::MAX)
    }
}

impl Filters {
    fn accepts(&self, rows: Rows<'_>, ledger: &mut Ledger) -> Result<bool, ivm::Error> {
        ledger.spend(self.cost)?;
        for filter in &self.terms {
            if !filter.matches(&mut |atom| Ok(atom.test.accepts(rows.get(atom.column)?)))? {
                return Ok(false);
            }
        }
        Ok(true)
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
        let mut pairs = ledger.limits.max_pairs;
        // An error from here on leaves a part of the change in the indexes; the
        // step drops them.
        self.left.apply_delta(left)?;
        let advanced = &mut Advanced(self.left);
        join_sides(left, right, advanced, self.right, |l, r, weight| {
            pairs = pairs.checked_sub(1).ok_or(ivm::Error::WorkLimit)?;
            let weight = i64::try_from(weight).map_err(|_| ivm::Error::Overflow)?;
            visit(Rows::Pair(l, r), weight, ledger)
        })?;
        self.right.apply_delta(right)?;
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

impl Aggregation {
    fn step(
        &mut self,
        input: impl Feed,
        ledger: &mut Ledger,
        sink_cost: usize,
        mode: BatchMode,
    ) -> Result<Batch<Sorted>, ivm::Error> {
        let Self {
            filters,
            keys,
            aggregator,
            having,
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
        let mut emit = |retained: &mut Delta,
                        key: &Row,
                        count: i64,
                        metric: &dyn Fn(usize) -> Result<Value, ivm::Error>,
                        weight: i64| {
            retained.record(weight, charge(key.iter(), *state_cost, 2)?)?;
            let read = |field| match field {
                Field::Key(index) => key.get(index).cloned().ok_or(ivm::Error::InvalidGroupKey),
                Field::Count => Ok(Value::Integer(count)),
                Field::Metric(index) => metric(index),
            };
            for filter in having.iter() {
                if !filter.matches(&mut |atom| Ok(atom.test.accepts(&read(atom.column)?)))? {
                    return Ok::<_, ivm::Error>(());
                }
            }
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
                    if !filters.accepts(rows, ledger)? {
                        return Ok(());
                    }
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
                    emit(
                        &mut ledger.retained,
                        key,
                        totals.count,
                        &|_| Ok(sum.clone()),
                        weight,
                    )?;
                }
            }
            Aggregator::Multi { metrics, state } => {
                use super::multi_group::Aggregate;
                let mut delta = BatchBuilder::new(mode, *input_cost)?;
                input.each(ledger, |rows, weight, ledger| {
                    if !filters.accepts(rows, ledger)? {
                        return Ok(());
                    }
                    ledger.spend(*input_cost)?;
                    let key = key(rows)?;
                    let values = metrics
                        .iter()
                        .map(|&(column, kind)| {
                            let value = rows.get(column)?;
                            Ok(match kind {
                                // The groups check the type of a sum.
                                Aggregate::Sum(_) | Aggregate::RealSum(_) => value.clone(),
                                Aggregate::Count if matches!(value, Value::Null) => Value::Null,
                                Aggregate::Count => Value::Integer(0),
                                Aggregate::Extreme(_) => {
                                    let work = text_len(value)
                                        .checked_mul(16)
                                        .ok_or(ivm::Error::Overflow)?;
                                    ledger.spend(work)?;
                                    value.clone()
                                }
                            })
                        })
                        .collect::<Result<Vec<_>, ivm::Error>>()?;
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
                let output = state.step(&delta, &mut ledger.retained, budget)?;
                for ((key, totals), weight) in output.iter() {
                    let metric = |index: usize| {
                        let (count, value) = totals
                            .metrics
                            .get(index)
                            .ok_or(ivm::Error::InvalidGroupKey)?;
                        let &(_, kind) = metrics.get(index).ok_or(ivm::Error::InvalidGroupKey)?;
                        Ok(match kind {
                            Aggregate::Count => Value::Integer(*count),
                            Aggregate::Sum(_) | Aggregate::RealSum(_) | Aggregate::Extreme(_) => {
                                value.clone().unwrap_or(Value::Null)
                            }
                        })
                    };
                    emit(&mut ledger.retained, key, totals.count, &metric, weight)?;
                }
            }
        }
        projected.finish()
    }

    fn global(&self) -> bool {
        self.keys.is_empty()
    }
}

impl Projection {
    fn step(
        &self,
        input: impl Feed,
        ledger: &mut Ledger,
        sink_cost: usize,
        mode: BatchMode,
    ) -> Result<Batch<Sorted>, ivm::Error> {
        let mut projected =
            BatchBuilder::new(mode, sink_cost.checked_div(4).ok_or(ivm::Error::Overflow)?)?;
        input.each(ledger, |rows, weight, ledger| {
            if !self.filters.accepts(rows, ledger)? {
                return Ok(());
            }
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

    pub fn step(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
    ) -> Result<(Self, Edits), ivm::Error> {
        self.step_with_mode(changes, BatchMode::Tree)
    }

    pub(crate) fn step_with_mode(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        mode: BatchMode,
    ) -> Result<(Self, Edits), ivm::Error> {
        self.apply(changes, false, mode)
            .map_err(StepError::into_ivm)
    }

    /// Runs one step. Any error drops the whole state.
    pub(super) fn apply(
        mut self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        seed: bool,
        mode: BatchMode,
    ) -> Result<(Self, Edits), StepError> {
        let limits = self.plan.limits;
        let mut ledger = Ledger {
            scratch: limits.scratch_bytes,
            retained: Delta::default(),
            used: self.retained,
            limits,
        };
        let (join_deltas, inputs) = self.scan(changes, seed, mode, &mut ledger)?;
        let input_rows = inputs.apply(self.input_rows, limits.input_rows)?;
        mark(Part::Scan);
        self.run(&mut ledger, join_deltas, seed, mode)?;
        let delta = match self.streams.last_mut().map(std::mem::take) {
            Some(Stream::Sorted(delta)) => delta,
            Some(Stream::Empty) => Batch::new(),
            _ => return Err(ivm::Error::InvalidValue.into()),
        };
        self.input_rows = input_rows;
        let edits = self.sink(&delta, &mut ledger, seed, mode)?;
        Ok((self, edits))
    }

    /// Moves the rows of the changed ids through the scans into their streams.
    /// Returns the number of rows that reach a pair join, and the row counts.
    fn scan(
        &mut self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
        seed: bool,
        mode: BatchMode,
        ledger: &mut Ledger,
    ) -> Result<(usize, Delta), ivm::Error> {
        let limits = ledger.limits;
        let (nodes, cache, streams) = (&self.plan.nodes, &mut self.cache, &mut self.streams);
        let mut input_rows = Delta::default();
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
                nodes.get(source).map(|node| &node.operator)
            else {
                return Err(ivm::Error::InvalidValue);
            };
            ledger.spend(spec.filter_cost)?;
            let mut available = ledger.scratch;
            spend(&mut available, overdraft)?;
            spend(&mut available, seen_bytes)?;
            if seen.len() >= limits.input_rows {
                return Err(ivm::Error::WorkLimit);
            }
            if !seen.insert((source, id.clone())) || (seed && current.is_none()) {
                return Err(ivm::Error::InvalidValue);
            }
            let cache = cache.get_mut(source).ok_or(ivm::Error::InvalidValue)?;
            let current = match current {
                Some(row) if spec.accepts(&id, &row)? => Some(row),
                _ => None,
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
                let bytes = charge(
                    row.iter(),
                    768usize.checked_add(id.len()).ok_or(ivm::Error::Overflow)?,
                    2,
                )?;
                ledger.spend(INPUT_DELTA_BYTES)?;
                if matches!(form, Form::Chain) {
                    chain::charge_input(&mut ledger.scratch, row)?;
                }
                if weight == -1 {
                    ledger.spend(bytes)?;
                }
                input_rows.record(weight, 1)?;
                ledger.retained.record(weight, bytes)?;
                let working = ledger.working()?;
                let mut available = ledger.scratch;
                spend(&mut available, seen_bytes)?;
                overdraft = working.saturating_sub(limits.retained_bytes);
                spend(&mut available, overdraft)?;
                match (&mut *stream, form) {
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
        ledger.spend(overdraft)?;
        for stream in streams {
            if matches!(stream, Stream::Collect(_))
                && let Stream::Collect(rows) = std::mem::take(stream)
            {
                *stream = Stream::Rows(rows.finish()?);
            }
        }
        Ok((join_deltas, input_rows))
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
            let input = before
                .get_mut(node.input..)
                .ok_or(ivm::Error::InvalidValue)?;
            let reads = match node.operator {
                Operator::PairJoin { .. } | Operator::ChainJoin { .. } => sources,
                _ => 1,
            };
            let input = input.get_mut(..reads).ok_or(ivm::Error::InvalidValue)?;
            if !seed && input.iter().all(Stream::is_empty) {
                // A global aggregate charges its one group in every step.
                if matches!(&node.operator, Operator::Aggregate(aggregation) if aggregation.global())
                {
                    ledger.spend(sink_cost)?;
                }
                input.fill_with(Stream::default);
                continue;
            }
            *output = match &mut node.operator {
                Operator::Scan { .. } => return Err(ivm::Error::InvalidValue),
                Operator::ChainJoin { stages } => {
                    let rows = input
                        .iter_mut()
                        .map(|stream| match std::mem::take(stream) {
                            Stream::Rows(rows) => Ok(rows),
                            _ => Err(ivm::Error::InvalidValue),
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    Stream::Tuples(chain::step(
                        stages,
                        rows,
                        &mut ledger.scratch,
                        &mut ledger.retained,
                        ledger.used,
                        ledger.limits,
                        self.plan.width,
                    )?)
                }
                Operator::Aggregate(aggregation) => {
                    let input = input.first_mut().map(std::mem::take).unwrap_or_default();
                    // Not by the entries: an aggregate turns many tuples into
                    // few, which a tree does without a list of all of them.
                    Stream::Sorted(aggregation.step(&input, ledger, sink_cost, mode)?)
                }
                Operator::PairJoin {
                    left,
                    right,
                    consumer,
                } => {
                    let [left_input, right_input] = input else {
                        return Err(ivm::Error::InvalidValue);
                    };
                    let joined = Joined {
                        left,
                        right,
                        deltas: keyed(left_input, right_input)?,
                        rows: join_deltas,
                    };
                    Stream::Sorted(match consumer {
                        Consumer::Aggregate(aggregation) => {
                            aggregation.step(joined, ledger, sink_cost, mode)?
                        }
                        // The number of pairs is not known before the join, and
                        // one changed key can give very many.
                        Consumer::Project(projection) => {
                            let mode = BatchMode::for_dirty_keys(usize::MAX);
                            projection.step(joined, ledger, sink_cost, mode)?
                        }
                    })
                }
                Operator::Project(projection) => {
                    let input = input.first_mut().map(std::mem::take).unwrap_or_default();
                    let mode = node_mode(mode, input.tuples());
                    Stream::Sorted(projection.step(&input, ledger, sink_cost, mode)?)
                }
                Operator::Distinct { state } => {
                    let Some(Stream::Sorted(delta)) = input.first_mut().map(std::mem::take) else {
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
                charge(row.iter(), 768, 2)?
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
        self.result_rows = result_rows.apply(self.result_rows, limits.result_rows)?;
        if self
            .result_rows
            .checked_mul(self.plan.columns.len())
            .ok_or(ivm::Error::Overflow)?
            > limits.result_cells
        {
            return Err(ivm::Error::WorkLimit);
        }
        self.result_bytes = result_bytes.apply(self.result_bytes, limits.result_bytes)?;
        self.retained = ledger
            .retained
            .apply(self.retained, limits.retained_bytes)?;
        let ordered = ordered.finish()?;
        mark(Part::Sink);
        self.ordered.step(&ordered)?;
        mark(Part::Ordered);
        if let Some(prefix) = &mut self.plan.prefix {
            return prefix.update(
                &self.ordered,
                &ordered,
                &mut self.next_key,
                &mut ledger.scratch,
            );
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
