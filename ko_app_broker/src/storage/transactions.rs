use std::collections::{BTreeSet, VecDeque};
use std::fs::File;
use std::io;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::Duration;

use ko_wire::protocol::tools::Message;
use ko_wire::protocol::tools::{Service, data};
use rusqlite::TransactionBehavior;
use uuid::Uuid;

use super::cancel::Cancel;
use super::hooks::{Connection, Transaction};
use super::watch::Registry;
pub(super) use super::worker::data::Failure;
use super::worker::data::job::{self, Rejection, Work};
use super::worker::data::{Command, Refused};
use super::{
    Database, DirectoryLock, commit as commit_statement, finish_transaction, invalid, read_id, sql,
    sql_error, with_cancel, with_deadline,
};
use crate::TableName;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Key(NonZeroU64);

impl Key {
    pub(super) fn new(value: NonZeroU64) -> Self {
        Self(value)
    }
}

/// The one connection of write transactions: the write lock permits one at a time.
#[derive(Debug)]
pub(super) struct Pool {
    database_id: Uuid,
    schema: sql::SchemaStore,
    connection: Connection,
    capture: sql::CaptureState,
    poisoned: bool,
    lock: Arc<DirectoryLock>,
}

impl Pool {
    pub(super) fn open(database: &mut Database) -> io::Result<Self> {
        let database_id = database.id();
        let files = &mut database.store.files;
        files.require_no_pool()?;
        let connection = files.connect(File::open("/dev/urandom")?)?;
        connection
            .pragma_update(None, "cache_size", -16 * 1024)
            .map_err(sql_error)?;
        let deadline = crate::ipc::until(Duration::from_secs(8))?;
        let check = with_deadline(&connection, deadline, || {
            let mode: String = connection
                .pragma_query_value(None, "journal_mode", |row| row.get(0))
                .map_err(sql_error)?;
            if mode != "wal" || read_id(&connection).map_err(sql_error)? != Some(database_id) {
                return Err(invalid("invalid transaction database"));
            }
            Ok(())
        });
        files.verify()?;
        check?;
        Ok(Self {
            database_id,
            schema: database.store.schema.clone(),
            connection,
            capture: sql::CaptureState::default(),
            poisoned: false,
            lock: Arc::clone(&files.directory),
        })
    }

    #[cfg(test)]
    pub(super) fn connection(&self) -> &Connection {
        &self.connection
    }

    pub(super) fn slots(&mut self) -> Slots<'_> {
        Slots {
            database_id: self.database_id,
            schema: &self.schema,
            lock: &self.lock,
            connection: &self.connection,
            capture: &mut self.capture,
            active: None,
            expired: BTreeSet::new(),
            message: None,
            poisoned: &mut self.poisoned,
        }
    }

    pub(super) fn close(self) -> io::Result<()> {
        self.connection.close().map_err(sql_error)
    }
}

#[derive(Debug)]
pub(super) struct Slots<'pool> {
    database_id: Uuid,
    schema: &'pool sql::SchemaStore,
    lock: &'pool Arc<DirectoryLock>,
    connection: &'pool Connection,
    capture: &'pool mut sql::CaptureState,
    active: Option<Active<'pool>>,
    /// Transactions which ended for silence, until a job of them learns it.
    expired: BTreeSet<Key>,
    poisoned: &'pool mut bool,
    /// The text of the statement error of the last `execute`.
    message: Option<Message>,
}

#[derive(Debug)]
struct Active<'pool> {
    key: Key,
    tx: Transaction<'pool>,
    /// The schema of the snapshot of `tx`, which cannot change after the first read.
    compiled: Option<Arc<sql::Compiled>>,
    capture: Option<sql::PinnedCapture>,
    committed: bool,
    /// What wrote source tables.
    writes: Option<Writes>,
    /// The SQL part is over: the source tables go to their services.
    ending: Option<Ending>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Writes {
    /// A `rows` command ran.
    Rows,
    /// A statement wrote a source table.
    Sources,
}

#[derive(Debug)]
struct Ending {
    /// The transaction changed a table.
    wrote: bool,
    changes: Option<(sql::Changes, sql::Charge)>,
    /// The source tables which their services have yet to write.
    tables: VecDeque<TableName>,
}

impl<'pool> Slots<'pool> {
    fn clear(&mut self) -> io::Result<()> {
        let result = match self.active.take() {
            None => finish_transaction(self.connection, None),
            Some(active) => finish_transaction(self.connection, Some(active.tx)).and_then(|()| {
                match active.capture {
                    Some(capture) => capture
                        .complete(self.capture, active.committed)
                        .map_err(sql_error),
                    None => Ok(()),
                }
            }),
        };
        *self.poisoned |= result.is_err();
        result
    }

    pub(super) fn take_message(&mut self) -> Option<Message> {
        self.message.take()
    }

    pub(super) fn functions(&self) -> &'pool sql::Modules {
        self.connection.functions()
    }

    /// Whether the transaction of `key` is open.
    pub(super) fn holds(&self, key: Key) -> bool {
        self.active.as_ref().is_some_and(|active| active.key == key)
    }

    pub(super) fn active(&self) -> bool {
        self.active.is_some()
    }

    pub(super) fn begin(&mut self, database: &mut Database, key: Key) -> Job<()> {
        self.prepare(database)?;
        if self.active.is_some() {
            *self.poisoned = true;
            self.clear()?;
            return Err(invalid("a write transaction is already active"));
        }
        if !self.connection.is_autocommit() {
            return Err(invalid("transaction remains active"));
        }
        self.expired.remove(&key);
        let connection = self.connection;
        let result = convert(
            Transaction::new_unchecked(connection, TransactionBehavior::Immediate)
                .map_err(|error| Rejection::Fatal(sql_error(error)))
                .map(|tx| {
                    self.active = Some(Active {
                        key,
                        tx,
                        compiled: None,
                        capture: None,
                        committed: false,
                        writes: None,
                        ending: None,
                    });
                }),
        );
        self.complete(database, result, false)
    }

    #[cfg(test)]
    pub(super) fn execute(
        &mut self,
        database: &mut Database,
        registry: &Registry,
        key: Key,
        actor: &Service,
        statement: data::Statement,
    ) -> Job<data::Query> {
        let command = Command::Statement(statement);
        Ok(self
            .command(database, registry, key, actor, command)?
            .map(|outcome| match outcome {
                data::Outcome::Executed { result } => result,
                outcome => panic!("{outcome:?}"),
            }))
    }

    pub(super) fn command(
        &mut self,
        database: &mut Database,
        registry: &Registry,
        key: Key,
        actor: &Service,
        command: Command,
    ) -> Job<data::Outcome> {
        let statement;
        let (write, rows) = match &command {
            Command::Statement(command) => {
                let Ok(command) = sql::Statement::try_from(command.clone()) else {
                    return Ok(Err(Failure::Invalid));
                };
                statement = command;
                (sql::Write::One(&statement), false)
            }
            Command::Rows(rows) => (sql::Write::Rows(actor, rows), true),
        };
        self.run(database, registry, key, actor, write, |results| {
            let outcome = if rows {
                data::Outcome::Rows {}
            } else {
                job::executed(results)?
            };
            outcome
                .validate()
                .map_err(|_| Rejection::Job(Failure::Refused))?;
            Ok(outcome)
        })
    }

    pub(super) fn run<T>(
        &mut self,
        database: &mut Database,
        registry: &Registry,
        key: Key,
        actor: &Service,
        write: sql::Write<'_>,
        done: impl FnOnce(Vec<sql::QueryResult>) -> Work<T>,
    ) -> Job<T> {
        self.message = None;
        self.prepare(database)?;
        if self.expired.remove(&key) {
            return Ok(Err(Failure::Expired));
        }
        let cancel = database.store.cancel.clone();
        let Some(active) = self.active.as_mut().filter(|active| active.key == key) else {
            return Ok(Err(Failure::Refused));
        };
        let result = if cancel.is_cancelled() {
            Ok(Err(Failure::Cancelled))
        } else {
            let connection = self.connection;
            let capture = &mut *self.capture;
            let schema = (self.schema, self.database_id);
            let message = &mut self.message;
            let result = with_cancel(connection, &cancel, || {
                let result = execute(active, capture, schema, registry, actor, write, &cancel)
                    .and_then(done);
                if let Err(Rejection::Statement(_, text)) = &result {
                    *message = Some(text.clone());
                }
                convert(result)
            });
            result.map(|result| cancelled_if(cancel.interrupted(), result, &mut self.message))
        };
        self.complete(database, result, false)
    }

    /// Commits, unless a source table changed: then it gives the first change, and the
    /// transaction stays open until [`Self::settle`].
    pub(super) fn commit(
        &mut self,
        database: &mut Database,
        registry: &mut Registry,
        key: Key,
    ) -> Job<Option<sql::Change>> {
        self.message = None;
        self.prepare(database)?;
        if self.expired.remove(&key) {
            return Ok(Err(Failure::Expired));
        }
        let Some(active) = self.active.as_mut().filter(|active| active.key == key) else {
            return Ok(Err(Failure::Refused));
        };
        if active.ending.is_some() {
            return Ok(Err(Failure::Refused));
        }
        let mut wrote = false;
        let mut changes = None;
        if let Some(capture) = &mut active.capture {
            wrote = capture.wrote();
            changes = capture
                .finish(self.capture, &active.tx)
                .inspect_err(|_| registry.invalidate())
                .map_err(sql_error)?;
        }
        let tables = match (&active.compiled, active.writes) {
            (Some(compiled), Some(Writes::Sources)) => {
                sql::touched(compiled, changes.as_ref().map(|(changes, _)| changes))
            }
            _ => VecDeque::new(),
        };
        active.ending = Some(Ending {
            wrote,
            changes,
            tables,
        });
        self.next(database, registry, key)
    }

    /// The service answered for the last change.
    pub(super) fn settle(
        &mut self,
        database: &mut Database,
        registry: &mut Registry,
        key: Key,
        refused: Option<Refused>,
    ) -> Job<Option<sql::Change>> {
        self.message = None;
        self.prepare(database)?;
        if self.expired.remove(&key) {
            return Ok(Err(Failure::Expired));
        }
        if !self.holds(key) {
            return Ok(Err(Failure::Refused));
        }
        match refused {
            Some(Refused { kind, message }) => {
                self.message = message;
                self.complete(database, Ok(Err(kind)), true)
            }
            None => self.next(database, registry, key),
        }
    }

    /// Gives the next change for a service, or commits when none is left.
    fn next(
        &mut self,
        database: &mut Database,
        registry: &mut Registry,
        key: Key,
    ) -> Job<Option<sql::Change>> {
        let cancel = database.store.cancel.clone();
        let Some(active) = self.active.as_mut().filter(|active| active.key == key) else {
            return Ok(Err(Failure::Refused));
        };
        let Some(ending) = &mut active.ending else {
            return Ok(Err(Failure::Refused));
        };
        let connection = self.connection;
        let message = &mut self.message;
        let result = with_cancel(connection, &cancel, || {
            let result = (|| {
                while let Some(name) = ending.tables.pop_front() {
                    let Some(compiled) = &active.compiled else {
                        return Err(Rejection::Job(Failure::Refused));
                    };
                    let before = &database.store.connection;
                    let changes = ending.changes.as_ref().map(|(changes, _)| changes);
                    let change =
                        sql::collect(before, &active.tx, compiled, &name, changes, &cancel)
                            .map_err(job::query_error)?;
                    if change.is_some() {
                        return Ok(change);
                    }
                }
                Ok(None)
            })();
            if let Err(Rejection::Statement(_, text)) = &result {
                *message = Some(text.clone());
            }
            convert(result)
        });
        let result = result.map(|result| cancelled_if(cancel.interrupted(), result, message));
        if !matches!(result, Ok(Ok(None))) {
            return self.complete(database, result, false);
        }
        let wrote = ending.wrote;
        let changes = ending.changes.take();
        let result = database.store.files.verify().map(|()| {
            match commit_statement(self.connection, &database.store.files.state) {
                Ok(()) => {
                    active.committed = true;
                    Ok(None)
                }
                Err(None) => Err(Failure::Busy),
                Err(Some(_)) => Err(Failure::UnknownOutcome),
            }
        });
        let result = self.complete(database, result, true);
        match &result {
            Ok(Ok(_)) if wrote => match changes {
                Some((changes, _charge)) => registry.commit(changes),
                None => registry.commit(sql::Changes::Reset),
            },
            Ok(Err(Failure::UnknownOutcome)) | Err(_) => registry.invalidate(),
            Ok(_) => (),
        }
        result
    }

    /// Ends the transaction of `key` for silence: nothing of it is saved.
    pub(super) fn expire(&mut self, database: &mut Database, key: Key) -> io::Result<()> {
        self.prepare(database)?;
        if self.holds(key) {
            self.clear()?;
            self.expired.insert(key);
        }
        Ok(())
    }

    /// Nothing of the transaction of `key` is saved. A transaction which ended needs no rollback.
    pub(super) fn rollback(&mut self, database: &mut Database, key: Key) -> Job<()> {
        self.prepare(database)?;
        if self.expired.remove(&key) || !self.holds(key) {
            return Ok(Ok(()));
        }
        self.complete(database, Ok(Ok(())), true)
    }

    /// Commits or rolls back a transaction which asks no service. A commit gives whether it
    /// changed a table.
    #[cfg(test)]
    pub(super) fn end(
        &mut self,
        database: &mut Database,
        registry: &mut Registry,
        key: Key,
        commit: bool,
    ) -> Job<bool> {
        if !commit {
            return Ok(self.rollback(database, key)?.map(|()| false));
        }
        let wrote = self
            .active
            .as_ref()
            .filter(|active| active.key == key)
            .and_then(|active| active.capture.as_ref())
            .is_some_and(sql::PinnedCapture::wrote);
        Ok(self.commit(database, registry, key)?.map(|change| {
            assert!(change.is_none(), "a service has to write");
            wrote
        }))
    }

    /// Removes the capture triggers. Call it before a table goes away: SQLite cannot drop a
    /// trigger of this connection whose table another connection dropped.
    pub(super) fn release_capture(&mut self, database: &mut Database) -> io::Result<()> {
        self.prepare(database)?;
        if self.active.is_some() {
            return Err(invalid("a write transaction is still active"));
        }
        let result = (|| {
            let tx = Transaction::new_unchecked(self.connection, TransactionBehavior::Deferred)
                .map_err(sql_error)?;
            let mut capture = self.capture.transaction(&tx).map_err(sql_error)?;
            capture.uninstall(&tx).map_err(sql_error)?;
            capture.verify_commit(&tx).map_err(sql_error)?;
            tx.commit().map_err(sql_error)?;
            capture.complete(true).map_err(sql_error)
        })();
        *self.poisoned |= result.is_err();
        result
    }

    fn complete<T>(&mut self, database: &mut Database, result: Job<T>, ended: bool) -> Job<T> {
        let result = if ended || !matches!(result, Ok(Ok(_))) {
            let cleanup = self.clear();
            let paths = database.store.files.verify();
            cleanup.and(paths).and(result)
        } else if let Err(error) = database.store.files.verify() {
            self.clear().and(Err(error))
        } else {
            result
        };
        *self.poisoned |= result.is_err();
        result
    }

    fn prepare(&mut self, database: &mut Database) -> io::Result<()> {
        if *self.poisoned {
            return Err(invalid("transaction pool is unusable"));
        }
        let result = (|| {
            if !Arc::ptr_eq(self.lock, &database.store.files.directory)
                || database.id() != self.database_id
            {
                return Err(invalid("wrong database for transaction pool"));
            }
            database.store.files.verify()
        })();
        if result.is_err() {
            *self.poisoned = true;
            self.clear()?;
        }
        result
    }

    pub(super) fn abort_all(&mut self) -> io::Result<()> {
        self.clear()
    }
}

impl Drop for Slots<'_> {
    fn drop(&mut self) {
        let _ = self.abort_all();
    }
}

type Job<T> = io::Result<Result<T, Failure>>;

/// A failure of a job whose SQL the cancel flag stopped is `Cancelled`.
fn cancelled_if<T>(
    interrupted: bool,
    result: Result<T, Failure>,
    message: &mut Option<Message>,
) -> Result<T, Failure> {
    match result {
        Err(_) if interrupted => {
            *message = None;
            Err(Failure::Cancelled)
        }
        result => result,
    }
}

fn convert<T>(result: Work<T>) -> Job<T> {
    match result {
        Ok(value) => Ok(Ok(value)),
        Err(Rejection::Job(failure) | Rejection::Statement(failure, _)) => Ok(Err(failure)),
        Err(Rejection::Fatal(error)) => Err(error),
    }
}

fn execute(
    active: &mut Active<'_>,
    state: &mut sql::CaptureState,
    (schema, id): (&sql::SchemaStore, Uuid),
    registry: &Registry,
    actor: &Service,
    write: sql::Write<'_>,
    cancel: &Cancel,
) -> Work<Vec<sql::QueryResult>> {
    if active.ending.is_some() {
        return Err(Rejection::Job(Failure::Refused));
    }
    let tx = &active.tx;
    let compiled = match &active.compiled {
        Some(compiled) => {
            job::authorize(tx, actor)?;
            compiled
        }
        None => {
            let compiled = job::verify(tx, &schema.transaction_without_ddl(), id, Some(actor))?;
            active.compiled.insert(compiled)
        }
    };
    let rows = matches!(write, sql::Write::Rows(..));
    if rows && active.writes == Some(Writes::Sources) {
        return Err(job::query_error(sql::QueryError::Held));
    }
    let capture = match &mut active.capture {
        Some(capture) => capture,
        None => active
            .capture
            .insert(sql::PinnedCapture::open(state, tx).map_err(job::verified)?),
    };
    let take = if active.writes == Some(Writes::Rows) {
        sql::Sources::Stop
    } else {
        sql::Sources::Take
    };
    let (results, sources) = capture
        .run(state, tx, compiled, registry, |query, written| {
            query.source_writes.set(take);
            let results = write.run_in_transaction(query, written, cancel)?;
            Ok((results, query.source_writes.get() == sql::Sources::Taken))
        })
        .map_err(job::query_error)?;
    if rows {
        active.writes = Some(Writes::Rows);
    } else if sources {
        active.writes = Some(Writes::Sources);
    }
    Ok(results)
}

#[cfg(test)]
mod tests;
