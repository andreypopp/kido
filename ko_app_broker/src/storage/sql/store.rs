use crate::TableName;
use crate::storage::hooks::Transaction;
use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, MutexGuard, Weak},
};

use rusqlite::{ErrorCode, TransactionState};
use uuid::Uuid;

use super::super::function_error;
use super::{check_transaction, query, schema, verdicts::Verdicts};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::storage) struct SchemaVersion(i64);

#[derive(Debug)]
pub(super) struct Schema {
    /// The definitions have no title and no description.
    pub(super) tables: BTreeMap<TableName, schema::Table>,
    pub(super) functions: Arc<schema::Functions>,
    /// Each table and view of `main` and `temp` and each virtual table module, except the
    /// JSON table functions and the `pragma_` modules. A security check depends on this set
    /// being complete: the authorizer takes an empty read of another name for a read of a CTE.
    /// SQLite registers those at their first use on a connection, so each reader decides
    /// on them by name before it looks here. The set is then the same on each connection.
    pub(super) non_ctes: BTreeSet<TableName>,
    /// The table of each b-tree of `main`, by root page. The program check trusts it,
    /// so a wrong entry is a security fault.
    pub(super) roots: BTreeMap<i64, TableName>,
    /// Whether a table has a source.
    pub(super) sources: bool,
    /// What the program check found, which dies with this schema.
    pub(super) verdicts: Verdicts,
}

impl Schema {
    /// Whether the column of the table or table function holds a list or an object as JSON text.
    pub(super) fn is_json(&self, table: &TableName, column: &str) -> bool {
        let of_function = |function: &Arc<schema::Function>| {
            let mut columns = function.columns.iter();
            columns.any(|(spec, json)| *json && spec.name == column)
        };
        self.tables
            .get(table)
            .is_some_and(|table| table.is_json(column))
            || self.functions.get(table).is_some_and(of_function)
    }

    /// The declared spelling of the defined table `name`, which can come from outside.
    pub(super) fn table(&self, name: &TableName) -> Option<&TableName> {
        let (declared, _) = self.tables.get_key_value(name)?;
        Some(declared)
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Compiled {
    pub(in crate::storage) version: SchemaVersion,
    pub(in crate::storage) database: Uuid,
    pub(super) schema: Arc<Schema>,
}

#[cfg(test)]
thread_local! {
    pub(in crate::storage) static COMPILES: Cell<usize> = const { Cell::new(0) };
}

impl Compiled {
    /// Whether the function of the call is still there, with the same definition.
    pub(in crate::storage) fn defines(&self, call: &super::Call) -> bool {
        let function = self.schema.functions.get(&call.name());
        function.is_some_and(|function| **function == *call.function)
    }

    fn read(tx: &Transaction<'_>, version: SchemaVersion) -> rusqlite::Result<Arc<Self>> {
        let database = check_transaction(tx)?;
        #[cfg(test)]
        COMPILES.set(COMPILES.get().saturating_add(1));
        Ok(Arc::new(Self {
            version,
            database,
            schema: query::schema(tx, schema::tables(tx)?)?,
        }))
    }
}

/// The compiled schemas of one database, for all its connections.
#[derive(Debug, Clone, Default)]
pub(in crate::storage) struct SchemaStore(Arc<Mutex<Versions>>);

#[derive(Debug, Default)]
struct Versions {
    newest: Option<Arc<Compiled>>,
    older: BTreeMap<SchemaVersion, Weak<Compiled>>,
}

impl Versions {
    fn get(&self, version: SchemaVersion) -> Option<Arc<Compiled>> {
        match &self.newest {
            Some(newest) if newest.version == version => Some(newest.clone()),
            _ => self.older.get(&version).and_then(Weak::upgrade),
        }
    }

    /// Also returns the entry that it does not keep, for the caller to drop without the lock.
    fn insert(&mut self, compiled: Arc<Compiled>) -> (Arc<Compiled>, Option<Arc<Compiled>>) {
        if let Some(stored) = self.get(compiled.version) {
            return (stored, Some(compiled));
        }
        let mut replaced = None;
        match &self.newest {
            Some(newest) if newest.version > compiled.version => {
                self.older
                    .insert(compiled.version, Arc::downgrade(&compiled));
            }
            _ => {
                if let Some(previous) = self.newest.replace(compiled.clone()) {
                    self.older
                        .insert(previous.version, Arc::downgrade(&previous));
                    replaced = Some(previous);
                }
            }
        }
        self.older.retain(|_, weak| weak.strong_count() > 0);
        (compiled, replaced)
    }
}

impl SchemaStore {
    /// Call this when a transaction starts, and use the result for this transaction only.
    pub(in crate::storage) fn transaction(&self) -> SchemaTx {
        SchemaTx {
            store: self.clone(),
            ddl: Cell::new(false),
            failed: Cell::new(false),
            no_ddl: false,
        }
    }

    /// For a transaction which cannot change the schema.
    pub(in crate::storage) fn transaction_without_ddl(&self) -> SchemaTx {
        SchemaTx {
            no_ddl: true,
            ..self.transaction()
        }
    }

    /// Whether the text only read when it last ran with the newest schema.
    pub(in crate::storage) fn readonly(&self, sql: &str) -> Option<bool> {
        let newest = self.lock().ok()?.newest.clone()?;
        newest.schema.verdicts.readonly(sql)
    }

    fn get(&self, version: SchemaVersion) -> rusqlite::Result<Option<Arc<Compiled>>> {
        Ok(self.lock()?.get(version))
    }

    fn lock(&self) -> rusqlite::Result<MutexGuard<'_, Versions>> {
        self.0
            .lock()
            .map_err(|_| function_error("SQL schema store poisoned"))
    }
}

/// The schema of one transaction.
#[derive(Debug)]
pub(in crate::storage) struct SchemaTx {
    store: SchemaStore,
    ddl: Cell<bool>,
    failed: Cell<bool>,
    no_ddl: bool,
}

impl SchemaTx {
    /// Work that continues in a later transaction, such as a seed, must load again there.
    pub(in crate::storage) fn load(&self, tx: &Transaction<'_>) -> rusqlite::Result<Arc<Compiled>> {
        let result = self.compiled(tx);
        // An interrupt is from a cancel or a time limit, not from the schema.
        if result
            .as_ref()
            .is_err_and(|error| error.sqlite_error_code() != Some(ErrorCode::OperationInterrupted))
        {
            self.failed.set(true);
        }
        result
    }

    pub(in crate::storage) fn failed(&self) -> bool {
        self.failed.get()
    }

    /// Call this before the first DDL. The transaction then stores nothing.
    pub(super) fn mark_ddl(&self) {
        self.ddl.set(true);
    }

    fn compiled(&self, tx: &Transaction<'_>) -> rusqlite::Result<Arc<Compiled>> {
        if tx.is_autocommit() {
            return Err(function_error("invalid SQL transaction"));
        }
        let version = tx
            .prepare_cached("PRAGMA main.schema_version")?
            .query_one([], |row| row.get(0))
            .map(SchemaVersion)?;
        // SQLite compares the schema cookie only when a statement runs (`OP_Transaction`), not in
        // `PRAGMA schema_version` and not at prepare. Without this, the check of a program could
        // read one from before a change of the indexes, and `run_statement`, which reads the
        // column names before the first step, would give a wrong result after a change of columns.
        tx.prepare_cached("SELECT 1 FROM main.sqlite_schema WHERE 0")?
            .exists([])?;
        if self.ddl.get() {
            return Compiled::read(tx, version);
        }
        if let Some(stored) = self.store.get(version)? {
            return Ok(stored);
        }
        let compiled = Compiled::read(tx, version)?;
        // A write transaction can hold DDL that another `SchemaTx` marked.
        if !self.no_ddl && tx.transaction_state(Some("main"))? == TransactionState::Write {
            return Ok(compiled);
        }
        let (stored, replaced) = self.store.lock()?.insert(compiled);
        drop(replaced);
        Ok(stored)
    }
}
