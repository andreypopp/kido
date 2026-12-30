use std::rc::Rc;

use crate::ivm::{Batch, Error, Join};
use crate::ivm_plan::{Column, JoinKind};

use super::{Delta, Row, Value, layout::Rows, spend};

type Tuple = Rc<[Option<Row>]>;
const KEYED_BYTES: usize = 512;
const PAIR_BYTES: usize = 512;
const RETAINED_TUPLE_BYTES: usize = 512;

#[derive(Debug)]
pub(super) struct Stage {
    kind: JoinKind,
    left: Column,
    right: usize,
    index: Join<Value, Tuple, Row>,
}

impl Stage {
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
    scratch: &mut usize,
    retained: &mut Delta,
    retained_used: usize,
    limits: super::Limits,
) -> Result<Batch<Tuple>, Error> {
    let mut inputs = inputs.into_iter();
    let seed = inputs.next().ok_or(Error::InvalidValue)?;
    let mut current = Batch::new();
    for (row, weight) in seed.iter() {
        spend(scratch, KEYED_BYTES)?;
        current.add(Rc::from([Some(row.clone())]), weight)?;
    }
    let mut pairs = limits.max_pairs;
    for (slot, (stage, source)) in stages.iter_mut().zip(inputs).enumerate() {
        let mut left = Batch::new();
        let mut right = Batch::new();
        for (row, weight) in current.iter() {
            let key = Rows::Chain(row).get(stage.left)?;
            if stage.kind == JoinKind::Left || *key != Value::Null {
                spend(scratch, KEYED_BYTES)?;
                if slot != 0 {
                    retained.record(weight, RETAINED_TUPLE_BYTES)?;
                }
                left.add((key.clone(), row.clone()), weight)?;
            }
        }
        for (row, weight) in source.iter() {
            let key = row.get(stage.right).ok_or(Error::InvalidValue)?;
            if *key != Value::Null {
                spend(scratch, KEYED_BYTES)?;
                right.add((key.clone(), row.clone()), weight)?;
            }
        }
        retained.apply(retained_used, limits.retained_bytes)?;
        let limit = pairs.min(scratch.checked_div(PAIR_BYTES).ok_or(Error::Overflow)?);
        let mut remaining = limit;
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
                let joined = stage.index.step_counted(&left, &right, &mut remaining)?;
                charge_pairs(scratch, &mut pairs, limit, remaining)?;
                for ((left, right), weight) in joined.iter() {
                    append(left, Some(right.clone()), weight)?;
                }
            }
            JoinKind::Left => {
                let joined = stage
                    .index
                    .step_left_counted(&left, &right, &mut remaining)?;
                charge_pairs(scratch, &mut pairs, limit, remaining)?;
                for ((left, right), weight) in joined.iter() {
                    append(left, right.clone(), weight)?;
                }
            }
        }
        current = next;
    }
    Ok(current)
}

fn charge_pairs(
    scratch: &mut usize,
    pairs: &mut usize,
    limit: usize,
    remaining: usize,
) -> Result<(), Error> {
    let used = limit.checked_sub(remaining).ok_or(Error::Overflow)?;
    spend(pairs, used)?;
    spend(
        scratch,
        used.checked_mul(PAIR_BYTES).ok_or(Error::Overflow)?,
    )
}
