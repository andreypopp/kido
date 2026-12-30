use std::collections::BTreeMap;
use std::rc::Rc;

use crate::ivm::{Batch, Error};
use crate::ivm_plan::Extreme;

use super::{Delta, Row, Value, text_len};

const VALUE_BYTES: usize = 192;

type Values = BTreeMap<Value, i64>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Aggregate {
    Count,
    Sum,
    Extreme(Extreme),
}

#[derive(Clone, Copy, Debug, Default)]
struct Metric {
    values: i128,
    sum: i128,
    magnitude: i128,
}

#[derive(Clone, Debug)]
struct WideTotals {
    count: i128,
    metrics: Vec<Metric>,
}

impl WideTotals {
    fn new(width: usize) -> Self {
        Self {
            count: 0,
            metrics: vec![Metric::default(); width],
        }
    }

    fn add(&mut self, kinds: &[Aggregate], values: &[Value], weight: i64) -> Result<(), Error> {
        if values.len() != self.metrics.len() {
            return Err(Error::InvalidValue);
        }
        let weight = i128::from(weight);
        self.count = self.count.checked_add(weight).ok_or(Error::Overflow)?;
        for ((metric, kind), value) in self.metrics.iter_mut().zip(kinds).zip(values) {
            if *value == Value::Null {
                continue;
            }
            metric.values = metric.values.checked_add(weight).ok_or(Error::Overflow)?;
            if *kind == Aggregate::Sum {
                let Value::Integer(value) = value else {
                    return Err(Error::InvalidValue);
                };
                let change = weight
                    .checked_mul(i128::from(*value))
                    .ok_or(Error::Overflow)?;
                metric.sum = metric.sum.checked_add(change).ok_or(Error::Overflow)?;
                let size = weight
                    .checked_mul(i128::from(value.unsigned_abs()))
                    .ok_or(Error::Overflow)?;
                metric.magnitude = metric.magnitude.checked_add(size).ok_or(Error::Overflow)?;
            }
        }
        Ok(())
    }

    fn totals(
        &self,
        kinds: &[Aggregate],
        mut extreme: impl FnMut(usize, Extreme) -> Option<Value>,
    ) -> Result<Totals, Error> {
        if self.count < 0 {
            return Err(Error::Underflow);
        }
        let count = i64::try_from(self.count).map_err(|_| Error::Overflow)?;
        let metrics = self
            .metrics
            .iter()
            .zip(kinds)
            .enumerate()
            .map(|(index, (metric, kind))| {
                if metric.values < 0
                    || metric.values > self.count
                    || metric.magnitude < 0
                    || metric.sum.unsigned_abs() > metric.magnitude.unsigned_abs()
                    || metric.values == 0 && (metric.sum != 0 || metric.magnitude != 0)
                {
                    return Err(Error::Underflow);
                }
                // SQLite fails on an intermediate overflow, which depends on the row
                // order. No order can overflow when the magnitude fits.
                if metric.magnitude > i128::from(i64::MAX) {
                    return Err(Error::Overflow);
                }
                let value = match *kind {
                    Aggregate::Count => None,
                    Aggregate::Sum if metric.values == 0 => None,
                    Aggregate::Sum => Some(Value::Integer(
                        i64::try_from(metric.sum).map_err(|_| Error::Overflow)?,
                    )),
                    Aggregate::Extreme(end) => extreme(index, end),
                };
                let values = i64::try_from(metric.values).map_err(|_| Error::Overflow)?;
                Ok((values, value))
            })
            .collect::<Result<_, Error>>()?;
        Ok(Totals { count, metrics })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Totals {
    pub(super) count: i64,
    pub(super) metrics: Vec<(i64, Option<Value>)>,
}

// Skips only the values that this step removes, so the walk is bounded by the delta.
fn extreme(
    old: Option<&Values>,
    next: Option<&BTreeMap<&Value, i64>>,
    end: Extreme,
) -> Option<Value> {
    let kept = |(value, _): &(&Value, &i64)| next.and_then(|next| next.get(value)) != Some(&0);
    let added = |(_, count): &(&&Value, &i64)| **count > 0;
    let (old, new) = match end {
        Extreme::Min => (
            old.and_then(|old| old.iter().find(kept)),
            next.and_then(|next| next.iter().find(added)),
        ),
        Extreme::Max => (
            old.and_then(|old| old.iter().rev().find(kept)),
            next.and_then(|next| next.iter().rev().find(added)),
        ),
    };
    let values = old
        .map(|(value, _)| value)
        .into_iter()
        .chain(new.map(|(value, _)| *value));
    match end {
        Extreme::Min => values.min(),
        Extreme::Max => values.max(),
    }
    .cloned()
}

#[derive(Debug)]
struct Group {
    totals: WideTotals,
    values: Vec<Values>,
}

#[derive(Debug)]
pub(super) struct Groups {
    global: bool,
    kinds: Vec<Aggregate>,
    groups: BTreeMap<Row, Group>,
}

impl Groups {
    pub(super) fn new(global: bool, kinds: Vec<Aggregate>) -> Self {
        Self {
            global,
            kinds,
            groups: BTreeMap::new(),
        }
    }

    pub(super) fn step(
        &mut self,
        delta: &Batch<(Row, Vec<Value>)>,
        retained: &mut Delta,
        (used, limit): (usize, usize),
    ) -> Result<Batch<(Row, Totals)>, Error> {
        let width = self.kinds.len();
        let mut updates = BTreeMap::new();
        let mut changed = BTreeMap::<(&Row, usize), BTreeMap<&Value, i64>>::new();
        let global = Rc::from([]);
        if self.global && !self.groups.contains_key(&global) {
            updates.insert(&global, WideTotals::new(width));
        }
        for ((key, values), weight) in delta.iter() {
            updates
                .entry(key)
                .or_insert_with(|| {
                    self.groups
                        .get(key)
                        .map_or_else(|| WideTotals::new(width), |group| group.totals.clone())
                })
                .add(&self.kinds, values, weight)?;
            for (index, (kind, value)) in self.kinds.iter().zip(values).enumerate() {
                if matches!(kind, Aggregate::Extreme(_)) && *value != Value::Null {
                    let count = changed
                        .entry((key, index))
                        .or_default()
                        .entry(value)
                        .or_default();
                    *count = count.checked_add(weight).ok_or(Error::Overflow)?;
                }
            }
        }
        for (&(key, index), values) in &mut changed {
            let old = self.values(key, index);
            for (value, count) in values {
                let before = old.and_then(|old| old.get(*value)).copied().unwrap_or(0);
                *count = before.checked_add(*count).ok_or(Error::Overflow)?;
                if *count < 0 {
                    return Err(Error::Underflow);
                }
                if (before == 0) != (*count == 0) {
                    let bytes = text_len(value)
                        .checked_mul(2)
                        .and_then(|bytes| bytes.checked_add(VALUE_BYTES))
                        .ok_or(Error::Overflow)?;
                    retained.record(if before == 0 { 1 } else { -1 }, bytes)?;
                }
            }
        }
        retained.apply(used, limit)?;
        let mut output = Batch::new();
        let mut staged = Vec::new();
        for (key, next) in updates {
            let old = self
                .groups
                .get(key)
                .map(|group| {
                    group.totals.totals(&self.kinds, |index, end| {
                        extreme(group.values.get(index), None, end)
                    })
                })
                .transpose()?;
            let totals = next.totals(&self.kinds, |index, end| {
                extreme(self.values(key, index), changed.get(&(key, index)), end)
            })?;
            let present = self.global || totals.count != 0;
            let new = present.then_some(totals);
            if old != new {
                if let Some(old) = old {
                    output.add((key.clone(), old), -1)?;
                }
                if let Some(new) = new {
                    output.add((key.clone(), new), 1)?;
                }
            }
            staged.push((key, present.then_some(next)));
        }
        let mut gone = Vec::new();
        for (key, next) in staged {
            if let Some(totals) = next {
                self.groups
                    .entry(key.clone())
                    .or_insert_with(|| Group {
                        totals: WideTotals::new(width),
                        values: vec![Values::new(); width],
                    })
                    .totals = totals;
            } else {
                gone.push(key);
            }
        }
        for ((key, index), values) in &changed {
            let stored = self
                .groups
                .get_mut(*key)
                .and_then(|group| group.values.get_mut(*index))
                .ok_or(Error::InvalidGroupKey)?;
            for (&value, &count) in values {
                if count == 0 {
                    stored.remove(value);
                } else {
                    stored.insert(value.clone(), count);
                }
            }
        }
        for key in gone {
            self.groups.remove(key);
        }
        Ok(output)
    }

    fn values(&self, key: &Row, index: usize) -> Option<&Values> {
        self.groups.get(key)?.values.get(index)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(n: i64) -> Row {
        Rc::from([Value::Integer(n)])
    }

    fn batch<const N: usize>(rows: [((Row, Vec<Value>), i64); N]) -> Batch<(Row, Vec<Value>)> {
        Batch::consolidate(rows).unwrap()
    }

    fn step(
        groups: &mut Groups,
        delta: &Batch<(Row, Vec<Value>)>,
    ) -> Result<Batch<(Row, Totals)>, Error> {
        groups.step(delta, &mut Delta::default(), (1 << 20, 1 << 21))
    }

    #[test]
    fn multi_metric_overflow_leaves_every_group_unchanged() {
        let mut groups = Groups::new(false, vec![Aggregate::Sum, Aggregate::Sum]);
        let row = (key(1), vec![Value::Integer(i64::MAX), Value::Null]);
        step(&mut groups, &batch([(row.clone(), 1)])).unwrap();
        let overflow = batch([
            ((key(0), vec![Value::Integer(0), Value::Integer(4)]), 1),
            ((key(1), vec![Value::Integer(1), Value::Integer(2)]), 1),
        ]);
        assert_eq!(step(&mut groups, &overflow), Err(Error::Overflow));
        let result = step(&mut groups, &batch([(row, -1)])).unwrap();
        assert_eq!(result.iter().count(), 1);
        assert_eq!(groups.groups.len(), 0);
    }

    #[test]
    fn extremes_follow_retractions_and_refuse_retained_growth_before_insertion() {
        let ends = [Extreme::Min, Extreme::Max].map(Aggregate::Extreme);
        let mut groups = Groups::new(true, ends.to_vec());
        let row = |n| (Rc::from([]), vec![Value::Integer(n), Value::Integer(n)]);
        let totals = |count, min, max| Totals {
            count,
            metrics: vec![
                (count, Some(Value::Integer(min))),
                (count, Some(Value::Integer(max))),
            ],
        };
        let last = |result: Batch<(Row, Totals)>| {
            result
                .iter()
                .find(|(_, weight)| *weight == 1)
                .map(|((_, totals), _)| totals.clone())
        };
        let seeded = step(&mut groups, &batch([(row(1), 1), (row(5), 2), (row(9), 1)]));
        assert_eq!(last(seeded.unwrap()), Some(totals(4, 1, 9)));
        let moved = step(
            &mut groups,
            &batch([(row(1), -1), (row(9), -1), (row(7), 1)]),
        );
        assert_eq!(last(moved.unwrap()), Some(totals(3, 5, 7)));
        assert_eq!(
            step(&mut groups, &batch([(row(5), -1)]))
                .unwrap()
                .iter()
                .count(),
            2
        );
        let full = groups.step(&batch([(row(3), 1)]), &mut Delta::default(), (100, 100));
        assert_eq!(full, Err(Error::WorkLimit));
        assert_eq!(
            groups.values(&Rc::from([]), 0).map(|values| values.len()),
            Some(2)
        );
    }
}
