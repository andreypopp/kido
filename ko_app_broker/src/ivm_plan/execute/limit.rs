//! The rows `offset .. offset + limit` of each key, in the order of the sink.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound;

use super::{INDEX_KEY_BYTES, Row, Sorted, charge, step::Ledger, window::FLUSH_ROWS};
use crate::ivm::{Batch, Error};

/// The fixed memory of a kept row: its entry, its sort key and the headers.
const ROW_BYTES: usize = 128;
/// The work of a row that a walk passes over, and of one that it copies.
const SKIPPED_WORK: usize = 32;
const WALKED_WORK: usize = 64;

#[derive(Debug, Default)]
struct Group {
    rows: BTreeSet<Sorted>,
    /// The last row of a full window. A change behind it does not move the
    /// window.
    cut: Option<Sorted>,
}

/// The part of the window of a seed that is not given yet.
#[derive(Debug)]
struct Held {
    after: Option<Sorted>,
    left: usize,
}

#[derive(Debug)]
pub(super) struct Limit {
    /// The positions of the key in a row.
    keys: Vec<usize>,
    limit: usize,
    offset: usize,
    groups: BTreeMap<Row, Group>,
    held: Option<Held>,
}

impl Limit {
    pub(super) fn new(keys: Vec<usize>, limit: usize, offset: usize) -> Self {
        Self {
            keys,
            limit,
            offset,
            groups: BTreeMap::new(),
            held: None,
        }
    }

    pub(super) fn pending(&self) -> bool {
        self.held.is_some()
    }

    /// The change of the windows of the keys that the delta has. A seed
    /// without keys only keeps the rows.
    pub(super) fn step(
        &mut self,
        delta: &Batch<Sorted>,
        seed: bool,
        ledger: &mut Ledger,
    ) -> Result<Batch<Sorted>, Error> {
        let mut changes: BTreeMap<Row, Vec<(&Sorted, i64)>> = BTreeMap::new();
        for (entry, weight) in delta.iter() {
            let (sort, row) = entry;
            let bytes = charge(row.iter(), ROW_BYTES, 1)?
                .checked_add(sort.retained_bytes()?)
                .ok_or(Error::Overflow)?;
            ledger.spend(bytes)?;
            ledger.retained.record(weight, bytes)?;
            let key = self
                .keys
                .iter()
                .map(|&at| row.get(at).cloned().ok_or(Error::InvalidValue))
                .collect::<Result<Row, _>>()?;
            changes.entry(key).or_default().push((entry, weight));
        }
        let hold = seed && self.keys.is_empty();
        if hold && !changes.is_empty() {
            self.held = Some(Held {
                after: None,
                left: self.limit,
            });
        }
        let mut output = Vec::new();
        for (key, changes) in changes {
            let index = charge(key.iter(), INDEX_KEY_BYTES, 1)?;
            if !self.groups.contains_key(&key) {
                ledger.retained.record(1, index)?;
            }
            let group = self.groups.entry(key.clone()).or_default();
            let behind = group
                .cut
                .as_ref()
                .is_some_and(|cut| changes.iter().all(|&(entry, _)| entry > cut));
            let moves = !hold && !behind && self.limit > 0;
            let old = if moves {
                window(&group.rows, self.limit, self.offset, ledger)?
            } else {
                Vec::new()
            };
            for (entry, weight) in changes {
                let changed = match weight {
                    1 => group.rows.insert(entry.clone()),
                    -1 => group.rows.remove(entry),
                    _ => false,
                };
                if !changed {
                    return Err(Error::InvalidValue);
                }
            }
            if moves {
                let new = window(&group.rows, self.limit, self.offset, ledger)?;
                group.cut = new.last().filter(|_| new.len() == self.limit).cloned();
                output.extend(old.into_iter().map(|row| (row, -1)));
                output.extend(new.into_iter().map(|row| (row, 1)));
            }
            if group.rows.is_empty() {
                self.groups.remove(&key);
                ledger.retained.record(-1, index)?;
            }
        }
        Batch::consolidate(output)
    }

    /// Gives the next part of the window of a seed.
    pub(super) fn flush(&mut self, ledger: &mut Ledger) -> Result<Batch<Sorted>, Error> {
        let Some(Held { after, left }) = self.held.take() else {
            return Ok(Batch::new());
        };
        let Some(group) = self.groups.values_mut().next() else {
            return Ok(Batch::new());
        };
        let part = left.min(FLUSH_ROWS);
        let rows: Vec<Sorted> = match &after {
            None => window(&group.rows, part, self.offset, ledger)?,
            Some(after) => {
                ledger.spend(part.min(group.rows.len()).saturating_mul(WALKED_WORK))?;
                group
                    .rows
                    .range((Bound::Excluded(after), Bound::Unbounded))
                    .take(part)
                    .cloned()
                    .collect()
            }
        };
        let left = left.saturating_sub(rows.len());
        if rows.len() == part && left > 0 {
            self.held = Some(Held {
                after: rows.last().cloned(),
                left,
            });
        } else if left == 0 {
            group.cut = rows.last().cloned();
        }
        Batch::consolidate(rows.into_iter().map(|row| (row, 1)).collect::<Vec<_>>())
    }
}

/// Pays for the walk and reads the window.
fn window(
    rows: &BTreeSet<Sorted>,
    limit: usize,
    offset: usize,
    ledger: &mut Ledger,
) -> Result<Vec<Sorted>, Error> {
    let skipped = offset.min(rows.len());
    let walked = limit.min(rows.len().saturating_sub(offset));
    ledger.spend(
        skipped
            .saturating_mul(SKIPPED_WORK)
            .saturating_add(walked.saturating_mul(WALKED_WORK)),
    )?;
    Ok(rows.iter().skip(offset).take(limit).cloned().collect())
}

#[cfg(test)]
#[allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]
mod tests {
    use std::collections::BTreeMap;

    use rusqlite::Connection;

    use super::Limit;
    use crate::ivm::Batch;
    use crate::ivm_plan::execute::sort::{Sort, SortKey};
    use crate::ivm_plan::execute::step::Ledger;
    use crate::ivm_plan::execute::{Clock, Delta, Limits, Row, Sorted, Value};

    /// The group, the sort value and the id.
    type Held = BTreeMap<i64, (i64, Option<i64>)>;

    fn entry(id: i64, (group, sort): (i64, Option<i64>)) -> Sorted {
        let row: Row = [
            Value::Integer(group),
            sort.map_or(Value::Null, Value::Integer),
            Value::Integer(id),
        ]
        .into_iter()
        .collect();
        let terms = [1, 2].map(|slot| Sort {
            slot,
            descending: false,
            nulls_first: true,
            computed: false,
        });
        let sort = SortKey::new(&terms, |at| Ok(row[at].clone())).unwrap();
        (sort, row)
    }

    fn ledger() -> Ledger {
        Ledger {
            scratch: usize::MAX,
            retained: Delta::default(),
            used: 0,
            limits: Limits::default(),
            clock: Clock::new(None),
            scalars: None,
            failed: None,
        }
    }

    fn delta(old: &Held, new: &Held) -> Batch<Sorted> {
        let gone = old.iter().filter(|&(id, row)| new.get(id) != Some(row));
        let come = new.iter().filter(|&(id, row)| old.get(id) != Some(row));
        Batch::consolidate(
            gone.map(|(&id, &row)| (entry(id, row), -1))
                .chain(come.map(|(&id, &row)| (entry(id, row), 1)))
                .collect::<Vec<_>>(),
        )
        .unwrap()
    }

    fn expected(
        db: &Connection,
        rows: &Held,
        keyed: bool,
        limit: usize,
        offset: usize,
    ) -> Vec<i64> {
        db.execute("DELETE FROM t", []).unwrap();
        for (id, (group, sort)) in rows {
            db.execute("INSERT INTO t VALUES (?, ?, ?)", (group, sort, id))
                .unwrap();
        }
        let partition = if keyed { "PARTITION BY g" } else { "" };
        let sql = format!(
            "SELECT id FROM (SELECT id, row_number() OVER ({partition} ORDER BY s, id) n FROM t)
             WHERE n > ?1 AND n - ?1 <= ?2 ORDER BY id"
        );
        let bound = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
        db.prepare(&sql)
            .unwrap()
            .query_map((bound(offset), bound(limit)), |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn apply(shown: &mut BTreeMap<i64, i64>, output: &Batch<Sorted>) -> usize {
        let mut entered = 0;
        for ((_, row), weight) in output.iter() {
            let Value::Integer(id) = row[2] else {
                panic!("no id")
            };
            *shown.entry(id).or_default() += weight;
            entered += usize::from(weight > 0);
        }
        shown.retain(|_, weight| *weight != 0);
        assert!(shown.values().all(|&weight| weight == 1));
        entered
    }

    #[test]
    fn limit_matches_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(g INTEGER, s INTEGER, id INTEGER)")
            .unwrap();
        let bounds = [
            (0, 0),
            (0, 2),
            (1, 0),
            (1, 2),
            (3, 0),
            (3, 2),
            (100, 0),
            (2, 100),
            (usize::MAX, 1),
            (5, usize::MAX),
        ];
        let mut refills = 0;
        for keyed in [false, true] {
            for (limit, offset) in bounds {
                for seeded in [false, true] {
                    let mut state = 7_u64;
                    let mut random = |of: u64| {
                        state = state
                            .wrapping_mul(6_364_136_223_846_793_005)
                            .wrapping_add(1);
                        (state >> 33) % of
                    };
                    let keys = if keyed { vec![0] } else { Vec::new() };
                    let mut node = Limit::new(keys, limit, offset);
                    let mut ledger = ledger();
                    let mut rows = Held::new();
                    let mut shown = BTreeMap::new();
                    let mut next = 0;
                    if seeded {
                        for _ in 0..3 {
                            let old = rows.clone();
                            for _ in 0..8 {
                                next += 1;
                                rows.insert(next, (random(2) as i64, Some(random(5) as i64)));
                            }
                            let part = node.step(&delta(&old, &rows), true, &mut ledger).unwrap();
                            apply(&mut shown, &part);
                        }
                        while node.pending() {
                            let part = node.flush(&mut ledger).unwrap();
                            apply(&mut shown, &part);
                        }
                        let actual: Vec<i64> = shown.keys().copied().collect();
                        assert_eq!(actual, expected(&db, &rows, keyed, limit, offset));
                    }
                    for round in 0..150 {
                        let old = rows.clone();
                        for _ in 0..=random(3) {
                            let at = random(rows.len().max(1) as u64) as usize;
                            let found = rows.keys().nth(at).copied();
                            let sort = (random(6) != 0).then(|| random(5) as i64);
                            match (random(4), found) {
                                (0, Some(id)) => {
                                    rows.remove(&id);
                                }
                                (1, Some(id)) => {
                                    rows.entry(id).and_modify(|row| row.1 = sort);
                                }
                                _ => {
                                    next += 1;
                                    rows.insert(next, (random(2) as i64, sort));
                                }
                            }
                        }
                        // All visible rows go in one commit.
                        if round % 40 == 39 {
                            rows.retain(|id, _| !shown.contains_key(id));
                        }
                        let change = delta(&old, &rows);
                        let gone = shown.keys().filter(|id| !rows.contains_key(id)).count();
                        let output = node.step(&change, false, &mut ledger).unwrap();
                        let entered = apply(&mut shown, &output);
                        refills += usize::from(gone > 0 && entered > 0);
                        let actual: Vec<i64> = shown.keys().copied().collect();
                        assert_eq!(
                            actual,
                            expected(&db, &rows, keyed, limit, offset),
                            "{keyed} {limit} {offset} {round}"
                        );
                    }
                }
            }
        }
        assert!(refills > 100, "{refills}");
    }

    #[test]
    fn a_seed_gives_a_large_window_in_parts() {
        let mut node = Limit::new(Vec::new(), 9_000, 10);
        let mut ledger = ledger();
        let rows: Held = (0..10_000).map(|id| (id, (0, Some(id)))).collect();
        let held = node
            .step(&delta(&Held::new(), &rows), true, &mut ledger)
            .unwrap();
        assert_eq!(held, Batch::new());
        let mut parts = Vec::new();
        while node.pending() {
            parts.push(node.flush(&mut ledger).unwrap().iter().count());
        }
        assert_eq!(parts, [4096, 4096, 808]);
    }

    #[test]
    fn a_change_behind_the_cut_does_no_walk() {
        let mut node = Limit::new(Vec::new(), 5_000, 0);
        let mut ledger = ledger();
        let rows: Held = (0..10_000).map(|id| (id, (0, Some(id)))).collect();
        node.step(&delta(&Held::new(), &rows), false, &mut ledger)
            .unwrap();
        let mut work = |change: Batch<Sorted>| {
            let before = ledger.scratch;
            let output = node.step(&change, false, &mut ledger).unwrap();
            (before - ledger.scratch, output.iter().count())
        };
        let mut more = rows.clone();
        more.insert(10_000, (0, Some(10_000)));
        let (cost, changed) = work(delta(&rows, &more));
        assert!(cost < 1_000 && changed == 0, "{cost}");
        let (cost, changed) = work(delta(&more, &rows));
        assert!(cost < 1_000 && changed == 0, "{cost}");
        // The last row of the window goes, and the next one comes.
        let mut fewer = rows.clone();
        fewer.remove(&4_999);
        let (cost, changed) = work(delta(&rows, &fewer));
        assert!(cost > 100_000 && changed == 2, "{cost} {changed}");
        // A change before the cut moves it.
        let mut first = fewer.clone();
        first.insert(-1, (0, Some(-1)));
        assert_eq!(work(delta(&fewer, &first)).1, 2);
    }
}
