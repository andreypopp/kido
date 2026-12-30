use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, Weak},
};

use rusqlite::Transaction;
use uuid::Uuid;

use super::super::function_error;
use super::{check_transaction, query, schema};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::storage) struct SchemaVersion(i64);

/// `Committed` says that the transaction ran no DDL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum SchemaState {
    Committed,
    Uncommitted,
}

#[derive(Debug)]
pub(super) struct Schema {
    /// The definitions have no title and no description.
    pub(super) tables: BTreeMap<String, schema::Table>,
    pub(super) non_ctes: BTreeSet<String>,
}

#[derive(Debug)]
pub(in crate::storage) struct Compiled {
    pub(in crate::storage) version: SchemaVersion,
    pub(in crate::storage) database: Uuid,
    pub(super) schema: Arc<Schema>,
}

impl Compiled {
    pub(super) fn read(
        tx: &Transaction<'_>,
        version: SchemaVersion,
    ) -> rusqlite::Result<Arc<Self>> {
        let database = check_transaction(tx)?;
        if SchemaStore::version(tx)? != version {
            return Err(function_error("SQL schema version changed"));
        }
        Ok(Arc::new(Self {
            version,
            database,
            schema: query::schema(tx, schema::tables(tx)?)?,
        }))
    }
}

/// The compiled schemas of one database, for all its connections.
#[derive(Debug, Default)]
pub(in crate::storage) struct SchemaStore(Mutex<Versions>);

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

    fn insert(&mut self, compiled: Arc<Compiled>) -> Arc<Compiled> {
        if let Some(stored) = self.get(compiled.version) {
            return stored;
        }
        match &self.newest {
            Some(newest) if newest.version > compiled.version => {
                self.older
                    .insert(compiled.version, Arc::downgrade(&compiled));
            }
            _ => {
                if let Some(previous) = self.newest.replace(compiled.clone()) {
                    self.older
                        .insert(previous.version, Arc::downgrade(&previous));
                }
            }
        }
        self.older.retain(|_, weak| weak.strong_count() > 0);
        compiled
    }
}

impl SchemaStore {
    pub(in crate::storage) fn version(tx: &Transaction<'_>) -> rusqlite::Result<SchemaVersion> {
        if tx.is_autocommit() {
            return Err(function_error("invalid SQL transaction"));
        }
        tx.prepare_cached("PRAGMA main.schema_version")?
            .query_one([], |row| row.get(0))
            .map(SchemaVersion)
    }

    /// `version` is the result of `Self::version` in the same transaction.
    pub(in crate::storage) fn load(
        &self,
        tx: &Transaction<'_>,
        version: SchemaVersion,
        state: SchemaState,
    ) -> rusqlite::Result<Arc<Compiled>> {
        let poisoned = |_| function_error("SQL schema store poisoned");
        if let Some(stored) = self.0.lock().map_err(poisoned)?.get(version) {
            return Ok(stored);
        }
        let compiled = Compiled::read(tx, version)?;
        Ok(match state {
            SchemaState::Committed => self.0.lock().map_err(poisoned)?.insert(compiled),
            SchemaState::Uncommitted => compiled,
        })
    }
}
