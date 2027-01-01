use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use crate::ivm::{Batch, Error, RealSum, average, average_real};
use crate::ivm_plan::{Extreme, MAX_TEXT};

use super::list::{self, Changes, Members};
use super::window::{FLUSH_ROWS, heavy};
use super::{Delta, Real, Row, Value, text_len};

const VALUE_BYTES: usize = 192;

// A group has at most `i64::MAX` values, so below this limit their absolute values
// sum to less than 2^1023 and SQLite cannot reach infinity in any row order.
const REAL_SUM_LIMIT: f64 = f64::from_bits((1023 + 960) << 52);

type Values = BTreeMap<Value, i64>;

/// What a sum gives as its output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Finish {
    Sum,
    Average,
    Total,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Aggregate {
    Count,
    Sum(Finish),
    RealSum(Finish),
    Extreme(Extreme),
    /// The number of different values.
    Distinct,
    /// A sum of computed values: that of integers until a real comes.
    Mixed(Finish),
    /// The joined texts of the list at this position.
    List(usize),
}

impl Aggregate {
    /// Whether its result can be a sum of real numbers.
    pub(super) fn inexact(self) -> bool {
        matches!(self, Self::RealSum(_) | Self::Mixed(_))
    }

    /// Whether the groups keep how often each value is in them.
    fn counts_values(self) -> bool {
        matches!(self, Self::Extreme(_) | Self::Distinct)
    }
}

#[derive(Clone, Debug, Default)]
struct Metric {
    values: i128,
    sum: i128,
    magnitude: i128,
    real: Option<Box<RealSum>>,
    /// The reals in the sum.
    reals: i128,
}

#[derive(Clone, Debug)]
struct WideTotals {
    count: i128,
    metrics: Vec<Metric>,
}

impl WideTotals {
    fn new(kinds: &[Aggregate]) -> Self {
        Self {
            count: 0,
            metrics: kinds
                .iter()
                .map(|&kind| Metric {
                    real: kind.inexact().then(Box::default),
                    ..Metric::default()
                })
                .collect(),
        }
    }

    // An empty sum starts again, so it keeps no residue of the values that left.
    fn reset_empty(&mut self) {
        for metric in &mut self.metrics {
            if metric.reals == 0
                && let Some(real) = &mut metric.real
            {
                **real = RealSum::default();
            }
        }
    }

    fn real_bytes(&self) -> Result<usize, Error> {
        self.metrics
            .iter()
            .filter_map(|metric| metric.real.as_ref())
            .try_fold(0usize, |total, real| {
                size_of::<RealSum>()
                    .checked_add(real.heap_bytes())
                    .and_then(|bytes| total.checked_add(bytes))
                    .ok_or(Error::Overflow)
            })
    }

    fn add(&mut self, kinds: &[Aggregate], values: &[Value], weight: i64) -> Result<(), Error> {
        // The values of the lists follow those of the metrics.
        if values.len() < self.metrics.len() {
            return Err(Error::InvalidValue);
        }
        let real_weight = weight;
        let weight = i128::from(weight);
        self.count = self.count.checked_add(weight).ok_or(Error::Overflow)?;
        for ((metric, kind), value) in self.metrics.iter_mut().zip(kinds).zip(values) {
            if *value == Value::Null {
                continue;
            }
            metric.values = metric.values.checked_add(weight).ok_or(Error::Overflow)?;
            let mixed = matches!(kind, Aggregate::Mixed(_));
            if let Some(real) = &mut metric.real
                && (!mixed || matches!(value, Value::Real(_)))
            {
                let Value::Real(value) = value else {
                    return Err(Error::InvalidValue);
                };
                if value.get().abs() >= REAL_SUM_LIMIT {
                    return Err(Error::Overflow);
                }
                real.add(value.get(), real_weight)?;
                metric.reals = metric.reals.checked_add(weight).ok_or(Error::Overflow)?;
            } else if matches!(kind, Aggregate::Sum(_) | Aggregate::Mixed(_)) {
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
        mut counted: impl FnMut(usize, Aggregate) -> Option<Value>,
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
                let values = i64::try_from(metric.values).map_err(|_| Error::Overflow)?;
                // A mixed sum without reals is that of its integers.
                let exact = match *kind {
                    Aggregate::Mixed(finish) if metric.reals == 0 => Aggregate::Sum(finish),
                    kind => kind,
                };
                let value = match exact {
                    Aggregate::Count => None,
                    Aggregate::Sum(Finish::Total)
                    | Aggregate::RealSum(Finish::Total)
                    | Aggregate::Mixed(Finish::Total)
                        if values == 0 =>
                    {
                        Some(real_value(0.0)?)
                    }
                    Aggregate::Sum(_) | Aggregate::RealSum(_) | Aggregate::Mixed(_)
                        if values == 0 =>
                    {
                        None
                    }
                    Aggregate::Sum(finish) => {
                        let sum = i64::try_from(metric.sum).map_err(|_| Error::Overflow)?;
                        Some(match finish {
                            Finish::Sum => Value::Integer(sum),
                            Finish::Average => {
                                real_value(average(sum, values).ok_or(Error::InvalidValue)?)?
                            }
                            Finish::Total => real_value(sum as f64)?,
                        })
                    }
                    Aggregate::RealSum(finish) | Aggregate::Mixed(finish) => {
                        let mut sum = metric.real.as_deref().ok_or(Error::InvalidValue)?.clone();
                        if metric.sum != 0 {
                            sum.add(metric.sum as f64, 1)?;
                        }
                        let total = sum.total()?;
                        Some(real_value(match finish {
                            Finish::Average => {
                                average_real(total, values).ok_or(Error::InvalidValue)?
                            }
                            Finish::Sum | Finish::Total => total,
                        })?)
                    }
                    Aggregate::Extreme(_) | Aggregate::Distinct | Aggregate::List(_) => {
                        counted(index, *kind)
                    }
                };
                // Only COUNT reads the count of values. Without it, a changed count
                // alone changes no output of an average or a total.
                let values = match kind {
                    Aggregate::Sum(Finish::Average | Finish::Total)
                    | Aggregate::RealSum(Finish::Average | Finish::Total)
                    | Aggregate::Mixed(Finish::Average | Finish::Total)
                    | Aggregate::Distinct
                    | Aggregate::List(_) => 0,
                    _ => values,
                };
                Ok((values, value))
            })
            .collect::<Result<_, Error>>()?;
        Ok(Totals { count, metrics })
    }
}

// A tiny negative average rounds to -0.0, which the identity of rows tells apart
// from 0.0.
fn real_value(value: f64) -> Result<Value, Error> {
    Real::new(value + 0.0)
        .map(Value::Real)
        .ok_or(Error::InvalidValue)
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Totals {
    pub(super) count: i64,
    pub(super) metrics: Vec<(i64, Option<Value>)>,
}

/// The different values after the changed counts.
fn distinct(old: Option<&Values>, next: Option<&BTreeMap<&Value, i64>>) -> Option<Value> {
    let mut count = old.map_or(0, BTreeMap::len);
    for (&value, &after) in next.into_iter().flatten() {
        match (old.is_some_and(|old| old.contains_key(value)), after) {
            (true, 0) => count = count.checked_sub(1)?,
            (false, 1..) => count = count.checked_add(1)?,
            _ => {}
        }
    }
    i64::try_from(count).ok().map(Value::Integer)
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
    /// The totals of the output, `None` before a seed computed it.
    emitted: Option<Totals>,
    values: Vec<Values>,
    lists: Vec<Members>,
}

#[derive(Debug)]
pub(super) struct Groups {
    global: bool,
    kinds: Vec<Aggregate>,
    lists: Vec<list::Spec>,
    groups: BTreeMap<Row, Group>,
    /// The members of all lists.
    members: usize,
    /// The groups whose output a seed has not computed.
    pending: BTreeSet<Row>,
}

impl Groups {
    pub(super) fn new(global: bool, kinds: Vec<Aggregate>, lists: Vec<list::Spec>) -> Self {
        Self {
            global,
            kinds,
            lists,
            groups: BTreeMap::new(),
            members: 0,
            pending: BTreeSet::new(),
        }
    }

    fn group(&self) -> Group {
        Group {
            totals: WideTotals::new(&self.kinds),
            emitted: None,
            values: vec![Values::new(); self.kinds.len()],
            lists: self.lists.iter().map(|_| Members::default()).collect(),
        }
    }

    /// Takes the change of the input. A seed with lists only keeps the rows:
    /// [`Groups::flush`] gives their output, so it joins the texts once.
    pub(super) fn step(
        &mut self,
        delta: &Batch<(Row, Vec<Value>)>,
        seed: bool,
        retained: &mut Delta,
        (used, limit): (usize, usize),
    ) -> Result<Batch<(Row, Totals)>, Error> {
        let later = seed && !self.lists.is_empty();
        let mut updates = BTreeMap::new();
        let mut changed = BTreeMap::<(&Row, usize), BTreeMap<&Value, i64>>::new();
        let mut listed = BTreeMap::<(&Row, usize), Changes>::new();
        let global = Rc::from([]);
        if self.global && !self.groups.contains_key(&global) {
            updates.insert(&global, WideTotals::new(&self.kinds));
        }
        for ((key, values), weight) in delta.iter() {
            updates
                .entry(key)
                .or_insert_with(|| {
                    self.groups.get(key).map_or_else(
                        || WideTotals::new(&self.kinds),
                        |group| group.totals.clone(),
                    )
                })
                .add(&self.kinds, values, weight)?;
            for (index, (kind, value)) in self.kinds.iter().zip(values).enumerate() {
                if let &Aggregate::List(at) = kind {
                    let spec = self.lists.get(at).ok_or(Error::InvalidValue)?;
                    let changes = listed.entry((key, at)).or_default();
                    list::collect(spec, changes, value, values, weight)?;
                } else if kind.counts_values() && *value != Value::Null {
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
        // The members of the lists that change, before and after.
        let (mut rebuilt, mut members) = (0usize, self.members);
        for (&(key, at), changes) in &listed {
            let spec = self.lists.get(at).ok_or(Error::InvalidValue)?;
            let empty = Members::default();
            let old = self
                .groups
                .get(key)
                .and_then(|group| group.lists.get(at))
                .unwrap_or(&empty);
            let after = old.after(spec, changes)?;
            if !changes.is_empty() {
                rebuilt = rebuilt.saturating_add(after);
                members = members.saturating_sub(old.len()).saturating_add(after);
            }
        }
        if !later && heavy(rebuilt, members) {
            return Err(Error::WorkLimit);
        }
        for (key, next) in &mut updates {
            next.reset_empty();
            if let Some(group) = self.groups.get(*key) {
                retained.record(-1, group.totals.real_bytes()?)?;
            }
            if self.global || next.count != 0 {
                retained.record(1, next.real_bytes()?)?;
            }
        }
        retained.apply(used, limit)?;
        for ((key, at), changes) in listed {
            if !self.groups.contains_key(key) {
                let group = self.group();
                self.groups.insert(key.clone(), group);
            }
            let members = self
                .groups
                .get_mut(key)
                .and_then(|group| group.lists.get_mut(at))
                .ok_or(Error::InvalidGroupKey)?;
            members.apply(changes, &mut |weight, bytes| retained.record(weight, bytes))?;
        }
        self.members = members;
        let mut output = Batch::new();
        let mut staged = Vec::new();
        for (key, next) in updates {
            let group = self.groups.get(key);
            let old = group.and_then(|group| group.emitted.as_ref());
            let present = self.global || next.count != 0;
            if !present && group.is_some_and(|group| group.lists.iter().any(|l| l.len() > 0)) {
                return Err(Error::Underflow);
            }
            let new = if present && !later {
                Some(self.totals(key, &next, &changed, retained)?)
            } else {
                None
            };
            if old != new.as_ref() {
                if let Some(old) = old {
                    output.add((key.clone(), old.clone()), -1)?;
                }
                if let Some(new) = &new {
                    output.add((key.clone(), new.clone()), 1)?;
                }
            }
            if new.is_none()
                && let Some(old) = old
            {
                self.release(old, retained)?;
            }
            staged.push((key, present.then_some((next, new))));
        }
        let mut gone = Vec::new();
        for (key, next) in staged {
            if let Some((totals, emitted)) = next {
                if later {
                    self.pending.insert(key.clone());
                } else {
                    self.pending.remove(key);
                }
                if !self.groups.contains_key(key) {
                    let group = self.group();
                    self.groups.insert(key.clone(), group);
                }
                let group = self.groups.get_mut(key).ok_or(Error::InvalidGroupKey)?;
                group.totals = totals;
                // An equal result keeps its text, which the output row has too.
                if group.emitted != emitted {
                    group.emitted = emitted;
                }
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
            self.pending.remove(key);
        }
        Ok(output)
    }

    /// The totals of a group after a change. The members of its lists are
    /// already the new ones.
    fn totals(
        &self,
        key: &Row,
        next: &WideTotals,
        changed: &BTreeMap<(&Row, usize), BTreeMap<&Value, i64>>,
        retained: &mut Delta,
    ) -> Result<Totals, Error> {
        let group = self.groups.get(key);
        let old = group.and_then(|group| group.emitted.as_ref());
        let mut failed = None;
        let totals = next.totals(&self.kinds, |index, kind| {
            let values = || (self.values(key, index), changed.get(&(key, index)));
            match kind {
                Aggregate::Extreme(end) => extreme(values().0, values().1, end),
                Aggregate::List(at) => {
                    let before = old
                        .and_then(|old| old.metrics.get(index))
                        .and_then(|metric| metric.1.as_ref());
                    let spec = self.lists.get(at)?;
                    let text = match group.and_then(|group| group.lists.get(at)) {
                        Some(members) => members.text(spec.kind),
                        None => Members::default().text(spec.kind),
                    };
                    let text = match text {
                        Ok(text) => text,
                        Err(error) => {
                            failed = Some(error);
                            return None;
                        }
                    };
                    if before == Some(&text) {
                        return Some(text);
                    }
                    let released = before.map_or(Ok(()), |before| {
                        retained.record(-1, list::text_bytes(before))
                    });
                    let recorded =
                        released.and_then(|()| retained.record(1, list::text_bytes(&text)));
                    failed = recorded.err();
                    Some(text)
                }
                _ => distinct(values().0, values().1),
            }
        });
        match failed {
            Some(error) => Err(error),
            None => totals,
        }
    }

    /// Takes back the charge of the texts of an output that goes.
    fn release(&self, old: &Totals, retained: &mut Delta) -> Result<(), Error> {
        for (kind, (_, value)) in self.kinds.iter().zip(&old.metrics) {
            if matches!(kind, Aggregate::List(_))
                && let Some(value) = value
            {
                retained.record(-1, list::text_bytes(value))?;
            }
        }
        Ok(())
    }

    pub(super) fn pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Computes the next groups of a seed.
    pub(super) fn flush(&mut self, retained: &mut Delta) -> Result<Batch<(Row, Totals)>, Error> {
        let mut output = Batch::new();
        let (mut rows, mut bytes) = (0usize, 0usize);
        while rows < FLUSH_ROWS && bytes < MAX_TEXT {
            let Some(key) = self.pending.pop_first() else {
                break;
            };
            let group = self.groups.get(&key).ok_or(Error::InvalidGroupKey)?;
            let listed = group.lists.iter().map(Members::len).sum();
            // Each change of such a group ends a step.
            if heavy(listed, self.members) {
                return Err(Error::WorkLimit);
            }
            let totals = self.totals(&key, &group.totals, &BTreeMap::new(), retained)?;
            bytes = totals
                .metrics
                .iter()
                .filter_map(|metric| metric.1.as_ref())
                .fold(bytes, |sum, value| sum.saturating_add(text_len(value)));
            rows = rows.saturating_add(1);
            output.add((key.clone(), totals.clone()), 1)?;
            self.groups
                .get_mut(&key)
                .ok_or(Error::InvalidGroupKey)?
                .emitted = Some(totals);
        }
        Ok(output)
    }

    /// What a metric gives from its totals.
    pub(super) fn value(&self, index: usize, count: i64, value: &Option<Value>) -> Value {
        match self.kinds.get(index) {
            Some(Aggregate::Count) => Value::Integer(count),
            _ => value.clone().unwrap_or(Value::Null),
        }
    }

    /// The bytes of the joined texts, which an output copies and compares.
    pub(super) fn list_bytes(&self, totals: &Totals) -> usize {
        self.kinds
            .iter()
            .zip(&totals.metrics)
            .filter(|(kind, _)| matches!(kind, Aggregate::List(_)))
            .filter_map(|(_, metric)| metric.1.as_ref())
            .fold(0, |sum, value| sum.saturating_add(text_len(value)))
    }

    /// Every group with the totals of its last output.
    pub(super) fn emitted(&self) -> impl Iterator<Item = (&Row, &Totals)> {
        self.groups
            .iter()
            .filter_map(|(key, group)| Some((key, group.emitted.as_ref()?)))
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
        groups.step(delta, false, &mut Delta::default(), (1 << 20, 1 << 21))
    }

    #[test]
    fn multi_metric_overflow_leaves_every_group_unchanged() {
        let mut groups = Groups::new(
            false,
            vec![Aggregate::Sum(Finish::Sum), Aggregate::Sum(Finish::Sum)],
            Vec::new(),
        );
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

    // Consistent input leaves an exact zero, so this retracts a different value.
    #[test]
    fn a_real_sum_without_values_keeps_no_residue() {
        let mut groups = Groups::new(true, vec![Aggregate::RealSum(Finish::Sum)], Vec::new());
        let row = |x| (Rc::from([]), vec![Value::Real(Real::new(x).unwrap())]);
        step(&mut groups, &batch([(row(1.0), 1)])).unwrap();
        step(&mut groups, &batch([(row(2.0), -1)])).unwrap();
        let result = step(&mut groups, &batch([(row(5.0), 1)])).unwrap();
        let sum = result
            .iter()
            .find(|(_, weight)| *weight == 1)
            .and_then(|((_, totals), _)| totals.metrics.first().cloned());
        assert_eq!(sum, Some((1, Some(Value::Real(Real::new(5.0).unwrap())))));
    }

    #[test]
    fn a_real_sum_is_charged_while_its_group_is_retained() {
        let mut groups = Groups::new(false, vec![Aggregate::RealSum(Finish::Sum)], Vec::new());
        let row = |x| (key(1), vec![Value::Real(Real::new(x).unwrap())]);
        let bytes = |values: &[f64]| {
            let mut sum = RealSum::default();
            for &value in values {
                sum.add(value, 1).unwrap();
            }
            (sum.heap_bytes(), size_of::<RealSum>() + sum.heap_bytes())
        };
        let (_, one) = bytes(&[1.0]);
        let (heap, four) = bytes(&[1.0, 1e80, 1e160, 1e240]);
        assert!(heap > 0);
        let mut step = |delta, used, limit| {
            let mut retained = Delta::default();
            let result = groups.step(&delta, false, &mut retained, (used, limit));
            (
                result.map(|_| (retained.remove, retained.add)),
                groups.groups.len(),
            )
        };
        let first = batch([(row(1.0), 1)]);
        assert_eq!(step(first, 0, one - 1), (Err(Error::WorkLimit), 0));
        assert_eq!(step(batch([(row(1.0), 1)]), 0, one), (Ok((0, one)), 1));
        let more = || batch([(row(1e80), 1), (row(1e160), 1), (row(1e240), 1)]);
        assert_eq!(step(more(), one, four - 1), (Err(Error::WorkLimit), 1));
        assert_eq!(step(more(), one, four), (Ok((one, four)), 1));
        let all = batch([1.0, 1e80, 1e160, 1e240].map(|x| (row(x), -1)));
        assert_eq!(step(all, four, four), (Ok((four, 0)), 0));
    }

    #[test]
    fn a_real_sum_refuses_values_that_could_overflow_in_sqlite() {
        assert_eq!(REAL_SUM_LIMIT, 2f64.powi(960));
        let mut groups = Groups::new(false, vec![Aggregate::RealSum(Finish::Sum)], Vec::new());
        let row = |n, x| (key(n), vec![Value::Real(Real::new(x).unwrap())]);
        let below = REAL_SUM_LIMIT.next_down();
        step(
            &mut groups,
            &batch([(row(1, below), 1), (row(2, -below), 1)]),
        )
        .unwrap();
        for limit in [REAL_SUM_LIMIT, -REAL_SUM_LIMIT] {
            let delta = batch([(row(0, 1.0), 1), (row(1, limit), 1)]);
            assert_eq!(step(&mut groups, &delta), Err(Error::Overflow));
            assert_eq!(groups.groups.len(), 2);
        }
        step(
            &mut groups,
            &batch([(row(1, below), -1), (row(2, -below), -1)]),
        )
        .unwrap();
        assert_eq!(groups.groups.len(), 0);
    }

    fn folds() -> Vec<Aggregate> {
        let finishes = [Finish::Average, Finish::Total];
        [Aggregate::Sum, Aggregate::RealSum]
            .into_iter()
            .flat_map(|sum| finishes.map(sum))
            .collect()
    }

    fn outputs(result: &Batch<(Row, Totals)>, weight: i64) -> Vec<Vec<Option<Value>>> {
        result
            .iter()
            .filter(|(_, found)| *found == weight)
            .map(|((_, totals), _)| {
                totals
                    .metrics
                    .iter()
                    .map(|(_, value)| value.clone())
                    .collect()
            })
            .collect()
    }

    fn real(value: f64) -> Option<Value> {
        Some(Value::Real(Real::new(value).unwrap()))
    }

    #[test]
    fn averages_and_totals_change_only_with_their_values() {
        let mut groups = Groups::new(true, folds(), Vec::new());
        let row = |n: Option<i32>| {
            let integer = n.map_or(Value::Null, |n| Value::Integer(n.into()));
            let number = n.map_or(Value::Null, |n| Value::Real(Real::new(n.into()).unwrap()));
            let values = vec![integer.clone(), integer, number.clone(), number];
            (Rc::from([]), values)
        };
        let empty = vec![None, real(0.0), None, real(0.0)];
        let seeded = step(&mut groups, &batch([(row(None), 1)])).unwrap();
        assert_eq!(outputs(&seeded, 1), std::slice::from_ref(&empty));
        let four = vec![real(4.0); 4];
        let added = step(&mut groups, &batch([(row(Some(4)), 1)])).unwrap();
        assert_eq!(outputs(&added, -1), std::slice::from_ref(&empty));
        assert_eq!(outputs(&added, 1), std::slice::from_ref(&four));
        // The sum stays, the count of values does not.
        let zero = batch([(row(Some(0)), 1), (row(None), -1)]);
        let halved = step(&mut groups, &zero).unwrap();
        assert_eq!(outputs(&halved, -1), [four]);
        assert_eq!(
            outputs(&halved, 1),
            [[real(2.0), real(4.0), real(2.0), real(4.0)]]
        );
        let same = batch([(row(Some(2)), 1), (row(Some(0)), -1)]);
        let same = step(&mut groups, &same).unwrap();
        assert_eq!(
            outputs(&same, 1),
            [vec![real(3.0), real(6.0), real(3.0), real(6.0)]]
        );
        // Other values with the same average and total change nothing.
        let unchanged = batch([
            (row(Some(1)), 1),
            (row(Some(5)), 1),
            (row(Some(4)), -1),
            (row(Some(2)), -1),
        ]);
        assert_eq!(step(&mut groups, &unchanged).unwrap().iter().count(), 0);
        // Only NULL is left.
        let gone = batch([(row(Some(1)), -1), (row(Some(5)), -1), (row(None), 1)]);
        let gone = step(&mut groups, &gone).unwrap();
        assert_eq!(outputs(&gone, 1), [empty]);
        step(&mut groups, &batch([(row(Some(0)), 1), (row(None), 1)])).unwrap();
        // One more value of zero keeps the sum and the average. Only the count of
        // values changes.
        let counted = batch([(row(Some(0)), 1), (row(None), -1)]);
        assert_eq!(step(&mut groups, &counted).unwrap().iter().count(), 0);
    }

    // Without a total beside it, only the average can tell that the count changed.
    #[test]
    fn an_average_follows_the_count_of_values_at_an_equal_sum() {
        for (kind, value) in [
            (
                Aggregate::Sum(Finish::Average),
                Value::Integer as fn(i64) -> Value,
            ),
            (Aggregate::RealSum(Finish::Average), |n| {
                Value::Real(Real::new(n as f64).unwrap())
            }),
        ] {
            let mut groups = Groups::new(false, vec![kind], Vec::new());
            let row = |n| (key(1), vec![value(n)]);
            step(&mut groups, &batch([(row(4), 1)])).unwrap();
            let result = step(&mut groups, &batch([(row(0), 1)])).unwrap();
            assert_eq!(outputs(&result, -1), [[real(4.0)]]);
            assert_eq!(outputs(&result, 1), [[real(2.0)]]);
        }
    }

    #[test]
    fn a_tiny_negative_average_is_a_positive_zero() {
        let mut groups = Groups::new(false, vec![Aggregate::RealSum(Finish::Average)], Vec::new());
        let row = |x| (key(1), vec![Value::Real(Real::new(x).unwrap())]);
        let tiny = batch([(row(-f64::from_bits(1)), 1), (row(0.0), 1)]);
        let result = step(&mut groups, &tiny).unwrap();
        assert_eq!(outputs(&result, 1), [[real(0.0)]]);
    }

    // Integers above 2^53 and of both signs, bit for bit as SQLite gives them.
    #[test]
    fn integer_averages_and_totals_have_the_bits_of_sqlite() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(n INTEGER) STRICT")
            .unwrap();
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        for round in 0..300 {
            db.execute("DELETE FROM t", []).unwrap();
            let kinds = vec![
                Aggregate::Sum(Finish::Average),
                Aggregate::Sum(Finish::Total),
            ];
            let mut groups = Groups::new(true, kinds, Vec::new());
            let rows = (0..=round % 40)
                .map(|n| {
                    state ^= state << 13;
                    state ^= state >> 7;
                    state ^= state << 17;
                    let large = i64::try_from(state >> 11).unwrap();
                    let value = match state % 4 {
                        0 => large.checked_neg().unwrap(),
                        1 => large % 1000,
                        _ => large,
                    };
                    db.execute("INSERT INTO t VALUES (?)", [value]).unwrap();
                    let values = vec![Value::Integer(value); 2];
                    ((key(n), values), 1)
                })
                .map(|((_, values), weight)| ((Rc::from([]), values), weight));
            let delta = Batch::consolidate(rows).unwrap();
            let result = step(&mut groups, &delta).unwrap();
            let theirs: (f64, f64) = db
                .query_row("SELECT avg(n), total(n) FROM t", [], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .unwrap();
            assert_eq!(outputs(&result, 1), [[real(theirs.0), real(theirs.1)]]);
        }
    }

    #[test]
    fn extremes_follow_retractions_and_refuse_retained_growth_before_insertion() {
        let ends = [Extreme::Min, Extreme::Max].map(Aggregate::Extreme);
        let mut groups = Groups::new(true, ends.to_vec(), Vec::new());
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
        let full = groups.step(
            &batch([(row(3), 1)]),
            false,
            &mut Delta::default(),
            (100, 100),
        );
        assert_eq!(full, Err(Error::WorkLimit));
        assert_eq!(
            groups.values(&Rc::from([]), 0).map(|values| values.len()),
            Some(2)
        );
    }
}
