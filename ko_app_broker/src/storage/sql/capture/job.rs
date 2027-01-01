use crate::TableName;
use crate::storage::hooks::Transaction;
use std::{collections::BTreeMap, sync::Arc, time::Duration};

use ko_wire::protocol::tools::{Service, data::Rows};

use super::super::{
    Mode, QueryContext, QueryError, QueryResult, Statement,
    query::{batch_budget, statement_budget},
    schema::{Table, verify_owner},
    store::Compiled,
};
use super::{
    Access, CapturePhase, Changes, Charge, Recorded,
    reused::{Callback, Manifest, Method, Recording, projection},
};
use crate::storage::{Database, TxnFailure, cancel::Cancel, function_error, watch::Registry};

#[cfg(test)]
use super::super::{execute_batch_checked, execute_checked};
#[cfg(test)]
use super::{CaptureStrategy, begin_capture, finish_capture, install_baseline};

pub(in crate::storage) struct Observer<'a>(Option<&'a mut dyn FnMut(CapturePhase)>);

impl std::fmt::Debug for Observer<'_> {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Observer")
            .field("enabled", &self.0.is_some())
            .finish()
    }
}

impl<'a> Observer<'a> {
    pub(in crate::storage) const OFF: Self = Self(None);

    #[cfg(test)]
    pub(in crate::storage) fn timed(observe: &'a mut dyn FnMut(CapturePhase)) -> Self {
        Self(Some(observe))
    }

    fn emit(&mut self, phase: CapturePhase) {
        if let Some(observe) = self.0.as_deref_mut() {
            observe(phase);
        }
    }
}

#[derive(Debug)]
pub(in crate::storage) struct WriteResult<T> {
    pub(in crate::storage) value: T,
    pub(in crate::storage) capture: Option<(Changes, Charge)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(in crate::storage) enum Plan {
    #[cfg(test)]
    Keys(CaptureStrategy),
    #[default]
    Projected,
}

#[derive(Debug)]
pub(in crate::storage) enum WriteError<E> {
    Transaction(rusqlite::Error),
    Owner(rusqlite::Error),
    Query(QueryError),
    InvalidInput,
    Preflight(E),
}

impl Database {
    pub(in crate::storage) fn sealed_write<T, E>(
        &mut self,
        budget: Duration,
        actor: &Service,
        registry: &mut Registry,
        job: (Plan, Option<Write<'_>>),
        mut phase: Observer<'_>,
        preflight: impl FnOnce(Vec<QueryResult>) -> Result<T, E>,
    ) -> Result<WriteResult<T>, TxnFailure<WriteError<E>>> {
        let id = self.id();
        let schema = self.store.schema.transaction();
        let cancel = self.store.cancel.clone();
        phase.emit(CapturePhase::Entry);
        let result = self
            .store
            .checked_capture_transaction(budget, |tx, capture| {
                let compiled = schema.load(tx).map_err(WriteError::Transaction)?;
                if compiled.database != id {
                    return Err(WriteError::Transaction(function_error(
                        "SQL database identity changed",
                    )));
                }
                verify_owner(tx, actor).map_err(WriteError::Owner)?;
                let (plan, write) = job;
                let write = write.ok_or(WriteError::InvalidInput)?;
                let WriteResult { value, capture } = capture
                    .write(tx, &compiled, plan, registry, (write, &cancel), &mut phase)
                    .map_err(WriteError::Query)?;
                let value = preflight(value).map_err(WriteError::Preflight)?;
                Ok(WriteResult { value, capture })
            });
        if schema.failed() {
            registry.invalidate();
        }
        if result.is_ok() {
            phase.emit(CapturePhase::Committed);
        }
        result
    }
}

#[derive(Debug, Default)]
pub(in crate::storage) struct CaptureState {
    manifest: Option<Arc<Manifest>>,
    callback: Option<Callback>,
    /// The `temp.schema_version` at which `manifest` passed a check that ended in a commit.
    trusted: Option<i64>,
    /// The version that the commit check of the running transaction saw.
    passed: Option<i64>,
}

#[derive(Debug)]
pub(in crate::storage) struct CaptureTxn<'state> {
    state: &'state mut CaptureState,
    pending: Option<Arc<Manifest>>,
}

fn verify_empty(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.query_one(
        "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM temp.sqlite_schema)",
        [],
        |_| Ok(()),
    )
}

fn temp_version(tx: &Transaction<'_>) -> rusqlite::Result<i64> {
    tx.prepare_cached("PRAGMA temp.schema_version")?
        .query_one([], |row| row.get(0))
}

impl CaptureState {
    pub(in crate::storage) fn transaction(
        &mut self,
        tx: &Transaction<'_>,
    ) -> rusqlite::Result<CaptureTxn<'_>> {
        if let Some(manifest) = self.manifest.clone() {
            self.check(tx, &manifest)?;
        }
        if let Some(callback) = &self.callback {
            callback.verify_idle()?;
        }
        Ok(CaptureTxn {
            pending: self.manifest.clone(),
            state: self,
        })
    }

    /// The full check reads each trigger of each table. It is not necessary when this
    /// installation is the trusted one and `temp` did not change since then. The
    /// heap method also has rows to check.
    fn check(&mut self, tx: &Transaction<'_>, manifest: &Arc<Manifest>) -> rusqlite::Result<i64> {
        let trusted = self.trusted.take();
        let version = temp_version(tx)?;
        let installed = self
            .manifest
            .as_ref()
            .is_some_and(|installed| Arc::ptr_eq(installed, manifest));
        if !(installed && manifest.method == Method::Rust && trusted == Some(version)) {
            manifest.verify_idle(tx)?;
        }
        self.trusted = trusted.filter(|_| installed);
        Ok(version)
    }

    fn resume(&mut self, pending: Option<Arc<Manifest>>) -> CaptureTxn<'_> {
        CaptureTxn {
            state: self,
            pending,
        }
    }
}

/// The capture of a transaction which spans several statements and jobs.
#[derive(Debug, Default)]
pub(in crate::storage) struct PinnedCapture {
    pending: Option<Arc<Manifest>>,
    recording: Option<Recording>,
    wrote: bool,
    /// A write statement ran, also one that changed no row, which `wrote` does not count.
    write_ran: bool,
}

impl PinnedCapture {
    pub(in crate::storage) fn open(
        state: &mut CaptureState,
        tx: &Transaction<'_>,
    ) -> rusqlite::Result<Self> {
        let pending = state.transaction(tx)?.pending;
        if pending.is_none() {
            verify_empty(tx)?;
        }
        Ok(Self {
            pending,
            recording: None,
            wrote: false,
            write_ran: false,
        })
    }

    /// Whether a statement of this transaction changed a row.
    pub(in crate::storage) fn wrote(&self) -> bool {
        self.wrote
    }

    /// Runs `work` under the capture of this transaction.
    pub(in crate::storage) fn run<T>(
        &mut self,
        state: &mut CaptureState,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        registry: &Registry,
        work: impl FnOnce(&QueryContext<'_, '_>, &mut bool) -> Result<T, QueryError>,
    ) -> Result<T, QueryError> {
        let tables = &compiled.schema.tables;
        let mut capture = state.resume(self.pending.take());
        let result = (|| {
            if self.recording.is_none() {
                // A source table needs the ids of its changes, also without a watch.
                if (registry.has_watches() || compiled.schema.sources) && !self.wrote {
                    // The registry can name tables which are newer than this snapshot.
                    let mut specs = registry.capture_projection();
                    specs.retain(|recorded| tables.contains_key(&recorded.spec.name));
                    let projection = projection(tx, tables, specs).map_err(QueryError::Storage)?;
                    let manifest = capture
                        .install(tx, tables, Some((Method::Rust, projection)))
                        .map_err(QueryError::Storage)?;
                    if let Some(manifest) = manifest {
                        let callback = capture.callback(tx).map_err(QueryError::Storage)?;
                        let armed = callback
                            .arm(manifest, registry.allowance())
                            .map_err(QueryError::Storage)?;
                        self.recording = Some(armed.suspend().map_err(QueryError::Storage)?);
                    }
                } else {
                    capture.uninstall(tx).map_err(QueryError::Storage)?;
                }
            }
            let access = match (&self.recording, &capture.pending) {
                (Some(_), Some(manifest)) => Access::Reused(manifest.clone()),
                _ => Access::Baseline(None),
            };
            let query =
                QueryContext::with_capture(tx, compiled, access).map_err(QueryError::Storage)?;
            let armed = match self.recording.take() {
                Some(recording) => Some(
                    capture
                        .callback(tx)
                        .and_then(|callback| callback.resume(recording))
                        .map_err(QueryError::Storage)?,
                ),
                None => None,
            };
            // Counted after the trigger install: its DDL is not a write of the service.
            let changes = tx.total_changes();
            let result = work(&query, &mut self.write_ran)?;
            self.wrote |= tx.total_changes() > changes;
            if let Some(armed) = armed {
                self.recording = Some(armed.suspend().map_err(QueryError::Storage)?);
            }
            Ok(result)
        })();
        self.pending = capture.pending;
        result
    }

    /// Call this before COMMIT.
    pub(in crate::storage) fn finish(
        &mut self,
        state: &mut CaptureState,
        tx: &Transaction<'_>,
    ) -> rusqlite::Result<Option<(Changes, Charge)>> {
        let changes = self.recording.take().map(Recording::finish).transpose()?;
        state.resume(self.pending.clone()).verify_commit(tx)?;
        Ok(changes)
    }

    pub(in crate::storage) fn complete(
        self,
        state: &mut CaptureState,
        committed: bool,
    ) -> rusqlite::Result<()> {
        state.resume(self.pending).complete(committed)
    }
}

#[derive(Debug, Clone, Copy)]
pub(in crate::storage) enum Write<'a> {
    One(&'a Statement),
    Batch(&'a [Statement]),
    /// `rows` of a source table.
    Rows(&'a Service, &'a Rows),
}

impl Write<'_> {
    #[cfg(test)]
    fn baseline(self, tx: &Transaction<'_>) -> Result<Vec<QueryResult>, QueryError> {
        match self {
            Self::One(statement) => {
                execute_checked(tx, statement, Mode::Execute).map(|result| vec![result])
            }
            Self::Batch(statements) => execute_batch_checked(tx, statements),
            Self::Rows(actor, rows) => QueryContext::new(tx)
                .map_err(QueryError::Storage)?
                .write_rows(actor, rows, &Cancel::new())
                .map(|()| Vec::new()),
        }
    }

    /// Runs it as a command of a transaction. `written` says whether one before it wrote.
    pub(in crate::storage) fn run_in_transaction(
        self,
        query: &QueryContext<'_, '_>,
        written: &mut bool,
        cancel: &Cancel,
    ) -> Result<Vec<QueryResult>, QueryError> {
        let mut bytes = match self {
            Self::One(statement) => {
                let result = query.run_in_transaction(statement, written)?;
                return Ok(vec![result]);
            }
            Self::Batch(statements) => batch_budget(statements)?,
            Self::Rows(..) => {
                *written = true;
                0
            }
        };
        self.checked(query, &mut bytes, cancel)
    }

    fn checked(
        self,
        query: &QueryContext<'_, '_>,
        bytes: &mut usize,
        cancel: &Cancel,
    ) -> Result<Vec<QueryResult>, QueryError> {
        match self {
            Self::One(statement) => query
                .run(statement, Mode::Execute, bytes)
                .map(|result| vec![result]),
            Self::Batch(statements) => query.run_batch(statements, bytes, cancel),
            Self::Rows(actor, rows) => query.write_rows(actor, rows, cancel).map(|()| Vec::new()),
        }
    }
}

impl CaptureTxn<'_> {
    pub(in crate::storage) fn verify_commit(
        &mut self,
        tx: &Transaction<'_>,
    ) -> rusqlite::Result<()> {
        if let Some(callback) = &self.state.callback {
            callback.verify_idle()?;
        }
        self.state.passed = match &self.pending {
            Some(manifest) => Some(self.state.check(tx, manifest)?),
            None => {
                verify_empty(tx)?;
                None
            }
        };
        Ok(())
    }

    pub(in crate::storage) fn complete(self, committed: bool) -> rusqlite::Result<()> {
        if let Some(callback) = &self.state.callback {
            callback.after_transaction()?;
        }
        let passed = self.state.passed.take();
        if committed {
            self.state.manifest = self.pending;
            self.state.trusted = passed;
        } else {
            self.state.trusted = None;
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

    fn callback(&mut self, db: &rusqlite::Connection) -> rusqlite::Result<&Callback> {
        if self.state.callback.is_none() {
            self.state.callback = Some(Callback::register(db)?);
        }
        self.state
            .callback
            .as_ref()
            .ok_or_else(|| crate::storage::function_error("missing SQL capture callback"))
    }

    fn install(
        &mut self,
        tx: &Transaction<'_>,
        tables: &BTreeMap<TableName, Table>,
        wanted: Option<(Method, BTreeMap<TableName, Recorded>)>,
    ) -> rusqlite::Result<Option<Arc<Manifest>>> {
        if self.pending.as_ref().is_some_and(|manifest| {
            !wanted.as_ref().is_some_and(|(method, projection)| {
                manifest.matches(*method, tables.keys(), projection)
            })
        }) {
            self.uninstall(tx)?;
        }
        let Some((method, projection)) = wanted else {
            return Ok(None);
        };
        if self.pending.is_none() {
            // All tables, not only watched ones: a watch can open before a long transaction commits.
            let sources = tables.keys().cloned().collect();
            self.pending = Some(Manifest::install(tx, method, sources, projection)?);
        }
        Ok(self.pending.clone())
    }

    fn write(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        plan: Plan,
        registry: &mut Registry,
        (write, cancel): (Write<'_>, &Cancel),
        phase: &mut Observer<'_>,
    ) -> Result<WriteResult<Vec<QueryResult>>, QueryError> {
        use CapturePhase::*;
        #[cfg(test)]
        use CaptureStrategy::*;
        let watched = registry.has_watches();
        let sample = |registry: &mut Registry| {
            if watched {
                registry.sample(tx, compiled).map_err(|error| {
                    registry.invalidate();
                    QueryError::Storage(error)
                })?;
            }
            Ok(())
        };
        #[cfg(test)]
        if plan == Plan::Keys(PerWrite) {
            self.uninstall(tx).map_err(QueryError::Storage)?;
            phase.emit(Checked);
            sample(registry)?;
            phase.emit(Sampled);
            if watched {
                begin_capture(tx).map_err(QueryError::Storage)?;
            }
            phase.emit(Armed);
            let results = write.baseline(tx)?;
            phase.emit(Executed);
            let changes = watched
                .then(|| finish_capture(tx))
                .transpose()
                .map_err(QueryError::Storage)?;
            phase.emit(Finished);
            return Ok(WriteResult {
                value: results,
                capture: changes.map(|changes| (changes, registry.allowance().charge())),
            });
        }

        let mut bytes = match write {
            Write::One(statement) => statement_budget(statement)?,
            Write::Batch(statements) => batch_budget(statements)?,
            Write::Rows(..) => 0,
        };
        let tables = &compiled.schema.tables;
        if self.pending.is_none() {
            verify_empty(tx).map_err(QueryError::Storage)?;
        }
        phase.emit(Checked);
        sample(registry)?;
        phase.emit(Sampled);
        let method = match (watched, plan) {
            (true, Plan::Projected) => Some(Method::Rust),
            #[cfg(test)]
            (true, Plan::Keys(PersistentHeap)) => Some(Method::Heap),
            #[cfg(test)]
            (true, Plan::Keys(PersistentRust)) => Some(Method::Rust),
            _ => None,
        };
        let projection = if watched && plan == Plan::Projected {
            projection(tx, tables, registry.capture_projection()).map_err(QueryError::Storage)?
        } else {
            Default::default()
        };
        let manifest = self
            .install(tx, tables, method.map(|method| (method, projection)))
            .map_err(QueryError::Storage)?;
        if let (Some(method), Some(manifest)) = (method, manifest) {
            let query = QueryContext::with_capture(tx, compiled, Access::Reused(manifest.clone()))
                .map_err(QueryError::Storage)?;
            let (results, captured) = match method {
                Method::Heap => {
                    manifest.arm_heap(tx).map_err(QueryError::Storage)?;
                    phase.emit(Armed);
                    let results = write.checked(&query, &mut bytes, cancel)?;
                    phase.emit(Executed);
                    let changes = manifest.finish_heap(tx).map_err(QueryError::Storage)?;
                    (results, (changes, registry.allowance().charge()))
                }
                Method::Rust => {
                    let callback = self.callback(tx).map_err(QueryError::Storage)?;
                    let armed = callback
                        .arm(manifest, registry.allowance())
                        .map_err(QueryError::Storage)?;
                    phase.emit(Armed);
                    let results = write.checked(&query, &mut bytes, cancel)?;
                    phase.emit(Executed);
                    (results, armed.finish().map_err(QueryError::Storage)?)
                }
            };
            phase.emit(Finished);
            return Ok(WriteResult {
                value: results,
                capture: Some(captured),
            });
        }
        #[cfg(test)]
        let accessors = watched
            .then(|| install_baseline(tx, tables))
            .transpose()
            .map_err(QueryError::Storage)?;
        #[cfg(not(test))]
        let accessors = None;
        let query = QueryContext::with_capture(tx, compiled, Access::Baseline(accessors))
            .map_err(QueryError::Storage)?;
        phase.emit(Armed);
        let results = write.checked(&query, &mut bytes, cancel)?;
        phase.emit(Executed);
        let changes = query.finish_baseline().map_err(QueryError::Storage)?;
        phase.emit(Finished);
        Ok(WriteResult {
            value: results,
            capture: changes.map(|changes| (changes, registry.allowance().charge())),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::{io::ErrorKind, time::Duration};

    use super::*;
    use crate::storage::hooks::Connection;
    use crate::storage::{TxnFailure, tests::Project};

    #[test]
    fn the_skip_of_the_trigger_check_needs_a_commit_of_the_installation() {
        let project = Project::new();
        let mut db = project.open();
        let budget = Duration::from_secs(8);
        db.store
            .transaction(budget, |tx| tx.execute("CREATE TABLE t (id TEXT)", []))
            .unwrap();
        let install = |db: &mut Database, commit: bool| {
            let mut seen = 0;
            let result = db.store.checked_capture_transaction(budget, |tx, capture| {
                capture.uninstall(tx)?;
                capture.pending = Some(Manifest::install(
                    tx,
                    Method::Rust,
                    vec!["t".into()],
                    Default::default(),
                )?);
                seen = temp_version(tx)?;
                if commit {
                    Ok(())
                } else {
                    Err(rusqlite::Error::QueryReturnedNoRows)
                }
            });
            assert_eq!(result.is_ok(), commit);
            seen
        };
        let first = install(&mut db, true);
        assert_eq!(db.store.capture.trusted, Some(first));
        let rolled_back = install(&mut db, false);
        assert_eq!(db.store.capture.trusted, None);
        let next = install(&mut db, true);
        assert_eq!(next, rolled_back);
        assert_eq!(db.store.capture.trusted, Some(next));
        db.store
            .connection
            .execute_batch(
                r#"CREATE TEMP TRIGGER rogue AFTER DELETE ON main.t BEGIN SELECT 1; END"#,
            )
            .unwrap();
        let result = db
            .store
            .checked_capture_transaction(budget, |_, _| Ok::<_, rusqlite::Error>(()));
        assert!(matches!(result, Err(TxnFailure::Storage(_))));
        assert_eq!(db.store.capture.trusted, None);
    }

    #[test]
    fn unfinished_rust_arm_blocks_commit_even_after_drop_with_no_rows() {
        let project = Project::new();
        let mut db = project.open();
        let budget = Duration::from_secs(8);
        let result = db.store.checked_capture_transaction(budget, |tx, capture| {
            let manifest = Manifest::install(tx, Method::Rust, Vec::new(), Default::default())?;
            capture.pending = Some(manifest.clone());
            let allowance = super::super::Allowance::new(1 << 20);
            drop(capture.callback(tx)?.arm(manifest, &allowance)?);
            Ok::<_, rusqlite::Error>(())
        });
        assert!(
            matches!(result, Err(TxnFailure::Storage(error)) if error.kind() == ErrorKind::InvalidData)
        );
        db.store.transaction(budget, |_| Ok(())).unwrap();
        db.close().unwrap();
    }

    #[test]
    fn reusable_heap_rewinds_saturated_log_to_savepoint() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        crate::storage::configure(&mut db, std::fs::File::open("/dev/urandom").unwrap()).unwrap();
        let mut connection = Connection::new(db).unwrap();
        let tx = connection.transaction().unwrap();
        tx.execute_batch(r#"CREATE TABLE "test.item" (id TEXT PRIMARY KEY NOT NULL) STRICT;"#)
            .unwrap();
        let manifest = Manifest::install(
            &tx,
            Method::Heap,
            vec!["test.item".into()],
            Default::default(),
        )
        .unwrap();
        manifest.arm_heap(&tx).unwrap();
        tx.execute_batch(
            r#"INSERT INTO "test.item" VALUES ('keep'); SAVEPOINT nested;
            WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 10001)
            INSERT INTO "test.item" SELECT CAST(i AS TEXT) FROM n;"#,
        )
        .unwrap();
        assert_eq!(
            super::super::read_log(&tx, |_| true).unwrap(),
            Changes::Reset
        );
        tx.execute_batch(
            r#"ROLLBACK TO nested; RELEASE nested; INSERT INTO "test.item" VALUES ('next');"#,
        )
        .unwrap();
        assert_eq!(
            manifest.finish_heap(&tx).unwrap().key_sets(),
            std::collections::BTreeMap::from([(
                "test.item".into(),
                std::collections::BTreeSet::from(["keep".into(), "next".into()])
            ),])
        );
        manifest.verify_idle(&tx).unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn poison_overrides_statement_rejection_and_blocks_next_job() {
        let project = Project::new();
        let mut db = project.open();
        let budget = Duration::from_secs(8);
        let result = db.store.checked_capture_transaction(budget, |tx, capture| {
            let manifest = Manifest::install(tx, Method::Rust, Vec::new(), Default::default())?;
            capture.pending = Some(manifest.clone());
            let allowance = super::super::Allowance::new(1 << 20);
            let _armed = capture.callback(tx)?.arm(manifest, &allowance)?;
            tx.query_one("SELECT koapp_capture_record(0, NULL, 'id')", [], |_| Ok(()))
        });
        assert!(
            matches!(result, Err(TxnFailure::Storage(error)) if error.kind() == ErrorKind::InvalidData)
        );
        assert_eq!(
            db.store.transaction(budget, |_| Ok(())).unwrap_err().kind(),
            ErrorKind::InvalidData
        );
        db.close().unwrap();
    }
}
