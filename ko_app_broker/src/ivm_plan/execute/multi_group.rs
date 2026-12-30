use std::collections::BTreeMap;
use std::rc::Rc;

use crate::ivm::{Batch, Error};

use super::Row;

#[derive(Clone, Copy, Debug, Default)]
struct Metric {
    values: i128,
    sum: i128,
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

    fn add(&mut self, values: &[Option<i64>], weight: i64) -> Result<(), Error> {
        if values.len() != self.metrics.len() {
            return Err(Error::InvalidValue);
        }
        let weight = i128::from(weight);
        self.count = self.count.checked_add(weight).ok_or(Error::Overflow)?;
        for (metric, value) in self.metrics.iter_mut().zip(values) {
            if let Some(value) = value {
                if *value < 0 {
                    return Err(Error::InvalidValue);
                }
                metric.values = metric.values.checked_add(weight).ok_or(Error::Overflow)?;
                metric.sum = metric
                    .sum
                    .checked_add(
                        weight
                            .checked_mul(i128::from(*value))
                            .ok_or(Error::Overflow)?,
                    )
                    .ok_or(Error::Overflow)?;
            }
        }
        Ok(())
    }

    fn totals(&self) -> Result<Totals, Error> {
        if self.count < 0 {
            return Err(Error::Underflow);
        }
        let count = i64::try_from(self.count).map_err(|_| Error::Overflow)?;
        let metrics = self
            .metrics
            .iter()
            .map(|metric| {
                if metric.values < 0
                    || metric.values > self.count
                    || metric.sum < 0
                    || metric.values == 0 && metric.sum != 0
                {
                    return Err(Error::Underflow);
                }
                Ok((
                    i64::try_from(metric.values).map_err(|_| Error::Overflow)?,
                    if metric.values == 0 {
                        None
                    } else {
                        Some(i64::try_from(metric.sum).map_err(|_| Error::Overflow)?)
                    },
                ))
            })
            .collect::<Result<_, Error>>()?;
        Ok(Totals { count, metrics })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Totals {
    pub(super) count: i64,
    pub(super) metrics: Vec<(i64, Option<i64>)>,
}

#[derive(Debug)]
pub(super) struct Groups {
    global: bool,
    width: usize,
    groups: BTreeMap<Row, WideTotals>,
}

impl Groups {
    pub(super) fn new(global: bool, width: usize) -> Self {
        Self {
            global,
            width,
            groups: BTreeMap::new(),
        }
    }

    pub(super) fn step(
        &mut self,
        delta: &Batch<(Row, Vec<Option<i64>>)>,
    ) -> Result<Batch<(Row, Totals)>, Error> {
        let mut updates = BTreeMap::new();
        let global = Rc::from([]);
        if self.global && !self.groups.contains_key(&global) {
            updates.insert(&global, WideTotals::new(self.width));
        }
        for ((key, values), weight) in delta.iter() {
            updates
                .entry(key)
                .or_insert_with(|| {
                    self.groups
                        .get(key)
                        .cloned()
                        .unwrap_or_else(|| WideTotals::new(self.width))
                })
                .add(values, weight)?;
        }
        let mut output = Batch::new();
        let mut staged = Vec::new();
        for (key, next) in updates {
            let old = self.groups.get(key).map(WideTotals::totals).transpose()?;
            let totals = next.totals()?;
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
        for (key, next) in staged {
            if let Some(next) = next {
                self.groups.insert(key.clone(), next);
            } else {
                self.groups.remove(key);
            }
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multi_metric_overflow_leaves_every_group_unchanged() {
        let key = |n| Rc::from([super::super::Value::Integer(n)]);
        let mut groups = Groups::new(false, 2);
        let row = (key(1), vec![Some(i64::MAX), None]);
        let add = Batch::consolidate([(row.clone(), 1)]).unwrap();
        groups.step(&add).unwrap();
        let overflow = Batch::consolidate([
            ((key(0), vec![Some(0), Some(4)]), 1),
            ((key(1), vec![Some(1), Some(2)]), 1),
        ])
        .unwrap();
        assert_eq!(groups.step(&overflow), Err(Error::Overflow));
        let remove = Batch::consolidate([(row, -1)]).unwrap();
        let result = groups.step(&remove).unwrap();
        assert_eq!(result.iter().count(), 1);
        assert_eq!(groups.groups.len(), 0);
    }
}
