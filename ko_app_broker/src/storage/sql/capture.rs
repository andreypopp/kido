use crate::TableName;
use crate::storage::hooks::Transaction;
#[cfg(test)]
use std::collections::BTreeSet;
use std::{collections::BTreeMap, sync::Arc};

use rusqlite::types::ValueRef;
use uuid::Uuid;

use crate::ivm_plan::SourceSpec;

use super::super::{catalog::bounded_text, function_error};
use super::{Scalar, schema::Table};
#[cfg(test)]
use super::{check_transaction, schema::tables};

mod allowance;
pub(in crate::storage) mod job;
mod reused;
#[cfg(test)]
mod tests;

pub(in crate::storage) use allowance::{Allowance, Charge};

const MAX_MUTATIONS: usize = 10_000;
pub(super) const HEAP: &str = "koapp_capture";
pub(super) use reused::{CONTROL, scalar};
const HEAP_DDL: &str = "CREATE TABLE koapp_capture (source TEXT, old_id TEXT, new_id TEXT)";

#[derive(Debug, Clone, PartialEq)]
pub enum Changes {
    /// A table which is not listed is proven unchanged.
    Tables(BTreeMap<TableName, TableChanges>),
    Reset,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TableChanges {
    All,
    Keys {
        recorded: Option<Recorded>,
        keys: BTreeMap<String, RowChange>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recorded {
    pub spec: SourceSpec,
    pub old: bool,
}

/// Do not fold two commits directly: they can record different columns.
#[derive(Debug, Clone, PartialEq)]
pub enum RowChange {
    Unchanged,
    Changed { before: Image, after: Image },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Image {
    Unknown,
    Absent,
    Row(Vec<Scalar>),
}

#[cfg(test)]
impl Changes {
    pub(in crate::storage) fn key_sets(&self) -> BTreeMap<TableName, BTreeSet<String>> {
        let Self::Tables(tables) = self else {
            panic!("expected keys, not a reset");
        };
        tables
            .iter()
            .map(|(name, table)| {
                let TableChanges::Keys { keys, .. } = table else {
                    panic!("expected keys of {name}");
                };
                (name.clone(), keys.keys().cloned().collect())
            })
            .collect()
    }
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum CaptureStrategy {
    PerWrite,
    PerWriteShared,
    PersistentHeap,
    PersistentRust,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum CapturePhase {
    Entry,
    Checked,
    Sampled,
    Armed,
    Executed,
    Finished,
    Committed,
}

#[derive(Debug)]
pub(super) enum Access {
    Baseline(Option<BTreeMap<String, String>>),
    /// A context which only reads.
    Reading,
    Idle(Arc<reused::Manifest>),
    Reused(Arc<reused::Manifest>),
}

impl Access {
    pub(super) fn source(&self, name: &str) -> Option<&str> {
        match self {
            Self::Baseline(accessors) => Some(accessors.as_ref()?.get(name)?.as_str()),
            Self::Idle(_) | Self::Reading => None,
            Self::Reused(manifest) => manifest.source(name),
        }
    }

    pub(super) fn allows_write(&self) -> bool {
        !matches!(self, Self::Idle(_) | Self::Reading)
    }

    /// Only the captures of the tests have tables in `temp`.
    pub(super) fn has_temp_tables(&self) -> bool {
        match self {
            Self::Baseline(names) => names.is_some(),
            Self::Reused(manifest) => manifest.method == reused::Method::Heap,
            Self::Idle(_) | Self::Reading => false,
        }
    }

    pub(super) fn baseline_name(&self, token: &str) -> bool {
        matches!(self, Self::Baseline(Some(names)) if names.keys().any(|name| name.eq_ignore_ascii_case(token)))
    }

    pub(super) fn contains_tag(&self, sql: &str) -> bool {
        let manifest = match self {
            Self::Idle(manifest) | Self::Reused(manifest) => manifest,
            Self::Baseline(_) | Self::Reading => return false,
        };
        let mut bytes = Uuid::encode_buffer();
        let tag = manifest
            .tag
            .as_hyphenated()
            .encode_lower(&mut bytes)
            .as_bytes();
        sql.as_bytes()
            .windows(tag.len())
            .any(|window| window.eq_ignore_ascii_case(tag))
    }

    pub(super) fn main_column(&self, column: &str, source: &str) -> bool {
        match self {
            Self::Idle(_) | Self::Reading => false,
            Self::Baseline(_) => column == "id",
            Self::Reused(manifest) => column == "id" || manifest.projected_column(source, column),
        }
    }

    pub(super) fn read(&self, table: &str, column: &str, db: Option<&str>) -> bool {
        match self {
            Self::Baseline(_) => heap_read(table, column, db),
            Self::Reused(manifest) if manifest.method == reused::Method::Heap => {
                heap_read(table, column, db)
                    || (table == reused::CONTROL && db == Some("temp") && column == "active")
            }
            _ => false,
        }
    }

    pub(super) fn insert(&self, table: &str, db: Option<&str>) -> bool {
        match self {
            Self::Baseline(_) => heap_insert(table, db),
            Self::Reused(manifest) if manifest.method == reused::Method::Heap => {
                heap_insert(table, db)
            }
            _ => false,
        }
    }

    pub(super) fn function(&self, name: &str) -> bool {
        matches!(self, Self::Reused(manifest) if manifest.method == reused::Method::Rust && name == reused::RECORD)
    }
}

pub(super) fn access(
    tx: &Transaction<'_>,
    tables: &BTreeMap<TableName, Table>,
) -> rusqlite::Result<Access> {
    verify_access(tx, tables, true)
}

#[derive(Debug, Clone, Copy)]
enum Mutation {
    Insert,
    Update,
    Delete,
}

impl Mutation {
    const ALL: [Self; 3] = [Self::Insert, Self::Update, Self::Delete];

    fn sql(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Insert => ("INSERT", "NULL", "NEW.id"),
            Self::Update => ("UPDATE", "OLD.id", "NEW.id"),
            Self::Delete => ("DELETE", "OLD.id", "NULL"),
        }
    }
}

fn log_body(source: &str, old: &str, new: &str, gate: &str) -> String {
    format!(
        "INSERT INTO {HEAP} SELECT '{source}', {old}, {new} \
         WHERE {gate}NOT EXISTS (SELECT 1 FROM {HEAP} WHERE rowid > {MAX_MUTATIONS});"
    )
}

fn triggers(tables: &BTreeMap<TableName, Table>) -> BTreeMap<String, (&str, String)> {
    let mut triggers = BTreeMap::new();
    for source in tables.keys() {
        for mutation in Mutation::ALL {
            let (action, old, new) = mutation.sql();
            let name = format!("{HEAP}:{source}:{}", action.to_ascii_lowercase());
            let effect = log_body(source.as_str(), old, new, "");
            let body = format!("\"{name}\" AFTER {action} ON main.\"{source}\" BEGIN {effect} END");
            triggers.insert(name, (source.as_str(), body));
        }
    }
    triggers
}

pub(super) fn verified(
    tx: &Transaction<'_>,
    tables: &BTreeMap<TableName, Table>,
) -> rusqlite::Result<Option<BTreeMap<String, String>>> {
    match verify_access(tx, tables, false)? {
        Access::Baseline(names) => Ok(names),
        _ => Err(function_error("invalid SQL capture schema")),
    }
}

fn verify_access(
    tx: &Transaction<'_>,
    tables: &BTreeMap<TableName, Table>,
    idle: bool,
) -> rusqlite::Result<Access> {
    let mut statement = tx.prepare("SELECT type, name, tbl_name, sql FROM temp.sqlite_schema")?;
    let mut rows = statement.query([])?;
    let mut heap = false;
    let mut accessors = BTreeMap::new();
    let mut expected = None;
    let invalid = || function_error("invalid SQL capture schema");
    while let Some(row) = rows.next()? {
        let kind = bounded_text(row, 0, 7)?;
        let name = bounded_text(row, 1, 400)?;
        if idle && (name == reused::CONTROL || kind == "trigger" && name.matches(':').count() == 3)
        {
            return Ok(Access::Idle(reused::Manifest::read_idle(tx, tables)?));
        }
        let expected = expected.get_or_insert_with(|| triggers(tables));
        let table = bounded_text(row, 2, 320)?;
        let ddl = bounded_text(row, 3, 4096)?;
        if kind == "table" && name == HEAP && table == HEAP && ddl == HEAP_DDL && !heap {
            heap = true;
            continue;
        }
        if kind == "trigger"
            && let Some((source, body)) = expected.get(&name)
            && table == *source
            && ddl == format!("CREATE TRIGGER {body}")
            && accessors.insert(name, table).is_none()
        {
            continue;
        }
        return Err(invalid());
    }
    match expected {
        Some(expected) if heap && accessors.len() == expected.len() => {
            Ok(Access::Baseline(Some(accessors)))
        }
        None => Ok(Access::Baseline(None)),
        _ => Err(invalid()),
    }
}

#[cfg(test)]
pub(in crate::storage) fn begin_capture(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    check_transaction(tx)?;
    let (tables, _) = tables(tx)?;
    if verified(tx, &tables)?.is_some() {
        return Err(function_error("capture already active"));
    }
    create_baseline(tx, &triggers(&tables))
}

#[cfg(test)]
pub(in crate::storage) fn install_baseline(
    tx: &Transaction<'_>,
    tables: &BTreeMap<TableName, Table>,
) -> rusqlite::Result<BTreeMap<String, String>> {
    let triggers = triggers(tables);
    create_baseline(tx, &triggers)?;
    Ok(triggers
        .into_iter()
        .map(|(name, (source, _))| (name, source.to_owned()))
        .collect())
}

#[cfg(test)]
fn create_baseline(
    tx: &Transaction<'_>,
    triggers: &BTreeMap<String, (&str, String)>,
) -> rusqlite::Result<()> {
    tx.execute(
        &HEAP_DDL.replacen("CREATE TABLE", "CREATE TEMP TABLE", 1),
        [],
    )?;
    for (_, body) in triggers.values() {
        tx.execute(&format!("CREATE TEMP TRIGGER {body}"), [])?;
    }
    Ok(())
}

#[cfg(test)]
pub(in crate::storage) fn finish_capture(tx: &Transaction<'_>) -> rusqlite::Result<Changes> {
    check_transaction(tx)?;
    let (tables, _) = tables(tx)?;
    let triggers = verified(tx, &tables)?.ok_or_else(|| function_error("capture not active"))?;
    finish_baseline(tx, &tables, &triggers)
}

pub(in crate::storage) fn finish_baseline(
    tx: &Transaction<'_>,
    tables: &BTreeMap<TableName, Table>,
    triggers: &BTreeMap<String, String>,
) -> rusqlite::Result<Changes> {
    let changes = read_log(tx, |source| tables.contains_key(&source.into()))?;
    for trigger in triggers.keys() {
        tx.execute(&format!("DROP TRIGGER temp.\"{trigger}\""), [])?;
    }
    tx.execute("DROP TABLE temp.koapp_capture", [])?;
    Ok(changes)
}

fn read_log(tx: &Transaction<'_>, contains: impl Fn(&str) -> bool) -> rusqlite::Result<Changes> {
    let mut changes = BTreeMap::<TableName, BTreeMap<String, RowChange>>::new();
    let overflow: bool = tx.query_one(
        "SELECT EXISTS (SELECT 1 FROM temp.koapp_capture WHERE rowid > ?1)",
        [MAX_MUTATIONS],
        |row| row.get(0),
    )?;
    if !overflow {
        let mut statement = tx.prepare("SELECT source, old_id, new_id FROM temp.koapp_capture")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let source = bounded_text(row, 0, 320)?;
            if !contains(&source) {
                return Err(function_error("invalid captured source"));
            }
            let keys = changes.entry(source.into()).or_default();
            for i in [1, 2] {
                if row.get_ref(i)? != ValueRef::Null {
                    let unknown = RowChange::Changed {
                        before: Image::Unknown,
                        after: Image::Unknown,
                    };
                    keys.insert(row.get(i)?, unknown);
                }
            }
        }
    }
    Ok(if overflow {
        Changes::Reset
    } else {
        let tables = changes.into_iter().map(|(source, keys)| {
            let recorded = None;
            (source, TableChanges::Keys { recorded, keys })
        });
        Changes::Tables(tables.collect())
    })
}

fn heap_read(table: &str, column: &str, database: Option<&str>) -> bool {
    table == HEAP
        && ((database == Some("temp") && column == "ROWID")
            || (database.is_none() && column.is_empty()))
}

fn heap_insert(table: &str, database: Option<&str>) -> bool {
    table == HEAP && database == Some("temp")
}
