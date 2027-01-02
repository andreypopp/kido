#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

//! The jobs that run on a read connection.

use crate::storage::hooks::{Connection, Transaction};
use ko_wire::protocol::tools::Message;
use std::fs::File;
use std::io;
use std::num::NonZeroU64;
use std::ops::ControlFlow;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use ko_sys::event::Wake;

use ko_wire::protocol::tools::{
    Service,
    data::{self as wire, Operation},
};
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::{DropBehavior, ErrorCode, TransactionBehavior};
use uuid::Uuid;

use super::child::{Missing, ToStorage, Work};
use super::frame::Output;
use super::job::{self, Rejection};
use super::watches::Report;
use super::{Command, Failure, Reply, TxOp, TxResult, invalid};
use crate::storage::watch;
use crate::storage::worker::threads::{Outcome, Threads};
use crate::storage::{Files, cancel, cancel::Cancel, read_id, sql, sql_error};

/// A read thread without work ends after this time.
const IDLE: Duration = Duration::from_secs(60);
/// Kibibytes.
const PAGE_CACHE: i64 = -16 * 1024;
/// How often a reader that waits for the storage thread looks at its cancel flag.
const CANCEL_TICK: Duration = Duration::from_millis(20);

#[derive(Debug)]
pub(in crate::storage::worker) enum Read {
    /// The statements ran on the reader, so they only read.
    Rows(Output),
    /// The reply of a failed job. A read transaction of the job is rolled back.
    Failed(Output),
    /// The reply of a job that ended its read transaction.
    Ended(Output),
    /// The statement writes: the job goes to the storage thread.
    Writes(Work),
    /// The job calls a table function.
    Call(Box<Missing>),
    /// The thread that only classifies found no write, or a statement with an error, so
    /// the job waits for a reader.
    Classified(Work),
    Fatal(io::Error),
    /// The run of a watch is over. Its result went to the storage thread.
    RunEnded,
    /// The reader did not take the snapshot in time: the run starts again.
    Again(Work),
}

type Opener = Box<dyn Fn() -> io::Result<Connection> + Send + Sync + 'static>;

fn opener(files: Arc<Files>, database: Uuid) -> Opener {
    Box::new(move || {
        open(&files, database).map_err(|error| match files.verify() {
            Ok(()) => error,
            Err(changed) => changed,
        })
    })
}

type Run = dyn Fn(&mut Connection, &Cancel, &dyn Fn(), Work) -> Read + Send + Sync;

type Hold = dyn Fn(&mut Connection, &Cancel, Work) -> Read + Send + Sync;

type Classify = dyn Fn(&mut Connection, &Cancel, Work) -> Read + Send + Sync;

/// The jobs that a reader found to only read, before their end.
type Reading = Arc<Mutex<Vec<NonZeroU64>>>;

/// The read threads of the storage process. Each result calls `wake`.
pub(in crate::storage::worker) struct Readers {
    /// The compiled schemas, whose verdicts say where a job starts.
    schema: sql::SchemaStore,
    threads: Threads<Read>,
    /// One thread above the maximum, which only prepares statements.
    spare: Threads<Read>,
    run: Arc<Run>,
    hold: Arc<Hold>,
    classify: Arc<Classify>,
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
        storage: Sender<ToStorage>,
    ) -> Self {
        let maximum = thread::available_parallelism().map_or(6, |count| count.get().max(6));
        #[cfg(test)]
        injected::keep(&files);
        #[cfg(test)]
        let maximum = injected::maximum(&files.state).unwrap_or(maximum);
        let open = |wake: &Arc<Wake>, maximum| {
            let open = opener(Arc::clone(&files), database);
            Threads::new(open, Arc::clone(wake), maximum, IDLE)
        };
        let (threads, spare) = (open(&wake, maximum), open(&wake, 1));
        let verdicts = schema.clone();
        let classify = {
            let (files, schema) = (Arc::clone(&files), schema.clone());
            move |db: &mut Connection, cancel: &Cancel, work| {
                classify(db, cancel, (&files, &schema, database), work)
            }
        };
        let hold = {
            let (files, schema) = (Arc::clone(&files), schema.clone());
            move |db: &mut Connection, cancel: &Cancel, work| {
                held(db, cancel, (&files, &schema, database), work)
            }
        };
        let run = move |db: &mut Connection, cancel: &Cancel, only_reads: &dyn Fn(), work| {
            let database = (&*files, &schema, database);
            match work {
                Work::Run { actor, read } => watch_run(db, cancel, database, &storage, actor, read),
                work => run(db, cancel, database, only_reads, work),
            }
        };
        Self {
            schema: verdicts,
            threads,
            spare,
            run: Arc::new(run),
            hold: Arc::new(hold),
            classify: Arc::new(classify),
            maximum,
            reading: Arc::default(),
            wake,
        }
    }

    /// For a test that runs no read.
    #[cfg(test)]
    pub(in crate::storage::worker) fn unused(wake: Arc<Wake>, schema: sql::SchemaStore) -> Self {
        let threads = || {
            let open = || Err(io::ErrorKind::Unsupported.into());
            Threads::new(open, Arc::clone(&wake), 4, IDLE)
        };
        Self {
            schema,
            threads: threads(),
            spare: threads(),
            run: Arc::new(|_, _, _, _| Read::Fatal(invalid())),
            hold: Arc::new(|_, _, _| Read::Fatal(invalid())),
            classify: Arc::new(|_, _, _| Read::Fatal(invalid())),
            maximum: 4,
            reading: Arc::default(),
            wake,
        }
    }

    pub(in crate::storage::worker) fn readonly(&self, sql: &str) -> Option<bool> {
        self.schema.readonly(sql)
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

    /// Runs a job of a read transaction with its connection, which comes back with the result.
    /// `None` opens one.
    pub(in crate::storage::worker) fn start_held(
        &self,
        id: NonZeroU64,
        cancel: Cancel,
        connection: Option<Connection>,
        work: Work,
    ) {
        let hold = Arc::clone(&self.hold);
        self.threads.run_with(
            id,
            connection,
            cancel,
            Box::new(move |db, cancel| hold(db, cancel, work)),
        );
    }

    /// Finds out on the spare thread whether the statements of `work` write.
    pub(in crate::storage::worker) fn classify(&self, id: NonZeroU64, cancel: Cancel, work: Work) {
        let classify = Arc::clone(&self.classify);
        self.spare.run(
            id,
            cancel,
            Box::new(move |db, cancel| classify(db, cancel, work)),
        );
    }

    pub(in crate::storage::worker) fn take_reading(&self) -> Vec<NonZeroU64> {
        std::mem::take(&mut self.reading.lock().unwrap_or_else(PoisonError::into_inner))
    }

    pub(in crate::storage::worker) fn take(&self) -> Option<(NonZeroU64, Outcome<Read>)> {
        self.threads.take().or_else(|| self.spare.take())
    }

    pub(in crate::storage::worker) fn stop(self) -> io::Result<()> {
        let spare = self.spare.stop();
        self.threads.stop().and(spare)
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

/// Whether an open error can end when other work ends.
pub(in crate::storage::worker) fn can_retry(error: &io::Error) -> bool {
    // `sql_error` gives `CannotOpen` and `OutOfMemory` of SQLite this kind.
    error.kind() == io::ErrorKind::OutOfMemory
        || matches!(error.raw_os_error(), Some(libc::EMFILE | libc::ENFILE))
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
        rows,
    } = work
    else {
        return Read::Fatal(invalid());
    };
    let loaded = db.functions().load(rows.clone());
    let work = |op| Work::Job {
        sequence,
        peer,
        actor: actor.clone(),
        op,
        rows,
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
        Ok(None) => Read::Writes(work(op)),
        Err(Rejection::Fatal(error)) => Read::Fatal(error),
        Err(rejection) => match loaded.take_missing() {
            Some(call) => Read::Call(Box::new(Missing {
                work: work(op),
                call,
            })),
            None => failed(sequence, rejection),
        },
    }
}

fn classify(
    db: &mut Connection,
    cancel: &Cancel,
    database: (&Files, &sql::SchemaStore, Uuid),
    work: Work,
) -> Read {
    let Work::Job {
        sequence,
        peer,
        actor,
        op,
        rows,
    } = work
    else {
        return Read::Fatal(invalid());
    };
    let found = on_reader(db, cancel, database, &actor, |tx, compiled| {
        let (statements, batch) = statements(&op)?;
        let query = sql::QueryContext::with(tx, compiled)
            .map_err(|error| job::query_error(sql::QueryError::Storage(error)))?;
        match query.only_reads(&statements, batch, cancel) {
            Ok(reads) => Ok(Some(reads)),
            // The run of the job on a reader gives the error.
            Err(sql::QueryError::Statement(_)) => Ok(None),
            Err(error) => Err(job::query_error(error)),
        }
    });
    let work = Work::Job {
        sequence,
        peer,
        actor,
        op,
        rows,
    };
    match found {
        Ok(Some(false)) => Read::Writes(work),
        Ok(_) => Read::Classified(work),
        Err(rejection) => failed(sequence, rejection),
    }
}

fn ended(reply: io::Result<Output>) -> Read {
    match reply {
        Ok(output) => Read::Failed(output),
        Err(error) => Read::Fatal(error),
    }
}

fn failed(sequence: NonZeroU64, rejection: Rejection) -> Read {
    match rejection {
        Rejection::Job(kind) => ended(super::child::error(sequence, kind)),
        Rejection::Statement(kind, text) => ended(job::refusal(sequence, (kind, Some(text)))),
        Rejection::Fatal(error) => Read::Fatal(error),
    }
}

/// The open transaction of `db` as a value, which its drop does not end. The connection moves
/// between threads, so no value can stay with it: the authorizer makes its `BEGIN` do nothing.
fn resumed(db: &Connection) -> rusqlite::Result<Transaction<'_>> {
    let guard = db
        .hooks()
        .authorize(|context: AuthContext<'_>| match context.action {
            AuthAction::Transaction { .. } => Authorization::Ignore,
            _ => Authorization::Allow,
        });
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred);
    drop(guard);
    tx.map(|mut tx| {
        tx.set_drop_behavior(DropBehavior::Ignore);
        tx
    })
}

/// A job of a read transaction. The transaction stays open for `Rows`.
fn held(
    db: &mut Connection,
    cancel: &Cancel,
    (files, schema, database): (&Files, &sql::SchemaStore, Uuid),
    work: Work,
) -> Read {
    let Work::Tx { sequence, op, .. } = work else {
        return Read::Fatal(invalid());
    };
    let finished = |db: &Connection| {
        db.execute_batch("ROLLBACK").map_err(sql_error)?;
        files.verify()
    };
    let reply = |outcome| Output::record(&Reply::TxResult { sequence, outcome });
    let result = (|| {
        files.verify().map_err(Rejection::Fatal)?;
        if cancel.is_cancelled() && !matches!(op, TxOp::Commit | TxOp::Rollback) {
            return Err(Rejection::Job(Failure::Cancelled));
        }
        match op {
            TxOp::Begin { .. } => {
                let mut tx = db.transaction().map_err(job::storage)?;
                // The first read starts the snapshot.
                tx.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
                    row.get::<_, i64>(0)
                })
                .map_err(job::storage)?;
                tx.set_drop_behavior(DropBehavior::Ignore);
                drop(tx);
                reply(TxResult::Begun)
                    .map(Read::Rows)
                    .map_err(Rejection::Fatal)
            }
            TxOp::Execute {
                actor,
                command: Command::Statement(statement),
            } => {
                let tx = resumed(db).map_err(job::storage)?;
                let outcome = cancel::run(tx.hooks(), cancel, || {
                    query_held(&tx, cancel, schema, database, &actor, statement)
                });
                if cancel.interrupted() && !matches!(outcome, Err(Rejection::Fatal(_))) {
                    return Err(Rejection::Job(Failure::Cancelled));
                }
                let result = outcome?;
                files.verify().map_err(Rejection::Fatal)?;
                let outcome = wire::Outcome::Executed { result };
                reply(TxResult::Executed { outcome })
                    .map(Read::Rows)
                    .map_err(|_| Rejection::Job(Failure::Refused))
            }
            // A read transaction writes nothing.
            TxOp::Execute {
                command: Command::Rows(_),
                ..
            } => Err(Rejection::Job(Failure::Refused)),
            TxOp::Commit | TxOp::Rollback => {
                finished(db).map_err(Rejection::Fatal)?;
                let outcome = if matches!(op, TxOp::Commit) {
                    TxResult::Committed
                } else {
                    TxResult::RolledBack
                };
                reply(outcome).map(Read::Ended).map_err(Rejection::Fatal)
            }
        }
    })();
    match result {
        Ok(read) => read,
        Err(rejection) => {
            if !db.is_autocommit()
                && let Err(error) = finished(db)
            {
                return Read::Fatal(error);
            }
            failed(sequence, rejection)
        }
    }
}

fn query_held(
    tx: &Transaction<'_>,
    cancel: &Cancel,
    schema: &sql::SchemaStore,
    database: Uuid,
    actor: &Service,
    statement: wire::Statement,
) -> Result<wire::Query, Rejection> {
    let compiled = job::verify(tx, &schema.transaction(), database, Some(actor))?;
    let statement =
        sql::Statement::try_from(statement).map_err(|_| Rejection::Job(Failure::Invalid))?;
    #[cfg(test)]
    super::probe::started(&statement.sql);
    let query = sql::QueryContext::with(tx, &compiled)
        .map_err(|error| job::query_error(sql::QueryError::Storage(error)))?;
    let mut wrote = false;
    let statements = std::slice::from_ref(&statement);
    let rows = query.run_prepared(statements, true, cancel, &mut |readonly| {
        if readonly {
            return Ok(());
        }
        wrote = true;
        Err(rusqlite::Error::InvalidQuery)
    });
    let rows = match rows {
        Err(_) if wrote => {
            let text = "This transaction is readOnly and cannot write.";
            let text =
                Message::try_from(text.to_owned()).map_err(|_| Rejection::Fatal(invalid()))?;
            return Err(Rejection::Statement(Failure::Refused, text));
        }
        rows => rows.map_err(job::query_error)?,
    };
    let outcome = job::executed(rows)?;
    outcome
        .validate()
        .map_err(|_| Rejection::Job(Failure::Refused))?;
    match outcome {
        wire::Outcome::Executed { result } => Ok(result),
        _ => Err(Rejection::Fatal(invalid())),
    }
}

/// Runs `work` in a transaction of the reader, which `cancel` can stop.
fn on_reader<T>(
    db: &mut Connection,
    cancel: &Cancel,
    (files, schema, database): (&Files, &sql::SchemaStore, Uuid),
    actor: &Service,
    work: impl FnOnce(&Transaction<'_>, &sql::Compiled) -> Result<T, Rejection>,
) -> Result<T, Rejection> {
    files.verify().map_err(Rejection::Fatal)?;
    let schema = schema.transaction();
    let tx = db.transaction().map_err(job::storage)?;
    let outcome = cancel::run(tx.hooks(), cancel, || {
        let compiled = job::verify(&tx, &schema, database, Some(actor))?;
        work(&tx, &compiled)
    });
    drop(tx);
    files.verify().map_err(Rejection::Fatal)?;
    // A statement that the flag stopped has an error of its own.
    if cancel.interrupted() && !matches!(outcome, Err(Rejection::Fatal(_))) {
        return Err(Rejection::Job(Failure::Cancelled));
    }
    outcome
}

/// The run of a watch: it takes its snapshot while the storage thread runs no job, then runs
/// the query of the watch in it.
fn watch_run(
    db: &mut Connection,
    cancel: &Cancel,
    (files, schema, database): (&Files, &sql::SchemaStore, Uuid),
    storage: &Sender<ToStorage>,
    actor: Service,
    read: watch::Read,
) -> Read {
    let run = read.run;
    let report = |report| {
        // A storage thread that ended has no watch.
        let _ = storage.send(ToStorage::Report(run, report));
        Read::RunEnded
    };
    let fatal = |error| report(Report::Fatal(error));
    if let Err(error) = files.verify() {
        return fatal(error);
    }
    // Each start has channels of its own: nothing of an older one reaches the registry.
    let (go, started) = mpsc::sync_channel(1);
    let (acknowledge, acknowledged) = mpsc::sync_channel(0);
    let (credit, credits) = mpsc::channel();
    let snapshot = ToStorage::Snapshot {
        run,
        go,
        acknowledged,
        credit,
    };
    #[cfg(test)]
    hook::run(&read.statement.sql, hook::Phase::Go);
    if cancel.is_cancelled() || storage.send(snapshot).is_err() {
        return Read::RunEnded;
    }
    #[cfg(test)]
    super::probe::started(&format!("snapshot {}", read.statement.sql));
    let again = |read| {
        Read::Again(Work::Run {
            actor: actor.clone(),
            read,
        })
    };
    loop {
        match started.recv_timeout(CANCEL_TICK) {
            Ok(()) => break,
            Err(_) if cancel.is_cancelled() => return Read::RunEnded,
            Err(RecvTimeoutError::Timeout) => (),
            Err(RecvTimeoutError::Disconnected) => return again(read),
        }
    }
    let loaded = db.functions().load(read.rows.clone());
    let schema = schema.transaction();
    let outcome = (|| {
        let tx = db.transaction().map_err(job::storage)?;
        // The first read starts the snapshot.
        tx.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
            row.get::<_, i64>(0)
        })
        .map_err(job::storage)?;
        #[cfg(test)]
        hook::run(&read.statement.sql, hook::Phase::Acknowledge);
        if acknowledge.send(()).is_err() {
            return Ok(None);
        }
        let mut portions = Portions {
            storage,
            run,
            credits,
            free: PORTIONS,
            cancel,
            #[cfg(test)]
            sql: &read.statement.sql,
        };
        cancel::run(tx.hooks(), cancel, || {
            let compiled = job::verify(&tx, &schema, database, Some(&actor))?;
            #[cfg(test)]
            super::probe::started(&read.statement.sql);
            let context = sql::QueryContext::reading(&tx, &compiled)
                .map_err(|error| job::query_error(sql::QueryError::Storage(error)))?;
            let answer = context.watch(&read.statement).map_err(job::query_error)?;
            files.verify().map_err(Rejection::Fatal)?;
            #[cfg(test)]
            hook::run(&read.statement.sql, hook::Phase::Answer);
            if cancel.is_cancelled() {
                return Ok(());
            }
            let _ = storage.send(ToStorage::Report(run, Report::Answered(answer)));
            if read.scans.is_empty() {
                return Ok(());
            }
            scan(&context, &read, &mut portions)?;
            files.verify().map_err(Rejection::Fatal)
        })
        .map(Some)
    })();
    match outcome {
        _ if cancel.interrupted() && !matches!(outcome, Err(Rejection::Fatal(_))) => Read::RunEnded,
        Ok(None) => again(read),
        Ok(Some(())) => Read::RunEnded,
        Err(rejection) => match (rejection, loaded.take_missing()) {
            (Rejection::Fatal(error), _) => fatal(error),
            (_, Some(call)) => report(Report::Missing(call)),
            (Rejection::Statement(kind, text), None) => report(Report::Failed(kind, Some(text))),
            (Rejection::Job(kind), None) => report(Report::Failed(kind, None)),
        },
    }
}

/// The portions of one run which can wait for the storage thread.
const PORTIONS: u8 = 2;
/// The rows of the check statement in one portion end at the first of these two bounds.
const CHECK_ROWS: usize = 4_096;
const CHECK_BYTES: usize = 256 * 1024;

struct Portions<'a> {
    storage: &'a Sender<ToStorage>,
    run: watch::Run,
    credits: mpsc::Receiver<()>,
    free: u8,
    cancel: &'a Cancel,
    #[cfg(test)]
    sql: &'a str,
}

impl Portions<'_> {
    /// Waits for a credit. `Break`: the storage thread dropped the run, or it is cancelled.
    fn send(&mut self, report: Report) -> ControlFlow<()> {
        #[cfg(test)]
        if self.free == 0 {
            super::probe::started(&format!("credit {}", self.sql));
        }
        while self.free == 0 {
            match self.credits.recv_timeout(CANCEL_TICK) {
                Ok(()) => self.free = 1,
                Err(RecvTimeoutError::Timeout) if !self.cancel.is_cancelled() => (),
                Err(_) => return ControlFlow::Break(()),
            }
        }
        self.free = self.free.saturating_sub(1);
        #[cfg(test)]
        hook::run(self.sql, hook::Phase::Piece);
        match self.storage.send(ToStorage::Report(self.run, report)) {
            Ok(()) => {
                #[cfg(test)]
                hook::run(self.sql, hook::Phase::Sent);
                ControlFlow::Continue(())
            }
            Err(_) => ControlFlow::Break(()),
        }
    }
}

/// Sends the rows of each scan, then those of the check, from the snapshot of the answer.
fn scan(
    context: &sql::QueryContext<'_, '_>,
    read: &watch::Read,
    portions: &mut Portions<'_>,
) -> Result<(), Rejection> {
    for scan in &read.scans {
        let flow = scan.read(context, |portion| portions.send(Report::Rows(portion)));
        match flow {
            Ok(ControlFlow::Continue(())) => (),
            Ok(ControlFlow::Break(())) => return Ok(()),
            Err(watch::ScanError::Value) => {
                let _ = portions.send(Report::Value);
                return Ok(());
            }
            Err(watch::ScanError::Storage(error)) => {
                return Err(job::query_error(sql::QueryError::Storage(error)));
            }
        }
    }
    let mut rows = Vec::new();
    let mut bytes = 0_usize;
    let mut stopped = false;
    context
        .watch_rows(&read.check, &mut |row| {
            bytes = row.iter().fold(bytes, |bytes, value| {
                bytes.saturating_add(64).saturating_add(match value {
                    sql::Scalar::Text(text) => text.len(),
                    _ => 0,
                })
            });
            rows.push(row.to_vec());
            if rows.len() < CHECK_ROWS && bytes < CHECK_BYTES {
                return ControlFlow::Continue(());
            }
            bytes = 0;
            let check = watch::CheckRows::new(std::mem::take(&mut rows));
            let flow = portions.send(Report::Check(check));
            stopped = flow.is_break();
            flow
        })
        .map_err(job::query_error)?;
    if stopped
        || (!rows.is_empty()
            && portions
                .send(Report::Check(watch::CheckRows::new(rows)))
                .is_break())
    {
        return Ok(());
    }
    let _ = portions.send(Report::Complete);
    Ok(())
}

/// The statements of an `Execute` or a batch, and whether it is a batch.
fn statements(op: &Operation) -> Result<(Vec<sql::Statement>, bool), Rejection> {
    let (statements, batch) = match op {
        Operation::Execute { statement } => (std::slice::from_ref(statement), false),
        Operation::ExecuteBatch { statements } => (statements.as_slice(), true),
        _ => return Err(Rejection::Fatal(invalid())),
    };
    let statements = statements
        .iter()
        .cloned()
        .map(sql::Statement::try_from)
        .collect::<Result<_, _>>()
        .map_err(|_| Rejection::Job(Failure::Invalid))?;
    Ok((statements, batch))
}

/// `None` if the job writes.
fn query(
    db: &mut Connection,
    cancel: &Cancel,
    database: (&Files, &sql::SchemaStore, Uuid),
    only_reads: &dyn Fn(),
    sequence: NonZeroU64,
    actor: &Service,
    op: &Operation,
) -> Result<Option<Output>, Rejection> {
    #[cfg(test)]
    if let Operation::Execute { statement } = op {
        assert_ne!(statement.sql, super::child::READ_PANIC, "the test panics");
        super::probe::started(&statement.sql);
    }
    let outcome = on_reader(db, cancel, database, actor, |tx, compiled| {
        let (statements, batch) = statements(op)?;
        match read_only(tx, cancel, compiled, &statements, batch, only_reads) {
            Ok(rows) if batch => job::batch(rows).map(Some),
            Ok(rows) => job::executed(rows).map(Some),
            Err(error) => writes(error),
        }
    })?;
    match outcome {
        Some(outcome) => job::encode(sequence, outcome).map(Some),
        None => Ok(None),
    }
}

/// Runs the statements of a job while they only read. It calls `only_reads` when it knows
/// that each of them does, before the last one runs. The first one that writes ends the
/// job before its first step.
fn read_only(
    tx: &Transaction<'_>,
    cancel: &Cancel,
    compiled: &sql::Compiled,
    statements: &[sql::Statement],
    batch: bool,
    only_reads: &dyn Fn(),
) -> Result<Vec<sql::QueryResult>, sql::QueryError> {
    let mut unknown = statements.len();
    let query = sql::QueryContext::with(tx, compiled).map_err(sql::QueryError::Storage)?;
    query.run_prepared(statements, batch, cancel, &mut |readonly| {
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
        sql::QueryError::Held | sql::QueryError::Refused(_) => None,
    };
    if code == Some(ErrorCode::ReadOnly) {
        Ok(None)
    } else {
        Err(job::query_error(error))
    }
}

/// A reply for a job that no reader ran.
pub(in crate::storage::worker) fn refused(sequence: NonZeroU64) -> io::Result<Output> {
    job::refusal(sequence, (Failure::Busy, None))
}

#[cfg(test)]
mod tests {
    use rusqlite::ffi;

    use super::*;

    #[test]
    fn a_reader_that_cannot_open_for_want_of_resources_can_try_again() {
        for (code, expected) in [
            (ffi::SQLITE_CANTOPEN, true),
            (ffi::SQLITE_NOMEM, true),
            (ffi::SQLITE_CORRUPT, false),
        ] {
            let error = rusqlite::Error::SqliteFailure(ffi::Error::new(code), None);
            assert_eq!(can_retry(&sql_error(error)), expected, "{code}");
        }
        for code in [libc::EMFILE, libc::ENFILE, libc::ENOMEM] {
            assert!(can_retry(&io::Error::from_raw_os_error(code)), "{code}");
        }
    }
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

    static MAXIMUM: Mutex<BTreeMap<PathBuf, usize>> = Mutex::new(BTreeMap::new());

    /// The number of readers of one worker.
    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn set_maximum(state: PathBuf, maximum: usize) {
        MAXIMUM.lock().unwrap().insert(state, maximum);
    }

    #[allow(clippy::unwrap_used)]
    pub(super) fn maximum(state: &Path) -> Option<usize> {
        MAXIMUM.lock().unwrap().remove(state)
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

/// What a test does at a point of the run of one statement, to hold or to delay it.
#[cfg(test)]
pub(in crate::storage) mod hook {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, PoisonError, mpsc};

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(in crate::storage) enum Phase {
        Go,
        Acknowledge,
        Answer,
        /// On the storage thread, before a `portion` or `check` call.
        Portion,
        /// On the storage thread, before a `finish` call.
        Finish,
        /// On the storage thread, when the plan of a run takes over.
        Live,
        /// Before the reader sends a portion.
        Piece,
        /// After it sent one.
        Sent,
    }

    type Hook = Box<dyn FnMut(Phase) + Send>;

    static HOOKS: Mutex<BTreeMap<String, Hook>> = Mutex::new(BTreeMap::new());

    pub(in crate::storage) fn set(sql: &str, hook: impl FnMut(Phase) + Send + 'static) {
        let mut hooks = HOOKS.lock().unwrap_or_else(PoisonError::into_inner);
        hooks.insert(sql.to_owned(), Box::new(hook));
    }

    /// Holds the first run of `sql` which comes to `phase` until the sender says so. The
    /// receiver hears when it is there.
    pub(in crate::storage) fn hold(
        sql: &str,
        phase: Phase,
    ) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (there, held) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        let mut first = true;
        set(sql, move |now| {
            if now == phase && std::mem::take(&mut first) {
                let _ = there.send(());
                let _ = released.recv_timeout(crate::ipc::GUARD);
            }
        });
        (held, release)
    }

    pub(in crate::storage::worker) fn run(sql: &str, phase: Phase) {
        let mut hooks = HOOKS.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(mut hook) = hooks.remove(sql) else {
            return;
        };
        drop(hooks);
        hook(phase);
        let mut hooks = HOOKS.lock().unwrap_or_else(PoisonError::into_inner);
        hooks.entry(sql.to_owned()).or_insert(hook);
    }
}
