use super::bag::Bag;
use super::{Batch, Error};

#[derive(Debug)]
pub struct OrderedBag<S, R> {
    bag: Bag<S, R>,
}

impl<S, R> Default for OrderedBag<S, R> {
    fn default() -> Self {
        Self::new()
    }
}

impl<S, R> OrderedBag<S, R> {
    pub fn new() -> Self {
        Self { bag: Bag::new() }
    }

    /// The number of different entries, not of copies.
    pub fn len(&self) -> usize {
        self.bag.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bag.rows.is_empty()
    }

    /// Each copy of each row, with its zero-based copy number, in order.
    pub fn iter(&self) -> impl Iterator<Item = (&S, &R, i64)> {
        self.bag
            .rows
            .iter()
            .flat_map(|((sort, row), &count)| (0..count).map(move |copy| (sort, row, copy)))
    }
}

impl<S: Ord + Clone, R: Ord + Clone> OrderedBag<S, R> {
    pub fn step(&mut self, delta: &Batch<(S, R)>) -> Result<Batch<(S, R, i64)>, Error> {
        self.step_bounded(delta, usize::MAX)
    }

    pub fn step_bounded(
        &mut self,
        delta: &Batch<(S, R)>,
        mut max_copies: usize,
    ) -> Result<Batch<(S, R, i64)>, Error> {
        self.step_with(delta, |_, _| {
            max_copies = max_copies.checked_sub(1).ok_or(Error::WorkLimit)?;
            Ok(())
        })
    }

    pub(crate) fn step_with(
        &mut self,
        delta: &Batch<(S, R)>,
        mut debit: impl FnMut(&S, &R) -> Result<(), Error>,
    ) -> Result<Batch<(S, R, i64)>, Error> {
        let updates = self.bag.stage(delta)?;
        let mut output = Batch::new();
        for &((sort, row), old, next) in &updates {
            let weight = if next > old { 1 } else { -1 };
            for copy in old.min(next)..old.max(next) {
                debit(sort, row)?;
                output.add((sort.clone(), row.clone(), copy), weight)?;
            }
        }
        self.bag.apply(&updates);
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::ivm::Ordered;
    use crate::ivm::tests::{Rng, batch, changes, fill, mutate, query, select};

    type Row = [Option<i64>; 2];

    fn numbered(rows: &[Row]) -> Vec<(Option<i64>, Option<i64>, i64)> {
        let mut rows = rows.to_vec();
        rows.sort_unstable();
        let mut result: Vec<(Option<i64>, Option<i64>, i64)> = Vec::new();
        for [sort, row] in rows {
            let copy = match result.last() {
                Some(&(s, r, copy)) if s == sort && r == row => copy.checked_add(1).unwrap(),
                _ => 0,
            };
            result.push((sort, row, copy));
        }
        result
    }

    #[test]
    fn ordered_bag_matches_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(s INTEGER, r INTEGER)")
            .unwrap();
        let mut rng = Rng(5);
        let mut rows: Vec<Row> = Vec::new();
        let mut bag = OrderedBag::new();
        let mut ordered = Ordered::new();
        for _ in 0..800 {
            let previous = rows.clone();
            mutate(&mut rng, &mut rows, 8, |rng| {
                [rng.nullable(4), rng.nullable(2)]
            });
            let delta = changes(&previous, &rows)
                .filter_map(|&[s, r]| Ok(Some((s, r))))
                .unwrap();
            let output = bag.step(&delta).unwrap();
            assert_eq!(output, changes(&numbered(&previous), &numbered(&rows)));
            let keyed = output.filter_map(|&key| Ok(Some((key, ())))).unwrap();
            ordered.step(&keyed).unwrap();

            fill(&db, "t", &rows);
            let pairs: Vec<Row> = ordered.iter().map(|(&(s, r, _), _)| [s, r]).collect();
            assert_eq!(pairs, query(&db, "SELECT s, r FROM t ORDER BY s, r"));
            assert_eq!(
                bag.iter()
                    .map(|(&s, &r, copy)| (s, r, copy))
                    .collect::<Vec<_>>(),
                numbered(&rows)
            );
            let mut different = rows.clone();
            different.sort_unstable();
            different.dedup();
            assert_eq!(bag.len(), different.len());
            assert_eq!(bag.is_empty(), rows.is_empty());
            let by_sort: Vec<Row> = query(&db, "SELECT s, r FROM t ORDER BY s");
            assert!(
                pairs
                    .iter()
                    .map(|[s, _]| s)
                    .eq(by_sort.iter().map(|[s, _]| s))
            );
            assert_eq!(pairs, select(&db, "SELECT s, r FROM t ORDER BY s"));
        }
    }

    #[test]
    fn budget_and_errors_do_not_commit() {
        let mut bag = OrderedBag::new();
        let seed = batch([((1, 'a'), 2), ((1, 'b'), 1)]);
        assert_eq!(bag.step_bounded(&seed, 2), Err(Error::WorkLimit));
        assert!(bag.is_empty());
        assert_eq!(
            bag.step_bounded(&seed, 3),
            Ok(batch([
                ((1, 'a', 0), 1),
                ((1, 'a', 1), 1),
                ((1, 'b', 0), 1)
            ]))
        );
        let huge = batch([((0, 'a'), i64::MAX)]);
        assert_eq!(bag.step_bounded(&huge, 3), Err(Error::WorkLimit));
        for (delta, error) in [
            (
                batch([((0, 'a'), 1), ((1, 'a'), i64::MAX)]),
                Error::Overflow,
            ),
            (batch([((0, 'a'), 1), ((1, 'b'), -2)]), Error::Underflow),
        ] {
            assert_eq!(bag.step(&delta), Err(error));
        }
        assert_eq!(bag.iter().count(), 3);
        assert_eq!(
            bag.step_bounded(&batch([((1, 'b'), -1)]), 1),
            Ok(batch([((1, 'b', 0), -1)]))
        );
    }
}
