#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

//! The jobs that run on a read connection.

use std::fs::File;
use std::io;
use std::num::NonZeroU64;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use ko_sys::event::Wake;

use ko_wire::protocol::tools::{Service, data::Operation};
use rusqlite::{Connection, ErrorCode, Transaction};
use uuid::Uuid;

use super::child::Work;
use super::frame::Output;
use super::job::{self, Rejection};
use super::{Failure, Reply, invalid};
use crate::storage::worker::threads::{Outcome, Threads};
use crate::storage::{Files, cancel, cancel::Cancel, read_id, sql, sql_error};

/// A read thread without work ends after this time.
const IDLE: Duration = Duration::from_secs(60);
/// Kibibytes.
const PAGE_CACHE: i64 = -16 * 1024;

#[derive(Debug)]
pub(in crate::storage::worker) enum Read {
    /// The statements ran on the reader, so they only read.
    Rows(Output),
    /// The reply of a failed job.
    Failed(Output),
    /// The statement writes: the job goes to the storage thread.
    Writes(Work),
    Fatal(io::Error),
}

type Opener = Box<dyn Fn() -> io::Result<Connection> + Send + Sync + 'static>;

fn opener(files: Arc<Files>, database: Uuid) -> Opener {
    Box::new(move || open(&files, database).map_err(out_of_resources))
}

type Run = dyn Fn(&mut Connection, &Cancel, &dyn Fn(), Work) -> Read + Send + Sync;

/// The jobs that a reader found to only read, before their end.
type Reading = Arc<Mutex<Vec<NonZeroU64>>>;

/// The read threads of the storage process. Each result calls `wake`.
pub(in crate::storage::worker) struct Readers {
    threads: Threads<Read>,
    run: Arc<Run>,
    maximum: usize,
    reading: Reading,
    wake: Arc<Wake>,
}

impl std::fmt::Debug for Readers {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Readers").finish_non_exhaustive()
    }
}

impl Readers {
    pub(in crate::storage) fn new(
        files: Arc<Files>,
        schema: sql::SchemaStore,
        database: Uuid,
        wake: Arc<Wake>,
    ) -> Self {
        let maximum = thread::available_parallelism().map_or(4, |count| count.get().max(4));
        #[cfg(test)]
        injected::keep(&files);
        let open = opener(Arc::clone(&files), database);
        let run = move |db: &mut Connection, cancel: &Cancel, only_reads: &dyn Fn(), work| {
            run(db, cancel, (&files, &schema, database), only_reads, work)
        };
        Self {
            threads: Threads::new(open, Arc::clone(&wake), maximum, IDLE),
            run: Arc::new(run),
            maximum,
            reading: Arc::default(),
            wake,
        }
    }

    /// For a test that runs no read.
    #[cfg(test)]
    pub(in crate::storage::worker) fn unused(wake: Arc<Wake>) -> Self {
        Self {
            threads: Threads::new(
                || Err(io::ErrorKind::Unsupported.into()),
                Arc::clone(&wake),
                4,
                IDLE,
            ),
            run: Arc::new(|_, _, _, _| Read::Fatal(invalid())),
            maximum: 4,
            reading: Arc::default(),
            wake,
        }
    }

    pub(in crate::storage::worker) fn maximum(&self) -> usize {
        self.maximum
    }

    pub(in crate::storage::worker) fn start(&self, id: NonZeroU64, cancel: Cancel, work: Work) {
        let run = Arc::clone(&self.run);
        let (reading, wake) = (Arc::clone(&self.reading), Arc::clone(&self.wake));
        let only_reads = move || {
            reading
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(id);
            wake.wake();
        };
        self.threads.run(
            id,
            cancel,
            Box::new(move |db, cancel| run(db, cancel, &only_reads, work)),
        );
    }

    pub(in crate::storage::worker) fn take_reading(&self) -> Vec<NonZeroU64> {
        std::mem::take(&mut self.reading.lock().unwrap_or_else(PoisonError::into_inner))
    }

    pub(in crate::storage::worker) fn take(&self) -> Option<(NonZeroU64, Outcome<Read>)> {
        self.threads.take()
    }

    pub(in crate::storage::worker) fn stop(self) -> io::Result<()> {
        self.threads.stop()
    }
}

fn open(files: &Files, database: Uuid) -> io::Result<Connection> {
    #[cfg(test)]
    if let Some(code) = injected::take_open_error(&files.state) {
        return Err(io::Error::from_raw_os_error(code));
    }
    let db = files.connect(File::open("/dev/urandom")?)?;
    db.pragma_update(None, "cache_size", PAGE_CACHE)
        .map_err(sql_error)?;
    db.pragma_update(None, "query_only", true)
        .map_err(sql_error)?;
    let mode: String = db
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(sql_error)?;
    if mode != "wal" || read_id(&db).map_err(sql_error)? != Some(database) {
        return Err(invalid());
    }
    files.verify()?;
    Ok(db)
}

/// SQLite does not keep the error of the system, so this asks the system again.
fn out_of_resources(error: io::Error) -> io::Error {
    match File::open("/dev/null") {
        Err(system) => system,
        Ok(_) => error,
    }
}

/// Whether an open error can end when other work ends.
pub(in crate::storage::worker) fn can_retry(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::EMFILE | libc::ENFILE | libc::ENOMEM)
    )
}

pub(in crate::storage::worker) fn run(
    db: &mut Connection,
    cancel: &Cancel,
    (files, schema, database): (&Files, &sql::SchemaStore, Uuid),
    only_reads: &dyn Fn(),
    work: Work,
) -> Read {
    let Work::Job {
        sequence,
        peer,
        actor,
        op,
    } = work
    else {
        return Read::Fatal(invalid());
    };
    match query(
        db,
        cancel,
        (files, schema, database),
        only_reads,
        sequence,
        &actor,
        &op,
    ) {
        Ok(Some(output)) => Read::Rows(output),
        Ok(None) => Read::Writes(Work::Job {
            sequence,
            peer,
            actor,
            op,
        }),
        Err(Rejection::Job(kind)) => match super::child::error(sequence, kind) {
            Ok(output) => Read::Failed(output),
            Err(error) => Read::Fatal(error),
        },
        Err(Rejection::Fatal(error)) => Read::Fatal(error),
    }
}

/// `None` if the job writes.
fn query(
    db: &mut Connection,
    cancel: &Cancel,
    (files, schema, database): (&Files, &sql::SchemaStore, Uuid),
    only_reads: &dyn Fn(),
    sequence: NonZeroU64,
    actor: &Service,
    op: &Operation,
) -> Result<Option<Output>, Rejection> {
    files.verify().map_err(Rejection::Fatal)?;
    #[cfg(test)]
    if let Operation::Execute { statement } = op {
        assert_ne!(statement.sql, super::child::READ_PANIC, "the test panics");
        super::probe::started(&statement.sql);
    }
    let tx = db.transaction().map_err(job::storage)?;
    let schema = schema.transaction();
    let outcome = cancel::run(&tx, cancel, || {
        let compiled = job::verify(&tx, &schema, database, Some(actor))?;
        let (statements, batch) = match op {
            Operation::Execute { statement } => (std::slice::from_ref(statement), false),
            Operation::ExecuteBatch { statements } => (statements.as_slice(), true),
            _ => return Err(Rejection::Fatal(invalid())),
        };
        let statements = statements
            .iter()
            .cloned()
            .map(sql::Statement::try_from)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| Rejection::Job(Failure::Invalid))?;
        match read_only(&tx, &compiled, &statements, batch, only_reads) {
            Ok(rows) if batch => job::batch(rows).map(Some),
            Ok(rows) => job::executed(rows).map(Some),
            Err(error) => writes(error),
        }
    })
    .map_err(job::storage)?;
    drop(tx);
    files.verify().map_err(Rejection::Fatal)?;
    // A statement that the flag stopped has an error of its own.
    if cancel.interrupted() && !matches!(outcome, Err(Rejection::Fatal(_))) {
        return Err(Rejection::Job(Failure::Cancelled));
    }
    match outcome? {
        Some(outcome) => job::encode(sequence, outcome).map(Some),
        None => Ok(None),
    }
}

/// Runs the statements of a job while they only read. It calls `only_reads` when it knows
/// that each of them does, before the last one runs. The first one that writes ends the
/// job before its first step.
fn read_only(
    tx: &Transaction<'_>,
    compiled: &sql::Compiled,
    statements: &[sql::Statement],
    batch: bool,
    only_reads: &dyn Fn(),
) -> Result<Vec<sql::QueryResult>, sql::QueryError> {
    let mut unknown = statements.len();
    let query = sql::QueryContext::with(tx, compiled).map_err(sql::QueryError::Storage)?;
    query.run_prepared(statements, batch, &mut |readonly| {
        if !readonly {
            let code = rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_READONLY);
            return Err(rusqlite::Error::SqliteFailure(code, None));
        }
        unknown = unknown.saturating_sub(1);
        if unknown == 0 {
            only_reads();
        }
        Ok(())
    })
}

fn writes<T>(error: sql::QueryError) -> Result<Option<T>, Rejection> {
    let code = match &error {
        sql::QueryError::Statement(error) | sql::QueryError::Storage(error) => {
            error.sqlite_error_code()
        }
    };
    if code == Some(ErrorCode::ReadOnly) {
        Ok(None)
    } else {
        Err(job::query_error(error))
    }
}

/// A reply for a job that no reader ran.
pub(in crate::storage::worker) fn refused(sequence: NonZeroU64) -> io::Result<Output> {
    Output::record(&Reply::Error {
        sequence,
        kind: Failure::Busy,
    })
}

/// Errors for one worker of a test, by the state directory of its project.
#[cfg(test)]
pub(in crate::storage) mod injected {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex, Weak};

    use crate::storage::Files;

    static FILES: Mutex<BTreeMap<PathBuf, Weak<Files>>> = Mutex::new(BTreeMap::new());

    #[allow(clippy::unwrap_used)]
    pub(super) fn keep(files: &Arc<Files>) {
        FILES
            .lock()
            .unwrap()
            .insert(files.state.clone(), Arc::downgrade(files));
    }

    /// Whether the worker still holds its database files. Each read thread holds them until it
    /// closed its connection.
    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn holds_files(state: &Path) -> bool {
        FILES
            .lock()
            .unwrap()
            .get(state)
            .is_some_and(|files| files.strong_count() > 0)
    }

    static OPEN: Mutex<BTreeMap<PathBuf, i32>> = Mutex::new(BTreeMap::new());

    /// The next open of a read connection fails with this error of the system.
    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn fail_open(state: PathBuf, code: i32) {
        OPEN.lock().unwrap().insert(state, code);
    }

    #[allow(clippy::unwrap_used)]
    pub(super) fn take_open_error(state: &Path) -> Option<i32> {
        OPEN.lock().unwrap().remove(state)
    }
}
