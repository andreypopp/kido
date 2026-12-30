use std::collections::BTreeMap;

use super::{Batch, Error, accumulate, narrow, next_count, set_count};

pub(super) type Index<K, R, W = i64> = BTreeMap<K, BTreeMap<R, W>>;

#[derive(Debug)]
pub(super) struct Change {
    pub(super) weight: i64,
    pub(super) next: i64,
}

#[derive(Debug)]
pub struct Join<K, L, R> {
    left: Index<K, L>,
    right: Index<K, R>,
}

impl<K, L, R> Default for Join<K, L, R> {
    fn default() -> Self {
        Self::new()
    }
}

impl<K, L, R> Join<K, L, R> {
    pub fn new() -> Self {
        Self {
            left: BTreeMap::new(),
            right: BTreeMap::new(),
        }
    }
}

pub(super) fn stage<'a, K: Ord, R: Ord>(
    index: &Index<K, R>,
    delta: &'a Batch<(K, R)>,
) -> Result<Index<&'a K, &'a R, Change>, Error> {
    let mut updates = Index::new();
    for ((key, row), weight) in delta.iter() {
        let old = index
            .get(key)
            .and_then(|bucket| bucket.get(row))
            .copied()
            .unwrap_or_default();
        let next = next_count(old, weight)?;
        updates
            .entry(key)
            .or_default()
            .insert(row, Change { weight, next });
    }
    Ok(updates)
}

pub(super) fn apply<K: Ord + Clone, R: Ord + Clone>(
    index: &mut Index<K, R>,
    updates: Index<&K, &R, Change>,
) {
    for (key, rows) in updates {
        let bucket = index.entry(key.clone()).or_default();
        for (row, change) in rows {
            set_count(bucket, row, change.next);
        }
        if bucket.is_empty() {
            index.remove(key);
        }
    }
}

impl<K: Ord + Clone, L: Ord + Clone, R: Ord + Clone> Join<K, L, R> {
    pub fn step(
        &mut self,
        left: &Batch<(K, L)>,
        right: &Batch<(K, R)>,
    ) -> Result<Batch<(L, R)>, Error> {
        self.step_bounded(left, right, usize::MAX)
    }

    pub fn step_bounded(
        &mut self,
        left: &Batch<(K, L)>,
        right: &Batch<(K, R)>,
        mut max_pairs: usize,
    ) -> Result<Batch<(L, R)>, Error> {
        self.step_with(left, right, |_, _| {
            max_pairs = max_pairs.checked_sub(1).ok_or(Error::WorkLimit)?;
            Ok(())
        })
    }

    pub(crate) fn step_with(
        &mut self,
        left: &Batch<(K, L)>,
        right: &Batch<(K, R)>,
        mut debit: impl FnMut(&L, &R) -> Result<(), Error>,
    ) -> Result<Batch<(L, R)>, Error> {
        let left_updates = stage(&self.left, left)?;
        let right_updates = stage(&self.right, right)?;
        let mut output = BTreeMap::new();
        self.pairs(&left_updates, &right_updates, |l, r, left, right| {
            debit(l, r)?;
            emit(&mut output, (l, r), left, right)
        })?;
        let output = narrow(output, |(l, r)| (l.clone(), r.clone()))?;
        apply(&mut self.left, left_updates);
        apply(&mut self.right, right_updates);
        Ok(output)
    }

    pub(crate) fn step_left_with(
        &mut self,
        left: &Batch<(K, L)>,
        right: &Batch<(K, R)>,
        mut debit: impl FnMut(&L, Option<&R>) -> Result<(), Error>,
    ) -> Result<Batch<(L, Option<R>)>, Error> {
        let left_updates = stage(&self.left, left)?;
        let right_updates = stage(&self.right, right)?;
        let mut output = BTreeMap::new();
        self.pairs(&left_updates, &right_updates, |l, r, left, right| {
            debit(l, Some(r))?;
            emit(&mut output, (l, Some(r)), left, right)
        })?;
        let mut pad = |row, left, right| {
            debit(row, None)?;
            emit(&mut output, (row, None), left, right)
        };
        let keys = left_updates.keys().chain(
            right_updates
                .keys()
                .filter(|key| !left_updates.contains_key(*key)),
        );
        for &key in keys {
            let old = self.right.get(key);
            let updates = right_updates.get(key);
            let before = old.is_some();
            let after = updates
                .into_iter()
                .flatten()
                .any(|(_, change)| change.next > 0)
                || old
                    .into_iter()
                    .flatten()
                    .any(|(row, _)| !updates.is_some_and(|updates| updates.contains_key(row)));
            let left_changes = left_updates.get(key);
            match (before, after) {
                (false, false) => {
                    for (&row, change) in left_changes.into_iter().flatten() {
                        pad(row, change.weight, 1)?;
                    }
                }
                (false, true) => {
                    for (row, &weight) in self.left.get(key).into_iter().flatten() {
                        pad(row, weight, -1)?;
                    }
                }
                (true, false) => {
                    for (row, weight) in next_left(self.left.get(key), left_changes) {
                        pad(row, weight, 1)?;
                    }
                }
                (true, true) => (),
            }
        }
        let output = narrow(output, |(l, r)| (l.clone(), r.cloned()))?;
        apply(&mut self.left, left_updates);
        apply(&mut self.right, right_updates);
        Ok(output)
    }

    fn pairs<'a>(
        &'a self,
        left_updates: &Index<&'a K, &'a L, Change>,
        right_updates: &Index<&'a K, &'a R, Change>,
        mut emit: impl FnMut(&'a L, &'a R, i64, i64) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let keys = left_updates.keys().chain(
            right_updates
                .keys()
                .filter(|key| !left_updates.contains_key(*key)),
        );
        for &key in keys {
            let updated = left_updates.get(key);
            if let Some(changes) = updated {
                for (r, &old) in self.right.get(key).into_iter().flatten() {
                    for (&l, change) in changes {
                        emit(l, r, change.weight, old)?;
                    }
                }
            }
            let Some(changes) = right_updates.get(key) else {
                continue;
            };
            for (l, next) in next_left(self.left.get(key), updated) {
                for (&r, change) in changes {
                    emit(l, r, next, change.weight)?;
                }
            }
        }
        Ok(())
    }
}

pub(super) fn next_left<'a, 'b, L: Ord>(
    old: Option<&'a BTreeMap<L, i64>>,
    updates: Option<&'b BTreeMap<&'a L, Change>>,
) -> impl Iterator<Item = (&'a L, i64)> + use<'a, 'b, L> {
    let untouched = old.into_iter().flatten().filter_map(move |(row, &weight)| {
        (!updates.is_some_and(|rows| rows.contains_key(row))).then_some((row, weight))
    });
    let changed = updates
        .into_iter()
        .flatten()
        .filter_map(|(&row, change)| (change.next != 0).then_some((row, change.next)));
    untouched.chain(changed)
}

fn emit<O: Ord>(
    output: &mut BTreeMap<O, i128>,
    row: O,
    left: i64,
    right: i64,
) -> Result<(), Error> {
    let weight = i128::from(left)
        .checked_mul(i128::from(right))
        .ok_or(Error::Overflow)?;
    accumulate(output, row, weight)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ivm::tests::batch;

    #[test]
    fn join_budget_charges_each_pair_before_accumulation() {
        let mut join = Join::new();
        let left = batch((0..32).map(|row| ((0, row), 1)));
        let right = batch([((0, 'r'), 1)]);
        assert_eq!(join.step_bounded(&left, &right, 31), Err(Error::WorkLimit));
        assert_eq!(join.step_bounded(&left, &Batch::new(), 0), Ok(Batch::new()));
        assert_eq!(
            join.step_bounded(&Batch::new(), &right, 32),
            Ok(batch((0..32).map(|row| ((row, 'r'), 1))))
        );
        let remove_right = batch([((0, 'r'), -1)]);
        let new_left = batch([((0, 32), 1)]);
        assert_eq!(
            join.step_bounded(&new_left, &Batch::new(), 0),
            Err(Error::WorkLimit)
        );
        assert_eq!(
            join.step_bounded(&new_left, &remove_right, 33),
            Err(Error::WorkLimit)
        );
        assert_eq!(
            join.step_bounded(&new_left, &remove_right, 34),
            Ok(batch((0..32).map(|row| ((row, 'r'), -1))))
        );
        assert_eq!(
            join.step_bounded(&Batch::new(), &right, 33),
            Ok(batch((0..33).map(|row| ((row, 'r'), 1))))
        );
    }

    #[test]
    fn joins_cancel_wide_terms_and_do_not_commit_on_error() {
        let mut join = Join::new();
        let left = batch([((0, 'l'), i64::MAX)]);
        assert_eq!(
            join.step(&Batch::new(), &batch([((0, 'r'), 2)])),
            Ok(Batch::new())
        );
        assert_eq!(
            join.step(&left, &batch([((0, 'r'), -1)])),
            Ok(batch([(('l', 'r'), i64::MAX)]))
        );
        let transfer = batch([((0, 'l'), -i64::MAX), ((1, 'l'), i64::MAX)]);
        let move_right = batch([((0, 'r'), -1), ((1, 'r'), 1)]);
        assert_eq!(join.step(&transfer, &move_right), Ok(Batch::new()));
        assert_eq!(
            join.step(&Batch::new(), &batch([((1, 'r'), 2)])),
            Err(Error::Overflow)
        );
        assert_eq!(
            join.step(
                &batch([((1, 'l'), -i64::MAX), ((2, 'l'), -1)]),
                &Batch::new()
            ),
            Err(Error::Underflow)
        );
        assert_eq!(
            join.step(&batch([((1, 'l'), -i64::MAX)]), &batch([((1, 'r'), -1)])),
            Ok(batch([(('l', 'r'), -i64::MAX)]))
        );
    }

    #[test]
    fn join_cancels_wide_cross_terms_for_each_key() {
        let mut join = Join::new();
        let right = batch((0..3).map(|key| ((key, 'r'), i64::MAX)));
        assert_eq!(join.step(&Batch::new(), &right), Ok(Batch::new()));
        let left = batch((0..3).map(|key| ((key, 'l'), i64::MAX)));
        let removed = batch((0..3).map(|key| ((key, 'r'), -i64::MAX)));
        assert_eq!(join.step(&left, &removed), Ok(Batch::new()));
        assert_eq!(
            join.step(&Batch::new(), &batch([((2, 'r'), 1)])),
            Ok(batch([(('l', 'r'), i64::MAX)]))
        );
    }
}
