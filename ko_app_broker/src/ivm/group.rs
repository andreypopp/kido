use std::collections::BTreeMap;

use super::{Batch, Error};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Totals {
    pub count: i64,
    pub sum: Option<i64>,
}

#[derive(Debug, Default, Clone, Copy)]
struct Accumulator {
    nulls: i128,
    values: i128,
    sum: i128,
}

impl Accumulator {
    fn add(&mut self, value: Option<i64>, weight: i64) -> Result<(), Error> {
        let weight = i128::from(weight);
        if let Some(value) = value {
            if value < 0 {
                return Err(Error::InvalidValue);
            }
            self.values = self.values.checked_add(weight).ok_or(Error::Overflow)?;
            let change = weight
                .checked_mul(i128::from(value))
                .ok_or(Error::Overflow)?;
            self.sum = self.sum.checked_add(change).ok_or(Error::Overflow)?;
        } else {
            self.nulls = self.nulls.checked_add(weight).ok_or(Error::Overflow)?;
        }
        Ok(())
    }

    fn totals(self) -> Result<Totals, Error> {
        if self.nulls < 0 || self.values < 0 || self.sum < 0 || (self.values == 0 && self.sum != 0)
        {
            return Err(Error::Underflow);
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
    use super::*;
    use crate::ivm::tests::{batch, changes};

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
            Err(Error::InvalidValue)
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
