//! The first row of each key, in the order of a query with `LIMIT 1`.

use std::collections::{BTreeMap, BTreeSet};

use super::{INDEX_KEY_BYTES, Row, Sorted, charge, step::Ledger};
use crate::ivm::{Batch, Error};

/// The fixed memory of a kept row: its entry, its sort key and the headers.
const ROW_BYTES: usize = 128;

#[derive(Debug)]
pub(super) struct First {
    /// The positions of the key in a row.
    keys: Vec<usize>,
    rows: BTreeMap<Row, BTreeSet<Sorted>>,
}

impl First {
    pub(super) fn new(keys: Vec<usize>) -> Self {
        Self {
            keys,
            rows: BTreeMap::new(),
        }
    }

    fn first(&self, key: &Row) -> Option<&Sorted> {
        self.rows.get(key)?.first()
    }

    /// The change of the first rows of the keys that the delta has.
    pub(super) fn step(
        &mut self,
        delta: &Batch<Sorted>,
        ledger: &mut Ledger,
    ) -> Result<Batch<Sorted>, Error> {
        let mut before: BTreeMap<Row, Option<Sorted>> = BTreeMap::new();
        for (entry, weight) in delta.iter() {
            let (sort, row) = entry;
            let bytes = charge(row.iter(), ROW_BYTES, 1)?
                .checked_add(sort.retained_bytes()?)
                .ok_or(Error::Overflow)?;
            ledger.spend(bytes)?;
            let key = self
                .keys
                .iter()
                .map(|&at| row.get(at).cloned().ok_or(Error::InvalidValue))
                .collect::<Result<Row, _>>()?;
            if !before.contains_key(&key) {
                let first = self.first(&key).cloned();
                before.insert(key.clone(), first);
            }
            let rows = self.rows.entry(key).or_default();
            let changed = match weight {
                1 => rows.insert(entry.clone()),
                -1 => rows.remove(entry),
                _ => false,
            };
            if !changed {
                return Err(Error::InvalidValue);
            }
            ledger.retained.record(weight, bytes)?;
        }
        let mut output = Vec::new();
        for (key, old) in before {
            let new = self.first(&key).cloned();
            if old.is_some() != new.is_some() {
                let weight = if new.is_some() { 1 } else { -1 };
                ledger
                    .retained
                    .record(weight, charge(key.iter(), INDEX_KEY_BYTES, 1)?)?;
            }
            if new.is_none() {
                self.rows.remove(&key);
            }
            if old != new {
                output.extend(old.map(|row| (row, -1)));
                output.extend(new.map(|row| (row, 1)));
            }
        }
        Batch::consolidate(output)
    }
}
