use std::collections::{BTreeMap, BTreeSet};

const MAX_KEYS: usize = 10_000;
pub(super) const MAX_BYTES: usize = 1024 * 1024;

#[derive(Debug, Default)]
pub(super) struct DirtyKeys {
    sources: BTreeMap<String, BTreeSet<String>>,
    count: usize,
    bytes: usize,
    pub(super) images: super::projected::Images,
}

impl DirtyKeys {
    pub(super) fn stage(
        &mut self,
        sources: &BTreeSet<String>,
        changes: &BTreeMap<String, BTreeSet<String>>,
        available: usize,
    ) -> Option<usize> {
        let before = self.bytes;
        for (source, ids) in changes
            .iter()
            .filter(|(source, _)| sources.contains(*source))
        {
            for id in ids {
                let left = available.saturating_sub(self.bytes.saturating_sub(before));
                if !self.insert(source, id, left) {
                    return None;
                }
            }
        }
        Some(self.bytes.saturating_sub(before))
    }

    fn insert(&mut self, source: &str, key: &str, available: usize) -> bool {
        let source_keys = self.sources.get_mut(source);
        if source_keys.as_ref().is_some_and(|keys| keys.contains(key)) {
            return true;
        }
        let source_bytes = if source_keys.is_none() {
            128_usize.saturating_add(source.len())
        } else {
            0
        };
        let bytes = source_bytes.saturating_add(64).saturating_add(key.len());
        if self.count >= MAX_KEYS
            || bytes > available
            || self.bytes.saturating_add(bytes) > MAX_BYTES
        {
            return false;
        }
        if let Some(keys) = source_keys {
            keys.insert(key.to_owned());
        } else {
            self.sources
                .insert(source.to_owned(), BTreeSet::from([key.to_owned()]));
        }
        self.count = self.count.saturating_add(1);
        self.bytes = self.bytes.saturating_add(bytes);
        true
    }

    pub(super) fn bytes(&self) -> usize {
        self.bytes
    }

    pub(super) fn get(&self, source: &str) -> Option<&BTreeSet<String>> {
        self.sources.get(source)
    }
}
