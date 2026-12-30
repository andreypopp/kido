use std::rc::Rc;

use crate::ivm::{Batch, Error, Join};
use crate::ivm_plan::{Column, JoinKind};

use super::{Row, Value, sort::Rows, spend, step::Ledger, text_len};

type Tuple = Rc<[Option<Row>]>;
const KEYED_BYTES: usize = 512;
const PAIR_BYTES: usize = 512;
const RETAINED_TUPLE_BYTES: usize = 512;
const TEXT_WORK_FACTOR: usize = 16;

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

#[derive(Debug)]
pub(super) struct Stage {
    kind: JoinKind,
    left: Column,
    right: usize,
    index: Join<Value, Tuple, Row>,
}

impl Stage {
    /// The position of the join key in a row of the joined source.
    pub(super) fn key(&self) -> usize {
        self.right
    }

    pub(super) fn new(kind: JoinKind, left: Column, right: usize) -> Self {
        Self {
            kind,
            left,
            right,
            index: Join::new(),
        }
    }
}

pub(super) fn step(
    stages: &mut [Stage],
    inputs: Vec<Batch<Row>>,
    ledger: &mut Ledger,
    output_width: usize,
) -> Result<Batch<Tuple>, Error> {
    let Ledger {
        scratch,
        clock,
        retained,
        used,
        limits,
        ..
    } = ledger;
    let (retained_used, limits) = (*used, *limits);
    let mut inputs = inputs.into_iter();
    let seed = inputs.next().ok_or(Error::InvalidValue)?;
    let mut current = Batch::new();
    for (row, weight) in seed.iter() {
        spend(scratch, KEYED_BYTES)?;
        charge_input(scratch, row)?;
        current.add(Rc::from([Some(row.clone())]), weight)?;
    }
    let last = stages.len().checked_sub(1).ok_or(Error::InvalidValue)?;
    for (slot, (stage, source)) in stages.iter_mut().zip(inputs).enumerate() {
        let mut left = Batch::new();
        let mut right = Batch::new();
        for (row, weight) in current.iter() {
            let key = left_key(Rows::Chain(row), stage.left)?;
            if stage.kind == JoinKind::Left || !matches!(key, Value::Null) {
                spend(
                    scratch,
                    KEYED_BYTES.saturating_add(tuple_text(row).saturating_mul(TEXT_WORK_FACTOR)),
                )?;
                if slot != 0 {
                    retained.record(weight, RETAINED_TUPLE_BYTES)?;
                }
                left.add((key.clone(), row.clone()), weight)?;
            }
        }
        for (row, weight) in source.iter() {
            let key = right_key(row, stage.right)?;
            if !matches!(key, Value::Null) {
                spend(scratch, KEYED_BYTES)?;
                charge_input(scratch, row)?;
                right.add((key.clone(), row.clone()), weight)?;
            }
        }
        retained.apply(retained_used, limits.retained_bytes)?;
        let factor = if slot == last {
            TEXT_WORK_FACTOR.saturating_add(output_width)
        } else {
            TEXT_WORK_FACTOR
        };
        let mut debit = |left: &Tuple, right: Option<&Row>| {
            clock.tick()?;
            let bytes = tuple_text(left).saturating_add(right.map_or(0, text_bytes));
            spend(
                scratch,
                PAIR_BYTES.saturating_add(bytes.saturating_mul(factor)),
            )
        };
        let mut next = Batch::new();
        let mut append = |left: &Tuple, right: Option<Row>, weight| {
            let tuple = left
                .iter()
                .cloned()
                .chain(std::iter::once(right))
                .collect::<Tuple>();
            next.add(tuple, weight)
        };
        match stage.kind {
            JoinKind::Inner => {
                let joined = stage
                    .index
                    .step_with(&left, &right, |left, right| debit(left, Some(right)))?;
                for ((left, right), weight) in joined.iter() {
                    append(left, Some(right.clone()), weight)?;
                }
            }
            JoinKind::Left => {
                let joined = stage.index.step_left_with(&left, &right, debit)?;
                for ((left, right), weight) in joined.iter() {
                    append(left, right.clone(), weight)?;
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
            Stage::new(
                JoinKind::Inner,
                Column {
                    source: 0,
                    index: 0,
                },
                0,
            )
        };
        let second = || {
            Stage::new(
                JoinKind::Inner,
                Column {
                    source: 0,
                    index: 1,
                },
                0,
            )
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
