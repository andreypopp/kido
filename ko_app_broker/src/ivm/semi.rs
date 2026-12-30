use std::collections::BTreeMap;

use super::join::{Change, Index, apply, next_left};
use super::{Batch, Error, accumulate, narrow, next_count, set_count};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SemiKind {
    Semi,
    Anti,
}

#[derive(Debug)]
pub struct SemiJoin<K, L> {
    kind: SemiKind,
    left: Index<K, L>,
    right: BTreeMap<K, i64>,
}

impl<K, L> SemiJoin<K, L> {
    pub fn new(kind: SemiKind) -> Self {
        Self {
            kind,
            left: BTreeMap::new(),
            right: BTreeMap::new(),
        }
    }
}

impl<K: Ord + Clone, L: Ord + Clone> SemiJoin<K, L> {
    /// A `None` key is a NULL in an equality key: it matches nothing.
    pub fn step(
        &mut self,
        left: &Batch<(Option<K>, L)>,
        right: &Batch<Option<K>>,
    ) -> Result<Batch<L>, Error> {
        self.step_bounded(left, right, usize::MAX)
    }

    pub fn step_bounded(
        &mut self,
        left: &Batch<(Option<K>, L)>,
        right: &Batch<Option<K>>,
        mut max_rows: usize,
    ) -> Result<Batch<L>, Error> {
        self.step_with(left, right, |_| {
            max_rows = max_rows.checked_sub(1).ok_or(Error::WorkLimit)?;
            Ok(())
        })
    }

    pub(crate) fn step_with(
        &mut self,
        left: &Batch<(Option<K>, L)>,
        right: &Batch<Option<K>>,
        mut debit: impl FnMut(&L) -> Result<(), Error>,
    ) -> Result<Batch<L>, Error> {
        let mut output = BTreeMap::new();
        let mut emit = |row, weight: i128| {
            debit(row)?;
            accumulate(&mut output, row, weight)
        };
        let mut left_updates: Index<&K, &L, Change> = BTreeMap::new();
        for ((key, row), weight) in left.iter() {
            let Some(key) = key else {
                if self.kind == SemiKind::Anti {
                    emit(row, i128::from(weight))?;
                }
                continue;
            };
            let old = self.left.get(key).and_then(|rows| rows.get(row));
            let next = next_count(old.copied().unwrap_or_default(), weight)?;
            left_updates
                .entry(key)
                .or_default()
                .insert(row, Change { weight, next });
        }
        let mut right_updates = BTreeMap::new();
        for (key, weight) in right.iter() {
            if let Some(key) = key {
                let old = self.right.get(key).copied().unwrap_or_default();
                right_updates.insert(key, next_count(old, weight)?);
            }
        }
        let keys = left_updates.keys().chain(
            right_updates
                .keys()
                .filter(|key| !left_updates.contains_key(*key)),
        );
        for &key in keys {
            let before = self.right.contains_key(key);
            let after = right_updates.get(key).map_or(before, |&next| next > 0);
            let visible = |present| present == (self.kind == SemiKind::Semi);
            let changes = left_updates.get(key);
            match (visible(before), visible(after)) {
                (false, false) => (),
                (true, true) => {
                    for (&row, change) in changes.into_iter().flatten() {
                        emit(row, i128::from(change.weight))?;
                    }
                }
                (false, true) => {
                    for (row, next) in next_left(self.left.get(key), changes) {
                        emit(row, i128::from(next))?;
                    }
                }
                (true, false) => {
                    for (row, &old) in self.left.get(key).into_iter().flatten() {
                        let weight = i128::from(old).checked_neg().ok_or(Error::Overflow)?;
                        emit(row, weight)?;
                    }
                }
            }
        }
        let output = narrow(output, L::clone)?;
        apply(&mut self.left, left_updates);
        for (key, next) in right_updates {
            set_count(&mut self.right, key, next);
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::ivm::tests::{Rng, batch, changes, copies, fill, mutate, select};

    type Key = Option<i64>;

    #[test]
    fn semi_and_anti_joins_match_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE l(k INTEGER, v INTEGER); CREATE TABLE r(k INTEGER)")
            .unwrap();
        for (kind, queries) in [
            (
                SemiKind::Semi,
                &[
                    "SELECT v FROM l WHERE k IN (SELECT k FROM r)",
                    "SELECT v FROM l WHERE EXISTS (SELECT 1 FROM r WHERE r.k = l.k)",
                ][..],
            ),
            (
                SemiKind::Anti,
                &["SELECT v FROM l WHERE NOT EXISTS (SELECT 1 FROM r WHERE r.k = l.k)"][..],
            ),
        ] {
            let mut rng = Rng(1);
            let mut left: Vec<[Key; 2]> = Vec::new();
            let mut right: Vec<[Key; 1]> = Vec::new();
            let mut join = SemiJoin::new(kind);
            let mut total = Batch::new();
            let mut previous = Vec::new();
            let (mut appeared, mut vanished) = (false, false);
            for _ in 0..600 {
                let (old_left, old_right) = (left.clone(), right.clone());
                mutate(&mut rng, &mut left, 10, |rng| {
                    [rng.nullable(4), rng.nullable(3)]
                });
                mutate(&mut rng, &mut right, 5, |rng| [rng.nullable(4)]);
                for key in 0..4 {
                    let rows = |rows: &[[Key; 2]]| {
                        let mut values: Vec<Key> = rows
                            .iter()
                            .filter(|[k, _]| *k == Some(key))
                            .map(|&[_, v]| v)
                            .collect();
                        values.sort_unstable();
                        values
                    };
                    if rows(&old_left) != rows(&left) {
                        let before = old_right.contains(&[Some(key)]);
                        let after = right.contains(&[Some(key)]);
                        appeared |= !before && after;
                        vanished |= before && !after;
                    }
                }
                let left_delta = changes(&old_left, &left)
                    .filter_map(|&[k, v]| Ok(Some((k, v))))
                    .unwrap();
                let right_delta = changes(&old_right, &right)
                    .filter_map(|&[k]| Ok(Some(k)))
                    .unwrap();
                let output = join.step(&left_delta, &right_delta).unwrap();

                let expected: Vec<Key> = left
                    .iter()
                    .filter(|[k, _]| {
                        let present = k.is_some() && right.iter().any(|[on]| on == k);
                        present == (kind == SemiKind::Semi)
                    })
                    .map(|&[_, v]| v)
                    .collect();
                assert_eq!(output, changes(&previous, &expected));
                total = total.union_all(&output).unwrap();
                fill(&db, "l", &left);
                fill(&db, "r", &right);
                for sql in queries {
                    let rows: Vec<_> = select(&db, sql).into_iter().map(|[v]| v).collect();
                    assert_eq!(copies(&total), rows, "{sql}");
                }
                previous = expected;
            }
            assert!(appeared && vanished);
        }
    }

    #[derive(Debug)]
    struct NotIn {
        correlated: bool,
        null_value: SemiJoin<i64, [Key; 3]>,
        null_in_subquery: SemiJoin<i64, [Key; 3]>,
        matches: SemiJoin<(i64, i64), [Key; 3]>,
    }

    impl NotIn {
        fn step(&mut self, left: &Batch<[Key; 3]>, right: &Batch<[Key; 2]>) -> Batch<[Key; 3]> {
            let correlated = self.correlated;
            let on = |c: Key| if correlated { c } else { Some(0) };
            let rows = |null: bool| {
                left.filter_map(|&row| {
                    let [c, x, _] = row;
                    Ok((x.is_none() == null).then_some((on(c), row)))
                })
                .unwrap()
            };
            let all = right.filter_map(|&[c, _]| Ok(Some(on(c)))).unwrap();
            let nulls = right
                .filter_map(|&[c, y]| Ok(y.is_none().then_some(on(c))))
                .unwrap();
            let values = right
                .filter_map(|&[c, y]| Ok(y.map(|y| on(c).map(|c| (c, y)))))
                .unwrap();
            let first = self.null_value.step(&rows(true), &all).unwrap();
            let unmatched = self.null_in_subquery.step(&rows(false), &nulls).unwrap();
            let unmatched = unmatched
                .filter_map(|&row| {
                    let [c, x, _] = row;
                    Ok(Some((on(c).zip(x), row)))
                })
                .unwrap();
            let second = self.matches.step(&unmatched, &values).unwrap();
            first.union_all(&second).unwrap()
        }
    }

    #[test]
    fn not_in_composition_matches_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE l(c INTEGER, x INTEGER, t INTEGER); CREATE TABLE r(c INTEGER, y INTEGER)",
        )
        .unwrap();
        for (correlated, sql) in [
            (
                true,
                "SELECT * FROM l WHERE x NOT IN (SELECT y FROM r WHERE r.c = l.c)",
            ),
            (false, "SELECT * FROM l WHERE x NOT IN (SELECT y FROM r)"),
        ] {
            let mut rng = Rng(2);
            let mut left: Vec<[Key; 3]> = Vec::new();
            let mut right: Vec<[Key; 2]> = Vec::new();
            let mut not_in = NotIn {
                correlated,
                null_value: SemiJoin::new(SemiKind::Anti),
                null_in_subquery: SemiJoin::new(SemiKind::Anti),
                matches: SemiJoin::new(SemiKind::Anti),
            };
            let mut total = Batch::new();
            let mut previous = Vec::new();
            let (mut empty, mut entered, mut left_again, mut null_c) = (false, false, false, false);
            for _ in 0..800 {
                let (old_left, old_right) = (left.clone(), right.clone());
                mutate(&mut rng, &mut left, 10, |rng| {
                    [rng.nullable(3), rng.nullable(3), rng.nullable(1)]
                });
                mutate(&mut rng, &mut right, 3, |rng| {
                    [rng.nullable(3), rng.nullable(3)]
                });
                let output = not_in.step(&changes(&old_left, &left), &changes(&old_right, &right));

                let had_null = old_right.iter().any(|[_, y]| y.is_none());
                let has_null = right.iter().any(|[_, y]| y.is_none());
                empty |= right.is_empty() && !left.is_empty();
                entered |= !had_null && has_null;
                left_again |= had_null && !has_null;
                null_c |= left.iter().any(|[c, _, _]| c.is_none());

                let expected: Vec<_> = left
                    .iter()
                    .copied()
                    .filter(|&[c, x, _]| {
                        let mut values = right
                            .iter()
                            .filter(|[on, _]| !correlated || (c.is_some() && *on == c))
                            .map(|&[_, y]| y)
                            .peekable();
                        values.peek().is_none()
                            || (x.is_some() && values.all(|y| y.is_some() && y != x))
                    })
                    .collect();
                assert_eq!(output, changes(&previous, &expected));
                total = total.union_all(&output).unwrap();
                fill(&db, "l", &left);
                fill(&db, "r", &right);
                assert_eq!(copies(&total), select(&db, sql), "{sql}");
                previous = expected;
            }
            assert!(empty && entered && left_again && null_c);
        }
    }

    #[test]
    fn budget_charges_each_left_row_and_does_not_commit_on_failure() {
        let mut join = SemiJoin::new(SemiKind::Semi);
        let seed = batch((0..5).map(|row| ((Some(1), row), 1)));
        assert_eq!(join.step_bounded(&seed, &Batch::new(), 0), Ok(Batch::new()));
        let left = batch([((Some(1), 0), -1), ((Some(1), 5), 1)]);
        let right = batch([(Some(1), 1)]);
        assert_eq!(join.step_bounded(&left, &right, 4), Err(Error::WorkLimit));
        assert_eq!(
            join.step_bounded(&left, &right, 5),
            Ok(batch((1..6).map(|row| (row, 1))))
        );
        // The right count does not cross zero.
        assert_eq!(
            join.step_bounded(&Batch::new(), &right, 0),
            Ok(Batch::new())
        );
        assert_eq!(
            join.step_bounded(&Batch::new(), &batch([(Some(1), -1)]), 0),
            Ok(Batch::new())
        );
        let remove = batch([(Some(1), -1)]);
        assert_eq!(
            join.step_bounded(&Batch::new(), &remove, 4),
            Err(Error::WorkLimit)
        );
        assert_eq!(
            join.step_bounded(&Batch::new(), &remove, 5),
            Ok(batch((1..6).map(|row| (row, -1))))
        );

        // Contributions that cancel cost work too.
        let mut anti = SemiJoin::<i32, i32>::new(SemiKind::Anti);
        let cancel = batch([((None, 0), 1), ((Some(1), 0), -1)]);
        assert_eq!(
            anti.step(&batch([((Some(1), 0), 1)]), &Batch::new()),
            Ok(batch([(0, 1)]))
        );
        assert_eq!(
            anti.step_bounded(&cancel, &Batch::new(), 1),
            Err(Error::WorkLimit)
        );
        assert_eq!(
            anti.step_bounded(&cancel, &Batch::new(), 2),
            Ok(Batch::new())
        );
    }

    #[test]
    fn errors_do_not_commit() {
        let mut join = SemiJoin::new(SemiKind::Semi);
        let seed = batch([((Some(1), 'a'), i64::MAX), ((Some(2), 'a'), i64::MAX)]);
        let full = batch([(Some(3), i64::MAX)]);
        assert_eq!(join.step(&seed, &full), Ok(Batch::new()));
        let valid = batch([((Some(0), 'b'), 1)]);
        for (right, error) in [
            (batch([(Some(0), 1), (Some(3), 1)]), Error::Overflow),
            (batch([(Some(0), 1), (Some(2), -1)]), Error::Underflow),
            // Each weight fits, but their sum for one row does not.
            (
                batch([(Some(0), 1), (Some(1), 1), (Some(2), 1)]),
                Error::Overflow,
            ),
        ] {
            assert_eq!(join.step(&valid, &right), Err(error));
        }
        assert_eq!(
            join.step(
                &batch([((Some(0), 'b'), 1), ((Some(4), 'b'), -1)]),
                &batch([(Some(0), 1)])
            ),
            Err(Error::Underflow)
        );
        assert_eq!(
            join.step(&Batch::new(), &batch([(Some(0), 1), (Some(1), 1)])),
            Ok(batch([('a', i64::MAX)]))
        );
        assert_eq!(
            join.step(&Batch::new(), &batch([(Some(3), -i64::MAX)])),
            Ok(Batch::new())
        );
    }
}
