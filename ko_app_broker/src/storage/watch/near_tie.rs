//! Whether SQLite's rows are a result that the candidates of a seed can give,
//! when sums of reals that are near can have either order.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::ops::ControlFlow;

use crate::ivm_plan::execute::Value;

use super::super::sql::{RowSink, Scalar};
use super::incremental::{same, value};

// The comparisons of the matching for each candidate and each row of SQLite.
const COMPARISONS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Agreement {
    Yes,
    No,
    NoMemory,
}

/// A tie group of ours with the visible rows that SQLite's full result has not
/// shown yet, by their exact cells.
#[derive(Debug)]
struct Cut<R> {
    start: usize,
    end: usize,
    missing: BTreeMap<Vec<Value>, Vec<R>>,
    count: usize,
}

impl<R: AsRef<[Value]>> Cut<R> {
    fn new(start: usize, end: usize, group: Vec<R>, approximate: &[bool]) -> Self {
        let count = group.len();
        let mut missing = BTreeMap::<Vec<Value>, Vec<R>>::new();
        for row in group {
            let key = exact(row.as_ref().iter().cloned().map(Some), approximate);
            missing
                .entry(key.unwrap_or_default())
                .or_default()
                .push(row);
        }
        Self {
            start,
            end,
            missing,
            count,
        }
    }

    /// Marks our row that is `theirs`, if one still misses.
    fn found(&mut self, theirs: &[Scalar], approximate: &[bool]) -> bool {
        let Some(key) = exact(theirs.iter().map(value), approximate) else {
            return false;
        };
        let Some(rows) = self.missing.get_mut(&key) else {
            return false;
        };
        let Some(at) = rows.iter().position(|row| {
            row.as_ref()
                .iter()
                .zip(theirs)
                .zip(approximate)
                .all(|((cell, expected), &sum)| same(cell, expected, sum))
        }) else {
            return false;
        };
        rows.swap_remove(at);
        true
    }
}

fn value_text(value: &Value) -> usize {
    match value {
        Value::Text(text) => text.len(),
        _ => 0,
    }
}

fn scalar_text(value: &Scalar) -> usize {
    match value {
        Scalar::Text(text) => text.len(),
        _ => 0,
    }
}

/// SQLite's rows without the window, given in order, against our rows.
#[derive(Debug)]
pub(super) struct Check {
    groups: Vec<Cut<Vec<Value>>>,
    approximate: Vec<bool>,
    /// A sum of reals can order or keep a row.
    near: bool,
    offset: usize,
    end: usize,
    /// The number of our rows, or more than `end`.
    total: usize,
    at: usize,
    left: usize,
    failed: bool,
    /// SQLite's window, kept for sums of reals which are near.
    shown: Vec<Vec<Scalar>>,
    room: usize,
    bytes: usize,
}

impl Check {
    /// `ours` and the window are as for [`agree`]. `None`: the rows do not fit.
    pub(super) fn new<'a>(
        ours: impl Iterator<Item = (bool, &'a [Value])>,
        (offset, limit): (usize, usize),
        approximate: &[bool],
        near: bool,
        room: usize,
    ) -> Option<Self> {
        let end = offset.saturating_add(limit);
        let mut ours = ours.peekable();
        let mut check = Self {
            groups: Vec::new(),
            approximate: approximate.to_vec(),
            near,
            offset,
            end,
            total: 0,
            at: 0,
            left: 0,
            failed: false,
            shown: Vec::new(),
            room,
            bytes: 0,
        };
        let (mut start, mut group) = (0_usize, Vec::new());
        while let Some((_, row)) = ours.next() {
            if (offset..end).contains(&check.total) {
                if !check.charge(row.len(), row.iter().map(value_text).sum()) {
                    return None;
                }
                group.push(row.to_vec());
            }
            check.total = check.total.saturating_add(1);
            if ours.peek().is_some_and(|&(tied, _)| tied) {
                continue;
            }
            if !group.is_empty() {
                check.left = check.left.saturating_add(group.len());
                let group = std::mem::take(&mut group);
                check
                    .groups
                    .push(Cut::new(start, check.total, group, approximate));
            }
            start = check.total;
            if check.total >= end {
                break;
            }
        }
        Some(check)
    }

    fn charge(&mut self, cells: usize, text: usize) -> bool {
        self.bytes = self
            .bytes
            .saturating_add(cells.saturating_mul(64).saturating_add(128))
            .saturating_add(text);
        self.bytes <= self.room
    }

    /// Takes the next row. `None`: the rows do not fit.
    pub(super) fn push(&mut self, row: Vec<Scalar>) -> Option<()> {
        let at = self.at;
        self.at = self.at.saturating_add(1);
        // We have no row here, and SQLite has one inside the window.
        if at >= self.total && (self.offset..self.end).contains(&at) {
            self.failed = true;
        }
        let group = self.groups.partition_point(|group| group.end <= at);
        if let Some(group) = self.groups.get_mut(group)
            && group.start <= at
        {
            if group.found(&row, &self.approximate) {
                self.left = self.left.saturating_sub(1);
            }
            // Rows of a group that did not come in its places are lost.
            if at.saturating_add(1) == group.end
                && group.missing.values().any(|rows| !rows.is_empty())
            {
                self.failed = true;
            }
        }
        if self.near && (self.offset..self.end).contains(&at) {
            let text = row.iter().map(scalar_text).sum();
            if !self.charge(row.len(), text) {
                return None;
            }
            self.shown.push(row);
        }
        Some(())
    }

    /// Whether more rows cannot change the answer.
    pub(super) fn settled(&self) -> bool {
        (self.failed || self.left == 0 && self.total >= self.end)
            && (!self.near || self.at >= self.end)
    }

    /// Whether the rows agree. A group of which the full result has each of
    /// our visible rows agrees.
    pub(super) fn agreed(&self) -> bool {
        !self.failed && self.left == 0
    }

    /// SQLite's window, if a sum of reals can still make it agree.
    pub(super) fn shown(&self) -> Option<&[Vec<Scalar>]> {
        self.near.then_some(self.shown.as_slice())
    }

    pub(super) fn retained_bytes(&self) -> usize {
        self.bytes
    }
}

/// Whether SQLite's rows `shown` agree with our rows where the order of the
/// statement decides, and have the same rows of each tie group. `ours` are all
/// our rows in order, each with whether it is tied with the row before it.
/// `full` gives the rows of SQLite without the window, and only runs if an edge
/// of the window cuts a group whose visible rows differ.
pub(super) fn agree<'a, E>(
    ours: impl Iterator<Item = (bool, &'a [Value])>,
    (offset, limit): (usize, usize),
    shown: &[Vec<Scalar>],
    approximate: &[bool],
    room: usize,
    full: impl FnOnce(RowSink<'_>) -> Result<(), E>,
) -> Result<Agreement, E> {
    let end = offset.saturating_add(limit);
    let mut ours = ours.peekable();
    let (mut position, mut start, mut visible) = (0_usize, 0_usize, 0_usize);
    let mut group = Vec::new();
    let mut cuts = Vec::new();
    while let Some((_, row)) = ours.next() {
        if (offset..end).contains(&position) {
            visible = visible.saturating_add(1);
            // A visible row costs its place here and in a cut group.
            if visible.saturating_mul(128) > room {
                return Ok(Agreement::NoMemory);
            }
            group.push(row);
        }
        position = position.saturating_add(1);
        if ours.peek().is_some_and(|&(tied, _)| tied) {
            continue;
        }
        if !group.is_empty() {
            let from = start.max(offset).saturating_sub(offset);
            let Some(theirs) = shown.get(from..from.saturating_add(group.len())) else {
                return Ok(Agreement::No);
            };
            let rows = group.iter().map(|&row| (row, false)).collect::<Vec<_>>();
            if !accepts(&rows, |_, _| None, (0, None), theirs, approximate) {
                if start >= offset && position <= end {
                    return Ok(Agreement::No);
                }
                cuts.push(Cut::new(start, position, group.clone(), approximate));
            }
            group.clear();
        }
        start = position;
        if position >= end {
            break;
        }
    }
    if visible != shown.len() {
        return Ok(Agreement::No);
    }
    let Some(last) = cuts.iter().map(|cut| cut.end).max() else {
        return Ok(Agreement::Yes);
    };
    let mut at = 0_usize;
    let mut left = cuts.iter().map(|cut| cut.count).sum::<usize>();
    full(&mut |theirs| {
        if let Some(cut) = cuts
            .iter_mut()
            .find(|cut| (cut.start..cut.end).contains(&at))
            && cut.found(theirs, approximate)
        {
            left = left.saturating_sub(1);
        }
        at = at.saturating_add(1);
        if left == 0 || at >= last {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    })?;
    Ok(if left == 0 {
        Agreement::Yes
    } else {
        Agreement::No
    })
}

/// The cells of a row that have no tolerance.
fn exact(row: impl Iterator<Item = Option<Value>>, approximate: &[bool]) -> Option<Vec<Value>> {
    row.zip(approximate)
        .filter(|(_, approximate)| !**approximate)
        .map(|(cell, _)| cell)
        .collect()
}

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

    #[test]
    fn a_check_with_sums_of_reals_waits_for_the_rows_of_a_cut_group() {
        let row = |tag: &str| vec![Value::Text(tag.into())];
        let ours = [row("a"), row("b"), row("c")];
        let tied = || {
            ours.iter()
                .enumerate()
                .map(|(at, row)| (at > 0, row.as_slice()))
        };
        let mut check = Check::new(tied(), (0, 2), &[false], true, usize::MAX).unwrap();
        for tag in ["c", "a"] {
            check.push(vec![Scalar::Text(tag.into())]).unwrap();
        }
        assert!(!check.settled());
        check.push(vec![Scalar::Text("b".into())]).unwrap();
        assert!(check.settled() && check.agreed());

        // The text of the rows that it keeps is charged.
        let mut check = Check::new(tied(), (0, 2), &[false], true, 1_000).unwrap();
        assert!(check.push(vec![Scalar::Text("x".repeat(1_000))]).is_none());
    }

    #[test]
    fn a_cut_tie_group_needs_each_of_our_rows_in_the_full_result() {
        let row = |tag: &str| vec![Value::Text(tag.into())];
        let theirs = |tag: &str| vec![Scalar::Text(tag.into())];
        // Our window holds two rows of one group of three.
        let check = |ours: [&str; 3], full: [&str; 3]| {
            let ours = ours.map(row);
            let tied = ours
                .iter()
                .enumerate()
                .map(|(at, row)| (at > 0, row.as_slice()));
            let shown = [theirs(full[2]), theirs(full[0])];
            let mut read = 0;
            let agreed = agree(tied, (0, 2), &shown, &[false], usize::MAX, |sink| {
                for tag in full {
                    read += 1;
                    if sink(&theirs(tag)).is_break() {
                        break;
                    }
                }
                Ok::<_, ()>(())
            });
            (agreed.unwrap(), read)
        };
        assert_eq!(check(["a", "b", "c"], ["a", "b", "c"]), (Agreement::Yes, 2));
        assert_eq!(check(["a", "z", "c"], ["a", "b", "c"]), (Agreement::No, 3));
        // Two equal rows of ours need two rows of SQLite.
        assert_eq!(check(["a", "a", "c"], ["a", "b", "c"]), (Agreement::No, 3));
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
