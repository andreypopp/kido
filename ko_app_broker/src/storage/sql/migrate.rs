#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use ko_wire::protocol::{
    json,
    tools::{
        Service, ServiceId,
        data::{Change, MigratedTable, RowCount, ServiceTables},
        tables::TableName as Named,
    },
};
use rusqlite::{Error, ErrorCode, OptionalExtension, params};

use super::{
    Compiled, QueryContext, QueryError, Rejection, SchemaTx, explain, function_error, query,
    refused,
    schema::{self, MAX_DEFINITION_BYTES, MAX_DEFINITIONS, Table},
};
use crate::TableName;
use crate::storage::{cancel::Cancel, hooks::Transaction};

/// The bytes of a statement in the text of its error.
const START: usize = 40;

/// A step of a migration, at which a test can plant a failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::storage) enum Step {
    Backup,
    Attach,
    Create,
    Statement,
    Copy,
    Index,
    Definitions,
}

impl Step {
    #[cfg_attr(not(test), allow(unused_variables, clippy::unnecessary_wraps))]
    pub(in crate::storage) fn reached(self, state: &Path) -> rusqlite::Result<()> {
        #[cfg(test)]
        planted::run(state, self)?;
        Ok(())
    }
}

#[cfg(test)]
pub(in crate::storage) mod planted {
    #![allow(clippy::unwrap_used)]

    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use super::Step;

    type Hook = Arc<dyn Fn() -> rusqlite::Result<()> + Send + Sync>;

    static HOOKS: Mutex<BTreeMap<(PathBuf, Step), Hook>> = Mutex::new(BTreeMap::new());

    /// Runs `hook` each time the migration of `state` reaches `step`, until `clear`.
    pub(in crate::storage) fn set(
        state: &Path,
        step: Step,
        hook: impl Fn() -> rusqlite::Result<()> + Send + Sync + 'static,
    ) {
        let key = (state.to_path_buf(), step);
        HOOKS.lock().unwrap().insert(key, Arc::new(hook));
    }

    pub(in crate::storage) fn clear(state: &Path) {
        HOOKS.lock().unwrap().retain(|(path, _), _| path != state);
    }

    pub(super) fn run(state: &Path, step: Step) -> rusqlite::Result<()> {
        let key = (state.to_path_buf(), step);
        let hook = HOOKS.lock().unwrap().get(&key).cloned();
        hook.map_or(Ok(()), |hook| hook())
    }
}

#[derive(Debug)]
struct Wanted {
    /// `None`: the columns stay. The migration fills the table only if a statement writes it.
    change: Option<Change>,
    json: String,
}

/// What a migration changes, from the definitions of the service files.
#[derive(Debug)]
pub(in crate::storage) struct Migration {
    /// The tables of `new`, with their new definitions.
    tables: Arc<BTreeMap<TableName, Table>>,
    wanted: BTreeMap<TableName, Wanted>,
    /// With the declared spelling.
    dropped: BTreeSet<TableName>,
    empty: BTreeSet<TableName>,
}

fn conflict(text: &str) -> Error {
    refused(Rejection::Conflict, text)
}

fn nothing() -> Error {
    let text = "there is nothing to migrate: no table has other columns than its definition";
    refused(Rejection::Invalid, text)
}

pub(in crate::storage) fn plan(
    tx: &Transaction<'_>,
    compiled: &Compiled,
    services: &[ServiceTables],
    drop: &[Named],
    empty: &[Named],
    sql: &str,
) -> rusqlite::Result<Migration> {
    let writes = !query::statements(sql)?.is_empty();
    let existing = &compiled.schema.tables;
    let mut declared = BTreeSet::new();
    let mut tables = BTreeMap::new();
    let mut wanted = BTreeMap::new();
    for service in services {
        let id = tx
            .query_row(
                "SELECT id FROM main.koapp_services WHERE name = ?1",
                [service.name.as_ref()],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let owner = id
            .map(|id| {
                Ok::<_, Error>(Service {
                    name: service.name.clone(),
                    id: ServiceId::try_from(id).map_err(function_error)?,
                })
            })
            .transpose()?;
        for definition in &service.tables {
            let source = format!("{}.{}", service.name.as_ref(), definition.name);
            if !declared.insert(TableName::from(source.as_str())) {
                return Err(conflict(&format!("table \"{source}\" is declared twice")));
            }
            // A service which is not enrolled has no table of its own yet.
            let Some(owner) = &owner else { continue };
            let (source, table) =
                Table::compile(owner.clone(), definition.clone()).map_err(|reason| {
                    refused(Rejection::Invalid, &format!("table \"{source}\": {reason}"))
                })?;
            let json = json(&table.definition);
            if json.is_empty() || json.len() > MAX_DEFINITION_BYTES {
                let text = format!("table \"{source}\": the definition is above 1 MiB");
                return Err(refused(Rejection::Invalid, &text));
            }
            let name = TableName::from(source.as_str());
            let change = match existing.get_key_value(&name) {
                None => Some(Change::Created),
                Some((old, _)) if old.as_str() != source => {
                    return Err(conflict(&format!(
                        "table \"{old}\" exists: \"{source}\" differs from its name only in case. \
                         Rename in two steps, through another name."
                    )));
                }
                Some((_, old)) => {
                    let new = schema::without_annotations(&table.definition);
                    if schema::changed_field(&old.definition.schema, &new.schema).is_some()
                        || old.definition.source != new.source
                    {
                        Some(Change::Rebuilt)
                    } else if writes && old.owner == table.owner {
                        None
                    } else {
                        continue;
                    }
                }
            };
            tables.insert(name.clone(), table);
            wanted.insert(name, Wanted { change, json });
        }
    }
    let mut dropped = BTreeSet::new();
    for name in drop {
        let name = name.as_ref();
        let Some((old, _)) = existing.get_key_value(&name.as_str().into()) else {
            let text = format!("--drop {name}: no such table");
            return Err(refused(Rejection::Invalid, &text));
        };
        if declared.contains(old) {
            let text = format!("--drop {name}: a service file declares it");
            return Err(refused(Rejection::Invalid, &text));
        }
        dropped.insert(old.clone());
    }
    let mut kept_empty = BTreeSet::new();
    for name in empty {
        let name = TableName::from(name.as_ref().as_str());
        if wanted.get(&name).and_then(|table| table.change) != Some(Change::Rebuilt) {
            let text = format!("--empty {name}: the migration does not rebuild this table");
            return Err(refused(Rejection::Invalid, &text));
        }
        kept_empty.insert(name);
    }
    if wanted.is_empty() && dropped.is_empty() {
        return Err(nothing());
    }
    let created = wanted
        .values()
        .filter(|table| table.change == Some(Change::Created))
        .count();
    if existing
        .len()
        .saturating_sub(dropped.len())
        .saturating_add(created)
        .saturating_add(compiled.schema.functions.len())
        > MAX_DEFINITIONS
    {
        let text = format!("too many tables and table functions, the limit is {MAX_DEFINITIONS}");
        return Err(refused(Rejection::Invalid, &text));
    }
    Ok(Migration {
        tables: Arc::new(tables),
        wanted,
        dropped,
        empty: kept_empty,
    })
}

/// The error of statement `number`, with its first words.
fn numbered(error: QueryError, number: usize, statement: &str) -> Error {
    use ErrorCode::*;
    let error = error.into_sql();
    let kind = match error.sqlite_error_code() {
        Some(ConstraintViolation) => Rejection::Conflict,
        Some(
            Unknown | TypeMismatch | TooBig | ParameterOutOfRange | AuthorizationForStatementDenied,
        ) => Rejection::Invalid,
        None if matches!(
            error,
            Error::UserFunctionError(_)
                | Error::MultipleStatement
                | Error::InvalidParameterCount(..)
        ) =>
        {
            Rejection::Invalid
        }
        _ => return error,
    };
    let text = match &error {
        Error::SqliteFailure(_, Some(text)) => text.clone(),
        _ => error.to_string(),
    };
    let words: Vec<_> = statement.split_whitespace().collect();
    let start = explain::clip(&words.join(" "), START);
    refused(kind, &format!("statement {number} ({start}…): {text}"))
}

fn count(tx: &Transaction<'_>, database: &str, table: &TableName) -> rusqlite::Result<i64> {
    let sql = format!("SELECT count(*) FROM {database}.\"{}\"", table.as_str());
    tx.query_row(&sql, [], |row| row.get(0))
}

fn rows(count: i64) -> rusqlite::Result<RowCount> {
    RowCount::try_from(count.to_string()).map_err(function_error)
}

fn named(table: &TableName) -> rusqlite::Result<Named> {
    Named::try_from(table.as_str().to_owned()).map_err(function_error)
}

impl Migration {
    /// Runs in a write transaction with an empty database `new` attached. It does the whole
    /// migration, so that a `COMMIT` or a `ROLLBACK` is all which is left.
    pub(in crate::storage) fn apply(
        &self,
        schema: &SchemaTx,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        sql: &str,
        state: &Path,
        cancel: &Cancel,
    ) -> rusqlite::Result<Vec<MigratedTable>> {
        let ddl = |table: &Table| {
            table
                .schema
                .iter()
                .find(|entry| entry.kind == "table")
                .and_then(|entry| entry.ddl.clone())
                .ok_or_else(|| function_error("a table without DDL"))
        };
        schema.mark_ddl();
        for table in self.tables.values() {
            Step::Create.reached(state)?;
            let ddl = ddl(table)?;
            let ddl = ddl.replacen("CREATE TABLE ", "CREATE TABLE new.", 1);
            tx.execute(&ddl, [])?;
        }
        let context = QueryContext::migrating(tx, compiled, Arc::clone(&self.tables))?;
        for (number, statement) in (1..).zip(query::statements(sql)?) {
            query::running(cancel)?;
            Step::Statement.reached(state)?;
            if statement.len() > query::MAX_SQL {
                let text = format!("statement {number} is above the limit of 64 KiB for one");
                return Err(refused(Rejection::Invalid, &text));
            }
            context
                .migrate(statement)
                .map_err(|error| numbered(error, number, statement))?;
        }
        let mut result = Vec::new();
        for (name, table) in self.tables.iter() {
            let wanted = self
                .wanted
                .get(name)
                .ok_or_else(|| function_error("a table without its change"))?;
            let new = count(tx, "new", name)?;
            let change = match wanted.change {
                Some(change) => change,
                None if new == 0 => continue,
                None => {
                    let rows = count(tx, "main", name)?;
                    if rows > 0 {
                        return Err(conflict(&format!(
                            "table \"{name}\" already has {rows} rows: a migration fills only a \
                             table that is empty or has other columns"
                        )));
                    }
                    Change::Created
                }
            };
            let old = match change {
                Change::Rebuilt => count(tx, "main", name)?,
                Change::Created | Change::Dropped => 0,
            };
            // An `INSERT` without `id` gives each row a new one, which breaks the references.
            let kept = match change {
                Change::Rebuilt => tx.query_row(
                    &format!(
                        "SELECT count(*) FROM new.\"{0}\" WHERE id IN (SELECT id FROM main.\"{0}\")",
                        name.as_str()
                    ),
                    [],
                    |row| row.get(0),
                )?,
                Change::Created | Change::Dropped => 0,
            };
            // The service fills a source table again, unless its rows came from elsewhere.
            let refilled = table.definition.source
                && compiled
                    .schema
                    .tables
                    .get(name)
                    .is_some_and(|old| old.definition.source);
            if old > 0 && kept == 0 && !refilled && !self.empty.contains(name) {
                return Err(conflict(&format!(
                    "table \"{name}\" would keep none of its {old} rows: copy them with their id \
                     into new.\"{name}\", or --empty {name}"
                )));
            }
            result.push(MigratedTable {
                name: named(name)?,
                old: rows(old)?,
                new: rows(new)?,
                kept: rows(kept)?,
                kind: change,
            });
            let name = name.as_str();
            Step::Copy.reached(state)?;
            // A filled table is in `main` also, and is empty.
            if wanted.change != Some(Change::Created) {
                tx.execute(&format!("DROP TABLE main.\"{name}\""), [])?;
            }
            tx.execute(&ddl(table)?, [])?;
            tx.execute(
                &format!("INSERT INTO main.\"{name}\" SELECT * FROM new.\"{name}\""),
                [],
            )?;
            Step::Index.reached(state)?;
            for entry in table.schema.iter().filter(|entry| entry.kind == "index") {
                schema::create_index(tx, table, entry)?;
            }
            Step::Definitions.reached(state)?;
            tx.execute(
                "INSERT INTO main.koapp_definitions VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (source) DO UPDATE SET definition = excluded.definition",
                params![
                    name,
                    table.owner.name.as_ref(),
                    table.owner.id.as_ref(),
                    wanted.json
                ],
            )?;
        }
        for name in &self.dropped {
            result.push(MigratedTable {
                name: named(name)?,
                old: rows(count(tx, "main", name)?)?,
                new: rows(0)?,
                kept: rows(0)?,
                kind: Change::Dropped,
            });
            tx.execute(&format!("DROP TABLE main.\"{}\"", name.as_str()), [])?;
            tx.execute(
                "DELETE FROM main.koapp_definitions WHERE source = ?1",
                [name.as_str()],
            )?;
        }
        if result.is_empty() {
            return Err(nothing());
        }
        // What the next open checks. `new` is attached, so this cannot load through the store.
        query::schema(tx, schema::tables(tx)?)?;
        Ok(result)
    }
}
