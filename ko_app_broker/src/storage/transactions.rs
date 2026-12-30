use std::fs::File;
use std::io;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ko_wire::protocol::tools::{Service, data};
use rusqlite::{Connection, Transaction, TransactionBehavior};
use uuid::Uuid;

use super::watch::Registry;
pub(super) use super::worker::data::Failure;
use super::worker::data::job::{self, Rejection, Work};
use super::{
    BUSY, Database, DirectoryLock, finish_transaction, invalid, read_id, sql, sql_error,
    with_deadline,
};

const CAPACITY: usize = 8;
pub(super) const LIFETIME: Duration = Duration::from_secs(30);
const OPERATION: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Key(NonZeroU64);

impl Key {
    pub(super) fn new(value: NonZeroU64) -> Self {
        Self(value)
    }
}

#[derive(Debug)]
pub(super) struct Pool {
    database_id: Uuid,
    schema: sql::SchemaStore,
    connections: Vec<(Connection, sql::CaptureState)>,
    poisoned: bool,
    lock: Arc<DirectoryLock>,
}

impl Pool {
    pub(super) fn open(database: &mut Database) -> io::Result<Self> {
        let database_id = database.id();
        let files = &mut database.store.files;
        files.require_no_pool()?;
        let mut connections = Vec::with_capacity(CAPACITY);
        for _ in 0..CAPACITY {
            let conn = files.connect(File::open("/dev/urandom")?)?;
            conn.pragma_update(None, "cache_size", -16 * 1024)
                .map_err(sql_error)?;
            let check = with_deadline(&conn, crate::ipc::until(OPERATION)?, || {
                let mode: String = conn
                    .pragma_query_value(None, "journal_mode", |row| row.get(0))
                    .map_err(sql_error)?;
                if mode != "wal" || read_id(&conn).map_err(sql_error)? != Some(database_id) {
                    return Err(invalid("invalid transaction database"));
                }
                Ok(())
            })?;
            files.verify()?;
            check?;
            connections.push((conn, sql::CaptureState::default()));
        }
        Ok(Self {
            database_id,
            schema: database.store.schema.clone(),
            connections,
            poisoned: false,
            lock: Arc::clone(&files.directory),
        })
    }

    #[cfg(test)]
    pub(super) fn connections(&self) -> impl Iterator<Item = &Connection> {
        self.connections.iter().map(|(connection, _)| connection)
    }

    pub(super) fn slots(&mut self) -> Slots<'_> {
        Slots {
            database_id: self.database_id,
            schema: &self.schema,
            lock: &self.lock,
            slots: self
                .connections
                .iter_mut()
                .map(|(connection, capture)| Slot {
                    connection,
                    capture,
                    active: None,
                })
                .collect(),
            poisoned: &mut self.poisoned,
        }
    }

    pub(super) fn close(self) -> io::Result<()> {
        let mut result = Ok(());
        for (conn, _) in self.connections {
            result = result.and(conn.close().map_err(|(_, error)| sql_error(error)));
        }
        result
    }
}

#[derive(Debug)]
pub(super) struct Slots<'pool> {
    database_id: Uuid,
    schema: &'pool sql::SchemaStore,
    lock: &'pool Arc<DirectoryLock>,
    slots: Vec<Slot<'pool>>,
    poisoned: &'pool mut bool,
}

#[derive(Debug)]
struct Slot<'pool> {
    connection: &'pool Connection,
    capture: &'pool mut sql::CaptureState,
    active: Option<Active<'pool>>,
}

#[derive(Debug)]
struct Active<'pool> {
    key: Key,
    deadline: Instant,
    tx: Transaction<'pool>,
    /// The schema of the snapshot of `tx`, which cannot change after the first read.
    compiled: Option<Arc<sql::Compiled>>,
    capture: Option<sql::PinnedCapture>,
    committed: bool,
}

impl Slot<'_> {
    fn clear(&mut self) -> io::Result<()> {
        let Some(active) = self.active.take() else {
            return finish_transaction(self.connection, None);
        };
        finish_transaction(self.connection, Some(active.tx))?;
        if let Some(capture) = active.capture {
            capture
                .complete(self.capture, active.committed)
                .map_err(sql_error)?;
        }
        Ok(())
    }
}

impl Slots<'_> {
    pub(super) fn begin(
        &mut self,
        database: &mut Database,
        key: Key,
        deadline: Instant,
    ) -> Job<()> {
        let now = Instant::now();
        self.prepare(database, now)?;
        if self.slots.iter().any(|slot| slot.matches(key)) {
            *self.poisoned = true;
            self.abort_all()?;
            return Err(invalid("duplicate active transaction key"));
        }
        if deadline <= now {
            return Ok(Err(Failure::Refused));
        }
        let Some(slot) = self.slots.iter_mut().find(|slot| slot.active.is_none()) else {
            return Ok(Err(Failure::Busy));
        };
        let deadline = deadline.min(now.checked_add(LIFETIME).unwrap_or(deadline));
        let connection = slot.connection;
        let result = bounded(connection, now, deadline, |budget| {
            if !connection.is_autocommit() {
                return Err(invalid("transaction remains active"));
            }
            if !budget.arm(connection)? {
                return Ok(Err(Failure::Refused));
            }
            let tx = match Transaction::new_unchecked(connection, TransactionBehavior::Deferred) {
                Ok(tx) => tx,
                Err(error) => return convert(Err(job::verified(error))),
            };
            slot.active = Some(Active {
                key,
                deadline,
                tx,
                compiled: None,
                capture: None,
                committed: false,
            });
            Ok(budget.check(()))
        });
        complete(database, slot, self.poisoned, result, false)
    }

    pub(super) fn execute(
        &mut self,
        database: &mut Database,
        registry: &Registry,
        key: Key,
        actor: &Service,
        statement: data::Statement,
    ) -> Job<data::Query> {
        let now = Instant::now();
        self.prepare(database, now)?;
        let Some(slot) = self.slots.iter_mut().find(|slot| slot.matches(key)) else {
            return Ok(Err(Failure::Refused));
        };
        let Some(active) = &mut slot.active else {
            return Err(invalid("missing transaction"));
        };
        let result = bounded(slot.connection, now, active.deadline, |budget| {
            convert(execute(
                active,
                slot.capture,
                (self.schema, self.database_id),
                registry,
                actor,
                statement,
                budget,
            ))
        });
        complete(database, slot, self.poisoned, result, false)
    }

    pub(super) fn end(
        &mut self,
        database: &mut Database,
        registry: &mut Registry,
        key: Key,
        commit: bool,
    ) -> Job<bool> {
        let mut changes = None;
        let result = self.finish(database, key, commit, &mut changes);
        match &result {
            Ok(Ok(true)) => match changes {
                Some((changes, _charge)) => registry.commit(changes),
                None => registry.commit(sql::Changes::Reset),
            },
            Ok(Err(Failure::UnknownOutcome)) | Err(_) => registry.invalidate(),
            Ok(_) => (),
        }
        result
    }

    fn finish(
        &mut self,
        database: &mut Database,
        key: Key,
        commit: bool,
        changes: &mut Option<(sql::Changes, sql::Charge)>,
    ) -> Job<bool> {
        let now = Instant::now();
        self.prepare(database, now)?;
        let Some(slot) = self.slots.iter_mut().find(|slot| slot.matches(key)) else {
            return Ok(if commit {
                Err(Failure::Refused)
            } else {
                Ok(false)
            });
        };
        let Some(active) = &mut slot.active else {
            return Err(invalid("missing transaction"));
        };
        let result = if commit {
            bounded(slot.connection, now, active.deadline, |budget| {
                let wrote = active
                    .capture
                    .as_ref()
                    .is_some_and(sql::PinnedCapture::wrote);
                if let Some(capture) = &mut active.capture {
                    *changes = capture
                        .finish(slot.capture, &active.tx)
                        .map_err(sql_error)?;
                }
                database.store.files.verify()?;
                if !budget.arm(slot.connection)? {
                    return Ok(Err(Failure::Refused));
                }
                match active.tx.execute_batch("COMMIT") {
                    Ok(()) if slot.connection.is_autocommit() => {
                        active.committed = true;
                        Ok(Ok(wrote))
                    }
                    Ok(()) => Err(invalid("transaction remains active after commit")),
                    Err(_) => Ok(Err(Failure::UnknownOutcome)),
                }
            })
        } else {
            Ok(Ok(false))
        };
        complete(database, slot, self.poisoned, result, true)
    }

    fn prepare(&mut self, database: &mut Database, now: Instant) -> io::Result<()> {
        if *self.poisoned {
            return Err(invalid("transaction pool is unusable"));
        }
        let result = (|| {
            if !Arc::ptr_eq(self.lock, &database.store.files.directory)
                || database.id() != self.database_id
            {
                return Err(invalid("wrong database for transaction pool"));
            }
            database.store.files.verify()?;
            self.expire(now)
        })();
        if result.is_err() {
            *self.poisoned = true;
            self.abort_all()?;
        }
        result
    }

    pub(super) fn abort_all(&mut self) -> io::Result<()> {
        self.clear_where(|_| true)
    }

    pub(super) fn expire(&mut self, now: Instant) -> io::Result<()> {
        self.clear_where(|active| active.deadline <= now)
    }

    fn clear_where(&mut self, matches: impl Fn(&Active<'_>) -> bool) -> io::Result<()> {
        let mut result = Ok(());
        for slot in &mut self.slots {
            if slot.active.as_ref().is_some_and(&matches) {
                result = result.and(slot.clear());
            }
        }
        *self.poisoned |= result.is_err();
        result
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.slots
            .iter()
            .filter_map(|slot| slot.active.as_ref().map(|active| active.deadline))
            .min()
    }
}

impl Slot<'_> {
    fn matches(&self, key: Key) -> bool {
        self.active.as_ref().is_some_and(|active| active.key == key)
    }
}

impl Drop for Slots<'_> {
    fn drop(&mut self) {
        let _ = self.abort_all();
    }
}

fn complete<T>(
    database: &mut Database,
    slot: &mut Slot<'_>,
    poisoned: &mut bool,
    result: Job<T>,
    ended: bool,
) -> Job<T> {
    let result = if ended || !matches!(result, Ok(Ok(_))) {
        let cleanup = slot.clear();
        let paths = database.store.files.verify();
        cleanup.and(paths).and(result)
    } else if let Err(error) = database.store.files.verify() {
        slot.clear().and(Err(error))
    } else {
        result
    };
    *poisoned |= result.is_err();
    result
}

type Job<T> = io::Result<Result<T, Failure>>;

fn convert<T>(result: Work<T>) -> Job<T> {
    match result {
        Ok(value) => Ok(Ok(value)),
        Err(Rejection::Job(failure)) => Ok(Err(failure)),
        Err(Rejection::Fatal(error)) => Err(error),
    }
}

#[derive(Debug)]
struct Budget(Instant);

impl Budget {
    fn arm(&self, connection: &Connection) -> io::Result<bool> {
        let left = self.0.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(false);
        }
        connection.busy_timeout(left.min(BUSY)).map_err(sql_error)?;
        Ok(true)
    }

    fn check<T>(&self, value: T) -> Result<T, Failure> {
        if Instant::now() >= self.0 {
            Err(Failure::Refused)
        } else {
            Ok(value)
        }
    }
}

fn bounded<T>(
    connection: &Connection,
    now: Instant,
    deadline: Instant,
    work: impl FnOnce(&Budget) -> Job<T>,
) -> Job<T> {
    let deadline = deadline.min(now.checked_add(OPERATION).unwrap_or(deadline));
    let budget = Budget(deadline);
    if !budget.arm(connection)? {
        return Ok(Err(Failure::Refused));
    }
    let result = with_deadline(connection, deadline, || work(&budget))?;
    connection.busy_timeout(BUSY).map_err(sql_error)?;
    result
}

fn execute(
    active: &mut Active<'_>,
    state: &mut sql::CaptureState,
    (schema, id): (&sql::SchemaStore, Uuid),
    registry: &Registry,
    actor: &Service,
    statement: data::Statement,
    budget: &Budget,
) -> Work<data::Query> {
    let tx = &active.tx;
    let compiled = match &active.compiled {
        Some(compiled) => {
            job::authorize(tx, actor)?;
            compiled
        }
        None => {
            let compiled = job::verify(tx, &schema.transaction(), id, Some(actor))?;
            active.compiled.insert(compiled)
        }
    };
    let statement =
        sql::Statement::try_from(statement).map_err(|_| Rejection::Job(Failure::Invalid))?;
    if !budget.arm(tx).map_err(Rejection::Fatal)? {
        return Err(Rejection::Job(Failure::Refused));
    }
    let capture = match &mut active.capture {
        Some(capture) => capture,
        None => active
            .capture
            .insert(sql::PinnedCapture::open(state, tx).map_err(job::verified)?),
    };
    let query = capture
        .run(state, tx, compiled, registry, &statement)
        .map_err(job::query_error)?
        .try_into()
        .map_err(|_| Rejection::Job(Failure::Refused))?;
    let outcome = data::Outcome::Executed { result: query };
    outcome
        .validate()
        .map_err(|_| Rejection::Job(Failure::Refused))?;
    let data::Outcome::Executed { result } = outcome else {
        return Err(Rejection::Fatal(invalid("unexpected transaction result")));
    };
    budget.check(result).map_err(Rejection::Job)
}

#[cfg(test)]
mod tests;
