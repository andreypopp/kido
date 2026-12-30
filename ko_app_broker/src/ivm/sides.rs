use std::collections::{BTreeMap, BTreeSet};

use super::join::{self, Change, Index};
use super::{Batch, Error, next_count};

#[cfg(test)]
mod bench;
#[cfg(test)]
mod index_bench;

/// The state of a side, relative to the step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Snapshot {
    Before,
    After,
}

/// One side of [`join_sides`]. It asks for keys in ascending order, each at
/// most once in a step.
pub trait JoinSide<K, R, E> {
    fn snapshot(&self) -> Snapshot;

    /// Gives each row of one key with its positive weight. The weights of a
    /// row that comes more than once add.
    fn read(&mut self, key: &K, push: &mut dyn FnMut(&R, i64) -> Result<(), E>) -> Result<(), E>;
}

/// The rows of one side in memory, in the state before the step.
#[derive(Debug)]
pub struct JoinIndex<K, R>(Index<K, R>);

#[derive(Debug)]
pub struct Staged<'a, K, R>(Index<&'a K, &'a R, Change>);

impl<K, R> Default for JoinIndex<K, R> {
    fn default() -> Self {
        Self::new()
    }
}

impl<K, R> JoinIndex<K, R> {
    pub fn new() -> Self {
        Self(BTreeMap::new())
    }
}

impl<K: Ord + Clone, R: Ord + Clone> JoinIndex<K, R> {
    pub fn stage<'a>(&self, delta: &'a Batch<(K, R)>) -> Result<Staged<'a, K, R>, Error> {
        join::stage(&self.0, delta).map(Staged)
    }

    pub fn apply(&mut self, staged: Staged<'_, K, R>) {
        join::apply(&mut self.0, staged.0);
    }

    /// Stages and applies in one pass, about twice as fast. An error can leave
    /// a part of the change: discard the state.
    pub fn apply_delta(&mut self, delta: &Batch<(K, R)>) -> Result<(), Error> {
        for ((key, row), weight) in delta.iter() {
            let bucket = self.0.entry(key.clone()).or_default();
            if let Some(count) = bucket.get_mut(row) {
                *count = next_count(*count, weight)?;
                if *count == 0 {
                    bucket.remove(row);
                }
            } else {
                bucket.insert(row.clone(), next_count(0, weight)?);
            }
            if bucket.is_empty() {
                self.0.remove(key);
            }
        }
        Ok(())
    }
}

impl<K: Ord, R, E> JoinSide<K, R, E> for JoinIndex<K, R> {
    fn snapshot(&self) -> Snapshot {
        Snapshot::Before
    }

    fn read(&mut self, key: &K, push: &mut dyn FnMut(&R, i64) -> Result<(), E>) -> Result<(), E> {
        for (row, &weight) in self.0.get(key).into_iter().flatten() {
            push(row, weight)?;
        }
        Ok(())
    }
}

type Changes<'a, K, R> = BTreeMap<&'a K, BTreeMap<&'a R, i64>>;

fn by_key<K: Ord, R: Ord>(delta: &Batch<(K, R)>) -> Changes<'_, K, R> {
    let mut keys = Changes::new();
    for ((key, row), weight) in delta.iter() {
        keys.entry(key).or_default().insert(row, weight);
    }
    keys
}

fn product(left: impl Into<i128>, right: impl Into<i128>) -> Result<i128, Error> {
    left.into().checked_mul(right.into()).ok_or(Error::Overflow)
}

/// Reads one key. `own` is the change of this side for the key, if the other
/// side also changes it: the rows of `own` show if the state misses the step.
pub(super) fn read_side<K, R: Ord, E: From<Error>>(
    side: &mut impl JoinSide<K, R, E>,
    key: &K,
    own: Option<&BTreeMap<&R, i64>>,
    mut visit: impl FnMut(&R, i64) -> Result<(), E>,
) -> Result<(), E> {
    let sign: i128 = match side.snapshot() {
        Snapshot::Before => -1,
        Snapshot::After => 1,
    };
    let mut missing = BTreeMap::new();
    for (&row, &change) in own.into_iter().flatten() {
        let needed = product(change, sign)?;
        if needed > 0 {
            missing.insert(row, needed);
        }
    }
    side.read(key, &mut |row, weight| {
        if weight <= 0 {
            return Err(Error::InvalidValue.into());
        }
        if let Some(needed) = missing.get_mut(row) {
            *needed = needed.saturating_sub(i128::from(weight));
        }
        visit(row, weight)
    })?;
    if missing.values().any(|&needed| needed > 0) {
        return Err(Error::Underflow.into());
    }
    Ok(())
}

/// Gives the change of the inner join. Both deltas are consolidated. Two sides
/// in the state `After` read the same snapshot, at which the deltas end.
///
/// A pair can come with positive and negative weights, in any order: check for
/// a negative count only after the whole step. On an error, discard the pairs
/// that `emit` received.
pub fn join_sides<K: Ord, L: Ord, R: Ord, E: From<Error>>(
    left_delta: &Batch<(K, L)>,
    right_delta: &Batch<(K, R)>,
    left: &mut impl JoinSide<K, L, E>,
    right: &mut impl JoinSide<K, R, E>,
    mut emit: impl FnMut(&L, &R, i128) -> Result<(), E>,
) -> Result<(), E> {
    // The change is L_new x R_new - L_old x R_old.
    let cross: i128 = match (left.snapshot(), right.snapshot()) {
        (Snapshot::Before, Snapshot::Before) => 1,
        (Snapshot::After, Snapshot::After) => -1,
        (Snapshot::Before, Snapshot::After) | (Snapshot::After, Snapshot::Before) => 0,
    };
    let lefts = by_key(left_delta);
    let rights = by_key(right_delta);
    let keys: BTreeSet<&K> = lefts.keys().chain(rights.keys()).copied().collect();
    for key in keys {
        let left_changes = lefts.get(key);
        let right_changes = rights.get(key);
        if let Some(changes) = left_changes {
            read_side(right, key, right_changes, |row, weight| {
                for (&l, &change) in changes {
                    emit(l, row, product(change, weight)?)?;
                }
                Ok(())
            })?;
        }
        if let Some(changes) = right_changes {
            read_side(left, key, left_changes, |row, weight| {
                for (&r, &change) in changes {
                    emit(row, r, product(weight, change)?)?;
                }
                Ok(())
            })?;
        }
        if cross != 0
            && let (Some(left_changes), Some(right_changes)) = (left_changes, right_changes)
        {
            for (&l, &left_change) in left_changes {
                for (&r, &right_change) in right_changes {
                    let weight = product(left_change, right_change)?;
                    emit(l, r, product(weight, cross)?)?;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::ivm::tests::{Rng, batch, changes, fill, mutate};

    type Row = [Option<i64>; 2];

    #[derive(Debug)]
    enum State<'a> {
        Memory(JoinIndex<i64, i64>),
        Table(&'a Connection, &'static str),
    }

    #[derive(Debug)]
    struct Side<'a> {
        state: State<'a>,
        reads: Vec<i64>,
    }

    impl<'a> Side<'a> {
        fn new(state: State<'a>) -> Self {
            Self {
                state,
                reads: Vec::new(),
            }
        }
    }

    impl JoinSide<i64, i64, Error> for Side<'_> {
        fn snapshot(&self) -> Snapshot {
            match &self.state {
                State::Memory(index) => JoinSide::<_, _, Error>::snapshot(index),
                State::Table(..) => Snapshot::After,
            }
        }

        fn read(
            &mut self,
            key: &i64,
            push: &mut dyn FnMut(&i64, i64) -> Result<(), Error>,
        ) -> Result<(), Error> {
            self.reads.push(*key);
            match &mut self.state {
                State::Memory(index) => index.read(key, push),
                State::Table(db, table) => {
                    let sql = format!("SELECT v FROM {table} WHERE k = ?1");
                    let mut query = db.prepare_cached(&sql).unwrap();
                    let mut rows = query.query([key]).unwrap();
                    while let Some(row) = rows.next().unwrap() {
                        push(&row.get(0).unwrap(), 1)?;
                    }
                    Ok(())
                }
            }
        }
    }

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        for table in ["l", "r"] {
            db.execute_batch(&format!(
                "CREATE TABLE {table}(k INTEGER, v INTEGER); CREATE INDEX {table}_k ON {table}(k)"
            ))
            .unwrap();
        }
        db
    }

    fn pairs(rows: &[(i64, i64)]) -> Vec<Row> {
        rows.iter().map(|&(k, v)| [Some(k), Some(v)]).collect()
    }

    fn join_oracle(left: &[(i64, i64)], right: &[(i64, i64)]) -> Vec<(i64, i64)> {
        left.iter()
            .flat_map(|&(k, l)| {
                right
                    .iter()
                    .filter_map(move |&(on, r)| (k == on).then_some((l, r)))
            })
            .collect()
    }

    fn keys(delta: &Batch<(i64, i64)>) -> Vec<i64> {
        by_key(delta).keys().map(|&&key| key).collect()
    }

    fn history(seed: u64, self_join: bool, memory_left: bool, memory_right: bool) {
        let db = database();
        let state = |memory, table| {
            if memory {
                State::Memory(JoinIndex::new())
            } else {
                State::Table(&db, table)
            }
        };
        let mut left = Side::new(state(memory_left, "l"));
        let mut right = Side::new(state(memory_right, if self_join { "l" } else { "r" }));
        let mut rng = Rng(seed);
        let row = |rng: &mut Rng| {
            let key = i64::try_from(rng.below(4)).unwrap();
            let value = i64::try_from(rng.below(3)).unwrap();
            (key, value)
        };
        let (mut left_rows, mut right_rows) = (Vec::new(), Vec::new());
        let mut total = Batch::new();
        let (mut both, mut empty) = (false, false);
        for _ in 0..300 {
            let previous_left: Vec<_> = left_rows.clone();
            let previous_right: Vec<_> = right_rows.clone();
            mutate(&mut rng, &mut left_rows, 12, row);
            if self_join {
                right_rows.clone_from(&left_rows);
            } else {
                mutate(&mut rng, &mut right_rows, 12, row);
            }
            fill(&db, "l", &pairs(&left_rows));
            fill(&db, "r", &pairs(&right_rows));
            let left_delta = changes(&previous_left, &left_rows);
            let right_delta = changes(&previous_right, &right_rows);
            let (left_keys, right_keys) = (keys(&left_delta), keys(&right_delta));
            both |= left_keys.iter().any(|key| right_keys.contains(key));
            empty |= left_keys.is_empty() != right_keys.is_empty();
            left.reads.clear();
            right.reads.clear();
            let mut output = Vec::new();
            join_sides(
                &left_delta,
                &right_delta,
                &mut left,
                &mut right,
                |&l, &r, weight| {
                    output.push(((l, r), i64::try_from(weight).unwrap()));
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(left.reads, right_keys);
            assert_eq!(right.reads, left_keys);
            for (side, delta) in [(&mut left, &left_delta), (&mut right, &right_delta)] {
                if let State::Memory(index) = &mut side.state {
                    let staged = index.stage(delta).unwrap();
                    index.apply(staged);
                }
            }
            let output = Batch::consolidate(output).unwrap();
            assert_eq!(
                output,
                changes(
                    &join_oracle(&previous_left, &previous_right),
                    &join_oracle(&left_rows, &right_rows)
                )
            );
            total = total.union_all(&output).unwrap();
            let right_table = if self_join { "l" } else { "r" };
            let sql = format!("SELECT l.v, r.v FROM l JOIN {right_table} AS r ON l.k = r.k");
            let mut query = db.prepare(&sql).unwrap();
            let expected = query
                .query_map([], |row| Ok(((row.get(0)?, row.get(1)?), 1)))
                .unwrap()
                .map(Result::unwrap);
            assert_eq!(total, Batch::consolidate(expected).unwrap());
        }
        assert!(both && (self_join || empty));
    }

    #[test]
    fn histories_match_recomputation_for_every_pair_of_snapshots() {
        for memory_left in [false, true] {
            for memory_right in [false, true] {
                for seed in [1, 2, 3] {
                    history(seed, false, memory_left, memory_right);
                    history(seed, true, memory_left, memory_right);
                }
            }
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    enum Failure {
        Join(Error),
        Read,
        Emit,
    }

    impl From<Error> for Failure {
        fn from(error: Error) -> Self {
            Self::Join(error)
        }
    }

    struct Fixed {
        snapshot: Snapshot,
        rows: Vec<(char, i64)>,
        fail: bool,
    }

    impl JoinSide<u8, char, Failure> for Fixed {
        fn snapshot(&self) -> Snapshot {
            self.snapshot
        }

        fn read(
            &mut self,
            _: &u8,
            push: &mut dyn FnMut(&char, i64) -> Result<(), Failure>,
        ) -> Result<(), Failure> {
            if self.fail {
                return Err(Failure::Read);
            }
            for (row, weight) in &self.rows {
                push(row, *weight)?;
            }
            Ok(())
        }
    }

    fn fixed(snapshot: Snapshot, rows: &[(char, i64)]) -> Fixed {
        Fixed {
            snapshot,
            rows: rows.to_vec(),
            fail: false,
        }
    }

    /// Joins a change of `change` copies of 'x' on the left with the same on the right.
    fn run(left: &mut Fixed, right: &mut Fixed, change: i64) -> Result<(), Failure> {
        let delta = batch([((0, 'x'), change)]);
        join_sides(&delta, &delta, left, right, |_, _, _| Ok(()))
    }

    #[test]
    fn a_state_that_misses_the_step_underflows() {
        let gap = Err(Failure::Join(Error::Underflow));
        for (snapshot, change) in [(Snapshot::After, 2), (Snapshot::Before, -2)] {
            let good = || fixed(snapshot, &[('x', 1), ('y', 9), ('x', 1)]);
            for bad in [&[][..], &[('x', 1)], &[('y', 2)]] {
                let bad = || fixed(snapshot, bad);
                assert_eq!(run(&mut bad(), &mut good(), change), gap);
                assert_eq!(run(&mut good(), &mut bad(), change), gap);
            }
            assert_eq!(run(&mut good(), &mut good(), change), Ok(()));
            // The other sign says nothing about the state.
            let mut empty = [fixed(snapshot, &[]), fixed(snapshot, &[])];
            let [left, right] = &mut empty;
            assert_eq!(run(left, right, -change), Ok(()));
        }
        // A key of one delta only is not checked.
        let mut right = fixed(Snapshot::After, &[]);
        let delta = batch([((0, 'x'), 1)]);
        let mut left = fixed(Snapshot::After, &[]);
        assert_eq!(
            join_sides(&delta, &Batch::new(), &mut left, &mut right, |_, _, _| Ok(
                ()
            )),
            Ok::<_, Failure>(())
        );
    }

    #[test]
    fn errors_of_the_caller_and_of_weights_pass_through() {
        let good = || fixed(Snapshot::After, &[('x', 1)]);
        for weight in [0, -1] {
            let mut bad = fixed(Snapshot::After, &[('x', weight)]);
            assert_eq!(
                run(&mut good(), &mut bad, 1),
                Err(Failure::Join(Error::InvalidValue))
            );
        }
        let mut failing = good();
        failing.fail = true;
        assert_eq!(run(&mut good(), &mut failing, 1), Err(Failure::Read));
        assert_eq!(run(&mut failing, &mut good(), 1), Err(Failure::Read));
        let delta = batch([((0, 'x'), 1)]);
        assert_eq!(
            join_sides(&delta, &delta, &mut good(), &mut good(), |_, _, _| Err(
                Failure::Emit
            )),
            Err(Failure::Emit)
        );
        // Only the product of both changes reaches `emit` here.
        let mut calls = 0;
        let empty = || fixed(Snapshot::Before, &[]);
        let delta = batch([((0, 'x'), i64::MAX)]);
        assert_eq!(
            join_sides(
                &delta,
                &delta,
                &mut empty(),
                &mut empty(),
                |_, _, weight| {
                    calls += u8::from(weight > i128::from(i64::MAX));
                    Err(Failure::Emit)
                }
            ),
            Err(Failure::Emit)
        );
        assert_eq!(calls, 1);
    }

    /// A state with the rows 'a' and 'b' for each key.
    #[derive(Default)]
    struct Recorded(Vec<u8>);

    impl JoinSide<u8, char, Failure> for Recorded {
        fn snapshot(&self) -> Snapshot {
            Snapshot::Before
        }

        fn read(
            &mut self,
            key: &u8,
            push: &mut dyn FnMut(&char, i64) -> Result<(), Failure>,
        ) -> Result<(), Failure> {
            self.0.push(*key);
            push(&'a', 1)?;
            push(&'b', 1)
        }
    }

    #[test]
    fn keys_come_in_order_and_an_error_of_push_stops_the_step() {
        let left = batch([((5, 'x'), 1), ((1, 'x'), 1), ((3, 'x'), 1)]);
        let right = batch([((4, 'y'), 1), ((3, 'y'), 1), ((0, 'y'), 1)]);
        let (mut of_left, mut of_right) = (Recorded::default(), Recorded::default());
        let ok: Result<(), Failure> =
            join_sides(&left, &right, &mut of_left, &mut of_right, |_, _, _| Ok(()));
        assert_eq!(ok, Ok(()));
        assert_eq!((of_left.0, of_right.0), (vec![0, 3, 4], vec![1, 3, 5]));
        // The third pair is the first row of the read of key 1 by the right side.
        let (mut of_left, mut of_right) = (Recorded::default(), Recorded::default());
        let mut pairs = 0;
        let result = join_sides(&left, &right, &mut of_left, &mut of_right, |_, _, _| {
            pairs += 1;
            if pairs == 3 {
                Err(Failure::Emit)
            } else {
                Ok(())
            }
        });
        assert_eq!(result, Err(Failure::Emit));
        assert_eq!(pairs, 3);
        assert_eq!((of_left.0, of_right.0), (vec![0], vec![1]));
    }

    #[test]
    fn apply_delta_gives_the_state_of_stage_and_apply() {
        let mut rng = Rng(4);
        let row = |rng: &mut Rng| (rng.below(3), rng.below(3));
        let mut rows = Vec::new();
        let (mut staged, mut single) = (JoinIndex::new(), JoinIndex::new());
        for _ in 0..300 {
            let previous = rows.clone();
            mutate(&mut rng, &mut rows, 8, row);
            let delta = changes(&previous, &rows);
            let update = staged.stage(&delta).unwrap();
            staged.apply(update);
            single.apply_delta(&delta).unwrap();
            assert_eq!(single.0, staged.0);
        }
        for (delta, error) in [
            (batch([((7, 7), -1)]), Error::Underflow),
            (batch([((8, 8), i64::MAX)]), Error::Overflow),
        ] {
            single.apply_delta(&batch([((8, 8), 1)])).unwrap();
            assert_eq!(single.apply_delta(&delta), Err(error));
        }
    }

    #[test]
    fn a_stage_that_fails_leaves_the_index() {
        let mut index = JoinIndex::new();
        let first = batch([((0, 'a'), i64::MAX), ((1, 'b'), 1)]);
        let staged = index.stage(&first).unwrap();
        index.apply(staged);
        let mut rows = |key| {
            let mut rows = Vec::new();
            JoinSide::<_, _, Error>::read(&mut index, &key, &mut |&row, weight| {
                rows.push((row, weight));
                Ok(())
            })
            .unwrap();
            rows
        };
        assert_eq!(rows(0), [('a', i64::MAX)]);
        assert_eq!(rows(1), [('b', 1)]);
        for (delta, error) in [
            (batch([((0, 'a'), 1), ((1, 'b'), -1)]), Error::Overflow),
            (batch([((0, 'a'), -1), ((1, 'b'), -2)]), Error::Underflow),
        ] {
            assert_eq!(index.stage(&delta).map(|_| ()), Err(error));
        }
        let mut rows = Vec::new();
        for key in [0, 1] {
            JoinSide::<_, _, Error>::read(&mut index, &key, &mut |&row, weight| {
                rows.push((row, weight));
                Ok(())
            })
            .unwrap();
        }
        assert_eq!(rows, [('a', i64::MAX), ('b', 1)]);
    }
}
