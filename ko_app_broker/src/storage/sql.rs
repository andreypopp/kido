#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use crate::storage::hooks::Transaction;
use rusqlite::{Connection, config::DbConfig};
use uuid::Uuid;

use super::{function_error, read_id};

mod capture;
mod changes;
mod check;
mod codec;
mod explain;
mod functions;
mod migrate;
mod query;
mod row_id;
mod scalar;
mod schema;
mod store;
mod verdicts;

pub(super) use capture::job::{
    CaptureState, CaptureTxn, Observer, PinnedCapture, Plan as CapturePlan, Write, WriteError,
    WriteResult,
};
pub(super) use capture::{Allowance, Charge};
#[cfg(test)]
pub(super) use capture::{CapturePhase, CaptureStrategy};
pub use capture::{Changes, Image, Recorded, RowChange, TableChanges};
#[cfg(test)]
pub(in crate::storage) use capture::{begin_capture, finish_capture};
pub(super) use changes::{Change, MAX_CHANGE_BYTES, collect, touched};
pub(super) use check::register;
pub use functions::{Call, Rows};
pub(super) use functions::{Memory, Modules};
#[cfg(test)]
pub(in crate::storage) use migrate::planted;
pub(super) use migrate::{Step, plan as migration_plan};
pub(in crate::storage) use query::MAX_ROWS;
#[cfg(test)]
pub(in crate::storage) use query::MIGRATE_GUARD_OFF;
pub use query::{Column, Mode, QueryResult, Scalar, Statement};
pub(super) use query::{MIXED, Projection, QueryContext, QueryError, RowSink, Sources};
#[cfg(test)]
pub(super) use query::{execute_batch_checked, execute_checked};
pub(super) use row_id::{register as register_new_id, table as row_id_table};
pub(in crate::storage) use scalar::{Evaluator, PrepareError};
pub(super) use schema::{DEFINITIONS_DDL, column_spec, verify_owner};
pub use schema::{Definition, Field, FieldType, Format, NullType, ObjectSchema, ObjectType};
#[cfg(test)]
pub(in crate::storage) use schema::{active_definitions, define};
pub(super) use schema::{define_functions, define_in, defined, functions_defined};
#[cfg(test)]
pub(in crate::storage) use store::COMPILES;
pub(super) use store::{Compiled, SchemaStore, SchemaTx, SchemaVersion};

#[derive(Debug, Clone, Copy)]
pub(super) enum Rejection {
    Invalid,
    Conflict,
}

impl std::fmt::Display for Rejection {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(match self {
            Self::Invalid => "invalid SQL request",
            Self::Conflict => "SQL request conflicts with stored data",
        })
    }
}

impl std::error::Error for Rejection {}

/// A refusal of `define`, with its text for the app.
#[derive(Debug)]
pub(super) struct Refused {
    pub(super) kind: Rejection,
    pub(super) text: String,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(&self.text)
    }
}

impl std::error::Error for Refused {}

fn refused(kind: Rejection, text: &str) -> rusqlite::Error {
    let text = explain::clip(text, explain::BYTES);
    rusqlite::Error::UserFunctionError(Box::new(Refused { kind, text }))
}

impl From<Rejection> for rusqlite::Error {
    fn from(error: Rejection) -> Self {
        Self::UserFunctionError(Box::new(error))
    }
}

#[cfg(test)]
pub(in crate::storage) fn execute(
    tx: &Transaction<'_>,
    statement: &Statement,
    mode: Mode,
) -> rusqlite::Result<QueryResult> {
    execute_checked(tx, statement, mode).map_err(QueryError::into_sql)
}

#[cfg(test)]
pub(in crate::storage) fn execute_batch(
    tx: &Transaction<'_>,
    statements: &[Statement],
) -> rusqlite::Result<Vec<QueryResult>> {
    execute_batch_checked(tx, statements).map_err(QueryError::into_sql)
}

/// Every connection passes this check once, when it opens.
pub(super) fn check_settings(db: &Connection) -> rusqlite::Result<()> {
    if db.db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML)?
        || db.db_config(DbConfig::SQLITE_DBCONFIG_DQS_DDL)?
        || !db.db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER)?
    {
        return Err(function_error("invalid SQL connection settings"));
    }
    for (name, expected) in [
        ("foreign_keys", 1),
        ("recursive_triggers", 1),
        ("ignore_check_constraints", 0),
        ("trusted_schema", 0),
        ("writable_schema", 0),
    ] {
        if db.pragma_query_value(None, name, |row| row.get::<_, i64>(0))? != expected {
            return Err(function_error("invalid SQL connection settings"));
        }
    }
    Ok(())
}

/// The check of the database for a schema version that the store does not have.
pub(super) fn check_transaction(tx: &Transaction<'_>) -> rusqlite::Result<Uuid> {
    if tx.is_autocommit() {
        return Err(function_error("invalid SQL transaction"));
    }
    let mut statement = tx.prepare("PRAGMA database_list")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        if !matches!(row.get_ref(1)?.as_str()?, "main" | "temp") {
            return Err(function_error("unexpected attached database"));
        }
    }
    read_id(tx)?.ok_or_else(|| function_error("invalid SQL database identity"))
}

#[cfg(test)]
pub(super) fn compiled(tx: &Transaction<'_>) -> std::sync::Arc<Compiled> {
    #[allow(clippy::unwrap_used)]
    SchemaStore::default().transaction().load(tx).unwrap()
}

#[cfg(test)]
mod tests;
