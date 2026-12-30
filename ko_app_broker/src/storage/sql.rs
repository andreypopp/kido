#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

mod capture;
mod query;
mod schema;

pub use capture::{Changes, begin_capture, finish_capture};
pub use query::{Mode, QueryResult, Scalar, Statement, execute, execute_batch};
pub(super) use schema::{DEFINITIONS_DDL, validate_contents};
pub use schema::{
    Definition, Field, FieldType, NullType, NullableField, ObjectSchema, ObjectType, StringFormat,
    active_definitions, define,
};

use rusqlite::{Transaction, config::DbConfig};

use super::{function_error, read_id};

fn check_transaction(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    if tx.is_autocommit()
        || tx.db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML)?
        || !tx.db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER)?
    {
        return Err(function_error("invalid SQL transaction"));
    }
    for (name, expected) in [
        ("foreign_keys", 1),
        ("recursive_triggers", 1),
        ("ignore_check_constraints", 0),
        ("trusted_schema", 0),
        ("writable_schema", 0),
    ] {
        if tx.pragma_query_value(None, name, |row| row.get::<_, i64>(0))? != expected {
            return Err(function_error("invalid SQL connection settings"));
        }
    }
    let mut statement = tx.prepare("PRAGMA database_list")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        if !matches!(row.get_ref(1)?.as_str()?, "main" | "temp") {
            return Err(function_error("unexpected attached database"));
        }
    }
    if read_id(tx)?.is_none() {
        return Err(function_error("invalid SQL database identity"));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
