use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, MutexGuard},
};

use rusqlite::{Connection, Transaction, functions::FunctionFlags};
use uuid::Uuid;

use super::{Changes, HEAP, HEAP_DDL, MAX_MUTATIONS, Mutation, read_log};
use crate::storage::function_error;

pub(in crate::storage::sql) const CONTROL: &str = "koapp_capture_ctl";
pub(in crate::storage::sql) const RECORD: &str = "koapp_capture_record";
const CONTROL_DDL: &str = "CREATE TABLE koapp_capture_ctl (active INTEGER NOT NULL CHECK (active IN (0, 1))) STRICT";
const MAX_EVENTS: usize = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum Method {
    Heap,
    Rust,
}

#[derive(Debug)]
struct Trigger {
    slot: usize,
    body: String,
}

#[derive(Debug)]
pub(in crate::storage) struct Manifest {
    pub(in crate::storage::sql) method: Method,
    pub(in crate::storage::sql) tag: Uuid,
    sources: Vec<String>,
    triggers: BTreeMap<String, Trigger>,
}

fn invalid() -> rusqlite::Error {
    function_error("invalid reusable SQL capture state")
}

impl Manifest {
    fn new(method: Method, tag: Uuid, sources: Vec<String>) -> Self {
        let mut triggers = BTreeMap::new();
        for (slot, source) in sources.iter().enumerate() {
            for action in [Mutation::Insert, Mutation::Update, Mutation::Delete] {
                let (action, old, new) = match action {
                    Mutation::Insert => ("INSERT", "NULL", "NEW.id"),
                    Mutation::Update => ("UPDATE", "OLD.id", "NEW.id"),
                    Mutation::Delete => ("DELETE", "OLD.id", "NULL"),
                };
                let name = format!("{HEAP}:{tag}:{source}:{}", action.to_ascii_lowercase());
                let effect = match method {
                    Method::Heap => format!(
                        "INSERT INTO {HEAP} SELECT '{source}', {old}, {new} \
                         WHERE (SELECT active FROM {CONTROL}) = 1 \
                         AND NOT EXISTS (SELECT 1 FROM {HEAP} WHERE rowid > {MAX_MUTATIONS});"
                    ),
                    Method::Rust => format!("SELECT {RECORD}({slot}, {old}, {new});"),
                };
                let body = format!("\"{name}\" AFTER {action} ON main.\"{source}\" BEGIN {effect} END");
                triggers.insert(name, Trigger { slot, body });
            }
        }
        Self { method, tag, sources, triggers }
    }

    pub(in crate::storage::sql) fn source(&self, name: &str) -> Option<&str> {
        Some(self.sources.get(self.triggers.get(name)?.slot)?.as_str())
    }

    pub(in crate::storage) fn matches<'a>(&self, method: Method, sources: impl Iterator<Item = &'a String>) -> bool {
        self.method == method && self.sources.iter().eq(sources)
    }

    pub(in crate::storage) fn install(
        tx: &Transaction<'_>,
        method: Method,
        sources: Vec<String>,
    ) -> rusqlite::Result<Arc<Self>> {
        let tag = tx.query_one("SELECT gen_random_uuid()", [], |row| {
            Uuid::parse_str(row.get_ref(0)?.as_str()?).map_err(|_| invalid())
        })?;
        let manifest = Self::new(method, tag, sources);
        if method == Method::Heap {
            for ddl in [HEAP_DDL, CONTROL_DDL] {
                tx.execute(&ddl.replacen("CREATE TABLE", "CREATE TEMP TABLE", 1), [])?;
            }
            tx.execute("INSERT INTO temp.koapp_capture_ctl VALUES (0)", [])?;
        }
        for trigger in manifest.triggers.values() {
            tx.execute(&format!("CREATE TEMP TRIGGER {}", trigger.body), [])?;
        }
        manifest.verify_idle(tx)?;
        Ok(Arc::new(manifest))
    }

    pub(in crate::storage) fn uninstall(&self, tx: &Transaction<'_>) -> rusqlite::Result<()> {
        for name in self.triggers.keys() {
            tx.execute(&format!("DROP TRIGGER temp.\"{name}\""), [])?;
        }
        if self.method == Method::Heap {
            tx.execute_batch("DROP TABLE temp.koapp_capture; DROP TABLE temp.koapp_capture_ctl;")?;
        }
        Ok(())
    }

    pub(in crate::storage) fn verify_idle(&self, tx: &Transaction<'_>) -> rusqlite::Result<()> {
        let mut statement = tx.prepare("SELECT type, name, tbl_name, sql FROM temp.sqlite_schema")?;
        let mut rows = statement.query([])?;
        let mut seen = 0_usize;
        while let Some(row) = rows.next()? {
            let kind = row.get_ref(0)?.as_str()?;
            let name = row.get_ref(1)?.as_str()?;
            let table = row.get_ref(2)?.as_str()?;
            let ddl = row.get_ref(3)?.as_str()?;
            let valid = match kind {
                "table" if self.method == Method::Heap && table == name => {
                    (name == HEAP && ddl == HEAP_DDL) || (name == CONTROL && ddl == CONTROL_DDL)
                }
                "trigger" => self.triggers.get(name).is_some_and(|trigger| {
                    self.sources.get(trigger.slot).is_some_and(|source| source == table)
                        && ddl.strip_prefix("CREATE TRIGGER ") == Some(trigger.body.as_str())
                }),
                _ => false,
            };
            if !valid {
                return Err(invalid());
            }
            seen = seen.saturating_add(1);
        }
        let tables = if self.method == Method::Heap { 2 } else { 0 };
        if seen != self.triggers.len().saturating_add(tables) {
            return Err(invalid());
        }
        if self.method == Method::Heap {
            self.check_active(tx, false)?;
            tx.query_one("SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM temp.koapp_capture)", [], |_| Ok(()))?;
        }
        Ok(())
    }

    fn check_active(&self, tx: &Transaction<'_>, active: bool) -> rusqlite::Result<()> {
        let stored = tx.query_one("SELECT active FROM temp.koapp_capture_ctl", [], |row| row.get::<_, i64>(0))?;
        if stored != i64::from(active) {
            return Err(invalid());
        }
        Ok(())
    }

    pub(in crate::storage) fn arm_heap(&self, tx: &Transaction<'_>) -> rusqlite::Result<()> {
        if tx.execute("UPDATE temp.koapp_capture_ctl SET active=1 WHERE active=0", [])? != 1 {
            return Err(invalid());
        }
        Ok(())
    }

    pub(in crate::storage) fn finish_heap(&self, tx: &Transaction<'_>) -> rusqlite::Result<Changes> {
        self.check_active(tx, true)?;
        let changes = read_log(tx, |source| self.sources.binary_search_by(|name| name.as_str().cmp(source)).is_ok())?;
        tx.execute_batch("DELETE FROM temp.koapp_capture; UPDATE temp.koapp_capture_ctl SET active=0;")?;
        Ok(changes)
    }

    pub(in crate::storage::sql) fn read_idle(
        tx: &Transaction<'_>,
        mut has_source: impl FnMut(&str) -> bool,
    ) -> rusqlite::Result<Arc<Self>> {
        use crate::storage::catalog::bounded_text;
        let mut statement = tx.prepare("SELECT type, name, tbl_name FROM temp.sqlite_schema LIMIT 771")?;
        let mut rows = statement.query([])?;
        let mut tag = None;
        let mut sources = BTreeSet::new();
        let mut heap = false;
        while let Some(row) = rows.next()? {
            match bounded_text(row, 0, 7)?.as_str() {
                "table" if bounded_text(row, 1, 400)? == HEAP => heap = true,
                "table" if bounded_text(row, 1, 400)? == CONTROL => (),
                "trigger" => {
                    let name = bounded_text(row, 1, 400)?;
                    let (_, suffix) = name.split_once(':').filter(|(prefix, _)| *prefix == HEAP).ok_or_else(invalid)?;
                    let (text, _) = suffix.split_once(':').ok_or_else(invalid)?;
                    let id = Uuid::parse_str(text).map_err(|_| invalid())?;
                    if tag.replace(id).is_some_and(|old| old != id) {
                        return Err(invalid());
                    }
                    let source = bounded_text(row, 2, 320)?;
                    if !has_source(&source) {
                        return Err(invalid());
                    }
                    sources.insert(source);
                }
                _ => return Err(invalid()),
            }
        }
        let manifest = Self::new(if heap { Method::Heap } else { Method::Rust }, tag.unwrap_or_else(Uuid::nil), sources.into_iter().collect());
        manifest.verify_idle(tx)?;
        Ok(Arc::new(manifest))
    }
}

#[derive(Debug)]
struct Event {
    slot: usize,
    old: Option<String>,
    new: Option<String>,
}

#[derive(Debug)]
enum Events {
    Keys(Vec<Event>),
    Overflow,
}

#[derive(Debug)]
enum Sink {
    Idle,
    Active { slots: usize, events: Events },
    Abandoned,
    Poisoned,
}

#[derive(Debug)]
pub(in crate::storage) struct Callback(Arc<Mutex<Sink>>);

impl Callback {
    pub(in crate::storage) fn register(db: &Connection) -> rusqlite::Result<Self> {
        let sink = Arc::new(Mutex::new(Sink::Idle));
        let state = sink.clone();
        db.create_scalar_function(RECORD, 3, FunctionFlags::SQLITE_UTF8, move |ctx| {
            let mut state = state.lock().map_err(|_| invalid())?;
            let result = (|| {
                let Sink::Active { slots, events } = &mut *state else {
                    return Err(invalid());
                };
                let slot: usize = ctx.get(0)?;
                if slot >= *slots {
                    return Err(invalid());
                }
                let text = |index| {
                    let value = ctx.get_raw(index).as_str_or_null()?;
                    if value.is_some_and(|value| value.len() > 45) {
                        return Err(invalid());
                    }
                    Ok(value)
                };
                let (old, new) = (text(1)?, text(2)?);
                if old.is_none() && new.is_none() {
                    return Err(invalid());
                }
                if let Events::Keys(keys) = events {
                    if keys.len() == MAX_EVENTS {
                        *events = Events::Overflow;
                    } else {
                        keys.push(Event { slot, old: old.map(str::to_owned), new: new.map(str::to_owned) });
                    }
                }
                Ok(rusqlite::types::Null)
            })();
            if result.is_err() {
                *state = Sink::Poisoned;
            }
            result
        })?;
        Ok(Self(sink))
    }

    fn lock(&self) -> rusqlite::Result<MutexGuard<'_, Sink>> {
        self.0.lock().map_err(|_| invalid())
    }

    pub(in crate::storage) fn verify_idle(&self) -> rusqlite::Result<()> {
        match &*self.lock()? {
            Sink::Idle => Ok(()),
            _ => Err(invalid()),
        }
    }

    pub(in crate::storage) fn after_transaction(&self) -> rusqlite::Result<()> {
        let mut sink = self.lock()?;
        match &*sink {
            Sink::Idle => Ok(()),
            Sink::Abandoned => {
                *sink = Sink::Idle;
                Ok(())
            }
            _ => Err(invalid()),
        }
    }

    pub(in crate::storage) fn arm(&self, manifest: &Manifest) -> rusqlite::Result<Armed<'_>> {
        let mut sink = self.lock()?;
        if !matches!(&*sink, Sink::Idle) {
            return Err(invalid());
        }
        *sink = Sink::Active { slots: manifest.sources.len(), events: Events::Keys(Vec::new()) };
        Ok(Armed(self))
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Armed<'a>(&'a Callback);

impl Armed<'_> {
    pub(in crate::storage) fn finish(self, manifest: &Manifest) -> rusqlite::Result<Changes> {
        let mut sink = self.0.lock()?;
        let Sink::Active { events, .. } = &mut *sink else {
            return Err(invalid());
        };
        let events = std::mem::replace(events, Events::Overflow);
        let mut changes = BTreeMap::<String, BTreeSet<String>>::new();
        if let Events::Keys(events) = events {
            for Event { slot, old, new } in events {
                let Some(source) = manifest.sources.get(slot) else {
                    *sink = Sink::Poisoned;
                    return Err(invalid());
                };
                if let Some(keys) = changes.get_mut(source) {
                    keys.extend(old.into_iter().chain(new));
                } else {
                    changes.insert(source.clone(), old.into_iter().chain(new).collect());
                }
            }
            *sink = Sink::Idle;
            Ok(Changes::Keys(changes))
        } else {
            *sink = Sink::Idle;
            Ok(Changes::Reset)
        }
    }
}

impl Drop for Armed<'_> {
    fn drop(&mut self) {
        if let Ok(mut sink) = self.0.lock()
            && matches!(&*sink, Sink::Active { .. })
        {
            *sink = Sink::Abandoned;
        }
    }
}
