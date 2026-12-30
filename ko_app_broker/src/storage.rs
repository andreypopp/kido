use std::cell::RefCell;
use std::fs::{DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rusqlite::config::DbConfig;
use rusqlite::functions::FunctionFlags;
use rusqlite::limits::Limit;
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};
use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::{OffsetDateTime, UtcOffset};
use uuid::{Uuid, Variant, Version};

use crate::admission::{Pinned, Target};

mod cancel;
mod checkpoint;
mod memory;
pub mod sql;
pub mod watch;
pub(crate) mod worker;
pub use worker::data;
pub use worker::run as storage_child;

const WAL_FILES: [&str; 2] = ["db-wal", "db-shm"];
const JOURNAL: &str = "db-journal";
const FORMAT: i64 = 5;
const DATABASE_DDL: &str = "CREATE TABLE koapp_database (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL
) STRICT";

#[derive(Debug)]
struct Database {
    store: Store,
    id: Uuid,
}

impl Database {
    fn open(project: &Target) -> io::Result<Self> {
        let root = project.clone().pin()?;
        root.verify()?;

        let state = project.root.join(".koapp");
        match DirBuilder::new().mode(0o700).create(&state) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error),
        }
        let directory = open_directory(&state)?;
        verify_directory(&state, &directory)?;
        directory.try_lock()?;
        let directory = Arc::new(DirectoryLock(directory));
        root.verify()?;
        verify_directory(&state, &directory.0)?;

        let mut wal = [None, None];
        for (name, slot) in WAL_FILES.into_iter().zip(&mut wal) {
            *slot = open_private(&state.join(name))?;
        }
        let journal = open_private(&state.join(JOURNAL))?;
        let path = state.join("db");
        let database = open_private(&path)?;
        let length = match &database {
            Some(file) => file.metadata()?.len(),
            None => 0,
        };
        // SQLite reports a one-byte database as empty and can delete its WAL.
        if (1..100).contains(&length) {
            return Err(invalid("truncated database header"));
        }
        let empty = length == 0;
        if empty && (journal.is_some() || wal.iter().any(Option::is_some)) {
            return Err(invalid(
                "database sidecars exist without an initialized database",
            ));
        }
        root.verify()?;
        verify_directory(&state, &directory.0)?;
        let database = match database {
            Some(file) => file,
            None => OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)?,
        };
        let files = Files {
            state,
            database,
            wal,
            journal,
            root,
            directory,
            stale: AtomicBool::new(false),
        };
        let entropy = File::open("/dev/urandom")?;
        let new_id = if empty {
            Some(random_id(&entropy)?)
        } else {
            None
        };
        let connection = files.connect(entropy)?;
        let sizes = memory::sizes(ko_sys::host::memory_limit().ok());
        connection
            .pragma_update(None, "cache_size", sizes.primary_cache)
            .map_err(sql_error)?;
        let mut store = Store {
            connection,
            files: Arc::new(files),
            schema: sql::SchemaStore::default(),
            capture: sql::CaptureState::default(),
            cancel: cancel::Cancel::new(),
        };
        let id = if let Some(id) = new_id {
            let mode: String = store
                .connection
                .pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))
                .map_err(sql_error)?;
            if mode != "wal" {
                return Err(invalid("database does not support WAL"));
            }
            store
                .connection
                .query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
                    row.get::<_, i64>(0)
                })
                .map_err(sql_error)?;
            store.pin_created_wal()?;
            let tx = store.connection.transaction().map_err(sql_error)?;
            for ddl in [
                DATABASE_DDL,
                catalog::SERVICES_DDL,
                catalog::TOOLS_DDL,
                sql::DEFINITIONS_DDL,
            ] {
                tx.execute(ddl, []).map_err(sql_error)?;
            }
            tx.execute(
                "INSERT INTO koapp_database VALUES (1, ?1)",
                [id.to_string()],
            )
            .map_err(sql_error)?;
            tx.pragma_update(None, "user_version", FORMAT)
                .map_err(sql_error)?;
            tx.commit().map_err(sql_error)?;
            store.files.verify()?;
            id
        } else {
            let snapshot = store.connection.transaction().map_err(sql_error)?;
            let id = read_id(&snapshot)
                .map_err(sql_error)?
                .ok_or_else(incompatible)?;
            // No check here reads the rows of a service table, so no deadline applies.
            store
                .schema
                .transaction()
                .load(&snapshot)
                .map_err(sql_error)?;
            catalog::validate_contents(&snapshot).map_err(sql_error)?;
            snapshot.commit().map_err(sql_error)?;
            let mode: String = store
                .connection
                .pragma_query_value(None, "journal_mode", |row| row.get(0))
                .map_err(sql_error)?;
            if mode != "wal" {
                return Err(invalid("database is not in WAL mode"));
            }
            store.pin_created_wal()?;
            id
        };
        Ok(Self { store, id })
    }

    fn id(&self) -> Uuid {
        self.id
    }

    fn close(self) -> io::Result<()> {
        let store = self.store;
        store.files.require_no_pool()?;
        if Arc::strong_count(&store.files) != 1 {
            return Err(io::Error::other("a read connection is still open"));
        }
        let checkpoint = store.files.verify().and_then(|()| {
            let busy: i64 = store
                .connection
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                .map_err(sql_error)?;
            if busy != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "database checkpoint is busy",
                ));
            }
            store.files.verify()
        });
        let closed = store
            .connection
            .close()
            .map_err(|(_, error)| sql_error(error));
        checkpoint.and(closed)
    }
}

#[derive(Debug)]
struct DirectoryLock(File);

impl Drop for DirectoryLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

#[derive(Debug)]
struct Files {
    state: PathBuf,
    database: File,
    wal: [Option<File>; 2],
    journal: Option<File>,
    root: Pinned,
    directory: Arc<DirectoryLock>,
    stale: AtomicBool,
}

impl Files {
    fn require_no_pool(&self) -> io::Result<()> {
        if Arc::strong_count(&self.directory) != 1 {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "transaction pool is still open",
            ));
        }
        Ok(())
    }

    fn connect(&self, entropy: File) -> io::Result<Connection> {
        self.verify()?;
        let connection = Connection::open_with_flags(
            self.state.join("db"),
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(sql_error)?;
        configure(&connection, entropy).map_err(sql_error)?;
        Ok(connection)
    }

    fn verify(&self) -> io::Result<()> {
        if self.stale.load(Ordering::SeqCst) {
            return Err(invalid("database paths changed"));
        }
        let result = (|| {
            self.root.verify()?;
            verify_directory(&self.state, &self.directory.0)?;
            verify_private(&self.state.join("db"), Some(&self.database))?;
            for (name, file) in WAL_FILES.into_iter().zip(&self.wal) {
                verify_private(&self.state.join(name), file.as_ref())?;
            }
            verify_private(&self.state.join(JOURNAL), self.journal.as_ref())?;
            if let Some(journal) = &self.journal
                && journal.metadata()?.len() != 0
            {
                return Err(invalid("database has a nonempty rollback journal"));
            }
            Ok(())
        })();
        if result.is_err() {
            self.stale.store(true, Ordering::SeqCst);
        }
        result
    }

    fn pin_created_wal(&mut self) -> io::Result<()> {
        for (name, slot) in WAL_FILES.into_iter().zip(&mut self.wal) {
            if slot.is_none() {
                *slot = Some(
                    open_private(&self.state.join(name))?
                        .ok_or_else(|| invalid("missing WAL sidecar"))?,
                );
            }
        }
        self.verify()
    }
}

fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

fn verify_directory(path: &Path, directory: &File) -> io::Result<()> {
    let entry = path.symlink_metadata()?;
    if !entry.is_dir()
        || entry.uid() != ko_sys::sock::uid()
        || entry.mode() & 0o7022 != 0
        || !same_identity(&entry, &directory.metadata()?)
    {
        return Err(invalid("invalid .koapp directory"));
    }
    Ok(())
}

fn same_identity(a: &Metadata, b: &Metadata) -> bool {
    a.dev() == b.dev() && a.ino() == b.ino()
}

fn is_private(entry: &Metadata) -> bool {
    entry.is_file()
        && entry.uid() == ko_sys::sock::uid()
        && entry.mode() & 0o7777 == 0o600
        && entry.nlink() == 1
}

fn metadata(path: &Path) -> io::Result<Option<Metadata>> {
    match path.symlink_metadata() {
        Ok(entry) => Ok(Some(entry)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn open_pin(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

fn open_private(path: &Path) -> io::Result<Option<File>> {
    let Some(entry) = metadata(path)? else {
        return Ok(None);
    };
    if !is_private(&entry) {
        return Err(invalid("unsafe database file"));
    }
    let pin = open_pin(path)?;
    if !same_identity(&entry, &pin.metadata()?) {
        return Err(invalid("database file changed"));
    }
    Ok(Some(pin))
}

fn verify_private(path: &Path, pin: Option<&File>) -> io::Result<()> {
    match (metadata(path)?, pin) {
        (None, None) => Ok(()),
        (Some(entry), Some(pin))
            if is_private(&entry) && same_identity(&entry, &pin.metadata()?) =>
        {
            Ok(())
        }
        _ => Err(invalid("unsafe or replaced database file")),
    }
}

fn read_id(db: &Connection) -> rusqlite::Result<Option<Uuid>> {
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version != FORMAT {
        return Ok(None);
    }
    catalog::validate_schema(db)?;
    let (singleton, text): (i64, String) =
        db.query_one("SELECT singleton, id FROM main.koapp_database", [], |row| {
            Ok((row.get(0)?, catalog::bounded_text(row, 1, 36)?))
        })?;
    if singleton != 1 {
        return Err(function_error("invalid database metadata"));
    }
    parse_id(&text)
        .map(Some)
        .map_err(|_| function_error("invalid database ID"))
}

fn parse_id(text: &str) -> io::Result<Uuid> {
    let id = Uuid::parse_str(text).map_err(|_| invalid("invalid database ID"))?;
    if id.get_version() != Some(Version::Random)
        || id.get_variant() != Variant::RFC4122
        || id.to_string() != text
    {
        return Err(invalid("invalid database metadata"));
    }
    Ok(id)
}

#[derive(Debug)]
struct Store {
    connection: Connection,
    /// The read connections share it.
    files: Arc<Files>,
    schema: sql::SchemaStore,
    capture: sql::CaptureState,
    /// The flag of the job that the storage thread runs.
    cancel: cancel::Cancel,
}

enum TxnFailure<E> {
    /// Nothing was saved, and a retry can succeed.
    Busy,
    /// The job was cancelled before `COMMIT`, so it had no effect.
    Cancelled,
    Rejected(E),
    /// The outcome of `COMMIT` is not known.
    Commit(io::Error),
    Storage(io::Error),
}

impl Store {
    fn pin_created_wal(&mut self) -> io::Result<()> {
        Arc::get_mut(&mut self.files)
            .ok_or_else(|| invalid("database files are shared"))?
            .pin_created_wal()
    }

    #[cfg(test)]
    fn transaction<T>(
        &mut self,
        budget: Duration,
        work: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
    ) -> io::Result<T> {
        self.checked_transaction(TransactionBehavior::Immediate, budget, work)
            .map_err(|error| match error {
                TxnFailure::Busy => io::Error::other("database is locked"),
                TxnFailure::Cancelled => io::Error::other("database job was cancelled"),
                TxnFailure::Rejected(error) => sql_error(error),
                TxnFailure::Commit(error) | TxnFailure::Storage(error) => error,
            })
    }

    fn checked_transaction<T, E>(
        &mut self,
        behavior: TransactionBehavior,
        budget: Duration,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, E>,
    ) -> Result<T, TxnFailure<E>> {
        self.checked_primary_transaction(behavior, budget, |tx, _| work(tx))
    }

    fn checked_capture_transaction<T, E>(
        &mut self,
        budget: Duration,
        work: impl FnOnce(&Transaction<'_>, &mut sql::CaptureTxn<'_>) -> Result<T, E>,
    ) -> Result<T, TxnFailure<E>> {
        self.checked_primary_transaction(TransactionBehavior::Deferred, budget, work)
    }

    fn checked_primary_transaction<T, E>(
        &mut self,
        behavior: TransactionBehavior,
        budget: Duration,
        work: impl FnOnce(&Transaction<'_>, &mut sql::CaptureTxn<'_>) -> Result<T, E>,
    ) -> Result<T, TxnFailure<E>> {
        self.files.verify().map_err(TxnFailure::Storage)?;
        let db = &self.connection;
        let tx = match Transaction::new_unchecked(db, behavior) {
            Ok(tx) => tx,
            Err(error) => {
                finish_transaction(db, None).map_err(TxnFailure::Storage)?;
                self.files.verify().map_err(TxnFailure::Storage)?;
                // The write lock has a queue, so also `SQLITE_BUSY` is a fault here.
                return Err(TxnFailure::Storage(sql_error(error)));
            }
        };
        let mut capture = None;
        let result = crate::ipc::until(budget)
            .map_err(TxnFailure::Storage)
            .and_then(|deadline| {
                let cancel = self.cancel.clone();
                with_interrupt(
                    db,
                    move || Instant::now() >= deadline || cancel.stops(),
                    || {
                        let scoped = capture.insert(
                            self.capture
                                .transaction(&tx)
                                .map_err(|error| TxnFailure::Storage(sql_error(error)))?,
                        );
                        let result = work(&tx, scoped);
                        self.files.verify().map_err(TxnFailure::Storage)?;
                        let value = result.map_err(TxnFailure::Rejected)?;
                        scoped
                            .verify_commit(&tx)
                            .map_err(|error| TxnFailure::Storage(sql_error(error)))?;
                        if self.cancel.is_cancelled() {
                            return Err(TxnFailure::Cancelled);
                        }
                        db.progress_handler(10_000, Some(move || Instant::now() >= deadline))
                            .map_err(|error| TxnFailure::Storage(sql_error(error)))?;
                        match commit(db, &self.files.state) {
                            Ok(()) => Ok(value),
                            Err(None) => Err(TxnFailure::Busy),
                            Err(Some(error)) => Err(TxnFailure::Commit(error)),
                        }
                    },
                )
                .map_err(TxnFailure::Storage)?
            });
        finish_transaction(db, Some(tx)).map_err(TxnFailure::Storage)?;
        // `sql_error` gives an interrupt this kind. The caller decides for `Rejected`.
        let result = match result {
            Err(TxnFailure::Storage(error))
                if self.cancel.interrupted() && error.kind() == io::ErrorKind::TimedOut =>
            {
                Err(TxnFailure::Cancelled)
            }
            result => result,
        };
        if let Some(capture) = capture {
            capture
                .complete(result.is_ok())
                .map_err(|error| TxnFailure::Storage(sql_error(error)))?;
        }
        result
    }
}

fn finish_transaction(db: &Connection, tx: Option<Transaction<'_>>) -> io::Result<()> {
    if let Some(tx) = tx {
        tx.finish().map_err(sql_error)?;
    }
    if !db.is_autocommit() {
        return Err(io::Error::other("transaction remains active"));
    }
    Ok(())
}

thread_local! {
    static STOP: RefCell<Option<cancel::Cancel>> = const { RefCell::new(None) };
}

/// The flag also stops the SQL of a transaction, which does not get the flag of a job.
fn with_stop<T>(stop: cancel::Cancel, work: impl FnOnce() -> T) -> T {
    STOP.set(Some(stop));
    let result = work();
    STOP.set(None);
    result
}

fn with_deadline<T>(db: &Connection, deadline: Instant, work: impl FnOnce() -> T) -> io::Result<T> {
    let stop = STOP.with_borrow(Clone::clone);
    with_interrupt(
        db,
        move || Instant::now() >= deadline || stop.as_ref().is_some_and(cancel::Cancel::stops),
        work,
    )
}

/// Only `cancel` and the end of the process stop the SQL of `work`.
fn with_cancel<T>(
    db: &Connection,
    cancel: &cancel::Cancel,
    work: impl FnOnce() -> T,
) -> io::Result<T> {
    let (stop, cancel) = (STOP.with_borrow(Clone::clone), cancel.clone());
    with_interrupt(
        db,
        move || cancel.stops() || stop.as_ref().is_some_and(cancel::Cancel::stops),
        work,
    )
}

/// The `COMMIT` of every write. `Err(None)`: nothing was saved, and the connection is usable.
/// `Err(Some)`: the outcome is unknown.
#[cfg_attr(not(test), allow(unused_variables))]
fn commit(db: &Connection, state: &Path) -> Result<(), Option<io::Error>> {
    #[cfg(test)]
    let result = injected::commit(state, db).unwrap_or_else(|| db.execute_batch("COMMIT"));
    #[cfg(not(test))]
    let result = db.execute_batch("COMMIT");
    match result {
        Ok(()) if db.is_autocommit() => Ok(()),
        Ok(()) => Err(Some(io::Error::other(
            "transaction remains active after commit",
        ))),
        Err(error) => Err(commit_failed(db, error).err()),
    }
}

/// The result of one `COMMIT`, by the state directory of its project.
#[cfg(test)]
mod injected {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use rusqlite::{Connection, Error, ffi};

    #[derive(Clone, Copy, Debug)]
    pub(super) enum Commit {
        /// `SQLITE_FULL`, and the transaction stays open.
        FullOpen,
        /// `SQLITE_FULL` after a rollback.
        FullRolledBack,
        Io,
    }

    static COMMITS: Mutex<BTreeMap<PathBuf, Commit>> = Mutex::new(BTreeMap::new());

    #[allow(clippy::unwrap_used)]
    pub(super) fn set(state: &Path, commit: Commit) {
        COMMITS.lock().unwrap().insert(state.to_path_buf(), commit);
    }

    /// Whether the injected result still waits for a `COMMIT`.
    #[allow(clippy::unwrap_used)]
    pub(super) fn waits(state: &Path) -> bool {
        COMMITS.lock().unwrap().contains_key(state)
    }

    #[allow(clippy::unwrap_used)]
    pub(super) fn commit(state: &Path, db: &Connection) -> Option<rusqlite::Result<()>> {
        let commit = COMMITS.lock().unwrap().remove(state)?;
        if matches!(commit, Commit::FullRolledBack) {
            db.execute_batch("ROLLBACK").unwrap();
        }
        let code = match commit {
            Commit::Io => ffi::SQLITE_IOERR_WRITE,
            Commit::FullOpen | Commit::FullRolledBack => ffi::SQLITE_FULL,
        };
        Some(Err(Error::SqliteFailure(ffi::Error::new(code), None)))
    }
}

/// After a failed `COMMIT`: `Ok` if nothing was saved for sure and the connection has no
/// transaction. An I/O error or corruption leaves the outcome unknown.
fn commit_failed(db: &Connection, error: rusqlite::Error) -> io::Result<()> {
    if matches!(
        error.sqlite_error_code(),
        Some(
            rusqlite::ErrorCode::SystemIoFailure
                | rusqlite::ErrorCode::DatabaseCorrupt
                | rusqlite::ErrorCode::NotADatabase
        )
    ) {
        return Err(sql_error(error));
    }
    if !db.is_autocommit() {
        db.execute_batch("ROLLBACK").map_err(sql_error)?;
    }
    finish_transaction(db, None)
}

fn with_interrupt<T>(
    db: &Connection,
    stop: impl FnMut() -> bool + Send + 'static,
    work: impl FnOnce() -> T,
) -> io::Result<T> {
    db.progress_handler(10_000, Some(stop)).map_err(sql_error)?;
    let result = work();
    // `work` can commit, so an error here must not replace its result. The old deadline stays.
    let _ = db.progress_handler(0, None::<fn() -> bool>);
    Ok(result)
}

fn random_id(mut entropy: &File) -> io::Result<Uuid> {
    let mut bytes = [0; 16];
    entropy.read_exact(&mut bytes)?;
    Ok(uuid::Builder::from_random_bytes(bytes).into_uuid())
}

fn configure(db: &Connection, entropy: File) -> rusqlite::Result<()> {
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    configure_expressions(db)?;
    // The storage thread never waits inside SQLite: its own transaction can hold the lock.
    db.busy_timeout(Duration::ZERO)?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;
         PRAGMA synchronous=FULL;",
    )?;
    let entropy = Arc::new(entropy);
    sql::register_new_id(db, Arc::clone(&entropy))?;
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_INNOCUOUS;
    db.create_scalar_function("gen_random_uuid", 0, flags, move |_| {
        random_id(&entropy)
            .map(|id| id.to_string())
            .map_err(|_| function_error("cannot generate UUID"))
    })?;
    sql::check_settings(db)
}

/// Everything that changes the result of an expression.
fn configure_expressions(db: &Connection) -> rusqlite::Result<()> {
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, false)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DDL, false)?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 16 * 1024 * 1024)?;
    db.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_INNOCUOUS;
    let pure = flags | FunctionFlags::SQLITE_DETERMINISTIC;
    db.create_scalar_function("koapp_utf8", 1, pure, |ctx| {
        Ok(ctx.get_raw(0).as_str().is_ok())
    })?;
    db.create_scalar_function("to_uuid", 1, pure, |ctx| {
        ctx.get_raw(0)
            .as_str_or_null()?
            .map(|s| {
                Uuid::parse_str(s)
                    .map(|id| id.to_string())
                    .map_err(|_| function_error("invalid UUID"))
            })
            .transpose()
    })?;
    db.create_scalar_function("to_timestamp", 1, pure, |ctx| {
        ctx.get_raw(0).as_str_or_null()?.map(timestamp).transpose()
    })?;
    sql::register(db)?;
    checkpoint::watch(db);
    Ok(())
}

fn timestamp(s: &str) -> rusqlite::Result<String> {
    let error = || function_error("invalid timestamp");
    if s.as_bytes().get(10) != Some(&b'T') || s.ends_with('z') {
        return Err(error());
    }
    let date = OffsetDateTime::parse(s, &Rfc3339)
        .map_err(|_| error())?
        .checked_to_offset(UtcOffset::UTC)
        .ok_or_else(error)?;
    if !(1..=9999).contains(&date.year()) {
        return Err(error());
    }
    date.format(format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]Z"
    ))
    .map_err(|_| error())
}

fn function_error(message: &'static str) -> rusqlite::Error {
    rusqlite::Error::UserFunctionError(Box::new(invalid(message)))
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

const INCOMPATIBLE: &str = "This database was made by another version of koapp and cannot be \
    opened. Move or delete .koapp/db, .koapp/db-shm and .koapp/db-wal to start with a new one.";

/// A stored definition or the DDL of a service table is not what this version writes.
#[derive(Debug)]
struct Incompatible;

impl std::fmt::Display for Incompatible {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(INCOMPATIBLE)
    }
}

impl std::error::Error for Incompatible {}

fn incompatible() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, Incompatible)
}

fn sql_error(error: rusqlite::Error) -> io::Error {
    if let rusqlite::Error::UserFunctionError(source) = &error
        && source.is::<Incompatible>()
    {
        return incompatible();
    }
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::OperationInterrupted) => io::ErrorKind::TimedOut.into(),
        // Other work can free what these want.
        Some(code @ (rusqlite::ErrorCode::CannotOpen | rusqlite::ErrorCode::OutOfMemory)) => {
            io::Error::new(
                io::ErrorKind::OutOfMemory,
                format!("database operation failed: {code:?}"),
            )
        }
        Some(code) => io::Error::other(format!("database operation failed: {code:?}")),
        None => invalid("invalid database data"),
    }
}

mod catalog;
mod transactions;

#[cfg(test)]
pub(crate) mod tests;
