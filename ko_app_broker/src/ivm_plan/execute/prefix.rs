use std::collections::BTreeMap;

use crate::ivm::{Batch, Error, Ordered};

use super::{Edits, Key, Put, Row, allocate_key, sort::SortKey, spend};

#[derive(Debug)]
pub(super) struct Prefix {
    pub(super) limit: usize,
    pub(super) offset: usize,
    visible: BTreeMap<SortKey, (Key, Key)>,
}

impl Prefix {
    pub(super) fn new(limit: usize, offset: usize) -> Self {
        Self {
            limit,
            offset,
            visible: BTreeMap::new(),
        }
    }

    /// The bytes of the visible rows' keys.
    pub(super) fn retained_bytes(&self) -> Result<usize, Error> {
        self.visible.len().checked_mul(192).ok_or(Error::Overflow)
    }

    /// The rows of `total` that are in the window.
    pub(super) fn shows(&self, total: usize) -> usize {
        total.saturating_sub(self.offset).min(self.limit)
    }

    pub(super) fn key(&self, sort: &SortKey) -> Option<Key> {
        self.visible.get(sort).map(|&(_, public)| public)
    }

    pub(super) fn update(
        &mut self,
        ordered: &Ordered<SortKey, (Key, Row)>,
        delta: &Batch<(SortKey, (Key, Row))>,
        next: &mut u64,
        remaining: &mut usize,
    ) -> Result<Edits, Error> {
        if self.limit == 0 || delta.iter().next().is_none() {
            return Ok(Edits {
                remove: Vec::new(),
                put: Vec::new(),
            });
        }
        if self.visible.len() == self.limit
            && self.visible.last_key_value().is_some_and(|(boundary, _)| {
                delta
                    .iter()
                    .next()
                    .is_some_and(|((sort, _), _)| sort > boundary)
            })
        {
            return Ok(Edits {
                remove: Vec::new(),
                put: Vec::new(),
            });
        }
        self.walk(ordered, next, remaining)
    }

    /// Reads the window anew.
    pub(super) fn walk(
        &mut self,
        ordered: &Ordered<SortKey, (Key, Row)>,
        next: &mut u64,
        remaining: &mut usize,
    ) -> Result<Edits, Error> {
        let mut previous = std::mem::take(&mut self.visible);
        spend(
            remaining,
            previous.len().checked_mul(128).ok_or(Error::Overflow)?,
        )?;
        let mut after = None;
        let mut remove = Vec::new();
        let mut put = Vec::new();
        let mut rows = ordered.iter();
        for _ in rows.by_ref().take(self.offset) {
            spend(remaining, 32)?;
        }
        for (sort, (internal, row)) in rows.take(self.limit) {
            spend(remaining, 256)?;
            let old = previous.remove(sort);
            let public = if let Some((old_internal, public)) = old
                && old_internal == *internal
            {
                public
            } else {
                if let Some((_, public)) = old {
                    remove.push(public);
                }
                let public = allocate_key(next)?;
                put.push(Put {
                    key: public,
                    after,
                    row: row.clone(),
                });
                public
            };
            after = Some(public);
            self.visible.insert(sort.clone(), (*internal, public));
        }
        remove.extend(previous.into_values().map(|(_, public)| public));
        Ok(Edits { remove, put })
    }
}
