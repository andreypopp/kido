use std::collections::BTreeMap;

use super::bag::{Bag, Update};
use super::{Batch, Error, accumulate, narrow};

/// The rows at positions `offset..offset + limit`, counting copies.
#[derive(Debug)]
pub struct TopK<S, R> {
    bag: Bag<S, R>,
    limit: u64,
    offset: u64,
    /// The key of the last visible entry of a full window.
    last: Option<(S, R)>,
}

impl<S, R> TopK<S, R> {
    /// A `limit` of `u64::MAX` is no limit.
    pub fn new(limit: u64, offset: u64) -> Self {
        Self {
            bag: Bag::new(),
            limit,
            offset,
            last: None,
        }
    }

    /// The number of different entries, not of copies.
    pub fn len(&self) -> usize {
        self.bag.rows.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bag.rows.is_empty()
    }
}

/// The first position of the window and the first position after it.
fn bounds(offset: u64, limit: u64) -> (u128, u128) {
    let start = u128::from(offset);
    match limit {
        u64::MAX => (start, u128::MAX),
        _ => (start, start.saturating_add(u128::from(limit))),
    }
}

/// Entries, each with its number of copies in the window.
type Rows<'a, S, R> = Vec<(&'a (S, R), u64)>;

fn window<'a, S, R>(
    entries: impl Iterator<Item = (&'a (S, R), i64)>,
    (start, end): (u128, u128),
    debit: &mut impl FnMut(&S, &R) -> Result<(), Error>,
) -> Result<Rows<'a, S, R>, Error> {
    let mut rows = Vec::new();
    let mut position = 0_u128;
    for (key, count) in entries {
        debit(&key.0, &key.1)?;
        let next = position.saturating_add(u128::from(count.unsigned_abs()));
        let copies = next.min(end).saturating_sub(position.max(start));
        if copies > 0 {
            let copies = u64::try_from(copies).map_err(|_| Error::Overflow)?;
            rows.push((key, copies));
        }
        position = next;
        if position >= end {
            break;
        }
    }
    Ok(rows)
}

/// The entries of the bag after the updates, in order.
fn merged<'a, S: Ord, R: Ord>(
    old: impl Iterator<Item = (&'a (S, R), i64)>,
    updates: &[Update<'a, S, R>],
) -> impl Iterator<Item = (&'a (S, R), i64)> {
    let mut old = old.peekable();
    let mut updates = updates.iter().peekable();
    std::iter::from_fn(move || {
        loop {
            let Some(&&(key, _, count)) = updates.peek() else {
                return old.next();
            };
            if let Some(entry) = old.next_if(|&(current, _)| current < key) {
                return Some(entry);
            }
            old.next_if(|&(current, _)| current == key);
            updates.next();
            if count > 0 {
                return Some((key, count));
            }
        }
    })
}

impl<S: Ord + Clone, R: Ord + Clone> TopK<S, R> {
    /// The result is the change of the bag of rows in the window.
    pub fn step(&mut self, delta: &Batch<(S, R)>) -> Result<Batch<R>, Error> {
        self.step_bounded(delta, usize::MAX)
    }

    pub fn step_bounded(
        &mut self,
        delta: &Batch<(S, R)>,
        mut max_rows: usize,
    ) -> Result<Batch<R>, Error> {
        self.step_with(delta, |_, _| {
            max_rows = max_rows.checked_sub(1).ok_or(Error::WorkLimit)?;
            Ok(())
        })
    }

    pub(crate) fn step_with(
        &mut self,
        delta: &Batch<(S, R)>,
        mut debit: impl FnMut(&S, &R) -> Result<(), Error>,
    ) -> Result<Batch<R>, Error> {
        let updates = self.bag.stage(delta)?;
        let Some(&(first, _, _)) = updates.first() else {
            return Ok(Batch::new());
        };
        // Not for the last key itself: a fall of its count changes the window.
        if self.limit == 0 || self.last.as_ref().is_some_and(|last| first > last) {
            self.bag.apply(&updates);
            return Ok(Batch::new());
        }
        let entries = || self.bag.rows.iter().map(|(key, &count)| (key, count));
        let bounds = bounds(self.offset, self.limit);
        let old = window(entries(), bounds, &mut debit)?;
        let new = window(merged(entries(), &updates), bounds, &mut debit)?;
        let mut output = BTreeMap::new();
        for ((_, row), copies) in old {
            let weight = i128::from(copies).checked_neg().ok_or(Error::Overflow)?;
            accumulate(&mut output, row, weight)?;
        }
        let mut filled = 0_u128;
        for &((_, row), copies) in &new {
            filled = filled.saturating_add(u128::from(copies));
            accumulate(&mut output, row, i128::from(copies))?;
        }
        let output = narrow(output, R::clone)?;
        let full = self.limit != u64::MAX && filled == u128::from(self.limit);
        let last = new.last().filter(|_| full).map(|&(key, _)| key.clone());
        self.bag.apply(&updates);
        self.last = last;
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::ivm::tests::{Rng, batch, changes, copies, fill, mutate, query, select};

    type Row = [Option<i64>; 2];

    fn window_of(rows: &[Row], limit: u64, offset: u64) -> Vec<Row> {
        let mut rows = rows.to_vec();
        rows.sort_unstable();
        rows.into_iter()
            .skip(usize::try_from(offset).unwrap_or(usize::MAX))
            .take(usize::try_from(limit).unwrap_or(usize::MAX))
            .collect()
    }

    #[derive(Debug, Default)]
    struct Seen {
        cut_at_start: bool,
        cut_at_end: bool,
        shortcut: bool,
    }

    /// Checks `ours` against a window that SQLite may cut in another way.
    fn check_cut(ours: &[Row], theirs: &[Row], rows: &[Row], offset: u64, seen: &mut Seen) {
        assert_eq!(ours.len(), theirs.len());
        let mut groups = BTreeMap::<_, Vec<_>>::new();
        for &row in rows {
            let [sort, _] = row;
            groups.entry(sort).or_default().push(row);
        }
        let mut position = 0_u64;
        for (sort, mut group) in groups {
            group.sort_unstable();
            let of_group = |window: &[Row]| {
                let mut rows: Vec<_> = window.iter().copied().filter(|[s, _]| *s == sort).collect();
                rows.sort_unstable();
                rows
            };
            let (ours, theirs) = (of_group(ours), of_group(theirs));
            assert_eq!(ours.len(), theirs.len(), "{sort:?}");
            if ours.len() == group.len() {
                assert_eq!(ours, theirs);
            }
            let mut available = group.clone();
            for row in &ours {
                let at = available.iter().position(|other| other == row);
                available.swap_remove(at.unwrap());
            }
            let next = position.checked_add(group.len() as u64).unwrap();
            let cut = !ours.is_empty() && ours.len() < group.len();
            if cut && group.first() != group.last() {
                seen.cut_at_start |= position < offset;
                seen.cut_at_end |= position.max(offset).checked_add(ours.len() as u64) < Some(next);
            }
            position = next;
        }
    }

    #[test]
    fn top_k_matches_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(s INTEGER, r INTEGER)")
            .unwrap();
        let mut seen = Seen::default();
        for (limit, offset) in [
            (0, 0),
            (0, 3),
            (1, 0),
            (3, 0),
            (3, 2),
            (2, 1),
            (u64::MAX, 0),
            (u64::MAX, 4),
            (4, 100),
            (5, u64::MAX),
        ] {
            let sql_limit = i64::try_from(limit).unwrap_or(-1);
            let sql_offset = i64::try_from(offset).unwrap_or(i64::MAX);
            let page = format!("LIMIT {sql_limit} OFFSET {sql_offset}");
            let mut rng = Rng(6);
            let mut rows: Vec<Row> = Vec::new();
            let mut top = TopK::new(limit, offset);
            let mut total = Batch::new();
            let mut previous_window = Vec::new();
            for _ in 0..800 {
                let previous = rows.clone();
                mutate(&mut rng, &mut rows, 10, |rng| {
                    [rng.nullable(4), rng.nullable(2)]
                });
                let delta = changes(&previous, &rows)
                    .filter_map(|&[s, r]| Ok(Some((s, [s, r]))))
                    .unwrap();
                let mut visited = 0_usize;
                let output = top
                    .step_with(&delta, |_, _| {
                        visited = visited.checked_add(1).unwrap();
                        Ok(())
                    })
                    .unwrap();
                seen.shortcut |= limit > 0 && visited == 0 && delta != Batch::new();

                let expected = window_of(&rows, limit, offset);
                assert_eq!(output, changes(&previous_window, &expected));
                total = total.union_all(&output).unwrap();
                fill(&db, "t", &rows);
                let sql = format!("SELECT s, r FROM t ORDER BY s, r {page}");
                let actual = copies(&total);
                assert_eq!(actual, select(&db, &sql), "{page}");
                let sql = format!("SELECT s, r FROM t ORDER BY s {page}");
                check_cut(&actual, &query(&db, &sql), &rows, offset, &mut seen);
                let mut different = rows.clone();
                different.sort_unstable();
                different.dedup();
                assert_eq!(top.len(), different.len());
                assert_eq!(top.is_empty(), rows.is_empty());
                previous_window = expected;
            }
        }
        assert!(
            seen.cut_at_start && seen.cut_at_end && seen.shortcut,
            "{seen:?}"
        );
    }

    #[test]
    fn changes_at_the_window_end() {
        let mut top = TopK::new(2, 0);
        assert_eq!(
            top.step(&batch([((1, 1), 1), ((2, 2), 1)])),
            Ok(batch([(1, 1), (2, 1)]))
        );
        assert_eq!(top.step(&batch([((2, 2), -1)])), Ok(batch([(2, -1)])));
        assert_eq!(top.step(&batch([((3, 3), 1)])), Ok(batch([(3, 1)])));

        let mut top = TopK::new(1, 0);
        assert_eq!(top.step(&batch([((1, 'b'), 1)])), Ok(batch([('b', 1)])));
        assert_eq!(
            top.step(&batch([((1, 'a'), 1)])),
            Ok(batch([('a', 1), ('b', -1)]))
        );
    }

    #[test]
    fn budget_and_shortcut() {
        let mut top = TopK::new(2, 1);
        let seed = batch((0..6).map(|sort| ((sort, 0), 1)));
        assert_eq!(top.step_bounded(&seed, 2), Err(Error::WorkLimit));
        assert_eq!(top.step_bounded(&seed, 3), Ok(batch([(0, 2)])));
        let after = batch([((3, 0), 1)]);
        assert_eq!(top.step_bounded(&after, 0), Ok(Batch::new()));
        let greater = batch([((2, 1), 1)]);
        assert_eq!(top.step_bounded(&greater, 0), Ok(Batch::new()));
        let smaller = batch([((2, -1), 1)]);
        assert_eq!(top.step_bounded(&smaller, 5), Err(Error::WorkLimit));
        assert_eq!(top.step_bounded(&smaller, 6), Ok(batch([(-1, 1), (0, -1)])));

        let mut copied = TopK::new(2, 0);
        assert_eq!(
            copied.step(&batch([((1, 'a'), 1), ((2, 'b'), 2)])),
            Ok(batch([('a', 1), ('b', 1)]))
        );
        let remove = batch([((2, 'b'), -1)]);
        assert_eq!(copied.step_bounded(&remove, 0), Err(Error::WorkLimit));
        assert_eq!(copied.step(&remove), Ok(Batch::new()));
        assert_eq!(copied.step(&remove), Ok(batch([('b', -1)])));

        let mut none = TopK::new(0, 0);
        assert_eq!(
            none.step_bounded(&batch([((0, 0), i64::MAX)]), 0),
            Ok(Batch::new())
        );
        assert_eq!(
            none.step_bounded(&batch([((0, 0), 1)]), 0),
            Err(Error::Overflow)
        );

        let mut huge = TopK::new(3, 0);
        assert_eq!(
            huge.step_bounded(&batch([((0, 'a'), i64::MAX)]), 1),
            Ok(batch([('a', 3)]))
        );
    }

    #[test]
    fn errors_do_not_commit() {
        let mut top = TopK::new(u64::MAX, 0);
        let seed = batch([((1, 'a'), i64::MAX), ((1, 'b'), 1)]);
        assert_eq!(
            top.step(&seed),
            Ok(seed.filter_map(|&(_, r)| Ok(Some(r))).unwrap())
        );
        for (delta, error) in [
            (batch([((0, 'c'), 1), ((1, 'a'), 1)]), Error::Overflow),
            (batch([((0, 'c'), 1), ((1, 'b'), -2)]), Error::Underflow),
            // Each count fits, but the change of the copies of one row does not.
            (
                batch([((2, 'z'), i64::MAX), ((3, 'z'), i64::MAX)]),
                Error::Overflow,
            ),
        ] {
            assert_eq!(top.step(&delta), Err(error));
        }
        assert_eq!(top.step(&batch([((1, 'b'), -1)])), Ok(batch([('b', -1)])));

        let mut top = TopK::new(1, 0);
        assert_eq!(
            top.step(&batch([((1, 'a'), 1), ((1, 'b'), 1)])),
            Ok(batch([('a', 1)]))
        );
        assert_eq!(
            top.step(&batch([((0, 'c'), 1), ((1, 'b'), -2)])),
            Err(Error::Underflow)
        );
        assert_eq!(
            top.step(&batch([((1, 'a'), -1)])),
            Ok(batch([('a', -1), ('b', 1)]))
        );
    }
}
