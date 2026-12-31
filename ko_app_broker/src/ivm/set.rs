use std::collections::BTreeMap;

use super::{Batch, Error, next_count};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetKind {
    Union,
    Intersect,
    Except,
}

#[derive(Debug)]
pub struct SetOperation<R> {
    kind: SetKind,
    counts: BTreeMap<R, (i64, i64)>,
}

impl<R> SetOperation<R> {
    pub fn new(kind: SetKind) -> Self {
        Self {
            kind,
            counts: BTreeMap::new(),
        }
    }

    fn contains(&self, (left, right): (i64, i64)) -> bool {
        match self.kind {
            SetKind::Union => left > 0 || right > 0,
            SetKind::Intersect => left > 0 && right > 0,
            SetKind::Except => left > 0 && right == 0,
        }
    }
}

impl<R: Ord + Clone> SetOperation<R> {
    /// Whether a side has the row, also if the output does not.
    pub fn holds(&self, row: &R) -> bool {
        self.counts.contains_key(row)
    }

    pub fn step(&mut self, left: &Batch<R>, right: &Batch<R>) -> Result<Batch<R>, Error> {
        let old = |row| self.counts.get(row).copied().unwrap_or_default();
        let mut updates = BTreeMap::new();
        for (row, weight) in left.iter() {
            let next = updates.entry(row).or_insert_with(|| old(row));
            next.0 = next_count(next.0, weight)?;
        }
        for (row, weight) in right.iter() {
            let next = updates.entry(row).or_insert_with(|| old(row));
            next.1 = next_count(next.1, weight)?;
        }
        let mut output = Batch::new();
        for (&row, &next) in &updates {
            let present = self.contains(next);
            if present != self.contains(old(row)) {
                output.add(row.clone(), if present { 1 } else { -1 })?;
            }
        }
        for (row, next) in updates {
            if next == (0, 0) {
                self.counts.remove(row);
            } else {
                self.counts.insert(row.clone(), next);
            }
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::ivm::tests::{Rng, batch, changes, copies, fill, mutate, select};

    type Row = [Option<i64>; 2];

    fn random_row(rng: &mut Rng) -> Row {
        [rng.nullable(2), rng.nullable(2)]
    }

    #[test]
    fn set_operations_match_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE l(a INTEGER, b INTEGER); CREATE TABLE r(a INTEGER, b INTEGER)",
        )
        .unwrap();
        for (kind, operator) in [
            (None, "UNION ALL"),
            (Some(SetKind::Union), "UNION"),
            (Some(SetKind::Intersect), "INTERSECT"),
            (Some(SetKind::Except), "EXCEPT"),
        ] {
            let sql = format!("SELECT * FROM l {operator} SELECT * FROM r");
            let mut set = kind.map(SetOperation::new);
            let mut rng = Rng(4);
            let mut left = Vec::new();
            let mut right = Vec::new();
            let mut total = Batch::new();
            let mut previous = Vec::new();
            for _ in 0..600 {
                let (old_left, old_right) = (left.clone(), right.clone());
                mutate(&mut rng, &mut left, 8, random_row);
                mutate(&mut rng, &mut right, 8, random_row);
                let left_delta = changes(&old_left, &left);
                let right_delta = changes(&old_right, &right);
                let output = match &mut set {
                    Some(set) => set.step(&left_delta, &right_delta),
                    None => left_delta.union_all(&right_delta),
                }
                .unwrap();

                let mut expected: Vec<Row> = match kind {
                    None => left.iter().chain(&right).copied().collect(),
                    Some(SetKind::Union) => left.iter().chain(&right).copied().collect(),
                    Some(SetKind::Intersect) => left
                        .iter()
                        .filter(|row| right.contains(row))
                        .copied()
                        .collect(),
                    Some(SetKind::Except) => left
                        .iter()
                        .filter(|row| !right.contains(row))
                        .copied()
                        .collect(),
                };
                expected.sort_unstable();
                if kind.is_some() {
                    expected.dedup();
                }
                assert_eq!(output, changes(&previous, &expected), "{operator}");
                total = total.union_all(&output).unwrap();
                fill(&db, "l", &left);
                fill(&db, "r", &right);
                assert_eq!(copies(&total), select(&db, &sql), "{operator}");
                previous = expected;
            }
        }
    }

    #[test]
    fn union_all_checks_the_sum_after_cancellation() {
        let full = batch([(0, i64::MAX)]);
        assert_eq!(full.union_all(&batch([(0, 1)])), Err(Error::Overflow));
        assert_eq!(full.union_all(&batch([(0, -i64::MAX)])), Ok(Batch::new()));
    }

    #[test]
    fn a_row_of_one_side_is_held_until_its_last_copy_leaves() {
        let mut set = SetOperation::new(SetKind::Except);
        assert_eq!(set.step(&Batch::new(), &batch([(1, 2)])), Ok(Batch::new()));
        assert!(set.holds(&1));
        set.step(&Batch::new(), &batch([(1, -1)])).unwrap();
        assert!(set.holds(&1));
        set.step(&Batch::new(), &batch([(1, -1)])).unwrap();
        assert!(!set.holds(&1));
    }

    #[test]
    fn errors_do_not_commit() {
        let mut set = SetOperation::new(SetKind::Union);
        assert_eq!(
            set.step(&Batch::new(), &batch([(1, i64::MAX)])),
            Ok(batch([(1, 1)]))
        );
        let valid = batch([(0, 1)]);
        assert_eq!(set.step(&valid, &batch([(1, 1)])), Err(Error::Overflow));
        assert_eq!(set.step(&valid, &batch([(2, -1)])), Err(Error::Underflow));
        assert_eq!(set.step(&valid, &Batch::new()), Ok(batch([(0, 1)])));
        assert_eq!(
            set.step(&Batch::new(), &batch([(1, -i64::MAX)])),
            Ok(batch([(1, -1)]))
        );
    }
}
