//! What the opened-table guard found for a statement text, so that it reads the
//! program of the text once. One store belongs to one compiled schema.
//!
//! The key is the text. The guard reads the program, which depends on the schema,
//! on the text and on the objects in `temp`. A capture with tables in `temp` does
//! not use the store. The other captures have only triggers which call the
//! recorder and open no table, and the authorizer refuses a write where no
//! capture is armed. A capture trigger which opens a table must come back into the
//! key. The guard does not depend on the `Mode` of the statement; a change that
//! makes it depend adds the mode to the key. The set of tables does not depend on
//! the plan, except that SQLite can omit a join that nothing needs, so statistics
//! that change a plan without a new schema version can change the set only by such
//! a join. Nothing runs `ANALYZE` today.
//!
//! A new entry is in `new`, which is emptied when it is full, and moves to `used`
//! at its first hit. A full `used` becomes `old`, and the `old` before it goes. A
//! text which runs again in each such generation stays.

use crate::TableName;
use std::{
    collections::{BTreeSet, HashMap},
    sync::{Arc, Mutex},
};

/// The bytes that the entries of one schema can hold.
const LIMIT: usize = 16 * 1024 * 1024;
/// The charge for an entry and for one table of it, besides the text and the name.
/// With them the count is not below the measured heap.
const ENTRY_BYTES: usize = 416;
const TABLE_BYTES: usize = 96;

#[cfg(test)]
thread_local! {
    pub(in crate::storage) static HITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(in crate::storage) static MISSES: std::cell::Cell<usize> =
        const { std::cell::Cell::new(0) };
}

pub(super) type Tables = Arc<BTreeSet<TableName>>;

fn cost(sql: &str, tables: &BTreeSet<TableName>) -> usize {
    tables
        .iter()
        .fold(ENTRY_BYTES.saturating_add(sql.len()), |bytes, name| {
            bytes.saturating_add(TABLE_BYTES.saturating_add(name.as_str().len()))
        })
}

#[derive(Debug, Default)]
struct Part {
    entries: HashMap<Arc<str>, Tables>,
    bytes: usize,
}

impl Part {
    fn add(&mut self, text: Arc<str>, tables: Tables) {
        self.bytes = self.bytes.saturating_add(cost(&text, &tables));
        self.entries.insert(text, tables);
    }

    fn take(&mut self, sql: &str) -> Option<(Arc<str>, Tables)> {
        let (text, tables) = self.entries.remove_entry(sql)?;
        self.bytes = self.bytes.saturating_sub(cost(&text, &tables));
        Some((text, tables))
    }
}

#[derive(Debug, Default)]
struct Parts {
    new: Part,
    used: Part,
    old: Part,
}

/// A poisoned lock is a miss, and nothing is stored then. The lock is not held
/// while SQLite works or while a part is dropped.
#[derive(Debug)]
pub(super) struct Verdicts {
    limit: usize,
    parts: Mutex<Parts>,
}

impl Default for Verdicts {
    fn default() -> Self {
        Self::with_limit(LIMIT)
    }
}

impl Verdicts {
    fn with_limit(limit: usize) -> Self {
        Self {
            limit,
            parts: Mutex::default(),
        }
    }

    pub(super) fn get(&self, sql: &str) -> Option<Tables> {
        let mut parts = self.parts.lock().ok()?;
        if let Some(tables) = parts.used.entries.get(sql) {
            return Some(Arc::clone(tables));
        }
        let (text, tables) = parts.old.take(sql).or_else(|| parts.new.take(sql))?;
        parts.used.add(text, Arc::clone(&tables));
        let dropped = (parts.used.bytes > (self.limit / 16).saturating_mul(7)).then(|| {
            let used = std::mem::take(&mut parts.used);
            std::mem::replace(&mut parts.old, used)
        });
        drop(parts);
        drop(dropped);
        Some(tables)
    }

    pub(super) fn insert(&self, sql: &str, tables: &Tables) {
        if cost(sql, tables) > self.limit / 8 {
            return;
        }
        let Ok(mut parts) = self.parts.lock() else {
            return;
        };
        let Parts { new, used, old } = &mut *parts;
        if [&*new, &*used, &*old]
            .iter()
            .any(|part| part.entries.contains_key(sql))
        {
            return;
        }
        new.add(Arc::from(sql), Arc::clone(tables));
        let dropped = (new.bytes > self.limit / 8).then(|| std::mem::take(new));
        drop(parts);
        drop(dropped);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMIT: usize = 64 * 1024;

    fn tables() -> Tables {
        Arc::new(BTreeSet::from([TableName::from("sales.item")]))
    }

    /// Each part holds its limit, and `old` one entry more.
    fn within(verdicts: &Verdicts, entry: usize) -> bool {
        let parts = verdicts.parts.lock().unwrap();
        parts.new.bytes <= LIMIT / 8
            && parts.used.bytes <= (LIMIT / 16).saturating_mul(7)
            && parts.old.bytes <= (LIMIT / 16).saturating_mul(7).saturating_add(entry)
    }

    #[test]
    fn single_texts_keep_a_used_entry() {
        let verdicts = Verdicts::with_limit(LIMIT);
        verdicts.insert("kept", &tables());
        assert_eq!(verdicts.get("kept"), Some(tables()));
        for n in 0..1000 {
            let once = format!("once {n}");
            verdicts.insert(&once, &tables());
            assert!(within(&verdicts, cost(&once, &tables())));
        }
        assert_eq!(verdicts.get("kept"), Some(tables()));
        assert_eq!(verdicts.get("once 0"), None);
    }

    #[test]
    fn a_text_which_runs_in_each_generation_stays() {
        let verdicts = Verdicts::with_limit(LIMIT);
        let text = |n| format!("{n:01000}");
        for n in 0..200 {
            verdicts.insert(&text(n), &tables());
            assert!(verdicts.get(&text(n)).is_some());
            assert!(verdicts.get(&text(0)).is_some());
            assert!(within(&verdicts, cost(&text(n), &tables())));
        }
        assert_eq!(verdicts.get(&text(1)), None);
    }

    #[test]
    fn a_large_entry_is_not_stored() {
        let verdicts = Verdicts::with_limit(LIMIT);
        let fits = "a".repeat(LIMIT / 8 - cost("", &tables()));
        let large = format!("{fits}a");
        verdicts.insert(&large, &tables());
        assert_eq!(verdicts.get(&large), None);
        verdicts.insert(&fits, &tables());
        assert_eq!(verdicts.get(&fits), Some(tables()));
    }
}
