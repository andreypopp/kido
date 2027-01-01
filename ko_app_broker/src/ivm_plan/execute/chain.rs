use std::cell::RefCell;
use std::rc::Rc;

use crate::ivm::{Batch, Error, Join, OuterJoin, OuterKind};
use crate::ivm_plan::{Column, JoinKind};

use super::{
    Computation, Filters, Input, Row, Value, charge, sort::Rows, spend, step::Ledger,
    step::source_row, text_len,
};

type Tuple = Rc<[Option<Row>]>;
const KEYED_BYTES: usize = 512;
const PAIR_BYTES: usize = 512;
const RETAINED_TUPLE_BYTES: usize = 512;
const TEXT_WORK_FACTOR: usize = 16;
/// The memory of a row in the index of an outer join, above that of an inner one.
const OUTER_ROW_BYTES: usize = 320;

fn text_bytes(row: &Row) -> usize {
    row.iter().map(text_len).fold(0, usize::saturating_add)
}

fn tuple_text(tuple: &Tuple) -> usize {
    tuple
        .iter()
        .flatten()
        .map(text_bytes)
        .fold(0, usize::saturating_add)
}

/// The join key of the left side. A missed outer join gives NULL.
pub(super) fn left_key(rows: Rows<'_>, column: Column) -> Result<&Value, Error> {
    rows.get(column)
}

/// The join key of the right side.
pub(super) fn right_key(row: &Row, at: usize) -> Result<&Value, Error> {
    row.get(at).ok_or(Error::InvalidValue)
}

pub(super) fn charge_input(remaining: &mut usize, row: &Row) -> Result<(), Error> {
    spend(remaining, text_bytes(row).saturating_mul(TEXT_WORK_FACTOR))
}

/// The retained rows of a stage.
#[derive(Debug)]
enum Index {
    /// An inner join, or a LEFT JOIN without a condition.
    Join(Join<Value, Tuple, Row>),
    Outer(OuterJoin<Value, Tuple, Row>),
    Each(Box<Each>),
}

/// `json_each` or `json_tree` of the rows before it. It keeps no rows.
#[derive(Debug)]
pub(super) struct Each {
    /// The program of the arguments, with the guards of its columns.
    pub(super) program: Computation<Column>,
    /// What runs on each element.
    pub(super) input: Input,
}

#[derive(Debug)]
pub(super) struct Stage {
    kind: JoinKind,
    key: Option<(Column, usize)>,
    condition: Filters,
    index: Index,
}

impl Stage {
    pub(super) fn each(kind: JoinKind, condition: Filters, each: Each) -> Self {
        Self {
            kind,
            key: None,
            condition,
            index: Index::Each(Box::new(each)),
        }
    }

    pub(super) fn is_each(&self) -> bool {
        matches!(self.index, Index::Each(_))
    }

    pub(super) fn kind(&self) -> JoinKind {
        self.kind
    }

    /// The position of the join key in a row of the joined source.
    pub(super) fn key(&self) -> Option<usize> {
        self.key.map(|(_, right)| right)
    }

    pub(super) fn new(kind: JoinKind, key: Option<(Column, usize)>, condition: Filters) -> Self {
        let unconditional = condition.is_empty();
        let outer = |kind| Index::Outer(OuterJoin::new(kind));
        let index = match kind {
            JoinKind::Inner => Index::Join(Join::new()),
            JoinKind::Left if unconditional => Index::Join(Join::new()),
            JoinKind::Left => outer(OuterKind::Left),
            JoinKind::Right => outer(OuterKind::Right),
            JoinKind::Full => outer(OuterKind::Full),
        };
        Self {
            kind,
            key,
            condition,
            index,
        }
    }
}

/// The key of every row of a join without a key.
const NO_KEY: Value = Value::Integer(0);

/// The keyed rows of the two sides of a stage.
type Sides<K> = (Batch<(K, Tuple)>, Batch<(K, Row)>);

/// Keys the rows of a stage. `key` gives the key of a row from its value and
/// whether the join preserves its side, or `None` to leave the row out.
/// `retains` gives the bytes that the index adds for a row with this key, or
/// `None` if the index does not keep the row.
#[allow(clippy::too_many_arguments)]
fn sides<K: Ord + Clone>(
    stage_key: Option<(Column, usize)>,
    preserved: (bool, bool),
    slot: usize,
    // The places in a tuple whose rows no cache holds.
    elements: &[usize],
    current: &Batch<Tuple>,
    source: &Batch<Row>,
    ledger: &mut Ledger,
    key: impl Fn(&Value, bool) -> Option<K>,
    retains: impl Fn(&K) -> Option<usize>,
) -> Result<Sides<K>, Error> {
    let tuple = if slot == 0 { 0 } else { RETAINED_TUPLE_BYTES };
    let mut left = Batch::new();
    let mut right = Batch::new();
    for (row, weight) in current.iter() {
        let value = match stage_key {
            Some((column, _)) => left_key(Rows::Chain(row), column)?,
            None => &NO_KEY,
        };
        if let Some(key) = key(value, preserved.0) {
            spend(
                &mut ledger.scratch,
                KEYED_BYTES.saturating_add(tuple_text(row).saturating_mul(TEXT_WORK_FACTOR)),
            )?;
            let mut bytes = retains(&key).map_or(0, |index| tuple.saturating_add(index));
            if bytes > 0 {
                for element in elements.iter().filter_map(|&at| row.get(at)?.as_ref()) {
                    bytes = charge(element.iter(), bytes, 1)?;
                }
            }
            if bytes > 0 {
                ledger.retained.record(weight, bytes)?;
            }
            left.add((key, row.clone()), weight)?;
        }
    }
    for (row, weight) in source.iter() {
        let value = match stage_key {
            Some((_, at)) => right_key(row, at)?,
            None => &NO_KEY,
        };
        if let Some(key) = key(value, preserved.1) {
            spend(&mut ledger.scratch, KEYED_BYTES)?;
            charge_input(&mut ledger.scratch, row)?;
            // The row of an inner index is in the charge of its source row.
            if let Some(bytes @ 1..) = retains(&key) {
                ledger.retained.record(weight, bytes)?;
            }
            right.add((key, row.clone()), weight)?;
        }
    }
    ledger
        .retained
        .apply(ledger.used, ledger.limits.retained_bytes)?;
    Ok((left, right))
}

pub(super) fn step(
    stages: &mut [Stage],
    inputs: Vec<Batch<Row>>,
    ledger: &mut Ledger,
    output_width: usize,
) -> Result<Batch<Tuple>, Error> {
    let elements: Vec<usize> = (1..)
        .zip(stages.iter())
        .filter(|(_, stage)| stage.is_each())
        .map(|(at, _)| at)
        .collect();
    let mut inputs = inputs.into_iter();
    let seed = inputs.next().ok_or(Error::InvalidValue)?;
    let mut current = Batch::new();
    for (row, weight) in seed.iter() {
        spend(&mut ledger.scratch, KEYED_BYTES)?;
        charge_input(&mut ledger.scratch, row)?;
        current.add(Rc::from([Some(row.clone())]), weight)?;
    }
    let last = stages.len().checked_sub(1).ok_or(Error::InvalidValue)?;
    for (slot, stage) in stages.iter_mut().enumerate() {
        let source = if stage.is_each() {
            Batch::new()
        } else {
            inputs.next().ok_or(Error::InvalidValue)?
        };
        let factor = if slot == last {
            TEXT_WORK_FACTOR.saturating_add(output_width)
        } else {
            TEXT_WORK_FACTOR
        };
        let debit = |ledger: &mut Ledger, left: Option<&Tuple>, right: Option<&Row>| {
            ledger.clock.tick()?;
            let bytes = left
                .map_or(0, tuple_text)
                .saturating_add(right.map_or(0, text_bytes));
            spend(
                &mut ledger.scratch,
                PAIR_BYTES.saturating_add(bytes.saturating_mul(factor)),
            )
        };
        let mut next = Batch::new();
        let mut append = |left: Option<&Tuple>, right: Option<Row>, weight| {
            let missing = std::iter::repeat_n(None, slot.saturating_add(1));
            let tuple: Tuple = match left {
                Some(left) => left.iter().cloned().chain([right]).collect(),
                None => missing.chain([right]).collect(),
            };
            next.add(tuple, weight)
        };
        let preserved = (
            matches!(stage.kind, JoinKind::Left | JoinKind::Full),
            matches!(stage.kind, JoinKind::Right | JoinKind::Full),
        );
        let conditional = !stage.condition.is_empty();
        let condition = &mut stage.condition;
        let mut holds = |ledger: &mut Ledger, left: &Tuple, right: &Row| {
            let rows = Rows::Joining(left, Some(right));
            Ok::<_, Error>(condition.apply(rows, ledger)?.is_some())
        };
        match &mut stage.index {
            Index::Join(index) => {
                // A NULL key matches nothing, as no right row keeps it.
                let (left, right) = sides(
                    stage.key,
                    preserved,
                    slot,
                    &elements,
                    &current,
                    &source,
                    ledger,
                    |value, preserved| {
                        (preserved || !matches!(value, Value::Null)).then(|| value.clone())
                    },
                    |_| Some(0),
                )?;
                if stage.kind == JoinKind::Inner {
                    let joined = index.step_with(&left, &right, |left, right| {
                        debit(ledger, Some(left), Some(right))
                    })?;
                    for ((left, right), weight) in joined.iter() {
                        if !conditional || holds(ledger, left, right)? {
                            append(Some(left), Some(right.clone()), weight)?;
                        }
                    }
                } else {
                    let joined = index.step_left_with(&left, &right, |left, right| {
                        debit(ledger, Some(left), right)
                    })?;
                    for ((left, right), weight) in joined.iter() {
                        append(Some(left), right.clone(), weight)?;
                    }
                }
            }
            Index::Each(each) => {
                for (left, weight) in current.iter() {
                    let args = each
                        .program
                        .args
                        .iter()
                        .map(|&column| Rows::Chain(left).get(column))
                        .collect::<Result<Vec<_>, _>>()?;
                    let elements = ledger.expand(each.program.program, &args)?;
                    let mut matched = false;
                    for (ordinal, mut cells) in (0..).zip(elements) {
                        ledger.clock.tick()?;
                        cells.push(Value::Integer(ordinal));
                        let Some(row) = source_row(&mut each.input, cells.into(), ledger)? else {
                            continue;
                        };
                        debit(ledger, Some(left), Some(&row))?;
                        if holds(ledger, left, &row)? {
                            for (seen, value) in each.program.seen.iter_mut().zip(row.iter()) {
                                seen.see(value)?;
                            }
                            matched = true;
                            append(Some(left), Some(row), weight)?;
                        }
                    }
                    if !matched && stage.kind == JoinKind::Left {
                        append(Some(left), None, weight)?;
                    }
                }
            }
            Index::Outer(index) => {
                let (left, right) = sides(
                    stage.key,
                    preserved,
                    slot,
                    &elements,
                    &current,
                    &source,
                    ledger,
                    |value, preserved| {
                        let key = (!matches!(value, Value::Null)).then(|| value.clone());
                        (preserved || key.is_some()).then_some(key)
                    },
                    |key| key.as_ref().map(|_| OUTER_ROW_BYTES),
                )?;
                let ledger = RefCell::new(&mut *ledger);
                let joined = index.step_with(
                    &left,
                    &right,
                    |left, right| holds(&mut ledger.borrow_mut(), left, right),
                    |left, right| debit(&mut ledger.borrow_mut(), left, right),
                )?;
                for ((left, right), weight) in joined.iter() {
                    append(left.as_ref(), right.clone(), weight)?;
                }
            }
        }
        current = next;
    }
    Ok(current)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ivm_plan::execute::{Clock, Delta};

    #[test]
    fn amplified_text_charges_next_stage_even_when_right_is_empty() {
        let short = Value::Integer(1);
        let wide = Value::Text("w".repeat(4096).into());
        let left = Batch::consolidate([(Rc::from([short.clone(), wide]), 1)]).unwrap();
        let right =
            Batch::consolidate((0..4).map(|n| (Rc::from([short.clone(), Value::Integer(n)]), 1)))
                .unwrap();
        let first = || {
            let column = Column {
                source: 0,
                index: 0,
            };
            Stage::new(JoinKind::Inner, Some((column, 0)), Filters::default())
        };
        let second = || {
            let column = Column {
                source: 0,
                index: 1,
            };
            Stage::new(JoinKind::Inner, Some((column, 0)), Filters::default())
        };
        let run = |stages: &mut [Stage], inputs| {
            let mut ledger = Ledger {
                scratch: 500_000,
                retained: Delta::default(),
                used: 0,
                limits: super::super::Limits::default(),
                clock: Clock::new(None),
                scalars: None,
                failed: None,
            };
            step(stages, inputs, &mut ledger, 0)
        };
        assert_eq!(
            run(&mut [first()], vec![left.clone(), right.clone()])
                .unwrap()
                .iter()
                .count(),
            4
        );
        assert_eq!(
            run(&mut [first(), second()], vec![left, right, Batch::new()]),
            Err(Error::WorkLimit)
        );
    }
}
