use crate::TableName;
use crate::ivm_plan::ColumnSpec;
use crate::storage::hooks::Transaction;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, MutexGuard},
};

use rusqlite::{
    Connection,
    functions::{Context, FunctionFlags},
    limits::Limit,
    types::ValueRef,
};
use uuid::Uuid;

use super::{
    Allowance, Changes, Charge, HEAP, HEAP_DDL, Image, Mutation, Recorded, RowChange, TableChanges,
    log_body, read_log,
};
use crate::{
    ivm_plan::{INTEGERS, Kind, SourceSpec},
    storage::{function_error, sql::Scalar},
};

use super::super::schema::Table;

pub(in crate::storage::sql) const CONTROL: &str = "koapp_capture_ctl";
pub(in crate::storage::sql) const RECORD: &str = "koapp_capture_record";
const CONTROL_DDL: &str =
    "CREATE TABLE koapp_capture_ctl (active INTEGER NOT NULL CHECK (active IN (0, 1))) STRICT";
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
    sources: Vec<TableName>,
    projection: BTreeMap<TableName, Recorded>,
    triggers: BTreeMap<String, Trigger>,
}

fn invalid() -> rusqlite::Error {
    function_error("invalid reusable SQL capture state")
}

impl Manifest {
    fn new(
        method: Method,
        tag: Uuid,
        sources: Vec<TableName>,
        projection: BTreeMap<TableName, Recorded>,
    ) -> Self {
        let mut triggers = BTreeMap::new();
        for (slot, source) in sources.iter().enumerate() {
            for mutation in Mutation::ALL {
                let (action, old, new) = mutation.sql();
                let name = format!("{HEAP}:{tag}:{source}:{}", action.to_ascii_lowercase());
                let effect = match method {
                    Method::Heap => log_body(
                        source.as_str(),
                        old,
                        new,
                        "(SELECT active FROM koapp_capture_ctl) = 1 AND ",
                    ),
                    Method::Rust => {
                        let mut args = format!("{slot}, {old}, {new}");
                        if let Some(recorded) = projection.get(source) {
                            let old = (recorded.old && !matches!(mutation, Mutation::Insert))
                                .then_some("OLD");
                            let new = (!matches!(mutation, Mutation::Delete)).then_some("NEW");
                            for row in old.into_iter().chain(new) {
                                for column in &recorded.spec.columns {
                                    args.push_str(&format!(", {row}.\"{}\"", column.name));
                                }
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
        self.projection.get(&source.into()).is_some_and(|recorded| {
            recorded
                .spec
                .columns
                .binary_search_by(|field| field.name.as_str().cmp(column))
                .is_ok()
        })
    }

    pub(in crate::storage) fn matches<'a>(
        &self,
        method: Method,
        sources: impl Iterator<Item = &'a TableName>,
        projection: &BTreeMap<TableName, Recorded>,
    ) -> bool {
        self.method == method && self.sources.iter().eq(sources) && self.projection == *projection
    }

    pub(in crate::storage) fn install(
        tx: &Transaction<'_>,
        method: Method,
        sources: Vec<TableName>,
        projection: BTreeMap<TableName, Recorded>,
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
                        .is_some_and(|source| source.as_str() == table)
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
        tables: &BTreeMap<TableName, Table>,
    ) -> rusqlite::Result<Arc<Self>> {
        use crate::storage::catalog::bounded_text;
        let mut statement =
            tx.prepare("SELECT type, name, tbl_name, sql FROM temp.sqlite_schema LIMIT 771")?;
        let mut rows = statement.query([])?;
        let mut tag = None;
        let mut sources = BTreeSet::new();
        let mut heap = false;
        let mut projection = BTreeMap::new();
        let mut with_old = BTreeSet::new();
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
                    let source = TableName::from(bounded_text(row, 2, 320)?);
                    let table = tables.get(&source).ok_or_else(invalid)?;
                    if name.ends_with(":insert") {
                        let ddl = bounded_text(row, 3, usize::MAX)?;
                        if let Some(spec) = read_projection(table, source.as_str(), &ddl)? {
                            projection.insert(source.clone(), Recorded { spec, old: false });
                        }
                    } else if name.ends_with(":delete")
                        && bounded_text(row, 3, usize::MAX)?.contains(", OLD.\"")
                    {
                        with_old.insert(source.clone());
                    }
                    sources.insert(source);
                }
                _ => return Err(invalid()),
            }
        }
        for (source, recorded) in &mut projection {
            recorded.old = with_old.contains(source);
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
    spec.columns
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
    tables: &BTreeMap<TableName, Table>,
    sources: Vec<Recorded>,
) -> rusqlite::Result<BTreeMap<TableName, Recorded>> {
    let limit =
        usize::try_from(tx.limit(Limit::SQLITE_LIMIT_FUNCTION_ARG)?).map_err(|_| invalid())?;
    let mut result = BTreeMap::new();
    for Recorded { spec, old } in sources {
        let table = tables.get(&spec.name).ok_or_else(invalid)?;
        if !valid_spec(table, &spec) {
            return Err(invalid());
        }
        let columns = spec.columns.len();
        if HEADER_ARGS.saturating_add(columns) <= limit {
            let old = old && HEADER_ARGS.saturating_add(columns.saturating_mul(2)) <= limit;
            result.insert(spec.name.clone(), Recorded { spec, old });
        }
    }
    Ok(result)
}

fn image_bytes(image: &Image) -> usize {
    match image {
        Image::Unknown | Image::Absent => 0,
        Image::Row(values) => values
            .iter()
            .fold(size_of_val(values.as_slice()), |bytes, value| {
                bytes.saturating_add(match value {
                    Scalar::Text(text) => text.len(),
                    _ => 0,
                })
            }),
    }
}

fn entry_bytes(key: &str, change: &RowChange) -> usize {
    let images = match change {
        RowChange::Unchanged => 0,
        RowChange::Changed { before, after } => {
            image_bytes(before).saturating_add(image_bytes(after))
        }
    };
    size_of::<(String, RowChange)>()
        .saturating_mul(2)
        .saturating_add(key.len())
        .saturating_add(images)
}

fn forget_images(change: &mut RowChange) {
    if let RowChange::Changed { before, after } = change {
        for image in [before, after] {
            if matches!(image, Image::Row(_)) {
                *image = Image::Unknown;
            }
        }
    }
}

fn fold(first: &RowChange, next: RowChange) -> RowChange {
    use RowChange::{Changed, Unchanged};
    match (first, next) {
        (Changed { before, .. }, Changed { after, .. }) => Changed {
            before: before.clone(),
            after,
        },
        (first, Unchanged) => first.clone(),
        (Unchanged, Changed { before, after }) => {
            if before == Image::Unknown || after == Image::Unknown {
                Changed {
                    before: Image::Unknown,
                    after: Image::Unknown,
                }
            } else {
                Changed { before, after }
            }
        }
    }
}

#[derive(Debug)]
enum SlotLog {
    All,
    Keys {
        bytes: usize,
        keys: BTreeMap<String, RowChange>,
    },
}

#[derive(Debug)]
pub(in crate::storage) struct Recording {
    manifest: Arc<Manifest>,
    tables: BTreeMap<usize, SlotLog>,
    charge: Charge,
    keys_only: bool,
}

impl Recording {
    fn event(&mut self, ctx: &Context<'_>) -> rusqlite::Result<()> {
        if ctx.len() < HEADER_ARGS {
            return Err(invalid());
        }
        let slot: usize = ctx.get(0)?;
        let source = self.manifest.sources.get(slot).ok_or_else(invalid)?;
        if matches!(self.tables.get(&slot), Some(SlotLog::All)) {
            return Ok(());
        }
        let text = |index| ctx.get_raw(index).as_str_or_null();
        let (old, new) = (text(1)?, text(2)?);
        if old.is_none() && new.is_none() {
            return Err(invalid());
        }
        let manifest = self.manifest.clone();
        let recorded = manifest.projection.get(source);
        let width = recorded.map_or(0, |recorded| recorded.spec.columns.len());
        let old_width = if old.is_some() && recorded.is_some_and(|r| r.old) {
            width
        } else {
            0
        };
        let new_width = if new.is_some() { width } else { 0 };
        let new_start = HEADER_ARGS.saturating_add(old_width);
        if ctx.len() != new_start.saturating_add(new_width) {
            return Err(invalid());
        }
        let unchanged = old == new
            && old_width != 0
            && (0..width).all(|index| {
                let before = ctx.get_raw(HEADER_ARGS.saturating_add(index));
                let after = ctx.get_raw(new_start.saturating_add(index));
                match (before, after) {
                    (ValueRef::Real(before), ValueRef::Real(after)) => {
                        before.to_bits() == after.to_bits()
                    }
                    (before, after) => before == after,
                }
            });
        if let (true, Some(id)) = (unchanged, new) {
            self.touch(slot, id, RowChange::Unchanged);
            return Ok(());
        }
        let image = |keys_only: bool, start, count, id| match recorded {
            Some(recorded) if count != 0 && !keys_only => {
                read_image(ctx, start, &recorded.spec, id)
            }
            _ => Image::Unknown,
        };
        match (old, new) {
            (Some(old), Some(new)) if old == new => {
                let before = image(self.keys_only, HEADER_ARGS, old_width, old);
                let after = image(self.keys_only, new_start, new_width, new);
                self.touch(slot, old, RowChange::Changed { before, after });
            }
            (old, new) => {
                if let Some(id) = old {
                    let before = image(self.keys_only, HEADER_ARGS, old_width, id);
                    let after = Image::Absent;
                    self.touch(slot, id, RowChange::Changed { before, after });
                }
                if let Some(id) = new {
                    let after = image(self.keys_only, new_start, new_width, id);
                    let before = Image::Absent;
                    self.touch(slot, id, RowChange::Changed { before, after });
                }
            }
        }
        Ok(())
    }

    fn touch(&mut self, slot: usize, key: &str, change: RowChange) {
        let table = self.tables.entry(slot).or_insert_with(|| SlotLog::Keys {
            bytes: 0,
            keys: BTreeMap::new(),
        });
        let SlotLog::Keys { keys, .. } = table else {
            return;
        };
        let mut change = match keys.get(key) {
            Some(first) => fold(first, change),
            None => change,
        };
        loop {
            let held = match self.tables.get(&slot) {
                Some(SlotLog::Keys { keys, .. }) => {
                    keys.get(key).map_or(0, |held| entry_bytes(key, held))
                }
                _ => 0,
            };
            let size = entry_bytes(key, &change);
            if self.charge.resize(held, size) {
                if let Some(SlotLog::Keys { bytes, keys }) = self.tables.get_mut(&slot) {
                    *bytes = bytes.saturating_sub(held).saturating_add(size);
                    keys.insert(key.to_owned(), change);
                }
                return;
            }
            if !self.keys_only {
                self.drop_images();
                forget_images(&mut change);
                continue;
            }
            let largest = self
                .tables
                .iter()
                .filter_map(|(&other, table)| match table {
                    SlotLog::Keys { bytes, .. } => Some((*bytes, other)),
                    SlotLog::All => None,
                })
                .max()
                .map_or(slot, |(_, table)| table);
            if let Some(SlotLog::Keys { bytes, .. }) = self.tables.insert(largest, SlotLog::All) {
                self.charge.release(bytes);
            }
            if largest == slot {
                return;
            }
        }
    }

    fn drop_images(&mut self) {
        self.keys_only = true;
        for table in self.tables.values_mut() {
            let SlotLog::Keys { bytes, keys } = table else {
                continue;
            };
            let mut left = 0_usize;
            for (key, change) in keys {
                forget_images(change);
                left = left.saturating_add(entry_bytes(key, change));
            }
            self.charge.release(bytes.saturating_sub(left));
            *bytes = left;
        }
    }

    pub(in crate::storage) fn finish(self) -> rusqlite::Result<(Changes, Charge)> {
        let tables = self
            .tables
            .into_iter()
            .map(|(slot, table)| {
                let name = self.manifest.sources.get(slot).ok_or_else(invalid)?;
                let table = match table {
                    SlotLog::All => TableChanges::All,
                    SlotLog::Keys { keys, .. } => TableChanges::Keys {
                        recorded: self.manifest.projection.get(name).cloned(),
                        keys,
                    },
                };
                Ok((name.clone(), table))
            })
            .collect::<rusqlite::Result<_>>()?;
        Ok((Changes::Tables(tables), self.charge))
    }
}

fn read_image(ctx: &Context<'_>, start: usize, spec: &SourceSpec, id: &str) -> Image {
    let mut values = Vec::with_capacity(spec.columns.len());
    for (index, column) in spec.columns.iter().enumerate() {
        let value = match scalar(ctx.get_raw(start.saturating_add(index)), column) {
            Some(Scalar::Text(text)) if index == spec.primary_key && text != id => {
                return Image::Unknown;
            }
            Some(value) => value,
            None => return Image::Unknown,
        };
        values.push(value);
    }
    Image::Row(values)
}

/// The value of a column of a table, if the CHECKs of the table allow it.
pub(in crate::storage) fn scalar(value: ValueRef<'_>, column: &ColumnSpec) -> Option<Scalar> {
    Some(match (value, column.kind) {
        (ValueRef::Null, _) if column.nullable => Scalar::Null,
        (ValueRef::Integer(value @ (0 | 1)), Kind::Bool) => Scalar::Boolean(value == 1),
        (ValueRef::Integer(value), Kind::Integer) if INTEGERS.contains(&value) => {
            Scalar::Integer(value)
        }
        (ValueRef::Real(value), Kind::Real) if value.is_finite() => Scalar::Real(value),
        (ValueRef::Text(bytes), Kind::Text) => {
            Scalar::Text(std::str::from_utf8(bytes).ok()?.to_owned())
        }
        _ => return None,
    })
}

#[derive(Debug)]
enum Sink {
    Idle,
    Active(Recording),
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
            let result = match &mut *state {
                Sink::Active(recording) => recording.event(ctx),
                _ => Err(invalid()),
            };
            if result.is_err() {
                *state = Sink::Poisoned;
            }
            result.map(|()| rusqlite::types::Null)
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

    pub(in crate::storage) fn arm(
        &self,
        manifest: Arc<Manifest>,
        allowance: &Allowance,
    ) -> rusqlite::Result<Armed<'_>> {
        self.resume(Recording {
            manifest,
            tables: BTreeMap::new(),
            charge: allowance.charge(),
            keys_only: false,
        })
    }

    pub(in crate::storage) fn resume(&self, recording: Recording) -> rusqlite::Result<Armed<'_>> {
        let mut sink = self.lock()?;
        if !matches!(&*sink, Sink::Idle) {
            return Err(invalid());
        }
        *sink = Sink::Active(recording);
        Ok(Armed(self))
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Armed<'a>(&'a Callback);

impl Armed<'_> {
    pub(in crate::storage) fn suspend(self) -> rusqlite::Result<Recording> {
        let mut sink = self.0.lock()?;
        match std::mem::replace(&mut *sink, Sink::Idle) {
            Sink::Active(recording) => Ok(recording),
            other => {
                *sink = other;
                Err(invalid())
            }
        }
    }

    pub(in crate::storage) fn finish(self) -> rusqlite::Result<(Changes, Charge)> {
        self.suspend()?.finish()
    }
}

impl Drop for Armed<'_> {
    fn drop(&mut self) {
        if let Ok(mut sink) = self.0.lock()
            && matches!(&*sink, Sink::Active(_))
        {
            *sink = Sink::Abandoned;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_poisoned_recording_releases_its_memory() {
        let db = Connection::open_in_memory().unwrap();
        let callback = Callback::register(&db).unwrap();
        let allowance = Allowance::new(1 << 20);
        let manifest = Manifest::new(
            Method::Rust,
            Uuid::nil(),
            vec!["p.a".into()],
            BTreeMap::new(),
        );
        let _armed = callback.arm(Arc::new(manifest), &allowance).unwrap();
        let record = |slot: u8| {
            let sql = format!("SELECT {RECORD}({slot}, NULL, 'a')");
            db.query_one(&sql, [], |_| Ok(()))
        };
        record(0).unwrap();
        assert!(allowance.recorded() > 0);
        assert!(record(1).is_err());
        assert_eq!(allowance.recorded(), 0);
    }

    #[test]
    fn an_unchanged_key_which_becomes_unknown_is_unknown_on_both_sides() {
        let row = Image::Row(vec![Scalar::Integer(1)]);
        let unknown = RowChange::Changed {
            before: Image::Unknown,
            after: Image::Unknown,
        };
        for (before, after) in [(row.clone(), Image::Unknown), (Image::Unknown, row)] {
            let next = RowChange::Changed { before, after };
            assert_eq!(fold(&RowChange::Unchanged, next), unknown);
        }
    }
}
