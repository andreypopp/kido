use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;
use std::rc::Rc;

use super::{
    Atom, Column, Comparison, INTEGERS, JoinKind, Kind, Operand, ParameterKind, Predicate, Source,
    SourceSpec, Test, WindowValue,
};
use crate::ivm::{Batch, BatchBuilder, BatchMode, Error, Join, Number, Ordered};

mod chain;
#[cfg(test)]
#[path = "graph/mod.rs"]
mod graph;
mod layout;
mod multi_group;
mod prefix;
use layout::{Layout, Rows, SortKey};

/// `Eq` and `Ord` are the identity of rows in batches, not SQL comparison.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Value {
    Null,
    Bool(bool),
    Integer(i64),
    Real(Real),
    Text(Rc<str>),
}

/// A finite number. Identity and order are by bits, so `-0.0` is not `0.0`.
#[derive(Clone, Copy, Debug)]
pub struct Real(f64);

impl Real {
    pub fn new(value: f64) -> Option<Self> {
        value.is_finite().then_some(Self(value))
    }

    pub fn get(self) -> f64 {
        self.0
    }
}

impl Ord for Real {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.total_cmp(&other.0)
    }
}

impl PartialOrd for Real {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Real {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Real {}

pub type Row = Rc<[Value]>;
pub type Key = NonZeroU64;

#[derive(Debug)]
pub struct Change {
    pub source: usize,
    pub id: Rc<str>,
    pub current: Option<Row>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Edits {
    pub remove: Vec<Key>,
    pub put: Vec<Put>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Put {
    pub key: Key,
    pub after: Option<Key>,
    pub row: Row,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub input_rows: usize,
    pub retained_bytes: usize,
    pub scratch_bytes: usize,
    pub max_pairs: usize,
    pub result_rows: usize,
    pub result_cells: usize,
    pub result_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            input_rows: 250_000,
            retained_bytes: 256 * 1024 * 1024,
            scratch_bytes: 256 * 1024 * 1024,
            max_pairs: 250_000,
            result_rows: 10_000,
            result_cells: 250_000,
            result_bytes: 8 * 1024 * 1024,
        }
    }
}

#[derive(Debug)]
struct Input {
    pk: usize,
    columns: Vec<(Kind, bool)>,
    filters: Vec<Atom<usize, Value>>,
    filter_cost: usize,
}

impl Input {
    fn accepts(&self, id: &str, row: &Row) -> Result<bool, Error> {
        if row.len() != self.columns.len()
            || !matches!(row.get(self.pk), Some(Value::Text(key)) if key.as_ref() == id)
        {
            return Err(Error::InvalidValue);
        }
        for (value, &(kind, nullable)) in row.iter().zip(&self.columns) {
            let valid = match (value, kind) {
                (Value::Null, _) => nullable,
                (Value::Text(_), Kind::Text) | (Value::Bool(_), Kind::Bool) => true,
                // SQL equates -0.0 and 0.0, but the identity of rows is by bits.
                (Value::Real(n), Kind::Real) => n.get().to_bits() != (-0.0f64).to_bits(),
                (Value::Integer(n), Kind::Integer) => INTEGERS.contains(n),
                _ => false,
            };
            if !valid {
                return Err(Error::InvalidValue);
            }
        }
        Ok(self.filters.iter().all(|atom| {
            row.get(atom.column)
                .is_some_and(|value| atom.test.accepts(value))
        }))
    }
}

fn bind_test(test: Test<Operand>, params: &[Value], size: &mut usize) -> Option<Test<Value>> {
    *size = size.checked_add(128)?;
    test.map(|operand| {
        let value = match operand {
            Operand::Parameter(index) => params.get(index)?.clone(),
            Operand::Bool(value) => Value::Bool(value),
            Operand::Integer(value) => Value::Integer(value),
            Operand::Real(value) => Value::Real(value),
            Operand::Text(value) => Value::Text(value.into()),
            Operand::Null => Value::Null,
        };
        *size = size.checked_add(64)?.checked_add(text_len(&value))?;
        Some(value)
    })
}

/// SQL comparison of two values that are not NULL. Numbers compare by value.
fn order(left: &Value, right: &Value) -> std::cmp::Ordering {
    let number = |value: &Value| match value {
        Value::Integer(value) => Some(Number::from_integer(*value)),
        Value::Real(value) => Number::from_real(value.get()),
        _ => None,
    };
    match (number(left), number(right)) {
        (Some(left), Some(right)) => left.cmp(&right),
        _ => left.cmp(right),
    }
}

impl Test<Value> {
    fn accepts(&self, value: &Value) -> bool {
        let comparable = |rhs: &Value| *value != Value::Null && *rhs != Value::Null;
        match self {
            Self::Compare(op, rhs) => {
                comparable(rhs) && {
                    let order = order(value, rhs);
                    match op {
                        Comparison::Equal => order.is_eq(),
                        Comparison::NotEqual => order.is_ne(),
                        Comparison::Less => order.is_lt(),
                        Comparison::LessOrEqual => order.is_le(),
                        Comparison::Greater => order.is_gt(),
                        Comparison::GreaterOrEqual => order.is_ge(),
                    }
                }
            }
            Self::Null { negated } => (*value == Value::Null) != *negated,
            Self::In(values) => values
                .iter()
                .any(|rhs| comparable(rhs) && order(value, rhs).is_eq()),
        }
    }
}

#[derive(Debug)]
enum Joins {
    None,
    Pair {
        keys: [usize; 2],
        index: Join<Value, Row, Row>,
    },
    Chain(Vec<chain::Stage>),
}

#[derive(Debug)]
pub struct Executable {
    sources: Vec<Source>,
    columns: Vec<String>,
    approximate: Vec<bool>,
    inputs: Vec<Input>,
    layout: Layout,
    joins: Joins,
    prefix: Option<prefix::Prefix>,
    limits: Limits,
    metadata: usize,
    base: usize,
    stage_cost: usize,
}

impl Executable {
    pub fn compile(
        sql: &str,
        params: &[Value],
        specs: &[SourceSpec],
        limits: Limits,
    ) -> Option<Self> {
        if params.len() > 256 {
            return None;
        }
        let kinds = params
            .iter()
            .map(|value| match value {
                Value::Null => Some(ParameterKind::Null),
                Value::Bool(_) => Some(ParameterKind::Bool),
                Value::Integer(_) => Some(ParameterKind::Integer),
                Value::Text(_) => Some(ParameterKind::Text),
                Value::Real(_) => Some(ParameterKind::Real),
            })
            .collect::<Option<Vec<_>>>()?;
        let plan = super::compile(sql, &kinds, specs)?;
        let slot = |column: super::Column| {
            plan.sources
                .get(column.source)?
                .required
                .binary_search(&column.index)
                .ok()
        };
        let real = |column: super::Column| {
            plan.sources
                .get(column.source)
                .and_then(|source| specs.get(source.schema)?.columns.get(column.index))
                .is_some_and(|column| column.kind == Kind::Real)
        };
        let approximate = plan
            .outputs
            .iter()
            .map(|output| {
                use super::Expr::{Average, Sum, Total};
                matches!(output.expr, Sum(column) | Average(column) | Total(column) if real(column))
            })
            .collect();
        let mut layout = Layout::compile(&plan, slot, real, params)?;
        let mut metadata = 0usize;
        let mut base = 2048usize;
        let mut inputs = Vec::new();
        let mut schemas = BTreeSet::new();
        for source in &plan.sources {
            let spec = specs.get(source.schema)?;
            let pk = source.required.binary_search(&spec.primary_key).ok()?;
            if spec.columns.get(spec.primary_key)?.kind != Kind::Text {
                return None;
            }
            if schemas.insert(source.schema) {
                metadata = metadata.checked_add(label_charge(&spec.name)?)?;
            }
            let columns = source
                .required
                .iter()
                .map(|&index| {
                    let column = spec.columns.get(index)?;
                    Some((column.kind, column.nullable))
                })
                .collect::<Option<Vec<_>>>()?;
            base = base.checked_add(columns.len().checked_mul(64)?)?;
            inputs.push(Input {
                pk,
                columns,
                filters: Vec::new(),
                filter_cost: 0,
            });
        }
        let outer = plan.joins.iter().any(|join| join.kind == JoinKind::Left);
        for filter in plan.filters {
            let mut size = 0usize;
            let filter = filter.map(&mut |atom| {
                let test = bind_test(atom.test, params, &mut size)?;
                Some(Atom {
                    column: Column {
                        index: slot(atom.column)?,
                        ..atom.column
                    },
                    test,
                })
            })?;
            base = base.checked_add(size)?;
            match filter {
                Predicate::Atom(atom) if !outer => {
                    let input = inputs.get_mut(atom.column.source)?;
                    input.filter_cost = input.filter_cost.checked_add(size)?;
                    input.filters.push(Atom {
                        column: atom.column.index,
                        test: atom.test,
                    });
                }
                filter => layout.add_filter(filter, size)?,
            }
        }
        let joins = match plan.joins.as_slice() {
            [] => Joins::None,
            [join] if join.kind == JoinKind::Inner => Joins::Pair {
                keys: [slot(join.prior)?, slot(join.new)?],
                index: Join::new(),
            },
            joins => Joins::Chain(
                joins
                    .iter()
                    .map(|join| {
                        Some(chain::Stage::new(
                            join.kind,
                            Column {
                                index: slot(join.prior)?,
                                ..join.prior
                            },
                            slot(join.new)?,
                        ))
                    })
                    .collect::<Option<_>>()?,
            ),
        };
        let stage_cost = 4096usize
            .checked_add(layout.width()?.checked_mul(256)?)?
            .checked_add(layout.having_cost().checked_mul(2)?)?;
        let columns: Vec<_> = plan.outputs.into_iter().map(|output| output.name).collect();
        for name in &columns {
            metadata = metadata.checked_add(label_charge(name)?)?;
        }
        base = base.checked_add(metadata)?.checked_add(stage_cost)?;
        let prefix = if let Some(window) = plan.window {
            let get = |bound| match bound {
                WindowValue::Constant(n) => Some(n),
                WindowValue::Parameter(index) => match params.get(index)? {
                    Value::Integer(n) => usize::try_from(*n).ok(),
                    _ => None,
                },
            };
            let (limit, offset) = (get(window.limit)?, get(window.offset)?);
            if limit > limits.result_rows || offset > limits.result_rows {
                return None;
            }
            base = base.checked_add(limit.checked_mul(192)?)?;
            Some(prefix::Prefix::new(limit, offset))
        } else {
            None
        };
        Some(Self {
            sources: plan.sources,
            columns,
            approximate,
            inputs,
            layout,
            joins,
            prefix,
            limits,
            metadata,
            base,
            stage_cost,
        })
    }

    pub fn inputs(&self) -> &[Source] {
        &self.sources
    }

    pub fn columns(&self) -> &[String] {
        &self.columns
    }

    /// True for each output that is a `SUM`, `AVG` or `total` of a `REAL` column.
    pub fn approximate(&self) -> &[bool] {
        &self.approximate
    }

    pub fn seed(
        self,
        changes: impl IntoIterator<Item = Result<Change, Error>>,
    ) -> Result<Live, Error> {
        if self.base > self.limits.retained_bytes || self.metadata > self.limits.result_bytes {
            return Err(Error::WorkLimit);
        }
        let live = Live {
            cache: (0..self.inputs.len()).map(|_| BTreeMap::new()).collect(),
            ordered: Ordered::new(),
            next_key: 0,
            input_rows: 0,
            result_rows: 0,
            result_bytes: self.metadata,
            retained: self.base,
            plan: self,
        };
        live.apply(changes, true, BatchMode::Tree)
            .map(|(live, _)| live)
    }
}

#[derive(Debug)]
pub struct Live {
    plan: Executable,
    cache: Vec<BTreeMap<Rc<str>, Row>>,
    ordered: Ordered<SortKey, (Key, Row)>,
    next_key: u64,
    input_rows: usize,
    result_rows: usize,
    result_bytes: usize,
    retained: usize,
}

#[derive(Debug, Default)]
struct Delta {
    remove: usize,
    add: usize,
}

impl Delta {
    fn record(&mut self, weight: i64, size: usize) -> Result<(), Error> {
        let target = match weight {
            -1 => &mut self.remove,
            1 => &mut self.add,
            _ => return Err(Error::InvalidValue),
        };
        *target = target.checked_add(size).ok_or(Error::Overflow)?;
        Ok(())
    }

    fn apply(&self, current: usize, limit: usize) -> Result<usize, Error> {
        let next = current
            .checked_sub(self.remove)
            .ok_or(Error::Underflow)?
            .checked_add(self.add)
            .ok_or(Error::Overflow)?;
        if next > limit {
            return Err(Error::WorkLimit);
        }
        Ok(next)
    }
}

fn label_charge(name: &str) -> Option<usize> {
    cell_charge(name.len(), 6)
}

fn cell_charge(text: usize, factor: usize) -> Option<usize> {
    text.checked_mul(factor)?.checked_add(32)
}

fn text_len(v: &Value) -> usize {
    match v {
        Value::Text(text) => text.len(),
        _ => 0,
    }
}

fn charge<'a>(
    values: impl IntoIterator<Item = &'a Value>,
    base: usize,
    text_factor: usize,
) -> Result<usize, Error> {
    values.into_iter().try_fold(base, |size, value| {
        cell_charge(text_len(value), text_factor)
            .and_then(|bytes| size.checked_add(bytes))
            .ok_or(Error::Overflow)
    })
}

fn spend(remaining: &mut usize, cost: usize) -> Result<(), Error> {
    *remaining = remaining.checked_sub(cost).ok_or(Error::WorkLimit)?;
    Ok(())
}

const INPUT_DELTA_BYTES: usize = 256;
const JOIN_STAGE_BYTES: usize = 512;
const JOIN_PAIR_BYTES: usize = 256;

fn pair_budget(limit: usize, deltas: usize, max_pairs: usize) -> Result<usize, Error> {
    let mut remaining = limit;
    spend(
        &mut remaining,
        deltas
            .checked_mul(JOIN_STAGE_BYTES)
            .ok_or(Error::Overflow)?,
    )?;
    Ok(max_pairs.min(
        remaining
            .checked_div(JOIN_PAIR_BYTES)
            .ok_or(Error::Overflow)?,
    ))
}

fn allocate_key(next: &mut u64) -> Result<Key, Error> {
    *next = next.checked_add(1).ok_or(Error::Overflow)?;
    Key::new(*next).ok_or(Error::Overflow)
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
        changes: impl IntoIterator<Item = Result<Change, Error>>,
    ) -> Result<(Self, Edits), Error> {
        self.apply(changes, false, BatchMode::Tree)
    }

    pub(crate) fn step_with_mode(
        self,
        changes: impl IntoIterator<Item = Result<Change, Error>>,
        mode: BatchMode,
    ) -> Result<(Self, Edits), Error> {
        self.apply(changes, false, mode)
    }

    fn apply(
        mut self,
        changes: impl IntoIterator<Item = Result<Change, Error>>,
        seed: bool,
        mode: BatchMode,
    ) -> Result<(Self, Edits), Error> {
        let limits = self.plan.limits;
        let mut inputs = Delta::default();
        let mut retained = Delta::default();
        let mut delta_space = limits.scratch_bytes;
        let mut seen_bytes = 0usize;
        let mut overdraft = 0usize;
        let mut join_deltas = 0usize;
        let mut chain_inputs = if matches!(self.plan.joins, Joins::Chain(_)) {
            (0..self.plan.inputs.len())
                .map(|_| Batch::new())
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let mut seen = BTreeSet::new();
        let mut singles = BatchBuilder::new(mode, INPUT_DELTA_BYTES)?;
        let mut joins = [
            BatchBuilder::new(mode, INPUT_DELTA_BYTES)?,
            BatchBuilder::new(mode, INPUT_DELTA_BYTES)?,
        ];
        for change in changes {
            let Change {
                source,
                id,
                current,
            } = change?;
            seen_bytes = seen_bytes
                .checked_add(256)
                .and_then(|size| size.checked_add(id.len()))
                .ok_or(Error::Overflow)?;
            let spec = self.plan.inputs.get(source).ok_or(Error::InvalidValue)?;
            spend(&mut delta_space, spec.filter_cost)?;
            let mut available = delta_space;
            spend(&mut available, overdraft)?;
            spend(&mut available, seen_bytes)?;
            if seen.len() >= limits.input_rows {
                return Err(Error::WorkLimit);
            }
            if !seen.insert((source, id.clone())) || (seed && current.is_none()) {
                return Err(Error::InvalidValue);
            }
            let cache = self.cache.get_mut(source).ok_or(Error::InvalidValue)?;
            let current = match current {
                Some(row) if spec.accepts(&id, &row)? => Some(row),
                _ => None,
            };
            if cache.get(&id) == current.as_ref() {
                continue;
            }
            let old = cache.remove(&id);
            for (row, weight) in old
                .iter()
                .map(|row| (row, -1))
                .chain(current.iter().map(|row| (row, 1)))
            {
                let bytes = charge(
                    row.iter(),
                    768usize.checked_add(id.len()).ok_or(Error::Overflow)?,
                    2,
                )?;
                spend(&mut delta_space, INPUT_DELTA_BYTES)?;
                if matches!(self.plan.joins, Joins::Chain(_)) {
                    chain::charge_input(&mut delta_space, row)?;
                }
                if weight == -1 {
                    spend(&mut delta_space, bytes)?;
                }
                inputs.record(weight, 1)?;
                retained.record(weight, bytes)?;
                let working_retained = retained.apply(self.retained, usize::MAX)?;
                let mut available = delta_space;
                spend(&mut available, seen_bytes)?;
                overdraft = working_retained.saturating_sub(limits.retained_bytes);
                spend(&mut available, overdraft)?;
                match &self.plan.joins {
                    Joins::Pair { keys, .. } => {
                        let key = keys
                            .get(source)
                            .and_then(|&index| row.get(index))
                            .ok_or(Error::InvalidValue)?;
                        if *key != Value::Null {
                            join_deltas = join_deltas.checked_add(1).ok_or(Error::Overflow)?;
                            joins
                                .get_mut(source)
                                .ok_or(Error::InvalidValue)?
                                .add((key.clone(), row.clone()), weight)?;
                        }
                    }
                    Joins::Chain(_) => chain_inputs
                        .get_mut(source)
                        .ok_or(Error::InvalidValue)?
                        .add(row.clone(), weight)?,
                    Joins::None => singles.add(row.clone(), weight)?,
                }
            }
            if let Some(row) = current {
                cache.insert(id, row);
            }
        }
        drop(seen);
        let input_rows = inputs.apply(self.input_rows, limits.input_rows)?;
        spend(&mut delta_space, overdraft)?;
        let singles = singles.finish()?;
        let joined = if let Joins::Pair { index, .. } = &mut self.plan.joins {
            let [left, right] = joins;
            let pairs = pair_budget(delta_space, join_deltas, limits.max_pairs)?;
            let result = index.step_bounded(&left.finish()?, &right.finish()?, pairs)?;
            let released = join_deltas
                .checked_mul(INPUT_DELTA_BYTES)
                .ok_or(Error::Overflow)?;
            delta_space = delta_space.checked_add(released).ok_or(Error::Overflow)?;
            spend(
                &mut delta_space,
                result
                    .iter()
                    .count()
                    .checked_mul(JOIN_PAIR_BYTES)
                    .ok_or(Error::Overflow)?,
            )?;
            Some(result)
        } else {
            None
        };
        let chained = if let Joins::Chain(stages) = &mut self.plan.joins {
            Some(chain::step(
                stages,
                chain_inputs,
                &mut delta_space,
                &mut retained,
                self.retained,
                limits,
                self.plan.layout.width().ok_or(Error::Overflow)?,
            )?)
        } else {
            None
        };
        let rows = singles
            .iter()
            .map(|(row, weight)| (Rows::Single(row), weight))
            .chain(
                joined
                    .iter()
                    .flat_map(Batch::iter)
                    .map(|((left, right), weight)| (Rows::Pair(left, right), weight)),
            )
            .chain(
                chained
                    .iter()
                    .flat_map(Batch::iter)
                    .map(|(row, weight)| (Rows::Chain(row), weight)),
            );
        let sink = self.plan.layout.project(
            rows,
            &mut retained,
            &mut delta_space,
            self.plan.stage_cost,
            mode,
            (self.retained, limits.retained_bytes),
        )?;
        drop(joined);
        drop(chained);
        drop(singles);
        let mut result_rows = Delta::default();
        let mut result_bytes = Delta::default();
        let mut ordered = BatchBuilder::new(
            mode,
            self.plan.stage_cost.checked_div(4).ok_or(Error::Overflow)?,
        )?;
        let mut remove = Vec::new();
        for ((sort, row), weight) in sink.iter() {
            result_rows.record(weight, 1)?;
            result_bytes.record(weight, charge(row.iter(), 32, 6)?)?;
            retained.record(
                weight,
                charge(row.iter(), 768, 2)?
                    .checked_add(sort.retained_bytes()?)
                    .ok_or(Error::Overflow)?,
            )?;
            let key = match weight {
                -1 => {
                    let (key, _) = self.ordered.get(sort).ok_or(Error::InvalidOrderKey)?;
                    if self.plan.prefix.is_none() {
                        remove.push(*key);
                    }
                    *key
                }
                1 => allocate_key(&mut self.next_key)?,
                _ => return Err(Error::InvalidOrderKey),
            };
            ordered.add((sort.clone(), (key, row.clone())), weight)?;
        }
        self.input_rows = input_rows;
        self.result_rows = result_rows.apply(self.result_rows, limits.result_rows)?;
        if self
            .result_rows
            .checked_mul(self.plan.columns.len())
            .ok_or(Error::Overflow)?
            > limits.result_cells
        {
            return Err(Error::WorkLimit);
        }
        self.result_bytes = result_bytes.apply(self.result_bytes, limits.result_bytes)?;
        self.retained = retained.apply(self.retained, limits.retained_bytes)?;
        let ordered = ordered.finish()?;
        self.ordered.step(&ordered)?;
        if let Some(prefix) = &mut self.plan.prefix {
            let edits = prefix.update(
                &self.ordered,
                &ordered,
                &mut self.next_key,
                &mut delta_space,
            )?;
            return Ok((self, edits));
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
        Ok((self, Edits { remove, put }))
    }
}

#[cfg(test)]
mod tests;
