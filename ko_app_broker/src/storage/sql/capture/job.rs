use std::sync::Arc;

use rusqlite::{Connection, Transaction};

use super::super::{
    Mode, QueryContext, QueryError, QueryResult, Statement, execute_batch_checked, execute_checked,
    query::{batch_budget, statement_budget},
    schema::tables,
};
use super::{
    Access, CapturePhase, CaptureStrategy, Changes, begin_capture, finish_baseline, finish_capture,
    install_baseline,
    reused::{Callback, Manifest, Method, projection},
};
use crate::storage::watch::{ProjectedRows, Registry};

#[derive(Debug)]
pub(in crate::storage) struct WriteResult {
    pub(in crate::storage) results: Vec<QueryResult>,
    pub(in crate::storage) changes: Option<Changes>,
    pub(in crate::storage) projected: ProjectedRows,
}

#[derive(Debug, Default)]
pub(in crate::storage) struct CaptureState {
    manifest: Option<Arc<Manifest>>,
    callback: Option<Callback>,
}

#[derive(Debug)]
pub(in crate::storage) struct CaptureTxn<'state> {
    state: &'state mut CaptureState,
    pending: Option<Arc<Manifest>>,
}

fn verify_layout(tx: &Transaction<'_>, manifest: Option<&Manifest>) -> rusqlite::Result<()> {
    if let Some(manifest) = manifest {
        manifest.verify_idle(tx)
    } else {
        tx.query_one("SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM temp.sqlite_schema)", [], |_| Ok(()))
    }
}

impl CaptureState {
    pub(in crate::storage) fn transaction(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<CaptureTxn<'_>> {
        if let Some(manifest) = self.manifest.as_deref() {
            manifest.verify_idle(tx)?;
        }
        if let Some(callback) = &self.callback {
            callback.verify_idle()?;
        }
        Ok(CaptureTxn { pending: self.manifest.clone(), state: self })
    }
}

#[derive(Debug, Clone, Copy)]
pub(in crate::storage) enum Write<'a> {
    One(&'a Statement),
    Batch(&'a [Statement]),
}

impl Write<'_> {
    fn baseline(self, tx: &Transaction<'_>) -> Result<Vec<QueryResult>, QueryError> {
        match self {
            Self::One(statement) => execute_checked(tx, statement, Mode::Execute).map(|result| vec![result]),
            Self::Batch(statements) => execute_batch_checked(tx, statements),
        }
    }

    fn checked(self, query: &QueryContext<'_, '_>, bytes: &mut usize) -> Result<Vec<QueryResult>, QueryError> {
        match self {
            Self::One(statement) => query.run(statement, Mode::Execute, bytes).map(|result| vec![result]),
            Self::Batch(statements) => query.run_batch(statements, bytes),
        }
    }
}

impl CaptureTxn<'_> {
    pub(in crate::storage) fn verify_commit(&self, tx: &Transaction<'_>) -> rusqlite::Result<()> {
        if let Some(callback) = &self.state.callback {
            callback.verify_idle()?;
        }
        verify_layout(tx, self.pending.as_deref())
    }

    pub(in crate::storage) fn complete(self, committed: bool) -> rusqlite::Result<()> {
        if let Some(callback) = &self.state.callback {
            callback.after_transaction()?;
        }
        if committed {
            self.state.manifest = self.pending;
        }
        Ok(())
    }

    pub(in crate::storage) fn uninstall(&mut self, tx: &Transaction<'_>) -> rusqlite::Result<()> {
        if let Some(manifest) = &self.pending {
            manifest.uninstall(tx)?;
            self.pending = None;
        }
        Ok(())
    }

    fn callback(&mut self, db: &Connection) -> rusqlite::Result<&Callback> {
        if self.state.callback.is_none() {
            self.state.callback = Some(Callback::register(db)?);
        }
        self.state.callback.as_ref().ok_or_else(|| crate::storage::function_error("missing SQL capture callback"))
    }

    pub(in crate::storage) fn write(
        &mut self,
        tx: &Transaction<'_>,
        strategy: CaptureStrategy,
        registry: &mut Registry,
        write: Write<'_>,
        phase: &mut impl FnMut(CapturePhase),
        projected: bool,
    ) -> Result<WriteResult, QueryError> {
        use CapturePhase::*;
        use CaptureStrategy::*;
        let watched = registry.has_watches();
        let sample = |registry: &mut Registry| {
            if watched {
                registry.sample(tx).map_err(|error| {
                    registry.invalidate();
                    QueryError::Storage(error)
                })?;
            }
            Ok(())
        };
        if strategy == PerWrite {
            self.uninstall(tx).map_err(QueryError::Storage)?;
            phase(Checked);
            sample(registry)?;
            phase(Sampled);
            if watched {
                begin_capture(tx).map_err(QueryError::Storage)?;
            }
            phase(Armed);
            let results = write.baseline(tx)?;
            phase(Executed);
            let changes = watched.then(|| finish_capture(tx)).transpose().map_err(QueryError::Storage)?;
            phase(Finished);
            return Ok(WriteResult { results, changes, projected: ProjectedRows::new() });
        }

        let mut bytes = match write {
            Write::One(statement) => statement_budget(statement)?,
            Write::Batch(statements) => batch_budget(statements)?,
        };
        let tables = tables(tx).map_err(QueryError::Storage)?;
        if self.pending.is_none() {
            verify_layout(tx, None).map_err(QueryError::Storage)?;
        }
        phase(Checked);
        sample(registry)?;
        phase(Sampled);
        let method = match (watched, strategy) {
            (true, PersistentHeap) => Some(Method::Heap),
            (true, PersistentRust) => Some(Method::Rust),
            _ => None,
        };
        let projection = if projected && method == Some(Method::Rust) {
            projection(tx, &tables, registry.capture_projection()).map_err(QueryError::Storage)?
        } else {
            Default::default()
        };
        if self.pending.as_ref().is_some_and(|manifest| {
            !method.is_some_and(|method| manifest.matches(method, tables.keys(), &projection))
        }) {
            self.uninstall(tx).map_err(QueryError::Storage)?;
        }
        if let Some(method) = method {
            let manifest = match self.pending.clone() {
                Some(manifest) => manifest,
                None => {
                    let manifest = Manifest::install(tx, method, tables.keys().cloned().collect(), projection).map_err(QueryError::Storage)?;
                    self.pending = Some(manifest.clone());
                    manifest
                }
            };
            let query = QueryContext::with_capture(tx, tables, Access::Reused(manifest.clone())).map_err(QueryError::Storage)?;
            let (results, changes, projected) = match method {
                Method::Heap => {
                    manifest.arm_heap(tx).map_err(QueryError::Storage)?;
                    phase(Armed);
                    let results = write.checked(&query, &mut bytes)?;
                    phase(Executed);
                    let changes = manifest.finish_heap(tx).map_err(QueryError::Storage)?;
                    (results, changes, ProjectedRows::new())
                }
                Method::Rust => {
                    let callback = self.callback(tx).map_err(QueryError::Storage)?;
                    let armed = callback.arm(manifest).map_err(QueryError::Storage)?;
                    phase(Armed);
                    let results = write.checked(&query, &mut bytes)?;
                    phase(Executed);
                    let (changes, projected) = armed.finish().map_err(QueryError::Storage)?;
                    (results, changes, projected)
                }
            };
            phase(Finished);
            return Ok(WriteResult { results, changes: Some(changes), projected });
        }
        let accessors = watched.then(|| install_baseline(tx, &tables)).transpose().map_err(QueryError::Storage)?;
        let query = QueryContext::with_capture(tx, tables, Access::Baseline(accessors.clone())).map_err(QueryError::Storage)?;
        phase(Armed);
        let results = write.checked(&query, &mut bytes)?;
        phase(Executed);
        let changes = accessors.as_ref().map(|names| finish_baseline(tx, query.tables(), names)).transpose().map_err(QueryError::Storage)?;
        phase(Finished);
        Ok(WriteResult { results, changes, projected: ProjectedRows::new() })
    }
}
