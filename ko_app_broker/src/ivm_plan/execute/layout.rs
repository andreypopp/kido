use std::rc::Rc;

use super::{Delta, Row, Value, charge, spend, text_len};
use crate::ivm::{Batch, BatchBuilder, BatchMode, Distinct, Error, Group};
use crate::ivm_plan::{Column, Expr, Plan};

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
    Sum,
}

#[derive(Debug)]
struct GroupLayout {
    columns: Vec<Slot>,
    sum: Option<Slot>,
    outputs: Vec<GroupOutput>,
    state: Group<Row>,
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
            let mut sum = None;
            let group_outputs = plan
                .outputs
                .iter()
                .map(|out| {
                    Some(match out.expr {
                        Expr::Column(column) => GroupOutput::Key(
                            plan.group_by.iter().position(|&group| group == column)?,
                        ),
                        Expr::Count => GroupOutput::Count,
                        Expr::Sum(column) => {
                            sum = Some(slot(column)?);
                            GroupOutput::Sum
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
                sum,
                outputs: group_outputs,
                state: if plan.group_by.is_empty() {
                    Group::global(Rc::from([]))
                } else {
                    Group::new()
                },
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
        Some(Self { projection, sort })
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
        mut remaining: usize,
        sink_cost: usize,
        mode: BatchMode,
    ) -> Result<Deltas, Error> {
        let mut projected =
            BatchBuilder::new(mode, sink_cost.checked_div(4).ok_or(Error::Overflow)?)?;
        match &mut self.projection {
            Projection::Grouped(layout) => {
                let group_input_cost = layout
                    .columns
                    .len()
                    .checked_mul(size_of::<Value>())
                    .and_then(|size| size.checked_add(192))
                    .ok_or(Error::Overflow)?;
                let mut input = BatchBuilder::new(mode, group_input_cost)?;
                for (rows, weight) in rows {
                    spend(&mut remaining, group_input_cost)?;
                    let key = layout
                        .columns
                        .iter()
                        .map(|slot| slot.get(rows).cloned())
                        .collect::<Result<Row, _>>()?;
                    let value = match layout.sum.map(|slot| slot.get(rows)).transpose()? {
                        Some(Value::Integer(value)) => Some(*value),
                        None | Some(Value::Null) => None,
                        _ => return Err(Error::InvalidValue),
                    };
                    input.add((key, value), weight)?;
                }
                let input = input.finish()?;
                let mut previous = None;
                for ((key, _), _) in input.iter() {
                    if previous != Some(key) {
                        spend(&mut remaining, sink_cost)?;
                        previous = Some(key);
                    }
                }
                if previous.is_none() && layout.columns.is_empty() {
                    spend(&mut remaining, sink_cost)?;
                }
                let totals = layout.state.step(&input)?;
                for ((key, totals), weight) in totals.iter() {
                    retained.record(weight, charge(key.iter(), 512, 2)?)?;
                    let row = layout
                        .outputs
                        .iter()
                        .map(|out| match *out {
                            GroupOutput::Key(index) => {
                                key.get(index).cloned().ok_or(Error::InvalidGroupKey)
                            }
                            GroupOutput::Count => Ok(Value::Integer(totals.count)),
                            GroupOutput::Sum => Ok(totals.sum.map_or(Value::Null, Value::Integer)),
                        })
                        .collect::<Result<Row, _>>()?;
                    projected.add((Self::sort(&self.sort, Rows::Single(key))?, row), weight)?;
                }
            }
            Projection::Flat { outputs, distinct } => {
                for (rows, weight) in rows {
                    spend(&mut remaining, sink_cost)?;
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
