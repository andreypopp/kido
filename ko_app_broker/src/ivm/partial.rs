use std::collections::{BTreeMap, btree_map};

use super::sides::read_side;
use super::{Batch, Error, JoinSide, RealSum, Snapshot};

/// What one metric of a [`Tally`] keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetricKind {
    /// Only the number of values that are not NULL, of either type.
    Count,
    Integer,
    Real,
}

/// One argument of an aggregate. NULL is `None`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Numeric {
    Integer(i64),
    Real(f64),
}

/// `values` is the number of values that are not NULL.
#[derive(Debug, Clone, PartialEq)]
pub enum Metric {
    Count {
        values: i128,
    },
    /// `magnitude` is the sum of the absolute values.
    Integer {
        values: i128,
        sum: i128,
        magnitude: i128,
    },
    Real {
        values: i128,
        sum: RealSum,
    },
}

fn plus(left: i128, right: i128) -> Result<i128, Error> {
    left.checked_add(right).ok_or(Error::Overflow)
}

fn times(left: i128, right: i128) -> Result<i128, Error> {
    left.checked_mul(right).ok_or(Error::Overflow)
}

impl Metric {
    fn add_value(&mut self, value: Numeric, weight: i64) -> Result<(), Error> {
        let by = i128::from(weight);
        match (self, value) {
            (Self::Count { values }, _) => *values = plus(*values, by)?,
            (
                Self::Integer {
                    values,
                    sum,
                    magnitude,
                },
                Numeric::Integer(value),
            ) => {
                *values = plus(*values, by)?;
                *sum = plus(*sum, times(by, value.into())?)?;
                *magnitude = plus(*magnitude, times(by, value.unsigned_abs().into())?)?;
            }
            (Self::Real { values, sum }, Numeric::Real(value)) => {
                *values = plus(*values, by)?;
                sum.add(value, weight)?;
            }
            _ => return Err(Error::InvalidValue),
        }
        Ok(())
    }

    fn add(&mut self, other: &Self, weight: i64) -> Result<(), Error> {
        let by = i128::from(weight);
        match (self, other) {
            (Self::Count { values }, Self::Count { values: more }) => {
                *values = plus(*values, times(*more, by)?)?;
            }
            (
                Self::Integer {
                    values,
                    sum,
                    magnitude,
                },
                Self::Integer {
                    values: more,
                    sum: more_sum,
                    magnitude: more_magnitude,
                },
            ) => {
                *values = plus(*values, times(*more, by)?)?;
                *sum = plus(*sum, times(*more_sum, by)?)?;
                *magnitude = plus(*magnitude, times(*more_magnitude, by)?)?;
            }
            (
                Self::Real { values, sum },
                Self::Real {
                    values: more,
                    sum: more_sum,
                },
            ) => {
                *values = plus(*values, times(*more, by)?)?;
                sum.add_sum(more_sum, weight)?;
            }
            _ => return Err(Error::InvalidValue),
        }
        Ok(())
    }

    fn is_zero(&self) -> bool {
        match self {
            Self::Count { values } => *values == 0,
            Self::Integer {
                values,
                sum,
                magnitude,
            } => (*values, *sum, *magnitude) == (0, 0, 0),
            Self::Real { values, sum } => *values == 0 && sum.is_zero(),
        }
    }

    /// Whether rows of positive weights can give this metric.
    fn possible(&self, rows: i128) -> bool {
        match self {
            Self::Count { values } => (0..=rows).contains(values),
            Self::Integer {
                values,
                sum,
                magnitude,
            } => {
                (0..=rows).contains(values)
                    && *magnitude >= 0
                    && sum.unsigned_abs() <= magnitude.unsigned_abs()
                    && (*values != 0 || *magnitude == 0)
            }
            Self::Real { values, sum } => {
                (0..=rows).contains(values) && (*values != 0 || sum.is_zero())
            }
        }
    }
}

/// The aggregate of a bag of rows, or the difference of two such aggregates.
/// An error can leave a part of the change.
///
/// Integer sums are not limited to `i64`. The reader checks `magnitude`, not
/// only `sum`, against `i64`, because SQLite can overflow at an intermediate
/// sum. A real sum or difference that leaves the finite range fails the step,
/// also for a key without a partner.
#[derive(Debug, Clone, PartialEq)]
pub struct Tally {
    pub rows: i128,
    pub metrics: Box<[Metric]>,
}

impl Tally {
    pub fn new(kinds: &[MetricKind]) -> Self {
        let metric = |kind: &MetricKind| match kind {
            MetricKind::Count => Metric::Count { values: 0 },
            MetricKind::Integer => Metric::Integer {
                values: 0,
                sum: 0,
                magnitude: 0,
            },
            MetricKind::Real => Metric::Real {
                values: 0,
                sum: RealSum::default(),
            },
        };
        Self {
            rows: 0,
            metrics: kinds.iter().map(metric).collect(),
        }
    }

    /// Adds `weight` copies of a row. `values` has one value for each metric.
    pub fn add_row(&mut self, values: &[Option<Numeric>], weight: i64) -> Result<(), Error> {
        if values.len() != self.metrics.len() {
            return Err(Error::InvalidValue);
        }
        self.rows = plus(self.rows, weight.into())?;
        for (metric, value) in self.metrics.iter_mut().zip(values) {
            if let Some(value) = *value {
                metric.add_value(value, weight)?;
            }
        }
        Ok(())
    }

    /// Adds `weight` times `other`, which has the same kinds of metrics.
    pub fn add(&mut self, other: &Self, weight: i64) -> Result<(), Error> {
        if other.metrics.len() != self.metrics.len() {
            return Err(Error::InvalidValue);
        }
        self.rows = plus(self.rows, times(other.rows, weight.into())?)?;
        for (metric, more) in self.metrics.iter_mut().zip(&other.metrics) {
            metric.add(more, weight)?;
        }
        Ok(())
    }

    pub fn is_zero(&self) -> bool {
        self.rows == 0 && self.metrics.iter().all(Metric::is_zero)
    }

    pub fn heap_bytes(&self) -> usize {
        let sums = self.metrics.iter().map(|metric| match metric {
            Metric::Real { sum, .. } => sum.heap_bytes(),
            Metric::Count { .. } | Metric::Integer { .. } => 0,
        });
        sums.fold(
            size_of_val::<[Metric]>(&self.metrics),
            usize::saturating_add,
        )
    }

    /// [`Error::Underflow`] unless rows with positive weights can give this
    /// tally. A tally that passes with no rows is zero in all parts.
    pub fn check(&self) -> Result<(), Error> {
        if self.rows >= 0 && self.metrics.iter().all(|metric| metric.possible(self.rows)) {
            Ok(())
        } else {
            Err(Error::Underflow)
        }
    }
}

type Groups<G> = BTreeMap<G, Tally>;

/// One side of an inner equality join, aggregated before the join: for each join
/// key `K` and each value `G` of its `GROUP BY` columns, one [`Tally`]. The
/// other side stays outside, as in [`join_sides`](super::join_sides).
#[derive(Debug)]
pub struct PartialJoin<K, G> {
    kinds: Box<[MetricKind]>,
    heap: fn(&K, &G) -> usize,
    keys: BTreeMap<K, Groups<G>>,
    retained: usize,
}

fn entry_bytes<K, G>(heap: fn(&K, &G) -> usize, key: &K, group: &G, tally_heap: usize) -> usize {
    size_of::<(K, G, Tally)>()
        .saturating_add(tally_heap)
        .saturating_add(heap(key, group))
}

impl<K: Ord + Clone, G: Ord> PartialJoin<K, G> {
    /// `heap` gives the heap bytes of a key and a group, the same for equal
    /// values.
    pub fn new(kinds: &[MetricKind], heap: fn(&K, &G) -> usize) -> Self {
        Self {
            kinds: kinds.into(),
            heap,
            keys: BTreeMap::new(),
            retained: 0,
        }
    }

    /// For each entry: the fixed sizes of `K`, `G` and [`Tally`], the metrics
    /// with the heap of their sums, and the `heap` of the constructor. A key
    /// counts once for each of its groups. The nodes of the trees do not count.
    pub fn retained_bytes(&self) -> usize {
        self.retained
    }

    /// Takes the changes of both sides of one step. `split` gives the group of a
    /// left row and writes its arguments, which start as NULL.
    ///
    /// `emit` gets `(group, right row, tally, weight)`, and the change of the
    /// join is the sum of `weight` times `tally`. A tally is not zero, but its
    /// `rows` can be zero or negative. With the difference `dT` of the step and
    /// the state `T`:
    ///
    /// - a right side in the state `Before` gives `dT x R_old + T_new x dR`;
    /// - a right side in the state `After` gives `dT x R_new + T_old x dR`.
    ///
    /// Keys come in ascending order. The right side is read at most once for a
    /// key, and only if `dT` is not zero. After an error, discard this value and
    /// what `emit` received.
    pub fn step<L: Ord, R: Ord, E: From<Error>>(
        &mut self,
        left: &Batch<(K, L)>,
        right: &Batch<(K, R)>,
        right_side: &mut impl JoinSide<K, R, E>,
        mut split: impl FnMut(&L, &mut [Option<Numeric>]) -> Result<G, E>,
        mut emit: impl FnMut(&G, &R, &Tally, i64) -> Result<(), E>,
    ) -> Result<(), E> {
        let snapshot = right_side.snapshot();
        let mut input = vec![None; self.kinds.len()];
        let mut difference = Groups::new();
        let mut lefts = left.iter().peekable();
        let mut rights = right.iter().peekable();
        loop {
            let key = match (lefts.peek(), rights.peek()) {
                (Some(((left, _), _)), Some(((right, _), _))) => left.min(right),
                (Some(((key, _), _)), None) | (None, Some(((key, _), _))) => key,
                (None, None) => return Ok(()),
            };
            while let Some(((_, row), weight)) = lefts.next_if(|((next, _), _)| next == key) {
                input.fill(None);
                let group = split(row, &mut input)?;
                difference
                    .entry(group)
                    .or_insert_with(|| Tally::new(&self.kinds))
                    .add_row(&input, weight)?;
            }
            difference.retain(|_, tally| !tally.is_zero());
            let own: BTreeMap<&R, i64> =
                std::iter::from_fn(|| rights.next_if(|((next, _), _)| next == key))
                    .map(|((_, row), weight)| (row, weight))
                    .collect();
            // `T_old` comes before the change of the state, `T_new` after it.
            if snapshot == Snapshot::After {
                self.probe(key, &own, &mut emit)?;
            }
            if !difference.is_empty() {
                read_side(right_side, key, Some(&own), |row, weight| {
                    for (group, tally) in &difference {
                        emit(group, row, tally, weight)?;
                    }
                    Ok(())
                })?;
                self.apply(key, &mut difference)?;
            }
            if snapshot == Snapshot::Before {
                self.probe(key, &own, &mut emit)?;
            }
        }
    }

    fn probe<R: Ord, E>(
        &self,
        key: &K,
        changes: &BTreeMap<&R, i64>,
        emit: &mut impl FnMut(&G, &R, &Tally, i64) -> Result<(), E>,
    ) -> Result<(), E> {
        if changes.is_empty() {
            return Ok(());
        }
        for (group, tally) in self.keys.get(key).into_iter().flatten() {
            for (&row, &weight) in changes {
                emit(group, row, tally, weight)?;
            }
        }
        Ok(())
    }

    fn apply(&mut self, key: &K, difference: &mut Groups<G>) -> Result<(), Error> {
        if let Some(groups) = self.keys.get_mut(key) {
            merge(groups, key, difference, self.heap, &mut self.retained)?;
            if groups.is_empty() {
                self.keys.remove(key);
            }
        } else {
            let mut groups = Groups::new();
            merge(&mut groups, key, difference, self.heap, &mut self.retained)?;
            if !groups.is_empty() {
                self.keys.insert(key.clone(), groups);
            }
        }
        Ok(())
    }
}

/// Adds the differences of one key, none of them zero, and empties them.
fn merge<K, G: Ord>(
    groups: &mut Groups<G>,
    key: &K,
    difference: &mut Groups<G>,
    heap: fn(&K, &G) -> usize,
    retained: &mut usize,
) -> Result<(), Error> {
    while let Some((group, change)) = difference.pop_first() {
        match groups.entry(group) {
            btree_map::Entry::Vacant(entry) => {
                change.check()?;
                let bytes = entry_bytes(heap, key, entry.key(), change.heap_bytes());
                *retained = retained.saturating_add(bytes);
                entry.insert(change);
            }
            btree_map::Entry::Occupied(mut entry) => {
                let before = entry.get().heap_bytes();
                entry.get_mut().add(&change, 1)?;
                entry.get().check()?;
                if entry.get().rows == 0 {
                    let bytes = entry_bytes(heap, key, entry.key(), before);
                    *retained = retained.saturating_sub(bytes);
                    entry.remove();
                } else {
                    *retained = retained
                        .saturating_sub(before)
                        .saturating_add(entry.get().heap_bytes());
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]
mod tests {
    use std::collections::BTreeMap;

    use rusqlite::{Connection, params};

    use super::*;
    use crate::ivm::tests::{Rng, batch, changes, mutate};
    use crate::ivm::{JoinIndex, average_real};

    /// (g, x, quarters of y)
    type Left = (Option<i64>, Option<i64>, Option<i64>);
    type Delta<R> = Batch<(i64, R)>;

    const KINDS: [MetricKind; 3] = [MetricKind::Integer, MetricKind::Real, MetricKind::Count];

    fn heap(_: &i64, group: &Option<i64>) -> usize {
        usize::try_from(group.unwrap_or_default()).unwrap()
    }

    fn recount<K: Ord + Clone, G: Ord>(partial: &PartialJoin<K, G>) -> usize {
        partial
            .keys
            .iter()
            .flat_map(|(key, groups)| {
                groups
                    .iter()
                    .map(|(group, tally)| entry_bytes(partial.heap, key, group, tally.heap_bytes()))
            })
            .sum()
    }

    /// A right side in the state after the step.
    #[derive(Default)]
    struct After {
        rows: Vec<(i64, i64)>,
        reads: Vec<i64>,
    }

    impl JoinSide<i64, i64, Error> for After {
        fn snapshot(&self) -> Snapshot {
            Snapshot::After
        }

        fn read(
            &mut self,
            key: &i64,
            push: &mut dyn FnMut(&i64, i64) -> Result<(), Error>,
        ) -> Result<(), Error> {
            self.reads.push(*key);
            for (on, name) in &self.rows {
                if on == key {
                    push(name, 1)?;
                }
            }
            Ok(())
        }
    }

    struct Before {
        index: JoinIndex<i64, i64>,
        reads: Vec<i64>,
    }

    impl JoinSide<i64, i64, Error> for Before {
        fn snapshot(&self) -> Snapshot {
            Snapshot::Before
        }

        fn read(
            &mut self,
            key: &i64,
            push: &mut dyn FnMut(&i64, i64) -> Result<(), Error>,
        ) -> Result<(), Error> {
            self.reads.push(*key);
            self.index.read(key, push)
        }
    }

    fn split(
        scale: f64,
    ) -> impl FnMut(&Left, &mut [Option<Numeric>]) -> Result<Option<i64>, Error> {
        move |&(g, x, y), input| {
            let [integer, real, count] = input else {
                return Err(Error::InvalidValue);
            };
            *integer = x.map(Numeric::Integer);
            *real = y.map(|y| Numeric::Real(y as f64 * scale));
            *count = x.map(Numeric::Integer);
            Ok(g)
        }
    }

    /// (name, g)
    type View = BTreeMap<(i64, Option<i64>), Tally>;

    fn recomputed(left: &[(i64, Left)], right: &[(i64, i64)], scale: f64) -> View {
        let mut view = View::new();
        for &(key, (g, x, y)) in left {
            for &(on, name) in right {
                if key != on {
                    continue;
                }
                let tally = view.entry((name, g)).or_insert_with(|| Tally::new(&KINDS));
                tally.rows += 1;
                let [
                    Metric::Integer {
                        values,
                        sum,
                        magnitude,
                    },
                    Metric::Real {
                        values: reals,
                        sum: real,
                    },
                    Metric::Count { values: count },
                ] = &mut *tally.metrics
                else {
                    unreachable!()
                };
                if let Some(x) = x {
                    *values += 1;
                    *count += 1;
                    *sum += i128::from(x);
                    *magnitude += i128::from(x.unsigned_abs());
                }
                if let Some(y) = y {
                    *reals += 1;
                    real.add(y as f64 * scale, 1).unwrap();
                }
            }
        }
        view
    }

    type SqlRow = (
        i64,
        Option<i64>,
        i64,
        i64,
        Option<i64>,
        Option<u64>,
        Option<u64>,
        Option<u64>,
    );

    fn from_sql(db: &Connection, left: &[(i64, Left)], right: &[(i64, i64)]) -> Vec<SqlRow> {
        db.execute_batch("DELETE FROM l; DELETE FROM r").unwrap();
        for &(k, (g, x, y)) in left {
            db.execute(
                "INSERT INTO l VALUES (?1, ?2, ?3, ?4)",
                params![k, g, x, y.map(|y| y as f64 * 0.25)],
            )
            .unwrap();
        }
        for &(k, name) in right {
            db.execute("INSERT INTO r VALUES (?1, ?2)", [k, name])
                .unwrap();
        }
        let mut query = db
            .prepare_cached(
                "SELECT r.name, l.g, COUNT(*), COUNT(l.x), SUM(l.x), AVG(l.x), SUM(l.y), AVG(l.y) \
                 FROM l JOIN r ON l.k = r.k GROUP BY r.name, l.g ORDER BY r.name, l.g",
            )
            .unwrap();
        let bits = |value: Option<f64>| value.map(f64::to_bits);
        query
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    bits(row.get(5)?),
                    bits(row.get(6)?),
                    bits(row.get(7)?),
                ))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn as_sql(view: &View) -> Vec<SqlRow> {
        view.iter()
            .map(|(&(name, g), tally)| {
                let [
                    Metric::Integer { values, sum, .. },
                    Metric::Real {
                        values: reals,
                        sum: real,
                    },
                    _,
                ] = &*tally.metrics
                else {
                    unreachable!()
                };
                let narrow = |value: i128| i64::try_from(value).unwrap();
                let sum = (*values > 0).then(|| narrow(*sum));
                let average = sum.and_then(|sum| crate::ivm::average(sum, narrow(*values)));
                let real = (*reals > 0).then(|| real.total().unwrap());
                let real_average = real.and_then(|real| average_real(real, narrow(*reals)));
                (
                    name,
                    g,
                    narrow(tally.rows),
                    narrow(*values),
                    sum,
                    average.map(f64::to_bits),
                    real.map(f64::to_bits),
                    real_average.map(f64::to_bits),
                )
            })
            .collect()
    }

    fn keys<R: Ord>(delta: &Delta<R>) -> Vec<i64> {
        let mut keys: Vec<_> = delta.iter().map(|((key, _), _)| *key).collect();
        keys.dedup();
        keys
    }

    /// The keys with a difference that is not zero.
    fn changed(delta: &Delta<Left>, scale: f64) -> Vec<i64> {
        let mut sums = BTreeMap::<(i64, Option<i64>), Tally>::new();
        let mut split = split(scale);
        for ((key, row), weight) in delta.iter() {
            let mut input = [None; 3];
            let group = split(row, &mut input).unwrap();
            sums.entry((*key, group))
                .or_insert_with(|| Tally::new(&KINDS))
                .add_row(&input, weight)
                .unwrap();
        }
        let mut keys: Vec<_> = sums
            .iter()
            .filter(|(_, tally)| !tally.is_zero())
            .map(|(&(key, _), _)| key)
            .collect();
        keys.dedup();
        keys
    }

    fn history(seed: u64, after: bool, scale: f64) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE l(k INTEGER, g INTEGER, x INTEGER, y REAL); \
             CREATE TABLE r(k INTEGER, name INTEGER)",
        )
        .unwrap();
        let mut rng = Rng(seed);
        let left_row = |rng: &mut Rng| {
            let key = i64::try_from(rng.below(4)).unwrap();
            let x = rng.nullable(5).map(|x| x - 2);
            let y = rng.nullable(9).map(|y| y - 4);
            (key, (rng.nullable(2), x, y))
        };
        let right_row = |rng: &mut Rng| {
            let key = i64::try_from(rng.below(4)).unwrap();
            (key, i64::try_from(rng.below(3)).unwrap())
        };
        let mut partial = PartialJoin::new(&KINDS, heap);
        let mut before = Before {
            index: JoinIndex::new(),
            reads: Vec::new(),
        };
        let mut later = After::default();
        let (mut left_rows, mut right_rows) = (Vec::new(), Vec::new());
        let mut view = View::new();
        let (mut both, mut only_null, mut many) = (false, false, false);
        for step in 0..400 {
            let previous_left = left_rows.clone();
            let previous_right = right_rows.clone();
            // The last steps take all rows away.
            if step >= 390 {
                left_rows.pop();
                right_rows.pop();
                if step == 399 {
                    left_rows.clear();
                    right_rows.clear();
                }
            } else {
                mutate(&mut rng, &mut left_rows, 12, left_row);
                mutate(&mut rng, &mut right_rows, 8, right_row);
            }
            let left = changes(&previous_left, &left_rows);
            let right = changes(&previous_right, &right_rows);
            both |= keys(&left).iter().any(|key| keys(&right).contains(key));
            before.reads.clear();
            later.reads.clear();
            later.rows.clone_from(&right_rows);
            let emit = |group: &Option<i64>, name: &i64, tally: &Tally, weight: i64| {
                assert!(!tally.is_zero() && weight != 0);
                let entry = view
                    .entry((*name, *group))
                    .or_insert_with(|| Tally::new(&KINDS));
                entry.add(tally, weight)?;
                Ok::<_, Error>(())
            };
            if after {
                partial
                    .step(&left, &right, &mut later, split(scale), emit)
                    .unwrap();
                assert_eq!(later.reads, changed(&left, scale));
            } else {
                partial
                    .step(&left, &right, &mut before, split(scale), emit)
                    .unwrap();
                assert_eq!(before.reads, changed(&left, scale));
                before.index.apply_delta(&right).unwrap();
            }
            view.retain(|_, tally| !tally.is_zero());
            let expected = recomputed(&left_rows, &right_rows, scale);
            assert_eq!(view, expected);
            if scale == 0.25 {
                assert_eq!(as_sql(&view), from_sql(&db, &left_rows, &right_rows));
                only_null |= as_sql(&view).iter().any(|row| row.3 == 0);
                many |= expected.values().any(|tally| tally.rows > 3);
            }
            assert_eq!(partial.retained_bytes(), recount(&partial));
        }
        assert!(both && (scale != 0.25 || (only_null && many)));
        assert_eq!(partial.retained_bytes(), 0);
        assert!(partial.keys.is_empty());
    }

    #[test]
    fn histories_match_recomputation_and_sqlite() {
        for after in [false, true] {
            for seed in [1, 2, 3] {
                history(seed, after, 0.25);
                history(seed, after, 0.1);
            }
        }
    }

    type Emitted = Vec<(Option<i64>, i64, Tally, i64)>;

    fn run(
        partial: &mut PartialJoin<i64, Option<i64>>,
        left: &Delta<Left>,
        right: &Delta<i64>,
        side: &mut After,
    ) -> Result<Emitted, Error> {
        let mut emitted = Emitted::new();
        partial.step(
            left,
            right,
            side,
            split(1.0),
            |group, name, tally, weight| {
                emitted.push((*group, *name, tally.clone(), weight));
                Ok::<_, Error>(())
            },
        )?;
        Ok(emitted)
    }

    fn after(rows: &[(i64, i64)]) -> After {
        After {
            rows: rows.to_vec(),
            reads: Vec::new(),
        }
    }

    fn tally(rows: i128, count: i128, sum: i128, magnitude: i128) -> Tally {
        let mut tally = Tally::new(&KINDS);
        tally.rows = rows;
        tally.metrics[0] = Metric::Integer {
            values: count,
            sum,
            magnitude,
        };
        tally.metrics[2] = Metric::Count { values: count };
        tally
    }

    fn amounts(rows: &[(i64, i64, i64)]) -> Delta<Left> {
        batch(
            rows.iter()
                .map(|&(key, x, weight)| ((key, (None, Some(x), None)), weight)),
        )
    }

    #[test]
    fn an_update_is_emitted_and_a_cancellation_is_not_read() {
        let mut partial = PartialJoin::new(&KINDS, heap);
        let mut side = after(&[(1, 7)]);
        let right = Batch::new();
        run(&mut partial, &amounts(&[(1, 5, 1)]), &right, &mut side).unwrap();
        let update = amounts(&[(1, 5, -1), (1, 9, 1)]);
        assert_eq!(
            run(&mut partial, &update, &right, &mut side),
            Ok(vec![(None, 7, tally(0, 0, 4, 4), 1)])
        );
        // The count changes and the sum does not.
        let null = batch([
            ((1, (None, None, None)), -1),
            ((1, (None, Some(0), None)), 1),
        ]);
        run(
            &mut partial,
            &batch([((1, (None, None, None)), 1)]),
            &right,
            &mut side,
        )
        .unwrap();
        assert_eq!(
            run(&mut partial, &null, &right, &mut side),
            Ok(vec![(None, 7, tally(0, 1, 0, 0), 1)])
        );
        side.reads.clear();
        // Two rows with one amount and another one in its place: no difference.
        let same = batch([
            ((1, (None::<i64>, Some(9), None)), -1),
            ((1, (None, Some(9), Some(0))), 1),
        ]);
        let mut silent = PartialJoin::new(&KINDS[..1], heap);
        silent
            .step(
                &same,
                &Batch::<(i64, i64)>::new(),
                &mut side,
                |_, _| Ok(None),
                |_, _, _, _| Err(Error::WorkLimit),
            )
            .unwrap();
        assert_eq!(
            run(&mut partial, &Batch::new(), &right, &mut side),
            Ok(Vec::new())
        );
        assert_eq!(side.reads, Vec::<i64>::new());
    }

    #[test]
    fn sums_above_i64_of_a_key_without_a_partner_do_not_fail() {
        let mut partial = PartialJoin::new(&KINDS, heap);
        let huge = i128::from(i64::MAX) * 3;
        let left = amounts(&[(1, i64::MAX, 3)]);
        assert_eq!(
            run(&mut partial, &left, &Batch::new(), &mut after(&[])),
            Ok(Vec::new())
        );
        let right = batch([((1, 7), 2)]);
        assert_eq!(
            run(&mut partial, &Batch::new(), &right, &mut after(&[])),
            Ok(vec![(None, 7, tally(3, 3, huge, huge), 2)])
        );
    }

    #[test]
    fn keys_are_read_once_in_order_and_only_for_a_left_change() {
        let mut partial = PartialJoin::new(&KINDS, heap);
        let mut side = after(&[]);
        let left = amounts(&[(5, 1, 1), (1, 1, 1), (3, 1, 1), (3, 2, 1)]);
        let right = batch([((4, 0), 1), ((0, 0), 1)]);
        side.rows = vec![(4, 0), (0, 0)];
        run(&mut partial, &left, &right, &mut side).unwrap();
        assert_eq!(side.reads, [1, 3, 5]);
    }

    #[test]
    fn a_state_that_misses_the_step_underflows() {
        let start = || {
            let mut partial = PartialJoin::new(&KINDS, heap);
            let left = amounts(&[(1, 5, 1)]);
            run(&mut partial, &left, &Batch::new(), &mut after(&[])).unwrap();
            partial
        };
        let none = Batch::new();
        for left in [
            // A row that never was, with and without a state for its key.
            amounts(&[(2, 5, -1)]),
            amounts(&[(1, 5, -2)]),
            // The rows go, and a sum stays.
            amounts(&[(1, 4, -1)]),
            // A sum above the magnitude.
            amounts(&[(1, -3, -1), (1, 3, 1)]),
            // A negative magnitude.
            amounts(&[(1, 7, -1), (1, 1, 1)]),
            // No row goes, and a sum changes for a key with no state.
            amounts(&[(2, 4, -1), (2, 5, 1)]),
            // More values than rows.
            batch([
                ((1, (None, None, None)), -1),
                ((1, (None, Some(1), None)), 1),
                ((1, (None, Some(2), None)), 1),
            ]),
        ] {
            assert_eq!(
                run(&mut start(), &left, &none, &mut after(&[])),
                Err(Error::Underflow),
                "{left:?}"
            );
        }
        let reals = batch([
            ((1, (None, None, Some(1))), 1),
            ((1, (None, None, None)), -1),
        ]);
        let mut partial = PartialJoin::new(&KINDS, heap);
        run(
            &mut partial,
            &batch([((1, (None, None, None)), 2)]),
            &none,
            &mut after(&[]),
        )
        .unwrap();
        assert!(run(&mut partial, &reals, &none, &mut after(&[])).is_ok());
        let other = batch([
            ((1, (None, None, Some(2))), -1),
            ((1, (None, None, None)), 1),
        ]);
        assert_eq!(
            run(&mut partial, &other, &none, &mut after(&[])),
            Err(Error::Underflow)
        );
        // The right side lacks a row that its change added.
        assert_eq!(
            run(
                &mut start(),
                &amounts(&[(1, 1, 1)]),
                &batch([((1, 7), 1)]),
                &mut after(&[])
            ),
            Err(Error::Underflow)
        );
    }

    #[test]
    fn each_kind_takes_its_type_of_value() {
        let add = |kind, value| Tally::new(&[kind]).add_row(&[Some(value)], 1);
        let (integer, real) = (Numeric::Integer(1), Numeric::Real(1.0));
        assert_eq!(add(MetricKind::Count, integer), Ok(()));
        assert_eq!(add(MetricKind::Count, real), Ok(()));
        assert_eq!(add(MetricKind::Integer, integer), Ok(()));
        assert_eq!(add(MetricKind::Integer, real), Err(Error::InvalidValue));
        assert_eq!(add(MetricKind::Real, real), Ok(()));
        assert_eq!(add(MetricKind::Real, integer), Err(Error::InvalidValue));
        assert_eq!(
            add(MetricKind::Real, Numeric::Real(f64::NAN)),
            Err(Error::InvalidValue)
        );
        let mut one = Tally::new(&[MetricKind::Real]);
        assert_eq!(one.add_row(&[], 1), Err(Error::InvalidValue));
        let mut two = Tally::new(&[MetricKind::Count]);
        assert_eq!(two.add(&one, 1), Err(Error::InvalidValue));
        one.add_row(&[Some(real)], 1).unwrap();
    }

    #[test]
    fn errors_of_the_caller_pass_unchanged() {
        #[derive(Debug, PartialEq)]
        enum Failure {
            Operator(Error),
            Split,
            Emit,
        }
        impl From<Error> for Failure {
            fn from(error: Error) -> Self {
                Self::Operator(error)
            }
        }
        struct Side;
        impl JoinSide<i64, i64, Failure> for Side {
            fn snapshot(&self) -> Snapshot {
                Snapshot::Before
            }
            fn read(
                &mut self,
                _: &i64,
                push: &mut dyn FnMut(&i64, i64) -> Result<(), Failure>,
            ) -> Result<(), Failure> {
                push(&7, 1)
            }
        }
        let left = batch([((1, 'x'), 1)]);
        let right = batch([((1, 7_i64), 1)]);
        let mut partial = PartialJoin::<i64, ()>::new(&[], |_, _| 0);
        assert_eq!(
            partial.step(
                &left,
                &Batch::new(),
                &mut Side,
                |_, _| Err(Failure::Split),
                |_, _: &i64, _, _| Ok(())
            ),
            Err(Failure::Split)
        );
        assert_eq!(
            partial.step(
                &left,
                &Batch::new(),
                &mut Side,
                |_, _| Ok(()),
                |_, _, _, _| Err(Failure::Emit)
            ),
            Err(Failure::Emit)
        );
        // Here only the state and the change of the right side reach `emit`.
        partial
            .step(
                &left,
                &Batch::new(),
                &mut Side,
                |_, _| Ok(()),
                |_, _: &i64, _, _| Ok::<_, Failure>(()),
            )
            .unwrap();
        assert_eq!(
            partial.step(
                &Batch::<(i64, char)>::new(),
                &right,
                &mut Side,
                |_, _| Ok(()),
                |_, _, _, _| Err(Failure::Emit)
            ),
            Err(Failure::Emit)
        );
    }

    #[test]
    fn retained_bytes_follow_the_heap_of_a_real_sum() {
        let mut partial = PartialJoin::<i64, ()>::new(&[MetricKind::Real], |_, _| 3);
        let mut change = |values: &[(u64, i64)]| {
            let delta = batch(values.iter().map(|&(bits, weight)| ((1, bits), weight)));
            partial
                .step(
                    &delta,
                    &Batch::<(i64, i64)>::new(),
                    &mut after(&[]),
                    |&bits, input| {
                        input[0] = Some(Numeric::Real(f64::from_bits(bits)));
                        Ok(())
                    },
                    |_, _, _, _| Ok::<_, Error>(()),
                )
                .unwrap();
            assert_eq!(partial.retained_bytes(), recount(&partial));
            partial.retained_bytes()
        };
        let [a, b, c, d, e] = [1e300, 1e200, 1e100, 1.0, 1e-100].map(f64::to_bits);
        let small = change(&[(a, 1)]);
        assert_eq!(
            small,
            size_of::<(i64, (), Tally)>() + size_of::<Metric>() + 3
        );
        let large = change(&[(b, 1), (c, 1), (d, 1), (e, 1)]);
        assert!(large > small, "{large} {small}");
        assert_eq!(change(&[(b, -1), (c, -1), (d, -1), (e, -1)]), small);
        assert_eq!(change(&[(a, -1)]), 0);
    }
}
