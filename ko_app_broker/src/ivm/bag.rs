use std::collections::BTreeMap;

use super::{Batch, Error, next_count, set_count};

/// A key, its old count and its new count.
pub(super) type Update<'a, S, R> = (&'a (S, R), i64, i64);

#[derive(Debug)]
pub(super) struct Bag<S, R> {
    pub(super) rows: BTreeMap<(S, R), i64>,
}

impl<S, R> Bag<S, R> {
    pub(super) fn new() -> Self {
        Self {
            rows: BTreeMap::new(),
        }
    }
}

impl<S: Ord + Clone, R: Ord + Clone> Bag<S, R> {
    /// The updates are in key order.
    pub(super) fn stage<'a>(
        &self,
        delta: &'a Batch<(S, R)>,
    ) -> Result<Vec<Update<'a, S, R>>, Error> {
        delta
            .iter()
            .map(|(key, weight)| {
                let old = self.rows.get(key).copied().unwrap_or_default();
                Ok((key, old, next_count(old, weight)?))
            })
            .collect()
    }

    pub(super) fn apply(&mut self, updates: &[Update<'_, S, R>]) {
        for &(key, _, next) in updates {
            set_count(&mut self.rows, key, next);
        }
    }
}
