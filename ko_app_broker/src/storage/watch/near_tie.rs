//! Whether SQLite's rows are a result that the candidates of a seed can give,
//! when sums of reals that are near can have either order.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use crate::ivm_plan::execute::Value;

use super::super::sql::Scalar;
use super::incremental::{same, value};

// The comparisons of the matching for each candidate and each row of SQLite.
const COMPARISONS: usize = 8;

/// `rows` are the candidates in our order, each with whether it is optional.
/// `approximate` names the output columns that hold a sum of reals.
pub(super) fn accepts(
    rows: &[(&[Value], bool)],
    precedes: impl Fn(usize, usize) -> Option<Ordering>,
    (offset, limit): (usize, Option<usize>),
    oracle: &[Vec<Scalar>],
    approximate: &[bool],
) -> bool {
    let limit = limit.unwrap_or(usize::MAX);
    let shown = |count: usize| count.saturating_sub(offset).min(limit);
    let required = rows.iter().filter(|(_, optional)| !optional).count();
    if oracle.len() < shown(required) || oracle.len() > shown(rows.len()) {
        return false;
    }
    let ranges = ranges(rows, &precedes);
    // The candidates by their exact cells, with the first one that is free.
    let mut index = BTreeMap::<Vec<Value>, (usize, Vec<usize>)>::new();
    for (at, (row, _)) in rows.iter().enumerate() {
        if row.len() != approximate.len() {
            return false;
        }
        let key = row
            .iter()
            .zip(approximate)
            .filter(|(_, approximate)| !**approximate)
            .map(|(cell, _)| cell.clone())
            .collect();
        index.entry(key).or_default().1.push(at);
    }
    let mut used = vec![false; rows.len()];
    let mut budget = COMPARISONS.saturating_mul(rows.len().saturating_add(oracle.len()));
    let mut furthest = 0;
    for (position, expected) in oracle.iter().enumerate() {
        if expected.len() != approximate.len() {
            return false;
        }
        let Some(key) = expected
            .iter()
            .zip(approximate)
            .filter(|(_, approximate)| !**approximate)
            .map(|(cell, _)| value(cell))
            .collect::<Option<Vec<_>>>()
        else {
            return false;
        };
        let Some((start, bucket)) = index.get_mut(&key) else {
            return false;
        };
        // Hidden keys can let a row match in two ways. A wrong choice can only
        // refuse, because each acceptance is itself a valid matching.
        let mut found = None;
        for &at in bucket.iter().skip(*start) {
            let Some(left) = budget.checked_sub(1) else {
                return false;
            };
            budget = left;
            if used.get(at) == Some(&false)
                && rows.get(at).is_some_and(|(row, _)| {
                    row.iter()
                        .zip(expected)
                        .zip(approximate)
                        .all(|((cell, expected), &sum)| same(cell, expected, sum))
                })
            {
                found = Some(at);
                break;
            }
        }
        let Some(at) = found else {
            return false;
        };
        if let Some(flag) = used.get_mut(at) {
            *flag = true;
        }
        while bucket
            .get(*start)
            .is_some_and(|&at| used.get(at) == Some(&true))
        {
            *start = start.saturating_add(1);
        }
        // Near is monotone in a run of equal exact terms, so a row that certainly
        // precedes any earlier row also precedes the furthest one.
        if at < furthest && precedes(at, furthest) == Some(Ordering::Less) {
            return false;
        }
        furthest = furthest.max(at);
        let position = offset.saturating_add(position);
        if !ranges
            .get(at)
            .is_some_and(|&(lowest, highest)| (lowest..=highest).contains(&position))
        {
            return false;
        }
    }
    let end = offset.saturating_add(limit);
    rows.iter()
        .zip(&ranges)
        .zip(&used)
        .all(|((&(_, optional), &(lowest, highest)), &used)| {
            used || optional || lowest < offset || highest >= end
        })
}

/// The lowest and highest position of each candidate. Those that certainly
/// precede it are a prefix, those that certainly follow it are a suffix, and
/// both ends only move forward.
fn ranges(
    rows: &[(&[Value], bool)],
    precedes: &impl Fn(usize, usize) -> Option<Ordering>,
) -> Vec<(usize, usize)> {
    let mut required = Vec::with_capacity(rows.len());
    let mut count = 0_usize;
    for (_, optional) in rows {
        required.push(count);
        count = count.saturating_add(usize::from(!optional));
    }
    let (mut before, mut after) = (0_usize, 0_usize);
    (0..rows.len())
        .map(|at| {
            while before < at && precedes(before, at) == Some(Ordering::Less) {
                before = before.saturating_add(1);
            }
            after = after.max(at.saturating_add(1));
            while after < rows.len() && precedes(at, after) != Some(Ordering::Less) {
                after = after.saturating_add(1);
            }
            let lowest = required.get(before).copied().unwrap_or(0);
            (lowest, after.saturating_sub(1))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;
    use crate::ivm_plan::execute::Real;

    /// A candidate with a tag, a sum in units of 1e-12 above one, and whether
    /// it is optional.
    type Given = (&'static str, f64, bool);

    fn sum(units: f64) -> f64 {
        1.0 + units * 1e-12
    }

    fn cells(tag: &str, units: f64) -> Vec<Value> {
        vec![
            Value::Text(tag.into()),
            Value::Real(Real::new(sum(units)).unwrap()),
        ]
    }

    // Ordered by the sum, which is near or certain.
    fn check(given: &[Given], window: (usize, Option<usize>), oracle: &[(&str, f64)]) -> bool {
        let rows: Vec<_> = given.iter().map(|&(tag, x, _)| cells(tag, x)).collect();
        let rows: Vec<_> = rows
            .iter()
            .zip(given)
            .map(|(row, &(.., optional))| (row.as_slice(), optional))
            .collect();
        let oracle: Vec<_> = oracle
            .iter()
            .map(|&(tag, x)| vec![Scalar::Text(tag.into()), Scalar::Real(sum(x))])
            .collect();
        let precedes = |i: usize, j: usize| {
            let (a, b) = (sum(given[i].1), sum(given[j].1));
            (!crate::ivm_plan::execute::near(a, b)).then(|| a.total_cmp(&b))
        };
        accepts(&rows, precedes, window, &oracle, &[false, true])
    }

    const ALL: (usize, Option<usize>) = (0, None);

    fn named(tags: &str, given: &[Given]) -> Vec<(&'static str, f64)> {
        tags.split(' ')
            .map(|tag| {
                let found = given.iter().find(|row| row.0 == tag).unwrap();
                (found.0, found.1)
            })
            .collect()
    }

    fn accepted(given: &[Given], window: (usize, Option<usize>), tags: &str) -> bool {
        check(given, window, &named(tags, given))
    }

    #[test]
    fn near_rows_can_change_their_order() {
        let rows = [("a", 0.0, false), ("b", 0.1, false)];
        assert!(accepted(&rows, ALL, "a b"));
        assert!(accepted(&rows, ALL, "b a"));
        // The cells may differ within the tolerance.
        assert!(check(&rows, ALL, &[("b", 0.0), ("a", 0.1)]));
        assert!(!check(&rows, ALL, &[("a", 3.0), ("b", 0.1)]));
    }

    #[test]
    fn a_certain_pair_keeps_its_order_in_a_run() {
        let rows = [("a", 0.0, false), ("b", 0.8, false), ("c", 1.6, false)];
        for order in ["a b c", "b a c", "a c b"] {
            assert!(accepted(&rows, ALL, order), "{order}");
        }
        for order in ["c a b", "c b a", "b c a"] {
            assert!(!accepted(&rows, ALL, order), "{order}");
        }
        // Every position is possible here, so only the order refuses.
        let wide = [
            ("a", 0.0, false),
            ("m", 0.8, false),
            ("n", 0.8, false),
            ("c", 1.6, false),
        ];
        assert!(accepted(&wide, ALL, "m a c n"));
        assert!(!accepted(&wide, ALL, "m c a n"));
    }

    #[test]
    fn a_chain_of_near_rows_moves_only_to_its_neighbours() {
        let rows = [
            ("a", 0.0, false),
            ("b", 0.8, false),
            ("c", 1.6, false),
            ("d", 2.4, false),
            ("e", 3.2, false),
        ];
        assert!(accepted(&rows, ALL, "b a d c e"));
        assert!(!accepted(&rows, ALL, "c b a d e"));
        assert!(!accepted(&rows, ALL, "a b e c d"));
    }

    #[test]
    fn an_optional_row_can_be_shown_or_missing_and_a_required_one_cannot() {
        let rows = [("a", 0.0, false), ("o", 0.1, true), ("b", 5.0, false)];
        assert!(accepted(&rows, ALL, "a o b"));
        assert!(accepted(&rows, ALL, "a b"));
        assert!(!accepted(&rows, ALL, "a o"));
        assert!(!accepted(&rows, ALL, "o b"));
        assert!(!accepted(&rows, ALL, "a"));
    }

    #[test]
    fn a_row_of_sqlite_needs_its_own_candidate() {
        let rows = [("a", 0.0, false), ("b", 0.1, false)];
        assert!(!check(&rows, ALL, &[("a", 0.0), ("z", 0.1)]));
        assert!(!check(&rows, ALL, &[("a", 0.0), ("a", 0.0)]));
        assert!(!accepted(&rows, ALL, "a"));
        assert!(!accepted(&rows, ALL, "a b a"));
    }

    #[test]
    fn a_window_takes_either_row_of_a_tie_at_its_edge() {
        let rows = [
            ("a", 0.0, false),
            ("b", 5.0, false),
            ("c", 5.1, false),
            ("d", 9.0, false),
        ];
        let limit = (0, Some(2));
        assert!(accepted(&rows, limit, "a b"));
        assert!(accepted(&rows, limit, "a c"));
        assert!(!accepted(&rows, limit, "a d"));
        assert!(!accepted(&rows, limit, "b c"));
        assert!(!accepted(&rows, limit, "a"));
        assert!(!accepted(&rows, limit, "a b c"));
        let offset = (2, None);
        assert!(accepted(&rows, offset, "c d"));
        assert!(accepted(&rows, offset, "b d"));
        assert!(!accepted(&rows, offset, "a d"));
        assert!(!accepted(&rows, offset, "d"));
        assert!(accepted(&rows, (1, Some(1)), "b"));
        assert!(accepted(&rows, (1, Some(1)), "c"));
        assert!(!accepted(&rows, (1, Some(1)), "d"));
    }

    #[test]
    fn hidden_keys_with_equal_cells_match_one_each() {
        let row = [Value::Real(Real::new(1.0).unwrap())];
        let rows = [(row.as_slice(), false), (row.as_slice(), false)];
        let oracle = |count| vec![vec![Scalar::Real(1.0)]; count];
        let check = |count| accepts(&rows, |_, _| None, ALL, &oracle(count), &[true]);
        assert!(check(2));
        assert!(!check(1));
        assert!(!check(3));
    }

    #[test]
    fn many_equal_sums_take_linear_work() {
        const ROWS: usize = 10_000;
        let row = [Value::Real(Real::new(1.0).unwrap())];
        let rows = vec![(row.as_slice(), false); ROWS];
        let oracle = vec![vec![Scalar::Real(1.0)]; ROWS];
        let calls = Cell::new(0_usize);
        let precedes = |_, _| {
            calls.set(calls.get() + 1);
            None
        };
        assert!(accepts(&rows, precedes, ALL, &oracle, &[true]));
        assert!(calls.get() <= 3 * ROWS, "{}", calls.get());
    }

    #[test]
    fn a_matching_that_needs_too_many_comparisons_is_refused() {
        let found = |count: u32| {
            let cells: Vec<_> = (0..count)
                .map(|n| [Value::Real(Real::new(n.into()).unwrap())])
                .collect();
            let rows: Vec<_> = cells.iter().map(|row| (row.as_slice(), false)).collect();
            let oracle: Vec<_> = (0..count)
                .rev()
                .map(|n| vec![Scalar::Real(n.into())])
                .collect();
            accepts(&rows, |_, _| None, ALL, &oracle, &[true])
        };
        assert!(found(8));
        assert!(!found(100));
    }
}
