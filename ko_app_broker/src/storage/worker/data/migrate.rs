#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io;
use std::num::NonZeroU64;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use ko_wire::protocol::tools::{
    Message, Service,
    data::{Operation, Outcome},
};
use rusqlite::backup::{self, StepResult};
use rusqlite::limits::Limit;
use rusqlite::{ErrorCode, OpenFlags, TransactionBehavior};
use time::OffsetDateTime;
use time::macros::format_description;

use crate::storage::{
    Database, TxnFailure, invalid as unsafe_state, open_directory, sql, verify_directory,
    watch::Registry,
};

use super::frame::Output;
use super::job::{
    Refusal, Rejection, UNLIMITED, definition_error, encode, finish, refusal, rejected, verified,
    verify,
};
use super::{Failure, invalid};

/// The backups which stay after a migration.
const BACKUPS: usize = 5;
/// The pages of one step of a backup, between which a cancel stops it.
const PAGES: i32 = 1_024;
const PREFIX: &str = "db-";
const SUFFIX: &str = ".sqlite";
const PARTIAL: &str = ".partial";

fn refused(kind: Failure, text: &str) -> Refusal {
    (kind, Message::try_from(text.to_owned()).ok())
}

fn failed(error: &dyn std::fmt::Display, full: bool) -> Refusal {
    if full {
        let text = "there is not enough free space for the backup: free some space, or run \
                    with --no-backup";
        return refused(Failure::Busy, text);
    }
    refused(Failure::Refused, &format!("the backup failed: {error}"))
}

fn io_failed(error: io::Error) -> Refusal {
    let full = error.kind() == io::ErrorKind::StorageFull;
    failed(&error, full)
}

fn sql_failed(error: rusqlite::Error) -> Refusal {
    let full = error.sqlite_error_code() == Some(ErrorCode::DiskFull);
    failed(&error, full)
}

/// `.koapp/backups`, or `None` if it does not exist and is not to be made.
fn backups(state: &Path, create: bool) -> io::Result<Option<(PathBuf, File)>> {
    let path = state.join("backups");
    if create {
        match DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => File::open(state)?.sync_all()?,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error),
        }
    } else if !path.try_exists()? {
        return Ok(None);
    }
    let directory = open_directory(&path)?;
    let invalid = || unsafe_state("invalid backup directory");
    verify_directory(&path, &directory).map_err(|_| invalid())?;
    // A setgid `.koapp` gives the bit to this directory.
    if directory.metadata()?.mode() & 0o5022 != 0 {
        return Err(invalid());
    }
    Ok(Some((path, directory)))
}

/// Whether `name` is one which `Backup::take` gives, with `end` after it. Other files are not
/// koapp's.
fn ours(name: &str, end: &str) -> bool {
    const TIME: &[u8] = b"00000000T000000.000000Z";
    let time = name
        .strip_suffix(end)
        .and_then(|name| name.strip_suffix(SUFFIX))
        .and_then(|name| name.strip_prefix(PREFIX));
    time.is_some_and(|time| {
        time.len() == TIME.len()
            && time.bytes().zip(TIME).all(|(byte, form)| match form {
                b'0' => byte.is_ascii_digit(),
                _ => byte == *form,
            })
    })
}

/// The backups which have `end` after their name, the oldest first.
fn named(directory: &Path, end: &str) -> io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if ours(&entry.file_name().to_string_lossy(), end) {
            paths.push(entry.path());
        }
    }
    paths.sort_unstable();
    Ok(paths)
}

/// Removes what a run left which did not end.
fn remove_partial(state: &Path) -> io::Result<()> {
    if let Some((directory, _)) = backups(state, false)? {
        for path in named(&directory, PARTIAL)? {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

/// A backup of one migration. Its file goes away unless it is kept.
struct Backup {
    directory: File,
    /// The name of the file now: with `.partial` until the migration commits.
    path: PathBuf,
    name: PathBuf,
    keep: bool,
}

impl Drop for Backup {
    fn drop(&mut self) {
        if !self.keep {
            // A file which stays is a partial one, or a copy of an unchanged database.
            let _ = fs::remove_file(&self.path);
        }
    }
}

impl Backup {
    /// Copies the database page by page, so that the copy is in WAL mode as `open` needs.
    fn take(database: &Database) -> Result<Self, Refusal> {
        let state = &database.store.files.state;
        let (directory, pin) = backups(state, true)
            .map_err(io_failed)?
            .ok_or_else(|| io_failed(io::ErrorKind::NotFound.into()))?;
        let time = OffsetDateTime::now_utc()
            .format(format_description!(
                "[year][month][day]T[hour][minute][second].[subsecond digits:6]Z"
            ))
            .map_err(|error| failed(&error, false))?;
        let name = directory.join(format!("{PREFIX}{time}{SUFFIX}"));
        let path = directory.join(format!("{PREFIX}{time}{SUFFIX}{PARTIAL}"));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
            .map_err(io_failed)?;
        let backup = Self {
            directory: pin,
            path,
            name,
            keep: false,
        };
        let mut copy = rusqlite::Connection::open_with_flags(
            &backup.path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(sql_failed)?;
        // The file has no use before the `fsync`, so it needs no journal.
        copy.execute_batch("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;")
            .map_err(sql_failed)?;
        let steps =
            backup::Backup::new(&database.store.connection, &mut copy).map_err(sql_failed)?;
        loop {
            sql::Step::Backup.reached(state).map_err(sql_failed)?;
            if database.store.cancel.stops() {
                return Err((Failure::Cancelled, None));
            }
            match steps.step(PAGES).map_err(sql_failed)? {
                StepResult::Done => break,
                StepResult::More => (),
                _ => return Err(refused(Failure::Busy, "the database is busy")),
            }
        }
        drop(steps);
        copy.close().map_err(|(_, error)| sql_failed(error))?;
        file.sync_all().map_err(io_failed)?;
        backup.directory.sync_all().map_err(io_failed)?;
        Ok(backup)
    }

    /// Gives the file its name. Call it when only the `COMMIT` is left.
    fn finish(&mut self) -> io::Result<()> {
        fs::rename(&self.path, &self.name)?;
        self.path.clone_from(&self.name);
        self.directory.sync_all()
    }

    /// Keeps the file and removes the oldest other ones, also if the clock went back.
    fn keep(mut self) -> io::Result<()> {
        self.keep = true;
        let Some(directory) = self.name.parent() else {
            return Ok(());
        };
        let mut paths = named(directory, "")?;
        paths.retain(|path| *path != self.name);
        paths.truncate(paths.len().saturating_sub(BACKUPS - 1));
        paths.into_iter().try_for_each(fs::remove_file)
    }
}

/// Why the write transaction of a migration does not commit.
enum End {
    /// `check`: all is done, and this is the reply.
    Checked(Output),
    Rejected(Rejection),
}

impl From<Rejection> for End {
    fn from(rejection: Rejection) -> Self {
        Self::Rejected(rejection)
    }
}

/// An error before the `COMMIT`: nothing is changed.
fn migration_error(error: rusqlite::Error) -> Rejection {
    if error.sqlite_error_code() == Some(ErrorCode::DiskFull)
        && let Ok(text) = Message::try_from(
            "there is not enough free space for the migration, nothing was changed".to_owned(),
        )
    {
        return Rejection::Statement(Failure::Busy, text);
    }
    definition_error(error)
}

/// Attaches an empty private database as `new`.
fn attach(database: &Database) -> rusqlite::Result<()> {
    let db = &database.store.connection;
    sql::Step::Attach.reached(&database.store.files.state)?;
    db.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 1)?;
    let attached = db.execute_batch("ATTACH '' AS new");
    db.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
    attached
}

pub(super) fn execute(
    database: &mut Database,
    registry: &mut Registry,
    sequence: NonZeroU64,
    actor: &Service,
    op: Operation,
) -> io::Result<Output> {
    let Operation::Migrate {
        root,
        sql: text,
        services,
        drop,
        empty,
        check,
        backup,
    } = op
    else {
        return Err(invalid());
    };
    let state = database.store.files.state.clone();
    if state.parent() != Some(Path::new(&root)) {
        let project = state.parent().unwrap_or(&state).display();
        let text = format!("this broker serves the project {project}: run koapp migrate there");
        return refusal(sequence, refused(Failure::Invalid, &text));
    }
    let id = database.id();
    let schema = database.store.schema.transaction();
    let result = database.store.checked_primary_transaction(
        TransactionBehavior::Deferred,
        UNLIMITED,
        |tx, _| {
            let compiled = verify(tx, &schema, id, Some(actor))?;
            let plan = sql::migration_plan(tx, &compiled, &services, &drop, &empty, &text)
                .map_err(definition_error)?;
            Ok((compiled, plan))
        },
    );
    if schema.failed() {
        registry.invalidate();
    }
    let cancel = database.store.cancel.clone();
    let (compiled, plan) = match finish(registry, cancel.interrupted(), result)? {
        Ok(planned) => planned,
        Err(refused) => return refusal(sequence, refused),
    };

    // Only a run which makes a backup needs the directory of the backups.
    let taken = (backup && !check).then(|| {
        remove_partial(&state).map_err(io_failed)?;
        Backup::take(database)
    });
    let mut copy = match taken {
        Some(Ok(copy)) => Some(copy),
        Some(Err(refused)) => return refusal(sequence, refused),
        None => None,
    };
    let name = copy
        .as_ref()
        .map(|copy| copy.name.to_string_lossy().into_owned());

    if let Err(error) = attach(database) {
        return rejected(sequence, migration_error(error));
    }
    let schema = database.store.schema.transaction();
    let result = database.store.checked_primary_transaction(
        TransactionBehavior::Immediate,
        UNLIMITED,
        |tx, capture| {
            verify(tx, &schema, id, Some(actor))?;
            capture.uninstall(tx).map_err(verified)?;
            let tables = plan
                .apply(&schema, tx, &compiled, &text, &state, &cancel)
                .map_err(migration_error)?;
            let outcome = Outcome::Migrated {
                tables,
                backup: name,
            };
            let output = encode(sequence, outcome)?;
            if check {
                return Err(End::Checked(output));
            }
            if let Some(copy) = &mut copy {
                copy.finish()
                    .map_err(|_| Rejection::Job(Failure::Refused))?;
            }
            Ok(output)
        },
    );
    // A database which stays attached refuses each later load of the schema.
    database
        .store
        .connection
        .execute_batch("DETACH new")
        .map_err(|error| io::Error::other(format!("cannot detach a migration: {error}")))?;
    if schema.failed() {
        registry.invalidate();
    }
    let result = match result {
        Ok(output) => Ok(output),
        Err(TxnFailure::Rejected(End::Checked(output))) => return Ok(output),
        Err(TxnFailure::Rejected(End::Rejected(rejection))) => Err(TxnFailure::Rejected(rejection)),
        Err(TxnFailure::Cancelled) => Err(TxnFailure::Cancelled),
        // `COMMIT` can write `new` after `main` is durable, so no error of it says that nothing
        // was saved. The migration can be committed, so its backup stays.
        Err(failure @ (TxnFailure::Busy | TxnFailure::Commit(_))) => {
            if let Some(copy) = &mut copy {
                copy.keep = true;
            }
            Err(TxnFailure::Commit(match failure {
                TxnFailure::Commit(error) => error,
                _ => io::Error::other("the commit of a migration failed"),
            }))
        }
        Err(TxnFailure::Storage(error)) => Err(TxnFailure::Storage(error)),
    };
    match finish(registry, cancel.interrupted(), result)? {
        Ok(output) => {
            registry.invalidate();
            // The migration is committed: a failure to remove old files does not change that.
            if let Some(copy) = copy {
                let _ = copy.keep();
            }
            Ok(output)
        }
        Err(refused) => refusal(sequence, refused),
    }
}

#[cfg(test)]
mod tests;
