use std::rc::Rc;

use super::{Delta, Row, Value, charge, multi_group, spend, text_len};
use crate::ivm::{Batch, BatchBuilder, BatchMode, Distinct, Error, Group};
use crate::ivm_plan::{Atom, Column, Expr, Plan, Predicate};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct SortValue {
    null_rank: bool,
    value: Direction,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Direction {
    Asc(Value),
    Desc(std::cmp::Reverse<Value>),
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct SortKey(Rc<[SortValue]>);

impl SortKey {
    pub(super) fn retained_bytes(&self) -> Result<usize, Error> {
        self.0.iter().try_fold(0usize, |total, term| {
            let (Direction::Asc(value) | Direction::Desc(std::cmp::Reverse(value))) = &term.value;
            text_len(value)
                .checked_mul(2)
                .and_then(|bytes| total.checked_add(bytes))
                .and_then(|total| total.checked_add(size_of::<SortValue>()))
                .ok_or(Error::Overflow)
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Rows<'a> {
    Single(&'a Row),
    Pair(&'a Row, &'a Row),
    Chain(&'a [Option<Row>]),
}

impl<'a> Rows<'a> {
    pub(super) fn get(self, column: Column) -> Result<&'a Value, Error> {
        let row = match self {
            Self::Single(row) if column.source == 0 => row,
            Self::Pair(left, _) if column.source == 0 => left,
            Self::Pair(_, right) if column.source == 1 => right,
            Self::Chain(rows) => match rows.get(column.source).ok_or(Error::InvalidValue)? {
                Some(row) => row,
                None => return Ok(&Value::Null),
            },
            _ => return Err(Error::InvalidValue),
        };
        row.get(column.index).ok_or(Error::InvalidValue)
    }
}
type OrderedRow = (SortKey, Row);
type Deltas = Batch<OrderedRow>;

#[derive(Clone, Copy, Debug)]
struct Slot(Column);

impl Slot {
    fn get(self, rows: Rows<'_>) -> Result<&Value, Error> {
        rows.get(self.0)
    }
}

#[derive(Clone, Copy, Debug)]
struct Sort {
    slot: Slot,
    descending: bool,
    nulls_first: bool,
}

#[derive(Debug)]
enum GroupOutput {
    Key(usize),
    Count,
    Metric(usize),
}

#[derive(Debug, Clone, Copy)]
enum Metric {
    Count(Slot),
    Sum(Slot),
}

fn sum_value(value: &Value) -> Result<Option<i64>, Error> {
    match value {
        Value::Integer(value) => Ok(Some(*value)),
        Value::Null => Ok(None),
        _ => Err(Error::InvalidValue),
    }
}

#[derive(Debug)]
enum GroupState {
    Single(Group<Row>),
    Multi(multi_group::Groups),
}

#[derive(Debug)]
enum GroupInput {
    Single(BatchBuilder<(Row, Option<i64>)>),
    Multi(BatchBuilder<(Row, Vec<Option<i64>>)>),
}

#[derive(Debug)]
enum MetricValues<'a> {
    Single(Option<i64>),
    Multi(&'a [(i64, Option<i64>)]),
}

impl MetricValues<'_> {
    fn value(&self, metric: &Metric, index: usize) -> Result<Value, Error> {
        let sum = |value: Option<i64>| value.map_or(Value::Null, Value::Integer);
        match (self, metric) {
            (Self::Single(value), Metric::Sum(_)) => Ok(sum(*value)),
            (Self::Multi(values), metric) => {
                let (count, value) = values.get(index).ok_or(Error::InvalidGroupKey)?;
                Ok(match metric {
                    Metric::Count(_) => Value::Integer(*count),
                    Metric::Sum(_) => sum(*value),
                })
            }
            _ => Err(Error::InvalidGroupKey),
        }
    }
}

fn charge_groups<'a>(
    keys: impl Iterator<Item = &'a Row>,
    global: bool,
    remaining: &mut usize,
    sink_cost: usize,
) -> Result<(), Error> {
    let mut previous = None;
    for key in keys {
        if previous != Some(key) {
            spend(remaining, sink_cost)?;
            previous = Some(key);
        }
    }
    if previous.is_none() && global {
        spend(remaining, sink_cost)?;
    }
    Ok(())
}

#[derive(Debug)]
struct GroupLayout {
    columns: Vec<Slot>,
    metrics: Vec<Metric>,
    outputs: Vec<GroupOutput>,
    state: GroupState,
}

#[derive(Debug)]
enum Projection {
    Flat {
        outputs: Vec<Slot>,
        distinct: Option<Distinct<OrderedRow>>,
    },
    Grouped(GroupLayout),
}

#[derive(Debug)]
pub(super) struct Layout {
    projection: Projection,
    sort: Vec<Sort>,
    filters: Vec<Predicate<Atom<Column, Value>>>,
    filter_cost: usize,
}

impl Layout {
    pub(super) fn compile(plan: &Plan, compact: impl Fn(Column) -> Option<usize>) -> Option<Self> {
        let slot = |column: Column| {
            Some(Slot(Column {
                index: compact(column)?,
                ..column
            }))
        };
        let grouped = !plan.group_by.is_empty()
            || plan
                .outputs
                .iter()
                .any(|out| !matches!(out.expr, Expr::Column(_)));
        let projection = if grouped {
            if plan.distinct {
                return None;
            }
            let mut metrics = Vec::new();
            let group_outputs = plan
                .outputs
                .iter()
                .map(|out| {
                    Some(match out.expr {
                        Expr::Column(column) => GroupOutput::Key(
                            plan.group_by.iter().position(|&group| group == column)?,
                        ),
                        Expr::Count(None) => GroupOutput::Count,
                        Expr::Count(Some(column)) | Expr::Sum(column) => {
                            let index = metrics.len();
                            let slot = slot(column)?;
                            metrics.push(if matches!(out.expr, Expr::Sum(_)) {
                                Metric::Sum(slot)
                            } else {
                                Metric::Count(slot)
                            });
                            GroupOutput::Metric(index)
                        }
                    })
                })
                .collect::<Option<_>>()?;
            Projection::Grouped(GroupLayout {
                columns: plan
                    .group_by
                    .iter()
                    .copied()
                    .map(slot)
                    .collect::<Option<_>>()?,
                state: if matches!(metrics.as_slice(), [] | [Metric::Sum(_)]) {
                    GroupState::Single(if plan.group_by.is_empty() {
                        Group::global(Rc::from([]))
                    } else {
                        Group::new()
                    })
                } else {
                    GroupState::Multi(multi_group::Groups::new(
                        plan.group_by.is_empty(),
                        metrics.len(),
                    ))
                },
                metrics,
                outputs: group_outputs,
            })
        } else {
            let outputs = plan
                .outputs
                .iter()
                .map(|out| match out.expr {
                    Expr::Column(column) => slot(column),
                    _ => None,
                })
                .collect::<Option<_>>()?;
            Projection::Flat {
                outputs,
                distinct: plan.distinct.then(Distinct::new),
            }
        };
        let sort = plan
            .order_by
            .iter()
            .map(|order| {
                Some(Sort {
                    slot: if grouped {
                        Slot(Column {
                            source: 0,
                            index: plan
                                .group_by
                                .iter()
                                .position(|&column| column == order.column)?,
                        })
                    } else {
                        slot(order.column)?
                    },
                    descending: order.descending,
                    nulls_first: order.nulls_first,
                })
            })
            .collect::<Option<_>>()?;
        Some(Self {
            projection,
            sort,
            filters: Vec::new(),
            filter_cost: 0,
        })
    }

    pub(super) fn add_filter(
        &mut self,
        filter: Predicate<Atom<Column, Value>>,
        size: usize,
    ) -> Option<()> {
        self.filter_cost = self.filter_cost.checked_add(size)?;
        self.filters.push(filter);
        Some(())
    }

    pub(super) fn width(&self) -> Option<usize> {
        let width = match &self.projection {
            Projection::Flat { outputs, .. } => outputs.len(),
            Projection::Grouped(group) => group.columns.len().checked_add(group.outputs.len())?,
        };
        self.sort.len().checked_add(width)
    }

    fn sort(terms: &[Sort], rows: Rows<'_>) -> Result<SortKey, Error> {
        terms
            .iter()
            .map(|term| {
                let value = term.slot.get(rows)?.clone();
                let null_rank = (value == Value::Null) != term.nulls_first;
                let value = if term.descending {
                    Direction::Desc(std::cmp::Reverse(value))
                } else {
                    Direction::Asc(value)
                };
                Ok(SortValue { null_rank, value })
            })
            .collect::<Result<_, _>>()
            .map(SortKey)
    }

    pub(super) fn project<'a>(
        &mut self,
        rows: impl Iterator<Item = (Rows<'a>, i64)>,
        retained: &mut Delta,
        remaining: &mut usize,
        sink_cost: usize,
        mode: BatchMode,
    ) -> Result<Deltas, Error> {
        let mut projected =
            BatchBuilder::new(mode, sink_cost.checked_div(4).ok_or(Error::Overflow)?)?;
        let filters = &self.filters;
        let filter_cost = self.filter_cost;
        let accepts = |rows: Rows<'_>, remaining: &mut usize| -> Result<bool, Error> {
            spend(remaining, filter_cost)?;
            for filter in filters {
                if !filter.matches(&mut |atom| Ok(atom.test.accepts(rows.get(atom.column)?)))? {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        match &mut self.projection {
            Projection::Grouped(layout) => {
                let metrics = &layout.metrics;
                let group_input_cost = layout
                    .columns
                    .len()
                    .checked_mul(size_of::<Value>())
                    .and_then(|size| size.checked_add(192))
                    .and_then(|size| size.checked_add(metrics.len().checked_mul(64)?))
                    .ok_or(Error::Overflow)?;
                let mut input = match layout.state {
                    GroupState::Single(_) => {
                        GroupInput::Single(BatchBuilder::new(mode, group_input_cost)?)
                    }
                    GroupState::Multi(_) => {
                        GroupInput::Multi(BatchBuilder::new(mode, group_input_cost)?)
                    }
                };
                for (rows, weight) in rows {
                    if !accepts(rows, remaining)? {
                        continue;
                    }
                    spend(remaining, group_input_cost)?;
                    let key = layout
                        .columns
                        .iter()
                        .map(|slot| slot.get(rows).cloned())
                        .collect::<Result<Row, _>>()?;
                    match &mut input {
                        GroupInput::Single(input) => {
                            let value = match metrics.as_slice() {
                                [] => None,
                                [Metric::Sum(slot)] => sum_value(slot.get(rows)?)?,
                                _ => return Err(Error::InvalidValue),
                            };
                            input.add((key, value), weight)?;
                        }
                        GroupInput::Multi(input) => {
                            let values = metrics
                                .iter()
                                .map(|metric| match *metric {
                                    Metric::Sum(slot) => sum_value(slot.get(rows)?),
                                    Metric::Count(slot) => {
                                        Ok((*slot.get(rows)? != Value::Null).then_some(0))
                                    }
                                })
                                .collect::<Result<Vec<_>, _>>()?;
                            input.add((key, values), weight)?;
                        }
                    }
                }
                let state_cost = metrics
                    .len()
                    .checked_mul(128)
                    .and_then(|bytes| bytes.checked_add(512))
                    .ok_or(Error::Overflow)?;
                let mut emit = |key: &Row, count, values: MetricValues<'_>, weight| {
                    retained.record(weight, charge(key.iter(), state_cost, 2)?)?;
                    let row = layout
                        .outputs
                        .iter()
                        .map(|out| match *out {
                            GroupOutput::Key(index) => {
                                key.get(index).cloned().ok_or(Error::InvalidGroupKey)
                            }
                            GroupOutput::Count => Ok(Value::Integer(count)),
                            GroupOutput::Metric(index) => values
                                .value(metrics.get(index).ok_or(Error::InvalidGroupKey)?, index),
                        })
                        .collect::<Result<Row, _>>()?;
                    projected.add((Self::sort(&self.sort, Rows::Single(key))?, row), weight)
                };
                let global = layout.columns.is_empty();
                match (&mut layout.state, input) {
                    (GroupState::Single(state), GroupInput::Single(input)) => {
                        let input = input.finish()?;
                        charge_groups(
                            input.iter().map(|((key, _), _)| key),
                            global,
                            remaining,
                            sink_cost,
                        )?;
                        for ((key, totals), weight) in state.step(&input)?.iter() {
                            emit(key, totals.count, MetricValues::Single(totals.sum), weight)?;
                        }
                    }
                    (GroupState::Multi(state), GroupInput::Multi(input)) => {
                        let input = input.finish()?;
                        charge_groups(
                            input.iter().map(|((key, _), _)| key),
                            global,
                            remaining,
                            sink_cost,
                        )?;
                        for ((key, totals), weight) in state.step(&input)?.iter() {
                            emit(
                                key,
                                totals.count,
                                MetricValues::Multi(&totals.metrics),
                                weight,
                            )?;
                        }
                    }
                    _ => return Err(Error::InvalidValue),
                }
            }
            Projection::Flat { outputs, distinct } => {
                for (rows, weight) in rows {
                    if !accepts(rows, remaining)? {
                        continue;
                    }
                    spend(remaining, sink_cost)?;
                    let row = outputs
                        .iter()
                        .map(|slot| slot.get(rows).cloned())
                        .collect::<Result<Row, _>>()?;
                    projected.add((Self::sort(&self.sort, rows)?, row), weight)?;
                }
                if let Some(distinct) = distinct {
                    let projected = distinct.step(&projected.finish()?)?;
                    for ((sort, row), weight) in projected.iter() {
                        retained.record(
                            weight,
                            charge(row.iter(), 512, 2)?
                                .checked_add(sort.retained_bytes()?)
                                .ok_or(Error::Overflow)?,
                        )?;
                    }
                    return Ok(projected);
                }
            }
        }
        projected.finish()
    }
}
