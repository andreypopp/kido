use std::collections::{BTreeMap, BTreeSet};

use super::{Batch, Error, accumulate, narrow, next_count};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OuterKind {
    Left,
    Right,
    Full,
}

#[derive(Debug, Default, Clone, Copy)]
struct Entry {
    weight: i64,
    /// The sum of the weights of the matching rows of the other side.
    matches: i128,
}

impl Entry {
    fn padding(self) -> i128 {
        if self.matches == 0 {
            i128::from(self.weight)
        } else {
            0
        }
    }
}

#[derive(Debug)]
struct Staged {
    delta: i64,
    old: Entry,
    new: Entry,
}

impl Staged {
    fn untouched(old: Entry) -> Self {
        Self {
            delta: 0,
            old,
            new: old,
        }
    }
}

type Updates<'a, K, X> = BTreeMap<&'a K, BTreeMap<&'a X, Staged>>;
type Changes<K, X> = Vec<(K, X, Entry)>;
type Padded<L, R> = (Option<L>, Option<R>);
type Step<K, L, R> = (Batch<Padded<L, R>>, Changes<K, L>, Changes<K, R>);

#[derive(Debug)]
struct Side<K, X> {
    preserved: bool,
    rows: BTreeMap<K, BTreeMap<X, Entry>>,
}

impl<K: Ord + Clone, X: Ord + Clone> Side<K, X> {
    fn new(preserved: bool) -> Self {
        Self {
            preserved,
            rows: BTreeMap::new(),
        }
    }

    /// Gives the rows with no key to `unkeyed`: they are not retained.
    fn stage<'a, E: From<Error>>(
        &self,
        delta: &'a Batch<(Option<K>, X)>,
        mut unkeyed: impl FnMut(&'a X, i64) -> Result<(), E>,
    ) -> Result<Updates<'a, K, X>, E> {
        let mut updates = Updates::new();
        for ((key, row), weight) in delta.iter() {
            let Some(key) = key else {
                if self.preserved {
                    unkeyed(row, weight)?;
                }
                continue;
            };
            let old = self.rows.get(key).and_then(|bucket| bucket.get(row));
            let old = old.copied().unwrap_or_default();
            let new = Entry {
                weight: next_count(old.weight, weight)?,
                ..old
            };
            let staged = Staged {
                delta: weight,
                old,
                new,
            };
            updates.entry(key).or_default().insert(row, staged);
        }
        Ok(updates)
    }

    fn apply(&mut self, changes: Changes<K, X>) {
        for (key, row, entry) in changes {
            let bucket = self.rows.entry(key.clone()).or_default();
            if entry.weight == 0 {
                bucket.remove(&row);
            } else {
                bucket.insert(row, entry);
            }
            if bucket.is_empty() {
                self.rows.remove(&key);
            }
        }
    }
}

fn owned<K: Clone, X: Clone>(updates: Updates<'_, K, X>) -> Changes<K, X> {
    updates
        .into_iter()
        .flat_map(|(key, rows)| {
            rows.into_iter()
                .map(move |(row, staged)| (key.clone(), row.clone(), staged.new))
        })
        .collect()
}

fn add(total: &mut i128, weight: i128) -> Result<(), Error> {
    *total = total.checked_add(weight).ok_or(Error::Overflow)?;
    Ok(())
}

#[derive(Debug)]
pub struct OuterJoin<K, L, R> {
    left: Side<K, L>,
    right: Side<K, R>,
}

impl<K: Ord + Clone, L: Ord + Clone, R: Ord + Clone> OuterJoin<K, L, R> {
    pub fn new(kind: OuterKind) -> Self {
        Self {
            left: Side::new(kind != OuterKind::Right),
            right: Side::new(kind != OuterKind::Left),
        }
    }

    /// A pair matches when its keys are equal and not `None`, and `on` is true.
    pub fn step<E: From<Error>>(
        &mut self,
        left: &Batch<(Option<K>, L)>,
        right: &Batch<(Option<K>, R)>,
        on: impl FnMut(&L, &R) -> Result<bool, E>,
    ) -> Result<Batch<Padded<L, R>>, E> {
        self.step_bounded(left, right, on, usize::MAX)
    }

    pub fn step_bounded<E: From<Error>>(
        &mut self,
        left: &Batch<(Option<K>, L)>,
        right: &Batch<(Option<K>, R)>,
        on: impl FnMut(&L, &R) -> Result<bool, E>,
        mut max_pairs: usize,
    ) -> Result<Batch<Padded<L, R>>, E> {
        self.step_with(left, right, on, |_, _| {
            max_pairs = max_pairs.checked_sub(1).ok_or(Error::WorkLimit)?;
            Ok(())
        })
    }

    pub(crate) fn step_with<E: From<Error>>(
        &mut self,
        left: &Batch<(Option<K>, L)>,
        right: &Batch<(Option<K>, R)>,
        on: impl FnMut(&L, &R) -> Result<bool, E>,
        debit: impl FnMut(Option<&L>, Option<&R>) -> Result<(), E>,
    ) -> Result<Batch<Padded<L, R>>, E> {
        let (output, left, right) = self.plan(left, right, on, debit)?;
        self.left.apply(left);
        self.right.apply(right);
        Ok(output)
    }

    fn plan<'a, E: From<Error>>(
        &'a self,
        left: &'a Batch<(Option<K>, L)>,
        right: &'a Batch<(Option<K>, R)>,
        mut on: impl FnMut(&L, &R) -> Result<bool, E>,
        mut debit: impl FnMut(Option<&L>, Option<&R>) -> Result<(), E>,
    ) -> Result<Step<K, L, R>, E> {
        let mut output = BTreeMap::<Padded<&'a L, &'a R>, i128>::new();
        let mut left_updates = self.left.stage(left, |row, weight| -> Result<(), E> {
            debit(Some(row), None)?;
            Ok(accumulate(
                &mut output,
                (Some(row), None),
                i128::from(weight),
            )?)
        })?;
        let mut right_updates = self.right.stage(right, |row, weight| -> Result<(), E> {
            debit(None, Some(row))?;
            Ok(accumulate(
                &mut output,
                (None, Some(row)),
                i128::from(weight),
            )?)
        })?;
        let keys: BTreeSet<&'a K> = left_updates
            .keys()
            .chain(right_updates.keys())
            .copied()
            .collect();
        let mut pair = |l: &'a L, r: &'a R, left: i64, right: i64| {
            debit(Some(l), Some(r))?;
            let matched = on(l, r)?;
            if matched {
                let weight = i128::from(left)
                    .checked_mul(i128::from(right))
                    .ok_or(Error::Overflow)?;
                accumulate(&mut output, (Some(l), Some(r)), weight)?;
            }
            Ok::<_, E>(matched)
        };
        for key in keys {
            let left_rows = left_updates.entry(key).or_default();
            let right_rows = right_updates.entry(key).or_default();
            let old_right = self.right.rows.get(key);
            // Delta-left with old-right. A new left row counts the old matches here.
            for (&l, staged) in left_rows.iter_mut() {
                for (r, &entry) in old_right.into_iter().flatten() {
                    if !pair(l, r, staged.delta, entry.weight)? {
                        continue;
                    }
                    if self.left.preserved && staged.old.weight == 0 {
                        add(&mut staged.new.matches, i128::from(entry.weight))?;
                    }
                    if self.right.preserved {
                        let right = right_rows
                            .entry(r)
                            .or_insert_with(|| Staged::untouched(entry));
                        add(&mut right.new.matches, i128::from(staged.delta))?;
                    }
                }
            }
            // New-left with delta-right. A new right row counts all its matches here.
            let mut changed: Vec<_> = right_rows
                .iter_mut()
                .filter(|(_, staged)| staged.delta != 0)
                .collect();
            if changed.is_empty() {
                continue;
            }
            let mut join = |l: &'a L, weight: i64| {
                let mut matches = 0;
                for (r, staged) in &mut changed {
                    if pair(l, r, weight, staged.delta)? {
                        add(&mut matches, i128::from(staged.delta))?;
                        if self.right.preserved && staged.old.weight == 0 {
                            add(&mut staged.new.matches, i128::from(weight))?;
                        }
                    }
                }
                Ok::<_, E>(if self.left.preserved { matches } else { 0 })
            };
            let mut untouched = Vec::new();
            for (l, &entry) in self.left.rows.get(key).into_iter().flatten() {
                if !left_rows.contains_key(l) {
                    let matches = join(l, entry.weight)?;
                    if matches != 0 {
                        let mut staged = Staged::untouched(entry);
                        add(&mut staged.new.matches, matches)?;
                        untouched.push((l, staged));
                    }
                }
            }
            for (&l, staged) in left_rows.iter_mut() {
                if staged.new.weight != 0 {
                    add(&mut staged.new.matches, join(l, staged.new.weight)?)?;
                }
            }
            left_rows.extend(untouched);
        }
        if self.left.preserved {
            for (&l, staged) in left_updates.values().flatten() {
                let change = staged.new.padding().checked_sub(staged.old.padding());
                let change = change.ok_or(Error::Overflow)?;
                if change != 0 {
                    debit(Some(l), None)?;
                    accumulate(&mut output, (Some(l), None), change)?;
                }
            }
        }
        if self.right.preserved {
            for (&r, staged) in right_updates.values().flatten() {
                let change = staged.new.padding().checked_sub(staged.old.padding());
                let change = change.ok_or(Error::Overflow)?;
                if change != 0 {
                    debit(None, Some(r))?;
                    accumulate(&mut output, (None, Some(r)), change)?;
                }
            }
        }
        let output = narrow(output, |(l, r)| (l.cloned(), r.cloned()))?;
        Ok((output, owned(left_updates), owned(right_updates)))
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::ivm::Join;
    use crate::ivm::tests::{Rng, batch, changes, copies, fill, mutate, select};

    /// Key, value and tag.
    type Row = [Option<i64>; 3];
    type Pair = Padded<Row, Row>;
    type On = fn(&Row, &Row) -> bool;

    fn flat((left, right): &Pair) -> [Option<i64>; 6] {
        let [a, b, c] = left.unwrap_or_default();
        let [d, e, f] = right.unwrap_or_default();
        [a, b, c, d, e, f]
    }

    fn matches(keyed: bool, on: On, l: &Row, r: &Row) -> bool {
        let ([left, ..], [right, ..]) = (l, r);
        (!keyed || (left.is_some() && left == right)) && on(l, r)
    }

    fn recompute(kind: OuterKind, keyed: bool, on: On, left: &[Row], right: &[Row]) -> Vec<Pair> {
        let mut result = Vec::new();
        for l in left {
            let before = result.len();
            for r in right.iter().filter(|r| matches(keyed, on, l, r)) {
                result.push((Some(*l), Some(*r)));
            }
            if result.len() == before && kind != OuterKind::Right {
                result.push((Some(*l), None));
            }
        }
        if kind != OuterKind::Left {
            for r in right {
                if !left.iter().any(|l| matches(keyed, on, l, r)) {
                    result.push((None, Some(*r)));
                }
            }
        }
        result
    }

    #[derive(Debug, Default)]
    struct Seen {
        arrived: bool,
        left: bool,
        replaced: bool,
        residual: bool,
    }

    /// The events of the rows of one side, whose partners are in `others`.
    fn observe(
        seen: &mut Seen,
        matches: impl Fn(&Row, &Row) -> bool,
        (old, new): (&[Row], &[Row]),
        (old_others, new_others): (&[Row], &[Row]),
        padded_changed: impl Fn(&Row) -> bool,
    ) {
        for row in new {
            let count = |rows: &[Row]| rows.iter().filter(|other| *other == row).count();
            if count(old) != count(new) {
                continue;
            }
            let partners = |others: &[Row]| {
                let mut partners: Vec<_> = others
                    .iter()
                    .copied()
                    .filter(|other| matches(row, other))
                    .collect();
                partners.sort_unstable();
                partners
            };
            let (before, after) = (partners(old_others), partners(new_others));
            seen.arrived |= before.is_empty() && !after.is_empty();
            seen.left |= !before.is_empty() && after.is_empty();
            if before.len() == 1 && after.len() == 1 && before != after {
                assert!(!padded_changed(row), "{row:?}");
                seen.replaced = true;
            }
            let [key, ..] = row;
            seen.residual |= after.is_empty()
                && key.is_some()
                && new_others.iter().any(|[other, ..]| other == key);
        }
    }

    #[test]
    fn outer_joins_match_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE l(k INTEGER, v INTEGER, t INTEGER); \
             CREATE TABLE r(k INTEGER, v INTEGER, t INTEGER)",
        )
        .unwrap();
        let cases: [(bool, &str, On); 5] = [
            (true, "l.k = r.k", |_, _| true),
            (true, "l.k = r.k AND l.v < r.v", |[_, l, _], [_, r, _]| {
                l.zip(*r).is_some_and(|(l, r)| l < r)
            }),
            (true, "l.k = r.k AND l.v = 1", |[_, l, _], _| *l == Some(1)),
            (true, "l.k = r.k AND r.v = 1", |_, [_, r, _]| *r == Some(1)),
            (false, "l.v < r.v", |[_, l, _], [_, r, _]| {
                l.zip(*r).is_some_and(|(l, r)| l < r)
            }),
        ];
        for (kind, join) in [
            (OuterKind::Left, "LEFT"),
            (OuterKind::Right, "RIGHT"),
            (OuterKind::Full, "FULL"),
        ] {
            let (mut left_seen, mut right_seen) = (Seen::default(), Seen::default());
            for (keyed, condition, on) in cases {
                let sql = format!("SELECT * FROM l {join} JOIN r ON {condition}");
                let mut rng = Rng(7);
                let mut left: Vec<Row> = Vec::new();
                let mut right: Vec<Row> = Vec::new();
                let mut outer = OuterJoin::new(kind);
                let mut inner = Join::new();
                let mut total = Batch::new();
                let mut previous = Vec::new();
                for _ in 0..500 {
                    let (old_left, old_right) = (left.clone(), right.clone());
                    let row = |rng: &mut Rng| [rng.nullable(2), rng.nullable(3), rng.nullable(1)];
                    mutate(&mut rng, &mut left, 6, row);
                    mutate(&mut rng, &mut right, 6, row);
                    let keys = |&row: &Row| {
                        let [key, ..] = row;
                        Ok(Some((if keyed { key } else { Some(0) }, row)))
                    };
                    let left_delta = changes(&old_left, &left).filter_map(keys).unwrap();
                    let right_delta = changes(&old_right, &right).filter_map(keys).unwrap();
                    let output = outer
                        .step(&left_delta, &right_delta, |l, r| Ok::<_, Error>(on(l, r)))
                        .unwrap();

                    let expected = recompute(kind, keyed, on, &left, &right);
                    assert_eq!(output, changes(&previous, &expected), "{sql}");
                    total = total.union_all(&output).unwrap();
                    fill(&db, "l", &left);
                    fill(&db, "r", &right);
                    let mut actual: Vec<_> = copies(&total).iter().map(flat).collect();
                    actual.sort_unstable();
                    assert_eq!(actual, select(&db, &sql), "{sql}");

                    if kind == OuterKind::Left && condition == "l.k = r.k" {
                        let keyed_rows = |delta: &Batch<(Option<i64>, Row)>| {
                            delta
                                .filter_map(|&(key, row)| Ok(key.map(|key| (key, row))))
                                .unwrap()
                        };
                        let joined = inner
                            .step_left_with(
                                &keyed_rows(&left_delta),
                                &keyed_rows(&right_delta),
                                |_, _| Ok(()),
                            )
                            .unwrap();
                        let ours = output
                            .filter_map(|&(l, r)| {
                                Ok(l.filter(|[key, ..]| key.is_some()).map(|l| (l, r)))
                            })
                            .unwrap();
                        assert_eq!(ours, joined);
                    }

                    let changed = |pair: Pair| output.iter().any(|(other, _)| *other == pair);
                    let matching = |l: &Row, r: &Row| matches(keyed, on, l, r);
                    if keyed && kind != OuterKind::Right {
                        observe(
                            &mut left_seen,
                            matching,
                            (&old_left, &left),
                            (&old_right, &right),
                            |&row| changed((Some(row), None)),
                        );
                    }
                    if keyed && kind != OuterKind::Left {
                        observe(
                            &mut right_seen,
                            |r, l| matching(l, r),
                            (&old_right, &right),
                            (&old_left, &left),
                            |&row| changed((None, Some(row))),
                        );
                    }
                    previous = expected;
                }
            }
            for (preserved, seen) in [
                (kind != OuterKind::Right, left_seen),
                (kind != OuterKind::Left, right_seen),
            ] {
                let all = seen.arrived && seen.left && seen.replaced && seen.residual;
                assert!(all || !preserved, "{kind:?} {seen:?}");
            }
        }
    }

    fn less(l: &i64, r: &i64) -> Result<bool, Error> {
        Ok(l < r)
    }

    #[test]
    fn budget_charges_each_pair_and_padded_change() {
        let mut join = OuterJoin::new(OuterKind::Left);
        let left = batch([((Some(1), 10), 1), ((Some(1), 20), 1)]);
        let right = batch([((Some(1), 15), 1)]);
        assert_eq!(
            join.step_bounded(&left, &right, less, 2),
            Err(Error::WorkLimit)
        );
        assert_eq!(
            join.step_bounded(&left, &right, less, 3),
            Ok(batch([((Some(10), Some(15)), 1), ((Some(20), None), 1)]))
        );
        // Both pairs fail `on`, and no row changes its padding.
        let fails = batch([((Some(1), 5), 1)]);
        assert_eq!(
            join.step_bounded(&Batch::new(), &fails, less, 1),
            Err(Error::WorkLimit)
        );
        assert_eq!(
            join.step_bounded(&Batch::new(), &fails, less, 2),
            Ok(Batch::new())
        );
    }

    #[derive(Debug, PartialEq, Eq)]
    enum Own {
        Residual,
        Engine(Error),
    }

    impl From<Error> for Own {
        fn from(error: Error) -> Self {
            Self::Engine(error)
        }
    }

    #[test]
    fn an_own_error_of_on_comes_back_and_nothing_commits() {
        let mut join = OuterJoin::new(OuterKind::Full);
        let left = batch([((Some(1), 10), 1)]);
        let right = batch([((Some(1), 15), 1)]);
        assert_eq!(
            join.step(&left, &right, |_, _| Err(Own::Residual)),
            Err(Own::Residual)
        );
        let on = |l: &i32, r: &i32| Ok::<_, Own>(l < r);
        assert_eq!(
            join.step(&batch([((Some(1), 10), -1)]), &Batch::new(), on),
            Err(Own::Engine(Error::Underflow))
        );
        assert_eq!(
            join.step(&left, &right, on),
            Ok(batch([((Some(10), Some(15)), 1)]))
        );
    }

    #[test]
    fn on_gets_the_old_rows_of_a_retraction() {
        let mut join = OuterJoin::new(OuterKind::Left);
        let on = |_: &(u8, i32), _: &(u8, i32)| Ok::<_, Error>(true);
        join.step(
            &batch([((Some(0), (0, 1)), 1)]),
            &batch([((Some(0), (1, 1)), 1)]),
            on,
        )
        .unwrap();
        let mut seen = BTreeSet::new();
        let output = join
            .step(
                &batch([((Some(0), (0, 1)), -1), ((Some(0), (0, 5)), 1)]),
                &batch([((Some(0), (1, 1)), -1), ((Some(0), (1, 5)), 1)]),
                |&l, &r| {
                    seen.insert((l, r));
                    Ok::<_, Error>(true)
                },
            )
            .unwrap();
        // The old left row never meets the new right row.
        assert_eq!(
            seen.into_iter().collect::<Vec<_>>(),
            [((0, 1), (1, 1)), ((0, 5), (1, 1)), ((0, 5), (1, 5))]
        );
        assert_eq!(
            output,
            batch([
                ((Some((0, 1)), Some((1, 1))), -1),
                ((Some((0, 5)), Some((1, 5))), 1),
            ])
        );
    }

    #[test]
    fn matches_count_copies() {
        let mut join = OuterJoin::new(OuterKind::Left);
        let left = batch([((Some(1), 10), 3)]);
        let right = batch([((Some(1), 15), 2)]);
        assert_eq!(
            join.step(&left, &right, less),
            Ok(batch([((Some(10), Some(15)), 6)]))
        );
        let one = batch([((Some(1), 15), -1)]);
        assert_eq!(
            join.step(&Batch::new(), &one, less),
            Ok(batch([((Some(10), Some(15)), -3)]))
        );
        assert_eq!(
            join.step(&Batch::new(), &one, less),
            Ok(batch([((Some(10), Some(15)), -3), ((Some(10), None), 3)]))
        );
    }

    #[test]
    fn budget_charges_unkeyed_and_unmatched_rows_of_both_sides() {
        let mut join = OuterJoin::new(OuterKind::Full);
        let left = batch([((Some(1), 10), 1), ((None, 11), 1)]);
        let right = batch([((Some(2), 20), 1), ((None, 21), 1)]);
        assert_eq!(
            join.step_bounded(&left, &right, less, 3),
            Err(Error::WorkLimit)
        );
        assert_eq!(
            join.step_bounded(&left, &right, less, 4),
            Ok(batch([
                ((Some(10), None), 1),
                ((Some(11), None), 1),
                ((None, Some(20)), 1),
                ((None, Some(21)), 1),
            ]))
        );
    }

    #[test]
    fn a_preserved_weight_changes_with_its_match() {
        let row = |value, weight| batch([((Some(1), value), weight)]);

        let mut join = OuterJoin::new(OuterKind::Left);
        join.step(&row(10, 1), &row(15, 1), less).unwrap();
        assert_eq!(
            join.step(&row(10, 2), &row(15, -1), less),
            Ok(batch([((Some(10), None), 3), ((Some(10), Some(15)), -1)]))
        );
        assert_eq!(
            join.step(&row(10, -2), &row(15, 1), less),
            Ok(batch([((Some(10), None), -3), ((Some(10), Some(15)), 1)]))
        );

        let mut join = OuterJoin::new(OuterKind::Right);
        join.step(&row(10, 1), &row(15, 1), less).unwrap();
        assert_eq!(
            join.step(&row(10, -1), &row(15, 2), less),
            Ok(batch([((None, Some(15)), 3), ((Some(10), Some(15)), -1)]))
        );
        assert_eq!(
            join.step(&row(10, 1), &row(15, -2), less),
            Ok(batch([((None, Some(15)), -3), ((Some(10), Some(15)), 1)]))
        );
    }

    #[test]
    fn errors_do_not_commit() {
        let mut join = OuterJoin::new(OuterKind::Full);
        let left = batch([((Some(1), 10), i64::MAX)]);
        let seeded = batch([((Some(10), None), i64::MAX)]);
        assert_eq!(join.step(&left, &Batch::new(), less), Ok(seeded));
        let valid = batch([((Some(0), 1), 1)]);
        let right = batch([((Some(1), 15), 1)]);
        assert_eq!(
            join.step(&valid, &right, |_, _| Err(Error::InvalidValue)),
            Err(Error::InvalidValue)
        );
        for (right, error) in [
            (batch([((Some(1), 15), 2)]), Error::Overflow),
            (batch([((Some(1), 15), -1)]), Error::Underflow),
        ] {
            assert_eq!(join.step(&valid, &right, less), Err(error));
        }
        assert_eq!(
            join.step(&valid, &right, less),
            Ok(batch([
                ((Some(1), None), 1),
                ((Some(10), Some(15)), i64::MAX),
                ((Some(10), None), -i64::MAX),
            ]))
        );
    }
}
