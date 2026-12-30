use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, MutexGuard},
};

use rusqlite::{
    Connection, Transaction,
    functions::{Context, FunctionFlags},
    limits::Limit,
    types::ValueRef,
};
use uuid::Uuid;

use super::{Changes, HEAP, HEAP_DDL, MAX_MUTATIONS, Mutation, log_body, read_log};
use crate::{
    ivm_plan::{INTEGERS, Kind, SourceSpec},
    storage::{
        function_error,
        sql::Scalar,
        watch::{ProjectedRows, ProjectedSource},
    },
};

use super::super::schema::Table;

pub(in crate::storage::sql) const CONTROL: &str = "koapp_capture_ctl";
pub(in crate::storage::sql) const RECORD: &str = "koapp_capture_record";
const CONTROL_DDL: &str =
    "CREATE TABLE koapp_capture_ctl (active INTEGER NOT NULL CHECK (active IN (0, 1))) STRICT";
const MAX_PROJECTED_BYTES: usize = 8 * 1024 * 1024;
const HEADER_ARGS: usize = 3;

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
    projection: BTreeMap<String, SourceSpec>,
    triggers: BTreeMap<String, Trigger>,
}

fn invalid() -> rusqlite::Error {
    function_error("invalid reusable SQL capture state")
}

impl Manifest {
    fn new(
        method: Method,
        tag: Uuid,
        sources: Vec<String>,
        projection: BTreeMap<String, SourceSpec>,
    ) -> Self {
        let mut triggers = BTreeMap::new();
        for (slot, source) in sources.iter().enumerate() {
            for mutation in Mutation::ALL {
                let (action, old, new) = mutation.sql();
                let name = format!("{HEAP}:{tag}:{source}:{}", action.to_ascii_lowercase());
                let effect = match method {
                    Method::Heap => log_body(
                        source,
                        old,
                        new,
                        "(SELECT active FROM koapp_capture_ctl) = 1 AND ",
                    ),
                    Method::Rust => {
                        let mut args = format!("{slot}, {old}, {new}");
                        if !matches!(mutation, Mutation::Delete)
                            && let Some(spec) = projection.get(source)
                        {
                            for column in &spec.columns {
                                args.push_str(&format!(", NEW.\"{}\"", column.name));
                            }
                        }
                        format!("SELECT {RECORD}({args});")
                    }
                };
                let body =
                    format!("\"{name}\" AFTER {action} ON main.\"{source}\" BEGIN {effect} END");
                triggers.insert(name, Trigger { slot, body });
            }
        }
        Self {
            method,
            tag,
            sources,
            projection,
            triggers,
        }
    }

    pub(in crate::storage::sql) fn source(&self, name: &str) -> Option<&str> {
        Some(self.sources.get(self.triggers.get(name)?.slot)?.as_str())
    }

    pub(in crate::storage::sql) fn projected_column(&self, source: &str, column: &str) -> bool {
        self.projection.get(source).is_some_and(|spec| {
            spec.columns
                .binary_search_by(|field| field.name.as_str().cmp(column))
                .is_ok()
        })
    }

    pub(in crate::storage) fn matches<'a>(
        &self,
        method: Method,
        sources: impl Iterator<Item = &'a String>,
        projection: &BTreeMap<String, SourceSpec>,
    ) -> bool {
        self.method == method && self.sources.iter().eq(sources) && self.projection == *projection
    }

    pub(in crate::storage) fn install(
        tx: &Transaction<'_>,
        method: Method,
        sources: Vec<String>,
        projection: BTreeMap<String, SourceSpec>,
    ) -> rusqlite::Result<Arc<Self>> {
        let tag = tx.query_one("SELECT gen_random_uuid()", [], |row| {
            Uuid::parse_str(row.get_ref(0)?.as_str()?).map_err(|_| invalid())
        })?;
        let manifest = Self::new(method, tag, sources, projection);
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
        let mut statement =
            tx.prepare("SELECT type, name, tbl_name, sql FROM temp.sqlite_schema")?;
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
                    self.sources
                        .get(trigger.slot)
                        .is_some_and(|source| source == table)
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
            tx.query_one(
                "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM temp.koapp_capture)",
                [],
                |_| Ok(()),
            )?;
        }
        Ok(())
    }

    fn check_active(&self, tx: &Transaction<'_>, active: bool) -> rusqlite::Result<()> {
        let stored = tx.query_one("SELECT active FROM temp.koapp_capture_ctl", [], |row| {
            row.get::<_, i64>(0)
        })?;
        if stored != i64::from(active) {
            return Err(invalid());
        }
        Ok(())
    }

    pub(in crate::storage) fn arm_heap(&self, tx: &Transaction<'_>) -> rusqlite::Result<()> {
        if tx.execute(
            "UPDATE temp.koapp_capture_ctl SET active=1 WHERE active=0",
            [],
        )? != 1
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub(in crate::storage) fn finish_heap(
        &self,
        tx: &Transaction<'_>,
    ) -> rusqlite::Result<Changes> {
        self.check_active(tx, true)?;
        let changes = read_log(tx, |source| {
            self.sources
                .binary_search_by(|name| name.as_str().cmp(source))
                .is_ok()
        })?;
        tx.execute_batch(
            "DELETE FROM temp.koapp_capture; UPDATE temp.koapp_capture_ctl SET active=0;",
        )?;
        Ok(changes)
    }

    pub(in crate::storage::sql) fn read_idle(
        tx: &Transaction<'_>,
        tables: &BTreeMap<String, Table>,
    ) -> rusqlite::Result<Arc<Self>> {
        use crate::storage::catalog::bounded_text;
        let mut statement =
            tx.prepare("SELECT type, name, tbl_name, sql FROM temp.sqlite_schema LIMIT 771")?;
        let mut rows = statement.query([])?;
        let mut tag = None;
        let mut sources = BTreeSet::new();
        let mut heap = false;
        let mut projection = BTreeMap::new();
        while let Some(row) = rows.next()? {
            match bounded_text(row, 0, 7)?.as_str() {
                "table" if bounded_text(row, 1, 400)? == HEAP => heap = true,
                "table" if bounded_text(row, 1, 400)? == CONTROL => (),
                "trigger" => {
                    let name = bounded_text(row, 1, 400)?;
                    let (_, suffix) = name
                        .split_once(':')
                        .filter(|(prefix, _)| *prefix == HEAP)
                        .ok_or_else(invalid)?;
                    let (text, _) = suffix.split_once(':').ok_or_else(invalid)?;
                    let id = Uuid::parse_str(text).map_err(|_| invalid())?;
                    if tag.replace(id).is_some_and(|old| old != id) {
                        return Err(invalid());
                    }
                    let source = bounded_text(row, 2, 320)?;
                    let table = tables.get(&source).ok_or_else(invalid)?;
                    if name.ends_with(":insert") {
                        let ddl = bounded_text(row, 3, 16 * 1024)?;
                        if let Some(spec) = read_projection(table, &source, &ddl)? {
                            projection.insert(source.clone(), spec);
                        }
                    }
                    sources.insert(source);
                }
                _ => return Err(invalid()),
            }
        }
        let manifest = Self::new(
            if heap { Method::Heap } else { Method::Rust },
            tag.unwrap_or_else(Uuid::nil),
            sources.into_iter().collect(),
            projection,
        );
        manifest.verify_idle(tx)?;
        Ok(Arc::new(manifest))
    }
}

fn read_projection(table: &Table, source: &str, ddl: &str) -> rusqlite::Result<Option<SourceSpec>> {
    let Some((_, args)) = ddl.split_once(" BEGIN SELECT koapp_capture_record(") else {
        return Ok(None);
    };
    let args = args.strip_suffix("); END").ok_or_else(invalid)?;
    let (_, args) = args.split_once(", NULL, NEW.id").ok_or_else(invalid)?;
    if args.is_empty() {
        return Ok(None);
    }
    let columns = args
        .strip_prefix(", ")
        .ok_or_else(invalid)?
        .split(", ")
        .map(|column| {
            let name = column
                .strip_prefix("NEW.\"")
                .and_then(|column| column.strip_suffix('"'))
                .ok_or_else(invalid)?;
            table.column_spec(name).ok_or_else(invalid)
        })
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let primary_key = columns
        .binary_search_by(|column| column.name.as_str().cmp("id"))
        .map_err(|_| invalid())?;
    let spec = SourceSpec {
        name: source.into(),
        columns,
        primary_key,
    };
    if !valid_spec(table, &spec) {
        return Err(invalid());
    }
    Ok(Some(spec))
}

fn valid_spec(table: &Table, spec: &SourceSpec) -> bool {
    spec.columns.len() <= 128
        && spec
            .columns
            .get(spec.primary_key)
            .is_some_and(|id| id.name == "id" && id.kind == Kind::Text && !id.nullable)
        && spec
            .columns
            .windows(2)
            .all(|pair| matches!(pair, [left, right] if left.name < right.name))
        && spec
            .columns
            .iter()
            .all(|column| table.column_spec(&column.name).as_ref() == Some(column))
}

pub(in crate::storage::sql) fn projection(
    tx: &Transaction<'_>,
    tables: &BTreeMap<String, Table>,
    sources: Vec<SourceSpec>,
) -> rusqlite::Result<BTreeMap<String, SourceSpec>> {
    let limit =
        usize::try_from(tx.limit(Limit::SQLITE_LIMIT_FUNCTION_ARG)?).map_err(|_| invalid())?;
    let mut result = BTreeMap::new();
    let mut left = MAX_PROJECTED_BYTES;
    for spec in sources {
        let table = tables.get(&spec.name).ok_or_else(invalid)?;
        if !valid_spec(table, &spec) {
            return Err(invalid());
        }
        if spec.columns.len().saturating_add(HEADER_ARGS) <= limit {
            let Some(remaining) = left.checked_sub(spec_bytes(&spec)) else {
                return Ok(BTreeMap::new());
            };
            left = remaining;
            result.insert(spec.name.clone(), spec);
        }
    }
    Ok(result)
}

fn spec_bytes(spec: &SourceSpec) -> usize {
    spec.columns.iter().fold(
        256_usize.saturating_add(spec.name.len().saturating_mul(2)),
        |bytes, column| bytes.saturating_add(64).saturating_add(column.name.len()),
    )
}

#[derive(Debug)]
struct Images {
    left: usize,
    rows: BTreeMap<usize, BTreeMap<String, Option<Vec<Scalar>>>>,
}

impl Images {
    fn new(manifest: &Manifest) -> Option<Self> {
        if manifest.projection.is_empty() {
            return None;
        }
        let left = manifest
            .projection
            .values()
            .try_fold(MAX_PROJECTED_BYTES, |left, spec| {
                left.checked_sub(spec_bytes(spec))
            })?;
        Some(Self {
            left,
            rows: BTreeMap::new(),
        })
    }

    fn record(
        &mut self,
        ctx: &Context<'_>,
        slot: usize,
        spec: &SourceSpec,
        old: Option<&str>,
        new: Option<&str>,
    ) -> Option<()> {
        let base = |id: &str| 128_usize.saturating_add(id.len());
        if let Some(old) = old {
            self.left = self.left.checked_sub(base(old))?;
        }
        let image = if let Some(new) = new {
            let mut left = self
                .left
                .checked_sub(base(new).saturating_add(spec.columns.len().saturating_mul(64)))?;
            let mut values = Vec::with_capacity(spec.columns.len());
            for (index, column) in spec.columns.iter().enumerate() {
                let value = match (ctx.get_raw(index.saturating_add(HEADER_ARGS)), column.kind) {
                    (ValueRef::Null, _) if column.nullable => Scalar::Null,
                    (ValueRef::Integer(value @ (0 | 1)), Kind::Bool) => Scalar::Boolean(value == 1),
                    (ValueRef::Integer(value), Kind::Integer) if INTEGERS.contains(&value) => {
                        Scalar::Integer(value)
                    }
                    (ValueRef::Real(value), Kind::Real) if value.is_finite() => Scalar::Real(value),
                    (ValueRef::Text(bytes), Kind::Text) => {
                        left = left.checked_sub(bytes.len())?;
                        let text = std::str::from_utf8(bytes).ok()?;
                        if index == spec.primary_key && text != new {
                            return None;
                        }
                        Scalar::Text(text.to_owned())
                    }
                    _ => return None,
                };
                values.push(value);
            }
            self.left = left;
            Some(values)
        } else {
            None
        };
        let rows = self.rows.entry(slot).or_default();
        if let Some(old) = old {
            rows.insert(old.to_owned(), None);
        }
        if let Some(new) = new {
            rows.insert(new.to_owned(), image);
        }
        Some(())
    }

    fn finish(self, manifest: &Manifest) -> rusqlite::Result<ProjectedRows> {
        self.rows
            .into_iter()
            .map(|(slot, rows)| {
                let name = manifest.sources.get(slot).ok_or_else(invalid)?;
                let spec = manifest.projection.get(name).ok_or_else(invalid)?.clone();
                Ok((name.clone(), ProjectedSource { spec, rows }))
            })
            .collect()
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
    Active {
        manifest: Arc<Manifest>,
        events: Events,
        images: Option<Images>,
    },
    Abandoned,
    Poisoned,
}

#[derive(Debug)]
pub(in crate::storage) struct Callback(Arc<Mutex<Sink>>);

impl Callback {
    pub(in crate::storage) fn register(db: &Connection) -> rusqlite::Result<Self> {
        let sink = Arc::new(Mutex::new(Sink::Idle));
        let state = sink.clone();
        db.create_scalar_function(RECORD, -1, FunctionFlags::SQLITE_UTF8, move |ctx| {
            let mut state = state.lock().map_err(|_| invalid())?;
            let result = (|| {
                let Sink::Active {
                    manifest,
                    events,
                    images,
                } = &mut *state
                else {
                    return Err(invalid());
                };
                if ctx.len() < HEADER_ARGS {
                    return Err(invalid());
                }
                let text = |index| {
                    let value = ctx.get_raw(index).as_str_or_null()?;
                    if value.is_some_and(|value| value.len() > 45) {
                        return Err(invalid());
                    }
                    Ok(value)
                };
                let slot: usize = ctx.get(0)?;
                let source = manifest.sources.get(slot).ok_or_else(invalid)?;
                let (old, new) = (text(1)?, text(2)?);
                if old.is_none() && new.is_none() {
                    return Err(invalid());
                }
                let spec = manifest.projection.get(source);
                let width = if new.is_some() {
                    spec.map_or(0, |spec| spec.columns.len())
                } else {
                    0
                };
                if ctx.len() != HEADER_ARGS.saturating_add(width) {
                    return Err(invalid());
                }
                if let Events::Keys(keys) = events {
                    if keys.len() == MAX_MUTATIONS {
                        *events = Events::Overflow;
                        *images = None;
                    } else {
                        if let (Some(images_state), Some(spec)) = (images.as_mut(), spec)
                            && images_state.record(ctx, slot, spec, old, new).is_none()
                        {
                            *images = None;
                        }
                        keys.push(Event {
                            slot,
                            old: old.map(str::to_owned),
                            new: new.map(str::to_owned),
                        });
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

    pub(in crate::storage) fn arm(&self, manifest: Arc<Manifest>) -> rusqlite::Result<Armed<'_>> {
        self.resume(Recording {
            images: Images::new(&manifest),
            manifest,
            events: Events::Keys(Vec::new()),
        })
    }

    pub(in crate::storage) fn resume(&self, recording: Recording) -> rusqlite::Result<Armed<'_>> {
        let mut sink = self.lock()?;
        if !matches!(&*sink, Sink::Idle) {
            return Err(invalid());
        }
        let Recording {
            manifest,
            events,
            images,
        } = recording;
        *sink = Sink::Active {
            manifest,
            events,
            images,
        };
        Ok(Armed(self))
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Recording {
    manifest: Arc<Manifest>,
    events: Events,
    images: Option<Images>,
}

impl Recording {
    pub(in crate::storage) fn finish(self) -> rusqlite::Result<(Changes, ProjectedRows)> {
        let Events::Keys(events) = self.events else {
            return Ok((Changes::Reset, ProjectedRows::new()));
        };
        let mut changes = BTreeMap::<String, BTreeSet<String>>::new();
        for Event { slot, old, new } in events {
            let source = self.manifest.sources.get(slot).ok_or_else(invalid)?;
            if let Some(keys) = changes.get_mut(source) {
                keys.extend(old.into_iter().chain(new));
            } else {
                changes.insert(source.clone(), old.into_iter().chain(new).collect());
            }
        }
        let projected = self
            .images
            .map(|images| images.finish(&self.manifest))
            .transpose()?;
        Ok((Changes::Keys(changes), projected.unwrap_or_default()))
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Armed<'a>(&'a Callback);

impl Armed<'_> {
    pub(in crate::storage) fn suspend(self) -> rusqlite::Result<Recording> {
        let mut sink = self.0.lock()?;
        match std::mem::replace(&mut *sink, Sink::Idle) {
            Sink::Active {
                manifest,
                events,
                images,
            } => Ok(Recording {
                manifest,
                events,
                images,
            }),
            other => {
                *sink = other;
                Err(invalid())
            }
        }
    }

    pub(in crate::storage) fn finish(self) -> rusqlite::Result<(Changes, ProjectedRows)> {
        self.suspend()?.finish()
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
