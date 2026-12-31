use crate::TableName;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use crate::ivm_plan::{SourceSpec, execute::Row};

use crate::storage::sql::RowChange;

use super::{Scalar, TableChanges, incremental::value, projected::Layout};

#[derive(Debug, Default)]
pub(super) struct DirtyKeys {
    sources: BTreeMap<TableName, BTreeSet<String>>,
    count: usize,
    key_bytes: usize,
    images: BTreeMap<usize, BTreeMap<Rc<str>, Image>>,
    image_bytes: usize,
}

/// What a commit can add to a view.
#[derive(Debug, Clone, Copy)]
pub(super) struct Staging {
    pub(super) keys: usize,
    /// Of the same bytes, those that images can use.
    pub(super) images: usize,
}

#[derive(Debug)]
pub(super) struct Image {
    pub(super) bytes: usize,
    pub(super) current: Option<Row>,
}

impl DirtyKeys {
    pub(super) fn stage(
        &mut self,
        sources: &BTreeSet<TableName>,
        slots: &[SourceSpec],
        changes: &BTreeMap<TableName, TableChanges>,
        layouts: &BTreeMap<&TableName, Layout<'_>>,
        staging: Staging,
    ) -> bool {
        // A change that leaves the recorded columns as they were is no change
        // of a view whose columns they all are.
        let covers = |source: &TableName| {
            layouts.get(source).is_some_and(|layout| {
                slots
                    .iter()
                    .filter(|spec| spec.name == *source)
                    .all(|spec| layout.positions(spec).is_some())
            })
        };
        let held = self.retained_bytes();
        let room = staging.keys.saturating_add(held);
        let image_room = staging.images.saturating_add(held);
        for (source, table) in changes
            .iter()
            .filter(|(source, _)| sources.contains(*source))
        {
            let TableChanges::Keys { keys, .. } = table else {
                continue;
            };
            let covered = covers(source);
            for (id, change) in keys {
                if covered && *change == RowChange::Unchanged {
                    continue;
                }
                if !self.insert(source, id, room.saturating_sub(self.retained_bytes())) {
                    if self.images.is_empty() {
                        return false;
                    }
                    self.images.clear();
                    self.image_bytes = 0;
                    if !self.insert(source, id, room.saturating_sub(self.retained_bytes())) {
                        return false;
                    }
                }
            }
        }
        for (slot, spec) in slots.iter().enumerate() {
            let Some(TableChanges::Keys { keys, .. }) = changes.get(&spec.name) else {
                continue;
            };
            let layout = layouts
                .get(&spec.name)
                .and_then(|layout| Some((layout, layout.positions(spec)?)));
            let covered = covers(&spec.name);
            for (id, change) in keys {
                // An earlier state of the key stays as it is.
                if covered && *change == RowChange::Unchanged {
                    continue;
                }
                if let Some(old) = self
                    .images
                    .get_mut(&slot)
                    .and_then(|rows| rows.remove(id.as_str()))
                {
                    self.image_bytes = self.image_bytes.saturating_sub(old.bytes);
                }
                let Some((layout, positions)) = &layout else {
                    continue;
                };
                let Some(row) = layout.row(id) else {
                    continue;
                };
                let Some(bytes) = positions.iter().try_fold(
                    128_usize.saturating_add(id.len()),
                    |bytes, &index| {
                        Some(bytes.saturating_add(match row {
                            Some(row) => 64_usize.saturating_add(match row.get(index)? {
                                Scalar::Text(text) => text.len(),
                                _ => 0,
                            }),
                            None => 0,
                        }))
                    },
                ) else {
                    continue;
                };
                if bytes > image_room.saturating_sub(self.retained_bytes()) {
                    continue;
                }
                let current = match row {
                    None => None,
                    Some(row) => {
                        let Some(values) = positions
                            .iter()
                            .map(|&index| value(row.get(index)?))
                            .collect::<Option<Vec<_>>>()
                        else {
                            continue;
                        };
                        Some(values.into())
                    }
                };
                self.images
                    .entry(slot)
                    .or_default()
                    .insert(Rc::from(id.as_str()), Image { bytes, current });
                self.image_bytes = self.image_bytes.saturating_add(bytes);
            }
            if self.images.get(&slot).is_some_and(BTreeMap::is_empty) {
                self.images.remove(&slot);
            }
        }
        true
    }

    fn insert(&mut self, source: &TableName, key: &str, available: usize) -> bool {
        let source_keys = self.sources.get_mut(source);
        if source_keys.as_ref().is_some_and(|keys| keys.contains(key)) {
            return true;
        }
        let source_bytes = if source_keys.is_none() {
            128_usize.saturating_add(source.as_str().len())
        } else {
            0
        };
        let bytes = source_bytes.saturating_add(64).saturating_add(key.len());
        if bytes > available {
            return false;
        }
        if let Some(keys) = source_keys {
            keys.insert(key.to_owned());
        } else {
            self.sources
                .insert(source.clone(), BTreeSet::from([key.to_owned()]));
        }
        self.count = self.count.saturating_add(1);
        self.key_bytes = self.key_bytes.saturating_add(bytes);
        true
    }

    /// Moves at most `keys` keys, with their images, to a new set. `slots` are
    /// the sources of the images.
    pub(super) fn take(&mut self, keys: usize, slots: &[SourceSpec]) -> Self {
        if keys >= self.count {
            return std::mem::take(self);
        }
        let mut taken = Self::default();
        while taken.count < keys {
            let Some(mut entry) = self.sources.first_entry() else {
                break;
            };
            let source = entry.key().clone();
            let Some(key) = entry.get_mut().pop_first() else {
                entry.remove();
                continue;
            };
            if entry.get().is_empty() {
                entry.remove();
                self.key_bytes = self
                    .key_bytes
                    .saturating_sub(128_usize.saturating_add(source.as_str().len()));
            }
            self.count = self.count.saturating_sub(1);
            self.key_bytes = self
                .key_bytes
                .saturating_sub(64_usize.saturating_add(key.len()));
            for (slot, _) in slots.iter().enumerate().filter(|(_, s)| s.name == source) {
                if let Some((id, image)) = self
                    .images
                    .get_mut(&slot)
                    .and_then(|rows| rows.remove_entry(key.as_str()))
                {
                    self.image_bytes = self.image_bytes.saturating_sub(image.bytes);
                    taken.image_bytes = taken.image_bytes.saturating_add(image.bytes);
                    taken.images.entry(slot).or_default().insert(id, image);
                }
            }
            taken.insert(&source, &key, usize::MAX);
        }
        self.images.retain(|_, rows| !rows.is_empty());
        taken
    }

    pub(super) fn retained_bytes(&self) -> usize {
        self.key_bytes.saturating_add(self.image_bytes)
    }

    pub(super) fn get(&self, source: &TableName) -> Option<&BTreeSet<String>> {
        self.sources.get(source)
    }

    pub(super) fn needs_probe(&self, slot: usize, source: &TableName) -> bool {
        self.get(source).map_or(0, BTreeSet::len) != self.images.get(&slot).map_or(0, BTreeMap::len)
    }

    pub(super) fn image(&self, slot: usize, id: &str) -> Option<(&Rc<str>, &Image)> {
        self.images.get(&slot)?.get_key_value(id)
    }

    /// The number of changed keys.
    pub(super) fn count(&self) -> usize {
        self.count
    }

    pub(super) fn batch_mode(&self) -> crate::ivm::BatchMode {
        crate::ivm::BatchMode::for_dirty_keys(self.count)
    }

    pub(super) fn images(&self) -> impl Iterator<Item = (usize, &Rc<str>, &Image)> {
        self.images
            .iter()
            .flat_map(|(&slot, rows)| rows.iter().map(move |(id, image)| (slot, id, image)))
    }
}
