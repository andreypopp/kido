#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

//! Whether a statement text read or wrote when it last ran. It only chooses where a job starts:
//! a reader cannot write, so a wrong entry costs time and nothing else.

use std::collections::BTreeMap;
use std::sync::Arc;

/// The bytes of all texts.
const TEXTS: usize = 4 * 1024 * 1024;
/// A longer text is not stored.
const TEXT: usize = 64 * 1024;

#[derive(Debug, Clone, Copy)]
struct Entry {
    writes: bool,
    used: u64,
}

#[derive(Debug)]
pub(super) struct Known {
    limit: usize,
    bytes: usize,
    clock: u64,
    texts: BTreeMap<Arc<str>, Entry>,
    /// The texts by their last use, the oldest first.
    order: BTreeMap<u64, Arc<str>>,
}

impl Default for Known {
    fn default() -> Self {
        Self::new(TEXTS)
    }
}

impl Known {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            bytes: 0,
            clock: 0,
            texts: BTreeMap::new(),
            order: BTreeMap::new(),
        }
    }

    pub(super) fn writes(&mut self, text: &str) -> Option<bool> {
        let entry = self.texts.get_mut(text)?;
        self.clock = self.clock.wrapping_add(1);
        if let Some(text) = self.order.remove(&entry.used) {
            self.order.insert(self.clock, text);
        }
        entry.used = self.clock;
        Some(entry.writes)
    }

    pub(super) fn record(&mut self, text: &str, writes: bool) {
        if self.writes(text).is_some() {
            if let Some(entry) = self.texts.get_mut(text) {
                entry.writes = writes;
            }
            return;
        }
        if text.len() > TEXT || text.len() > self.limit {
            return;
        }
        self.clock = self.clock.wrapping_add(1);
        let text: Arc<str> = text.into();
        self.bytes = self.bytes.saturating_add(text.len());
        self.order.insert(self.clock, Arc::clone(&text));
        let used = self.clock;
        self.texts.insert(text, Entry { writes, used });
        while self.bytes > self.limit {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(oldest.len());
            self.texts.remove(&oldest);
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn the_least_recently_used_text_goes_first() {
        let mut known = Known::new(8);
        known.record("aaaa", false);
        known.record("bbbb", true);
        assert_eq!(known.writes("aaaa"), Some(false));
        known.record("cccc", false);
        assert_eq!(known.writes("bbbb"), None);
        assert_eq!(known.writes("aaaa"), Some(false));
        known.record("aaaa", true);
        assert_eq!(known.writes("aaaa"), Some(true));
        assert_eq!(known.bytes, 8);
    }

    #[test]
    fn a_long_text_is_not_stored() {
        let mut known = Known::default();
        let long = "a".repeat(TEXT + 1);
        known.record(&long, false);
        assert_eq!(known.writes(&long), None);
    }
}
