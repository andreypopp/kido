use std::collections::BTreeMap;

use super::{Batch, Error};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Totals {
    pub count: i64,
    pub sum: Option<i64>,
}

/// SQLite's `AVG` of integers whose absolute values have a sum that fits `i64`.
pub fn average(sum: i64, values: i64) -> Option<f64> {
    (values > 0).then(|| sum as f64 / values as f64)
}

#[derive(Debug, Default, Clone, Copy)]
struct Accumulator {
    nulls: i128,
    values: i128,
    sum: i128,
    magnitude: i128,
}

impl Accumulator {
    fn add(&mut self, value: Option<i64>, weight: i64) -> Result<(), Error> {
        let weight = i128::from(weight);
        if let Some(value) = value {
            self.values = self.values.checked_add(weight).ok_or(Error::Overflow)?;
            let change = weight
                .checked_mul(i128::from(value))
                .ok_or(Error::Overflow)?;
            self.sum = self.sum.checked_add(change).ok_or(Error::Overflow)?;
            let size = weight
                .checked_mul(i128::from(value.unsigned_abs()))
                .ok_or(Error::Overflow)?;
            self.magnitude = self.magnitude.checked_add(size).ok_or(Error::Overflow)?;
        } else {
            self.nulls = self.nulls.checked_add(weight).ok_or(Error::Overflow)?;
        }
        Ok(())
    }

    fn totals(self) -> Result<Totals, Error> {
        if self.nulls < 0
            || self.values < 0
            || self.magnitude < 0
            || self.sum.unsigned_abs() > self.magnitude.unsigned_abs()
            || (self.values == 0 && (self.sum != 0 || self.magnitude != 0))
        {
            return Err(Error::Underflow);
        }
        // SQLite fails on an intermediate overflow, which depends on the row
        // order. No order can overflow when the magnitude fits.
        if self.magnitude > i128::from(i64::MAX) {
            return Err(Error::Overflow);
        }
        let count = self.nulls.checked_add(self.values).ok_or(Error::Overflow)?;
        Ok(Totals {
            count: i64::try_from(count).map_err(|_| Error::Overflow)?,
            sum: if self.values == 0 {
                None
            } else {
                Some(i64::try_from(self.sum).map_err(|_| Error::Overflow)?)
            },
        })
    }
}

#[derive(Debug)]
pub struct Group<K> {
    global: Option<K>,
    groups: BTreeMap<K, Accumulator>,
}

impl<K> Default for Group<K> {
    fn default() -> Self {
        Self::new()
    }
}

impl<K> Group<K> {
    pub fn new() -> Self {
        Self {
            global: None,
            groups: BTreeMap::new(),
        }
    }

    pub fn global(key: K) -> Self {
        Self {
            global: Some(key),
            groups: BTreeMap::new(),
        }
    }
}

impl<K: Ord + Clone> Group<K> {
    pub fn step(&mut self, delta: &Batch<(K, Option<i64>)>) -> Result<Batch<(K, Totals)>, Error> {
        let mut updates = BTreeMap::new();
        if let Some(key) = &self.global
            && !self.groups.contains_key(key)
        {
            updates.insert(key, Accumulator::default());
        }
        for ((key, value), weight) in delta.iter() {
            if self.global.as_ref().is_some_and(|global| global != key) {
                return Err(Error::InvalidGroupKey);
            }
            updates
                .entry(key)
                .or_insert_with(|| self.groups.get(key).copied().unwrap_or_default())
                .add(*value, weight)?;
        }
        let mut output = Batch::new();
        let mut staged = Vec::new();
        for (key, next) in updates {
            let old = self.groups.get(key).map(|acc| acc.totals()).transpose()?;
            let totals = next.totals()?;
            let new = (totals.count != 0 || self.global.is_some()).then_some(totals);
            if old != new {
                if let Some(old) = old {
                    output.add((key.clone(), old), -1)?;
                }
                if let Some(new) = new {
                    output.add((key.clone(), new), 1)?;
                }
            }
            staged.push((key.clone(), new.map(|_| next)));
        }
        for (key, next) in staged {
            if let Some(next) = next {
                self.groups.insert(key, next);
            } else {
                self.groups.remove(&key);
            }
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use rusqlite::Connection;

    use super::*;
    use crate::ivm::Distinct;
    use crate::ivm::tests::{Rng, batch, changes, fill, mutate};

    type Row = [Option<i64>; 2];

    fn random_row(rng: &mut Rng) -> Row {
        let group = rng.nullable(3);
        let value = rng.nullable(4).map(|value| {
            // Some sums are above 2^53, where f64 is not exact.
            if rng.below(3) == 0 {
                value.checked_add((1 << 53) + 1).unwrap()
            } else {
                value
            }
        });
        let value = value.map(|value| {
            if rng.below(2) == 0 {
                value.checked_neg().unwrap()
            } else {
                value
            }
        });
        [group, value]
    }

    /// Group, rows, non-NULL values, their sum, and the bits of their average.
    type Averages = Vec<(Option<i64>, i64, i64, Option<i64>, Option<u64>)>;

    fn oracle(db: &Connection, distinct: &str) -> Averages {
        let sql = format!(
            "SELECT g, COUNT(*), COUNT({distinct} v), SUM({distinct} v), AVG({distinct} v) \
             FROM t GROUP BY g ORDER BY g"
        );
        let mut query = db.prepare(&sql).unwrap();
        query
            .query_map([], |row| {
                let average: Option<f64> = row.get(4)?;
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    average.map(f64::to_bits),
                ))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn totals(
        rows: &Batch<(Option<i64>, Totals)>,
        values: &Batch<(Option<i64>, Totals)>,
    ) -> Averages {
        let values: BTreeMap<_, _> = values.iter().map(|(&pair, _)| pair).collect();
        rows.iter()
            .map(|(&(group, rows), weight)| {
                assert_eq!(weight, 1);
                let values = values.get(&group);
                let count = values.map_or(0, |totals| totals.count);
                let sum = values.and_then(|totals| totals.sum);
                let average = sum.and_then(|sum| average(sum, count));
                (group, rows.count, count, sum, average.map(f64::to_bits))
            })
            .collect()
    }

    #[test]
    fn distinct_aggregates_and_averages_match_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(g INTEGER, v INTEGER)")
            .unwrap();
        let mut rng = Rng(3);
        let mut rows = Vec::new();
        let mut distinct = Distinct::new();
        let mut row_groups = Group::new();
        let mut unique_groups = Group::new();
        let mut groups = Group::new();
        let mut counted = Batch::new();
        let mut plain = Batch::new();
        let mut unique = Batch::new();
        let (mut only_null, mut mixed) = (false, false);
        for _ in 0..600 {
            let previous = rows.clone();
            mutate(&mut rng, &mut rows, 10, random_row);
            fill(&db, "t", &rows);
            let all = changes(&previous, &rows);
            let every = all
                .filter_map(|&[group, _]| Ok(Some((group, None))))
                .unwrap();
            counted = counted
                .union_all(&row_groups.step(&every).unwrap())
                .unwrap();
            let delta = all
                .filter_map(|&[group, value]| Ok(value.map(|value| (group, value))))
                .unwrap();
            let amounts = |&(group, value): &(Option<i64>, i64)| Ok(Some((group, Some(value))));
            let output = groups.step(&delta.filter_map(amounts).unwrap()).unwrap();
            plain = plain.union_all(&output).unwrap();
            let first = distinct.step(&delta).unwrap();
            let output = unique_groups
                .step(&first.filter_map(amounts).unwrap())
                .unwrap();
            unique = unique.union_all(&output).unwrap();
            let expected = oracle(&db, "");
            only_null |= expected.iter().any(|&(_, _, values, ..)| values == 0);
            mixed |= expected
                .iter()
                .any(|&(_, rows, values, ..)| values > 0 && values < rows);
            assert_eq!(totals(&counted, &plain), expected);
            assert_eq!(totals(&counted, &unique), oracle(&db, "DISTINCT"));
        }
        assert!(only_null && mixed);
    }

    #[test]
    fn average_of_no_values_and_of_negative_sums() {
        let db = Connection::open_in_memory().unwrap();
        let sql = "SELECT AVG(column1) FROM (VALUES (-9007199254740993), (-4), (-4))";
        let expected: f64 = db.query_row(sql, [], |row| row.get(0)).unwrap();
        assert_eq!(
            average(-9_007_199_254_741_001, 3).map(f64::to_bits),
            Some(expected.to_bits())
        );
        assert_eq!(average(0, 0), None);
        assert_eq!(average(1, -1), None);
    }

    #[test]
    fn mixed_signs_keep_their_net_sum() {
        for (values, sum) in [
            ([5, -5], 0),
            ([-7, 5], -2),
            ([i64::MAX - 1, -1], i64::MAX - 2),
        ] {
            let mut groups = Group::new();
            let totals = Totals {
                count: 2,
                sum: Some(sum),
            };
            assert_eq!(
                groups.step(&batch(values.map(|value| (((), Some(value)), 1)))),
                Ok(batch([(((), totals), 1)]))
            );
        }
    }

    #[test]
    fn a_magnitude_overflow_leaves_every_group_unchanged() {
        let mut groups = Group::new();
        let first = Totals {
            count: 1,
            sum: Some(1),
        };
        let huge = Totals {
            count: 1,
            sum: Some(i64::MAX),
        };
        groups
            .step(&batch([((1, Some(1)), 1), ((2, Some(i64::MAX)), 1)]))
            .unwrap();
        assert_eq!(
            groups.step(&batch([((1, Some(2)), 1), ((2, Some(-i64::MAX)), 1)])),
            Err(Error::Overflow)
        );
        assert_eq!(
            groups.step(&batch([((1, Some(1)), -1), ((2, Some(i64::MAX)), -1)])),
            Ok(changes(&[(1, first), (2, huge)], &[]))
        );
        groups.step(&batch([((2, Some(i64::MAX)), 1)])).unwrap();
        assert_eq!(
            groups.step(&batch([((2, Some(i64::MAX)), -1), ((2, Some(-4)), 1)])),
            Ok(changes(
                &[(2, huge)],
                &[(
                    2,
                    Totals {
                        count: 1,
                        sum: Some(-4)
                    }
                )]
            ))
        );
    }

    #[test]
    fn a_net_sum_that_fits_can_still_overflow() {
        let mut groups = Group::new();
        assert_eq!(
            groups.step(&batch([(((), Some(i64::MAX)), 1), (((), Some(-1)), 1)])),
            Err(Error::Overflow)
        );
    }

    #[test]
    fn retracting_a_value_that_was_never_inserted_underflows() {
        let mut groups = Group::new();
        groups.step(&batch([(((), Some(5)), 2)])).unwrap();
        assert_eq!(
            groups.step(&batch([(((), Some(-5)), -1)])),
            Err(Error::Underflow)
        );
    }

    #[test]
    fn global_totals_and_null_groups() {
        let mut global = Group::global(());
        let zero = Totals {
            count: 0,
            sum: None,
        };
        let null = Totals {
            count: 1,
            sum: None,
        };
        let some = Totals {
            count: 2,
            sum: Some(0),
        };
        assert_eq!(global.step(&Batch::new()), Ok(batch([(((), zero), 1)])));
        assert_eq!(global.step(&Batch::new()), Ok(Batch::new()));
        assert_eq!(
            global.step(&batch([(((), None), 1)])),
            Ok(changes(&[((), zero)], &[((), null)]))
        );
        assert_eq!(
            global.step(&batch([(((), Some(0)), 1)])),
            Ok(changes(&[((), null)], &[((), some)]))
        );
        assert_eq!(
            global.step(&batch([(((), None), -1), (((), Some(0)), -1)])),
            Ok(changes(&[((), some)], &[((), zero)]))
        );

        let mut groups = Group::new();
        let old = Totals {
            count: 1,
            sum: Some(i64::MAX),
        };
        assert_eq!(
            groups.step(&batch([((Some("region"), Some(i64::MAX)), 1)])),
            Ok(batch([((Some("region"), old), 1)]))
        );
        assert_eq!(
            groups.step(&batch([((None, None), 1), ((Some("region"), Some(1)), 1)])),
            Err(Error::Overflow)
        );
        assert_eq!(
            groups.step(&batch([((None, None), -1)])),
            Err(Error::Underflow)
        );
        assert_eq!(
            groups.step(&batch([((None, Some(-1)), 1)])),
            Ok(batch([(
                (
                    None,
                    Totals {
                        count: 1,
                        sum: Some(-1)
                    }
                ),
                1
            )]))
        );
        assert_eq!(
            groups.step(&batch([((None, Some(-1)), -1)])),
            Ok(batch([(
                (
                    None,
                    Totals {
                        count: 1,
                        sum: Some(-1)
                    }
                ),
                -1
            )]))
        );
        assert_eq!(
            groups.step(&batch([
                ((Some("region"), Some(i64::MAX)), -1),
                ((None, None), 1)
            ])),
            Ok(changes(&[(Some("region"), old)], &[(None, null)]))
        );
    }
}
