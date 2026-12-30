use ko_wire::protocol::tools::Message;
use std::io;
use std::num::NonZeroU64;
use std::sync::Arc;
use std::time::Duration;

use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome, Version, Watch},
};
use rusqlite::{Error, ErrorCode, Transaction, TransactionBehavior, TransactionState};

use crate::storage::{
    Database, TxnFailure,
    cancel::Cancel,
    sql, sql_error,
    watch::{self, Peer, Registry, WatchError},
};

use super::frame::Output;
use super::{Failure, Reply, TABLES_TOO_LARGE, ToolOp, invalid};

/// For the SQL of a watch.
const BUDGET: Duration = Duration::from_secs(2);
/// Only cancel and stop end such a statement. A century, as the budget is not optional.
const UNLIMITED: Duration = Duration::from_secs(100 * 365 * 24 * 60 * 60);

/// The time limit for the SQL of a watch of this database.
fn watch_budget(database: &Database) -> Duration {
    #[cfg(test)]
    if let Some(budget) = injected::budget(database) {
        return budget;
    }
    let _ = database;
    BUDGET
}

/// A short time limit for one worker of a test, by the state directory of its project.
#[cfg(test)]
pub(super) mod injected {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::Duration;

    use crate::storage::Database;

    static BUDGETS: Mutex<BTreeMap<PathBuf, Duration>> = Mutex::new(BTreeMap::new());

    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn set(state: PathBuf, budget: Duration) {
        BUDGETS.lock().unwrap().insert(state, budget);
    }

    #[allow(clippy::unwrap_used)]
    pub(super) fn budget(database: &Database) -> Option<Duration> {
        let budgets = BUDGETS.lock().unwrap();
        budgets.get(&database.store.files.state).copied()
    }
}

pub(in crate::storage) enum Rejection {
    Job(Failure),
    /// An error of a statement, with the text for the app which wrote it.
    Statement(Failure, Message),
    Fatal(io::Error),
}

pub(in crate::storage) type Work<T> = Result<T, Rejection>;

/// Capture does not see this transaction, so it must not commit a write.
fn read_only(tx: &Transaction<'_>) -> Work<()> {
    if tx.transaction_state(Some("main")).map_err(storage)? == TransactionState::Write {
        return Err(Rejection::Fatal(invalid()));
    }
    Ok(())
}

pub(in crate::storage) fn verify(
    tx: &Transaction<'_>,
    schema: &sql::SchemaTx,
    database: uuid::Uuid,
    actor: Option<&Service>,
) -> Work<Arc<sql::Compiled>> {
    let compiled = schema.load(tx).map_err(verified)?;
    if compiled.database != database {
        return Err(Rejection::Fatal(invalid()));
    }
    if let Some(actor) = actor {
        authorize(tx, actor)?;
    }
    Ok(compiled)
}

pub(in crate::storage) fn authorize(tx: &Transaction<'_>, actor: &Service) -> Work<()> {
    sql::verify_owner(tx, actor).map_err(|error| match error {
        Error::QueryReturnedNoRows => Rejection::Job(Failure::Refused),
        _ => verified(error),
    })
}

pub(super) fn storage(error: Error) -> Rejection {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Rejection::Job(Failure::Busy),
        _ => Rejection::Fatal(sql_error(error)),
    }
}

pub(in crate::storage) fn verified(error: Error) -> Rejection {
    if error.sqlite_error_code() == Some(ErrorCode::OperationInterrupted) {
        return Rejection::Job(Failure::Refused);
    }
    storage(error)
}

fn statement(error: Error) -> Rejection {
    let text = match &error {
        // A stopped statement has no error of its own.
        _ if error.sqlite_error_code() == Some(ErrorCode::OperationInterrupted) => None,
        Error::SqliteFailure(_, Some(text)) => Some(text.clone()),
        Error::UserFunctionError(error) => Some(error.to_string()),
        _ => None,
    };
    let rejection = kind_of(error);
    match (
        rejection,
        text.and_then(|text| Message::try_from(text).ok()),
    ) {
        (
            Rejection::Job(kind @ (Failure::Invalid | Failure::Conflict | Failure::Refused)),
            Some(text),
        ) => Rejection::Statement(kind, text),
        (rejection, _) => rejection,
    }
}

fn kind_of(error: Error) -> Rejection {
    match error.sqlite_error_code() {
        // Of one statement: a full disk, too little memory, or no temporary file.
        Some(ErrorCode::DiskFull | ErrorCode::OutOfMemory | ErrorCode::CannotOpen) => {
            Rejection::Job(Failure::Busy)
        }
        Some(ErrorCode::ConstraintViolation) => Rejection::Job(Failure::Conflict),
        Some(ErrorCode::OperationInterrupted | ErrorCode::AuthorizationForStatementDenied) => {
            Rejection::Job(Failure::Refused)
        }
        Some(
            ErrorCode::Unknown
            | ErrorCode::TypeMismatch
            | ErrorCode::TooBig
            | ErrorCode::ParameterOutOfRange,
        ) => Rejection::Job(Failure::Invalid),
        None if matches!(
            error,
            Error::SqlInputError { .. }
                | Error::InvalidParameterCount(..)
                | Error::MultipleStatement
                | Error::UserFunctionError(_)
        ) =>
        {
            Rejection::Job(Failure::Invalid)
        }
        _ => storage(error),
    }
}

fn definition_error(error: Error) -> Rejection {
    let kind = |kind: sql::Rejection| match kind {
        sql::Rejection::Invalid => Failure::Invalid,
        sql::Rejection::Conflict => Failure::Conflict,
    };
    if let Error::UserFunctionError(source) = &error
        && let Some(refused) = source.downcast_ref::<sql::Refused>()
    {
        let kind = kind(refused.kind);
        return match Message::try_from(refused.text.clone()) {
            Ok(text) => Rejection::Statement(kind, text),
            Err(_) => Rejection::Job(kind),
        };
    }
    if let Error::UserFunctionError(source) = &error
        && let Some(&refused) = source.downcast_ref::<sql::Rejection>()
    {
        return Rejection::Job(kind(refused));
    }
    // A define runs SQL of the app too: the condition of an index.
    match error.sqlite_error_code() {
        Some(_) => statement(error),
        None => verified(error),
    }
}

pub(in crate::storage) fn query_error(error: sql::QueryError) -> Rejection {
    match error {
        sql::QueryError::Statement(error) => statement(error),
        sql::QueryError::Storage(error) => verified(error),
    }
}

fn watch_error(error: WatchError) -> Rejection {
    if let WatchError::Full(_) = error {
        return match Message::try_from(error.to_string()) {
            Ok(text) => Rejection::Statement(Failure::Busy, text),
            Err(_) => Rejection::Job(Failure::Busy),
        };
    }
    Rejection::Job(match error {
        WatchError::Limit | WatchError::Full(_) | WatchError::Busy => Failure::Busy,
        WatchError::Unknown | WatchError::Future => Failure::Invalid,
        WatchError::Rejected | WatchError::Interrupted => Failure::Refused,
        WatchError::Exhausted => return Rejection::Fatal(invalid()),
        WatchError::Storage(error) => return verified(error),
    })
}

/// A watch does not say why its query was rejected, so the statement is prepared once more.
fn rejected_watch(
    tx: &Transaction<'_>,
    compiled: &sql::Compiled,
    command: &sql::Statement,
) -> Rejection {
    // The constructor of the registry, so that the statement fails as it failed there.
    let query = match sql::QueryContext::reading(tx, compiled) {
        Ok(query) => query,
        Err(error) => return verified(error),
    };
    match query.reads(command) {
        Err(sql::QueryError::Statement(error)) => statement(error),
        Err(sql::QueryError::Storage(error)) => verified(error),
        Ok(_) => watch_error(WatchError::Rejected),
    }
}

fn finish<T>(
    registry: &mut Registry,
    interrupted: bool,
    result: Result<T, TxnFailure<Rejection>>,
) -> io::Result<Result<T, Refusal>> {
    match result {
        Ok(value) => Ok(Ok(value)),
        Err(TxnFailure::Busy) => Ok(Err((Failure::Busy, None))),
        Err(TxnFailure::Cancelled) => Ok(Err((Failure::Cancelled, None))),
        Err(TxnFailure::Rejected(Rejection::Job(_) | Rejection::Statement(..))) if interrupted => {
            Ok(Err((Failure::Cancelled, None)))
        }
        Err(TxnFailure::Rejected(Rejection::Job(kind))) => Ok(Err((kind, None))),
        Err(TxnFailure::Rejected(Rejection::Statement(kind, text))) => Ok(Err((kind, Some(text)))),
        Err(TxnFailure::Commit(error)) => {
            registry.invalidate();
            Err(error)
        }
        Err(TxnFailure::Rejected(Rejection::Fatal(error))) => {
            registry.invalidate();
            Err(error)
        }
        Err(TxnFailure::Storage(error)) => {
            registry.invalidate();
            Err(error)
        }
    }
}

/// Why a job was refused, and the text for the app if the statement itself has one.
type Refusal = (Failure, Option<Message>);

pub(super) fn refusal(sequence: NonZeroU64, (kind, message): Refusal) -> io::Result<Output> {
    Output::record(&Reply::Error {
        sequence,
        kind,
        message,
    })
}

pub(super) fn encode(sequence: NonZeroU64, outcome: Outcome) -> Work<Output> {
    outcome
        .validate()
        .map_err(|_| Rejection::Job(Failure::Refused))?;
    Output::record(&Reply::Result { sequence, outcome })
        .map_err(|_| Rejection::Job(Failure::Refused))
}

pub(super) fn executed(mut rows: Vec<sql::QueryResult>) -> Work<Outcome> {
    let result = rows
        .pop()
        .ok_or_else(|| Rejection::Fatal(invalid()))?
        .try_into()
        .map_err(|_| Rejection::Job(Failure::Refused))?;
    Ok(Outcome::Executed { result })
}

pub(super) fn batch(rows: Vec<sql::QueryResult>) -> Work<Outcome> {
    let results = rows
        .into_iter()
        .map(TryInto::try_into)
        .collect::<Result<_, _>>()
        .map_err(|_| Rejection::Job(Failure::Refused))?;
    Ok(Outcome::Batch { results })
}

fn finish_write<T>(
    registry: &mut Registry,
    interrupted: bool,
    result: Result<sql::WriteResult<T>, TxnFailure<sql::WriteError<Rejection>>>,
) -> io::Result<Result<sql::WriteResult<T>, Refusal>> {
    use sql::WriteError::*;
    finish(
        registry,
        interrupted,
        match result {
            Ok(value) => Ok(value),
            Err(TxnFailure::Rejected(error)) => Err(TxnFailure::Rejected(match error {
                Owner(Error::QueryReturnedNoRows) => Rejection::Job(Failure::Refused),
                Transaction(error) | Owner(error) => verified(error),
                Query(error) => query_error(error),
                InvalidInput => Rejection::Job(Failure::Invalid),
                Preflight(error) => error,
            })),
            Err(TxnFailure::Busy) => Err(TxnFailure::Busy),
            Err(TxnFailure::Cancelled) => Err(TxnFailure::Cancelled),
            Err(TxnFailure::Commit(error)) => Err(TxnFailure::Commit(error)),
            Err(TxnFailure::Storage(error)) => Err(TxnFailure::Storage(error)),
        },
    )
}

fn sealed_output(
    database: &mut Database,
    registry: &mut Registry,
    actor: &Service,
    sequence: NonZeroU64,
    write: Option<sql::Write<'_>>,
    outcome: impl FnOnce(Vec<sql::QueryResult>) -> Work<Outcome>,
) -> io::Result<Output> {
    let result = database.sealed_write(
        UNLIMITED,
        actor,
        registry,
        (sql::CapturePlan::default(), write),
        sql::Observer::OFF,
        |rows| encode(sequence, outcome(rows)?),
    );
    match finish_write(registry, database.store.cancel.interrupted(), result)? {
        Ok(write) => {
            if let Some((changes, _charge)) = write.capture {
                registry.commit(changes);
            }
            Ok(write.value)
        }
        Err(refused) => refusal(sequence, refused),
    }
}

pub(super) fn execute(
    database: &mut Database,
    registry: &mut Registry,
    sequence: NonZeroU64,
    peer: Peer,
    actor: &Service,
    op: Operation,
    cancel: &Cancel,
) -> io::Result<Output> {
    let op = match op {
        Operation::Execute { statement: command } => {
            let command = sql::Statement::try_from(command).ok();
            return sealed_output(
                database,
                registry,
                actor,
                sequence,
                command.as_ref().map(sql::Write::One),
                executed,
            );
        }
        Operation::ExecuteBatch { statements } => {
            let commands = statements
                .into_iter()
                .map(sql::Statement::try_from)
                .collect::<Result<Vec<_>, _>>()
                .ok();
            return sealed_output(
                database,
                registry,
                actor,
                sequence,
                commands.as_deref().map(sql::Write::Batch),
                batch,
            );
        }
        op => op,
    };
    let id = database.id();
    if let Operation::Define { definition } = &op {
        let schema = database.store.schema.transaction();
        let result = database.store.checked_primary_transaction(
            TransactionBehavior::Deferred,
            UNLIMITED,
            |tx, _| {
                verify(tx, &schema, id, Some(actor))?;
                sql::defined(&schema, tx, actor, definition).map_err(definition_error)
            },
        );
        if schema.failed() {
            registry.invalidate();
        }
        match finish(registry, database.store.cancel.interrupted(), result)? {
            Ok(true) => {
                return match encode(sequence, Outcome::Defined {}) {
                    Ok(output) => Ok(output),
                    Err(Rejection::Job(kind)) => refusal(sequence, (kind, None)),
                    Err(Rejection::Statement(kind, text)) => refusal(sequence, (kind, Some(text))),
                    Err(Rejection::Fatal(error)) => Err(error),
                };
            }
            Ok(false) => (),
            Err(refused) => return refusal(sequence, refused),
        }
    }
    let schema = database.store.schema.transaction();
    let mut registration = None;
    let mut watch_recovery = false;
    let behavior = if matches!(&op, Operation::Define { .. }) {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let budget = if matches!(&op, Operation::Define { .. }) {
        UNLIMITED
    } else {
        watch_budget(database)
    };
    let result = database
        .store
        .checked_primary_transaction(behavior, budget, |tx, capture| {
            let compiled = verify(tx, &schema, id, Some(actor))?;
            let mut invalidate = false;
            let outcome = match op {
                Operation::Define { definition } => {
                    capture.uninstall(tx).map_err(verified)?;
                    sql::define_in(&schema, tx, actor, &definition).map_err(definition_error)?;
                    invalidate = true;
                    Outcome::Defined {}
                }
                Operation::Watch { statement: command } => {
                    let command: sql::Statement = command
                        .try_into()
                        .map_err(|_| Rejection::Job(Failure::Invalid))?;
                    let outcome = registry
                        .watch(tx, &compiled, peer, actor, command.clone())
                        .map_err(|error| {
                            watch_recovery =
                                matches!(error, WatchError::Storage(_) | WatchError::Interrupted);
                            match error {
                                WatchError::Rejected => rejected_watch(tx, &compiled, &command),
                                error => watch_error(error),
                            }
                        })?;
                    watch_recovery = true;
                    let Outcome::Reset { watch, .. } = outcome else {
                        return Err(Rejection::Fatal(invalid()));
                    };
                    registration = Some(watch);
                    read_only(tx)?;
                    outcome
                }
                _ => return Err(Rejection::Fatal(invalid())),
            };
            let output = encode(sequence, outcome)?;
            Ok((output, invalidate))
        });
    if result.is_err() && watch_recovery {
        if let Some(watch) = registration {
            registry.unwatch(peer, watch);
        }
        registry.invalidate();
    } else if schema.failed() {
        registry.invalidate();
    }
    match finish(registry, database.store.cancel.interrupted(), result)? {
        Ok((buffer, invalidate)) => {
            // The SQL of a watch does not get the flag, so it is read here.
            if let Some(watch) = registration
                && cancel.is_cancelled()
            {
                registry.unwatch(peer, watch);
                return refusal(sequence, (Failure::Cancelled, None));
            }
            if invalidate {
                registry.invalidate();
            }
            Ok(buffer)
        }
        Err(refused) => refusal(sequence, refused),
    }
}

/// The one refusal of a read of tables that has a text for the app.
fn explained(op: &ToolOp) -> io::Result<Option<(Failure, Message)>> {
    let (kind, text) = match op {
        ToolOp::Tables { .. } => (Failure::Busy, TABLES_TOO_LARGE.to_owned()),
        ToolOp::DescribeTable { name } => (
            Failure::Unavailable,
            format!("Table \"{}\" does not exist.", name.as_ref()),
        ),
        _ => return Ok(None),
    };
    let text = Message::try_from(text).map_err(io::Error::other)?;
    Ok(Some((kind, text)))
}

pub(super) fn tool(
    database: &mut Database,
    registry: &mut Registry,
    sequence: NonZeroU64,
    actor: &Service,
    op: ToolOp,
) -> io::Result<Output> {
    let id = database.id();
    let behavior = if matches!(&op, ToolOp::Register { .. }) {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let explained = explained(&op)?;
    let refuse = |kind| match &explained {
        Some((explains, text)) if *explains == kind => Rejection::Statement(kind, text.clone()),
        _ => Rejection::Job(kind),
    };
    let schema = database.store.schema.transaction();
    let result = database.store.catalog_scoped(behavior, UNLIMITED, |tx| {
        verify(tx, &schema, id, Some(actor))?;
        let deadline = crate::ipc::until(UNLIMITED).map_err(Rejection::Fatal)?;
        let outcome = crate::storage::catalog::tool_operation(tx, actor, op, deadline)
            .map_err(verified)?
            .map_err(refuse)?;
        Output::record(&Reply::ToolResult { sequence, outcome }).map_err(|_| refuse(Failure::Busy))
    });
    match finish(registry, database.store.cancel.interrupted(), result)? {
        Ok(output) => Ok(output),
        Err(refused) => refusal(sequence, refused),
    }
}

#[cfg(test)]
impl Database {
    pub(in crate::storage) fn capture_write(
        &mut self,
        strategy: sql::CaptureStrategy,
        actor: &Service,
        registry: &mut Registry,
        statements: &[sql::Statement],
    ) -> io::Result<(Vec<sql::QueryResult>, sql::Changes)> {
        self.capture_write_timed(strategy, actor, registry, statements, |_| {})
    }

    pub(in crate::storage) fn capture_write_timed(
        &mut self,
        strategy: sql::CaptureStrategy,
        actor: &Service,
        registry: &mut Registry,
        statements: &[sql::Statement],
        observe: impl FnMut(sql::CapturePhase),
    ) -> io::Result<(Vec<sql::QueryResult>, sql::Changes)> {
        self.capture_candidate(
            sql::CapturePlan::Keys(strategy),
            actor,
            registry,
            statements,
            observe,
        )
    }

    pub(in crate::storage) fn capture_write_projected(
        &mut self,
        actor: &Service,
        registry: &mut Registry,
        statements: &[sql::Statement],
    ) -> io::Result<(Vec<sql::QueryResult>, sql::Changes)> {
        self.capture_write_projected_timed(actor, registry, statements, |_| {})
    }

    pub(in crate::storage) fn capture_write_projected_timed(
        &mut self,
        actor: &Service,
        registry: &mut Registry,
        statements: &[sql::Statement],
        observe: impl FnMut(sql::CapturePhase),
    ) -> io::Result<(Vec<sql::QueryResult>, sql::Changes)> {
        self.capture_candidate(
            sql::CapturePlan::Projected,
            actor,
            registry,
            statements,
            observe,
        )
    }

    fn capture_candidate(
        &mut self,
        plan: sql::CapturePlan,
        actor: &Service,
        registry: &mut Registry,
        statements: &[sql::Statement],
        mut observe: impl FnMut(sql::CapturePhase),
    ) -> io::Result<(Vec<sql::QueryResult>, sql::Changes)> {
        let result = self.sealed_write(
            BUDGET,
            actor,
            registry,
            (plan, Some(sql::Write::Batch(statements))),
            sql::Observer::timed(&mut observe),
            Ok,
        );
        let write = finish_write(registry, false, result)?
            .map_err(|kind| io::Error::other(format!("SQL write refused: {kind:?}")))?;
        let changes = write.capture.map_or_else(
            || sql::Changes::Tables(Default::default()),
            |(changes, _)| changes,
        );
        Ok((write.value, changes))
    }
}

pub(super) enum Next {
    Current(Version),
    Ready(Output),
    Error(Failure),
}

pub(super) fn next(
    database: &mut Database,
    registry: &mut Registry,
    peer: Peer,
    actor: &Service,
    sequence: NonZeroU64,
    (watch, after): (Watch, Option<Version>),
) -> io::Result<Next> {
    let id = database.id();
    let mut refresh_started = false;
    let schema = database.store.schema.transaction();
    let budget = watch_budget(database);
    let result = database
        .store
        .checked_transaction(TransactionBehavior::Deferred, budget, |tx| {
            let compiled = verify(tx, &schema, id, Some(actor))?;
            registry
                .needs_refresh(peer, watch, after)
                .map_err(watch_error)?;
            refresh_started = true;
            let next = registry
                .next(tx, &compiled, peer, watch, after)
                .map_err(watch_error)?;
            read_only(tx)?;
            match next {
                watch::Next::Current(version) => Ok(Next::Current(version)),
                watch::Next::Ready(outcome) => encode(sequence, outcome).map(Next::Ready),
            }
        });
    if result.is_err() && (refresh_started || schema.failed()) {
        registry.invalidate();
    }
    Ok(finish(registry, false, result)?.unwrap_or_else(|(kind, _)| Next::Error(kind)))
}

#[cfg(test)]
#[path = "../../tests/schema_bench.rs"]
mod schema_bench;

#[cfg(test)]
mod tests {
    use std::{
        io::{BufRead, BufReader},
        os::unix::net::UnixStream,
    };

    use ko_wire::protocol::{
        self,
        tools::data::{Cell, Row, Statement},
    };

    use super::*;
    use crate::ipc::GUARD;
    use crate::storage::{
        tests::{Project, workloads::consumer::Consumer},
        transactions::{Key, Pool},
        watch::WatchPlan,
    };

    #[test]
    fn a_fault_and_an_interrupt_have_no_text() {
        let error = |code| {
            let text = "text of SQLite".to_owned();
            Error::SqliteFailure(rusqlite::ffi::Error::new(code), Some(text))
        };
        use rusqlite::ffi::{SQLITE_FULL, SQLITE_INTERRUPT, SQLITE_IOERR};
        assert!(matches!(
            statement(error(SQLITE_FULL)),
            Rejection::Job(Failure::Busy)
        ));
        assert!(matches!(
            statement(error(SQLITE_IOERR)),
            Rejection::Fatal(_)
        ));
        assert!(matches!(
            statement(error(SQLITE_INTERRUPT)),
            Rejection::Job(Failure::Refused)
        ));
    }

    #[test]
    fn sealed_write_verification_classifies_interruption_and_missing_identity() {
        let mut registry = Registry::new(uuid::Uuid::nil());
        for wrap in [sql::WriteError::Transaction, sql::WriteError::Owner] {
            let interrupted = Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_INTERRUPT),
                None,
            );
            let result = finish_write::<()>(
                &mut registry,
                false,
                Err(TxnFailure::Rejected(wrap(interrupted))),
            )
            .unwrap();
            assert_eq!(result.unwrap_err().0, Failure::Refused);
        }
        assert_eq!(
            finish_write::<()>(
                &mut registry,
                false,
                Err(TxnFailure::Rejected(sql::WriteError::Owner(
                    Error::QueryReturnedNoRows
                )))
            )
            .unwrap()
            .unwrap_err()
            .0,
            Failure::Refused
        );
        assert_eq!(
            finish_write::<()>(
                &mut registry,
                false,
                Err(TxnFailure::Rejected(sql::WriteError::Transaction(
                    Error::QueryReturnedNoRows
                )))
            )
            .unwrap_err()
            .kind(),
            io::ErrorKind::InvalidData
        );
    }

    fn reply(mut output: Output) -> Reply {
        let (sender, receiver) = UnixStream::pair().unwrap();
        receiver.set_read_timeout(Some(GUARD)).unwrap();
        sender.set_write_timeout(Some(GUARD)).unwrap();
        assert!(output.write(&sender).unwrap());
        let mut line = String::new();
        BufReader::new(receiver).read_line(&mut line).unwrap();
        protocol::decode(line.as_bytes()).unwrap()
    }

    #[test]
    fn a_failed_commit_of_each_path_is_busy_and_saves_nothing() {
        use crate::storage::injected::{self, Commit};

        let project = Project::new();
        let mut db = project.open();
        let state = db.store.files.state.clone();
        let name = "sales".to_owned().try_into().unwrap();
        let secret: ko_wire::protocol::tools::EnrollmentSecret = "1".repeat(64).try_into().unwrap();
        let actor = db
            .enroll(&name, &secret, None, None)
            .unwrap()
            .unwrap()
            .service;
        let credential = ko_wire::protocol::tools::Credential {
            service: actor.clone(),
            secret,
        };
        let mut registry = Registry::new(db.id());
        let peer = Peer::new(NonZeroU64::MIN);
        let run = |db: &mut Database, registry: &mut Registry, op: &str| {
            let op = protocol::decode(op.as_bytes()).unwrap();
            let sequence = NonZeroU64::MIN;
            reply(execute(db, registry, sequence, peer, &actor, op, &Cancel::new()).unwrap())
        };
        let define = |name: &str| {
            let table = crate::table_name::row_prefix(name);
            format!(
                r#"{{"type":"define","definition":{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}}}},"required":["id"]}}}}}}"#
            )
        };
        let insert = |n: u32| {
            format!(
                r#"{{"sql":"INSERT INTO \"sales.item\" VALUES ('item_00000000{n:012}')","params":[]}}"#
            )
        };
        assert!(matches!(
            run(&mut db, &mut registry, &define("Item")),
            Reply::Result { .. }
        ));
        let mut pool = Pool::open(&mut db).unwrap();
        let mut slots = pool.slots();
        let busy = |reply: Reply| {
            assert!(
                matches!(
                    reply,
                    Reply::Error {
                        kind: Failure::Busy,
                        ..
                    }
                ),
                "{reply:?}"
            );
        };
        for (round, commit) in (0..).zip([Commit::FullOpen, Commit::FullRolledBack]) {
            let watch = r#"{"type":"watch","statement":{"sql":"SELECT id FROM \"sales.item\"","params":[]}}"#;
            let Reply::Result {
                outcome: Outcome::Reset { watch, version, .. },
                ..
            } = run(&mut db, &mut registry, watch)
            else {
                panic!("expected a watch")
            };
            let first = round * 10;
            let single = format!(r#"{{"type":"execute","statement":{}}}"#, insert(first));
            let batch = format!(
                r#"{{"type":"execute_batch","statements":[{}]}}"#,
                insert(first + 1)
            );
            for op in [&single, &batch, &define(&format!("Extra{round}"))] {
                injected::set(&state, commit);
                busy(run(&mut db, &mut registry, op));
                assert!(!injected::waits(&state));
            }
            let key = Key::new(NonZeroU64::MIN);
            let statement = protocol::decode(insert(first + 2).as_bytes()).unwrap();
            slots.begin(&mut db, key).unwrap().unwrap();
            slots
                .execute(&mut db, &registry, key, &actor, statement)
                .unwrap()
                .unwrap();
            injected::set(&state, commit);
            let end = slots.end(&mut db, &mut registry, key, true).unwrap();
            assert_eq!(end.unwrap_err(), Failure::Busy);
            assert!(!registry.needs_refresh(peer, watch, Some(version)).unwrap());

            let other = format!("other{round}").try_into().unwrap();
            let enroll = |db: &mut Database| db.enroll(&other, &credential.secret, None, None);
            injected::set(&state, commit);
            assert!(enroll(&mut db).unwrap().is_err());
            enroll(&mut db).unwrap().unwrap();

            let title = format!("title{round}").try_into().unwrap();
            injected::set(&state, commit);
            let refused = db.authenticate(&credential, Some(&title), None).unwrap();
            assert!(refused.is_err());
            let kept = db.authenticate(&credential, None, None).unwrap().unwrap();
            assert_ne!(kept.title, title);

            let register = format!(
                r#"{{"type":"register","tools":[{{"name":"Run{round}","description":"d","input":"true","output":"true"}}]}}"#
            );
            let register = |db: &mut Database, registry: &mut Registry| {
                let op = protocol::decode(register.as_bytes()).unwrap();
                reply(tool(db, registry, NonZeroU64::MIN, &actor, op).unwrap())
            };
            injected::set(&state, commit);
            busy(register(&mut db, &mut registry));
            assert!(matches!(
                register(&mut db, &mut registry),
                Reply::ToolResult { .. }
            ));

            // The same writes now work: nothing of them was saved before.
            for op in [&single, &batch, &define(&format!("Extra{round}"))] {
                assert!(matches!(
                    run(&mut db, &mut registry, op),
                    Reply::Result { .. }
                ));
            }
            let statement = protocol::decode(insert(first + 2).as_bytes()).unwrap();
            slots.begin(&mut db, key).unwrap().unwrap();
            slots
                .execute(&mut db, &registry, key, &actor, statement)
                .unwrap()
                .unwrap();
            slots
                .end(&mut db, &mut registry, key, true)
                .unwrap()
                .unwrap();
        }

        injected::set(&state, Commit::Io);
        let statement = protocol::decode(insert(90).as_bytes()).unwrap();
        let key = Key::new(NonZeroU64::MIN);
        slots.begin(&mut db, key).unwrap().unwrap();
        slots
            .execute(&mut db, &registry, key, &actor, statement)
            .unwrap()
            .unwrap();
        let end = slots.end(&mut db, &mut registry, key, true).unwrap();
        assert_eq!(end.unwrap_err(), Failure::UnknownOutcome);
        injected::set(&state, Commit::Io);
        let op = format!(r#"{{"type":"execute","statement":{}}}"#, insert(91));
        let op = protocol::decode(op.as_bytes()).unwrap();
        let sequence = NonZeroU64::MIN;
        assert!(
            execute(
                &mut db,
                &mut registry,
                sequence,
                peer,
                &actor,
                op,
                &Cancel::new()
            )
            .is_err()
        );
    }

    #[test]
    fn an_identical_define_takes_no_write_lock_and_a_failed_load_invalidates_watches() {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let mut registry = Registry::new(db.id());
        let sequence = NonZeroU64::MIN;
        let peer = Peer::new(sequence);
        let definition: sql::Definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
        let define = |db: &mut Database, registry: &mut Registry, definition: &sql::Definition| {
            let op = Operation::Define {
                definition: definition.clone(),
            };
            reply(execute(db, registry, sequence, peer, &actor, op, &Cancel::new()).unwrap())
        };
        define(&mut db, &mut registry, &definition);
        let watch = Operation::Watch {
            statement: Statement {
                sql: r#"SELECT id FROM "sales.item""#.to_owned(),
                params: Vec::new(),
            },
        };
        let Reply::Result {
            outcome: Outcome::Reset { watch, version, .. },
            ..
        } = reply(
            execute(
                &mut db,
                &mut registry,
                sequence,
                peer,
                &actor,
                watch,
                &Cancel::new(),
            )
            .unwrap(),
        )
        else {
            panic!("expected a watch")
        };

        let entropy = std::fs::File::open("/dev/urandom").unwrap();
        let writer = db.store.files.connect(entropy).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(matches!(
            define(&mut db, &mut registry, &definition),
            Reply::Result {
                outcome: Outcome::Defined {},
                ..
            }
        ));
        assert!(!registry.needs_refresh(peer, watch, Some(version)).unwrap());
        writer.execute_batch("ROLLBACK").unwrap();

        writer
            .execute_batch(r#"ALTER TABLE "sales.item" ADD COLUMN other TEXT"#)
            .unwrap();
        let after = (watch, Some(version));
        assert!(next(&mut db, &mut registry, peer, &actor, sequence, after).is_err());
        assert!(registry.needs_refresh(peer, watch, Some(version)).unwrap());
    }

    #[test]
    fn a_full_database_refuses_the_job_and_nothing_more() {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let mut registry = Registry::new(db.id());
        let sequence = NonZeroU64::MIN;
        let peer = Peer::new(sequence);
        let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"},"text":{"type":"string"}},"required":["id"]}}"#).unwrap();
        let mut run = |db: &mut Database, op| {
            reply(
                execute(
                    db,
                    &mut registry,
                    sequence,
                    peer,
                    &actor,
                    op,
                    &Cancel::new(),
                )
                .unwrap(),
            )
        };
        run(&mut db, Operation::Define { definition });
        let insert = |n: u32, bytes: usize| Statement {
            sql: format!(
                r#"INSERT INTO "sales.item" VALUES ('item_00000000{n:012}', '{}')"#,
                "x".repeat(bytes)
            ),
            params: Vec::new(),
        };
        let pages: i64 = db
            .store
            .connection
            .pragma_query_value(None, "page_count", |row| row.get(0))
            .unwrap();
        db.store
            .connection
            .pragma_update(None, "max_page_count", pages)
            .unwrap();
        for op in [
            Operation::Execute {
                statement: insert(1, 60_000),
            },
            Operation::ExecuteBatch {
                statements: vec![insert(2, 1), insert(3, 60_000)],
            },
        ] {
            assert!(matches!(
                run(&mut db, op),
                Reply::Error {
                    kind: Failure::Busy,
                    ..
                }
            ));
            assert!(db.store.connection.is_autocommit());
        }
        let after = run(
            &mut db,
            Operation::Execute {
                statement: insert(4, 1),
            },
        );
        assert!(matches!(after, Reply::Result { .. }), "{after:?}");
        db.close().unwrap();
    }

    /// The condition of an index is SQL of the app, so no error of it ends the process.
    #[test]
    fn a_define_that_fails_in_sqlite_refuses_the_job_and_nothing_more() {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let mut registry = Registry::new(db.id());
        let sequence = NonZeroU64::MIN;
        let peer = Peer::new(sequence);
        let definition = |condition: Option<&str>| {
            let index = condition.map_or(String::new(), |condition| {
                format!(
                    r#","indexes":[{{"unique":false,"on":[{{"field":"text","desc":false}}],"where":"{condition}"}}]"#
                )
            });
            protocol::decode(format!(r#"{{"name":"Item","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{{20}}$"}},"text":{{"type":"string"}}}},"required":["id"]}}{index}}}"#).as_bytes()).unwrap()
        };
        let mut run = |db: &mut Database, op| {
            reply(
                execute(
                    db,
                    &mut registry,
                    sequence,
                    peer,
                    &actor,
                    op,
                    &Cancel::new(),
                )
                .unwrap(),
            )
        };
        let define = |condition| Operation::Define {
            definition: definition(condition),
        };
        let insert = |n: u32| Operation::Execute {
            statement: Statement {
                sql: format!(
                    r#"INSERT INTO "sales.item" VALUES ('item_00000000{n:012}', '{}')"#,
                    "x".repeat(60_000)
                ),
                params: Vec::new(),
            },
        };
        run(&mut db, define(None));
        run(&mut db, insert(1));
        // The texts of a refused define and of a refused row id reach the app.
        let wrong_id = Operation::Execute {
            statement: Statement {
                sql: r#"INSERT INTO "sales.item" (id) VALUES ('other_00000000000000000001')"#
                    .into(),
                params: Vec::new(),
            },
        };
        for (op, kind, text) in [
            (
                define(Some("nope > 1")),
                Failure::Invalid,
                r#"index on text: no such column: nope, in where "nope > 1""#,
            ),
            (
                wrong_id,
                Failure::Conflict,
                r#"sales.Item.id: expected an id of "item" (item_ and 20 characters), got one with the prefix "other""#,
            ),
        ] {
            let reply = run(&mut db, op);
            assert!(
                matches!(&reply, Reply::Error { kind: of, message: Some(message), .. }
                    if *of == kind && *message == Message::try_from(text.to_owned()).unwrap()),
                "{reply:?}"
            );
        }
        let pages = |db: &Database| -> i64 {
            db.store
                .connection
                .pragma_query_value(None, "page_count", |row| row.get(0))
                .unwrap()
        };
        let cases = [
            (
                "length(zeroblob(20000000)) > length(text)",
                Failure::Invalid,
            ),
            ("printf('%.1000000000f', 1.0) > text", Failure::Invalid),
            ("text != ''", Failure::Busy),
        ];
        for (n, (condition, expected)) in (2..).zip(cases) {
            if expected == Failure::Busy {
                let full = pages(&db);
                db.store
                    .connection
                    .pragma_update(None, "max_page_count", full)
                    .unwrap();
            }
            let refused = run(&mut db, define(Some(condition)));
            assert!(
                matches!(&refused, Reply::Error { kind, .. } if *kind == expected),
                "{condition}: {refused:?}"
            );
            assert!(db.store.connection.is_autocommit());
            db.store
                .connection
                .pragma_update(None, "max_page_count", i64::from(u32::MAX - 1))
                .unwrap();
            let after = run(&mut db, insert(n));
            assert!(matches!(after, Reply::Result { .. }), "{after:?}");
            let indexes: i64 = db
                .store
                .connection
                .query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE name LIKE 'sales.item:%'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(indexes, 0, "{condition}");
        }
        db.close().unwrap();
        project.open().close().unwrap();
    }

    #[test]
    fn writes_alone_compile_a_new_schema_once() {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let mut registry = Registry::new(db.id());
        let sequence = NonZeroU64::MIN;
        let peer = Peer::new(sequence);
        let run = |db: &mut Database, registry: &mut Registry, op| {
            reply(execute(db, registry, sequence, peer, &actor, op, &Cancel::new()).unwrap())
        };
        let define = |name: &str| {
            let table = crate::table_name::row_prefix(name);
            Operation::Define {
            definition: protocol::decode(format!(r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}}}},"required":["id"]}}}}"#).as_bytes()).unwrap(),
        }
        };
        let insert = |n: u8| Statement {
            sql: format!(r#"INSERT INTO "sales.item" VALUES ('item_00000000{n:012}')"#),
            params: Vec::new(),
        };
        let write = |db: &mut Database, registry: &mut Registry, n| {
            let statement = insert(n);
            let reply = run(db, registry, Operation::Execute { statement });
            assert!(
                matches!(
                    reply,
                    Reply::Result {
                        outcome: Outcome::Executed { .. },
                        ..
                    }
                ),
                "{reply:?}"
            );
        };

        run(&mut db, &mut registry, define("Item"));
        sql::COMPILES.set(0);
        for n in 0..10 {
            write(&mut db, &mut registry, n);
        }
        assert_eq!(sql::COMPILES.get(), 1);

        drop(db);
        let mut db = project.open();
        let mut registry = Registry::new(db.id());
        sql::COMPILES.set(0);
        write(&mut db, &mut registry, 10);
        assert_eq!(sql::COMPILES.get(), 0);

        let mut pool = Pool::open(&mut db).unwrap();
        let mut slots = pool.slots();
        let key = Key::new(sequence);
        run(&mut db, &mut registry, define("Extra"));
        sql::COMPILES.set(0);
        for n in 11..21 {
            slots.begin(&mut db, key).unwrap().unwrap();
            slots
                .execute(&mut db, &registry, key, &actor, insert(n))
                .unwrap()
                .unwrap();
            slots
                .end(&mut db, &mut registry, key, true)
                .unwrap()
                .unwrap();
        }
        assert_eq!(sql::COMPILES.get(), 1);
        drop(slots);
        pool.close().unwrap();
    }

    #[test]
    fn writes_are_recorded_across_reinstalls_and_after_a_rolled_back_install() {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let mut registry = Registry::new(db.id());
        let sequence = NonZeroU64::MIN;
        let peer = Peer::new(sequence);
        let run = |db: &mut Database, registry: &mut Registry, op| {
            reply(execute(db, registry, sequence, peer, &actor, op, &Cancel::new()).unwrap())
        };
        let define = |name: &str| {
            let table = crate::table_name::row_prefix(name);
            Operation::Define {
            definition: protocol::decode(format!(r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}}}},"required":["id"]}}}}"#).as_bytes()).unwrap(),
        }
        };
        let watch = |table: &str| Operation::Watch {
            statement: Statement {
                sql: format!(r#"SELECT id FROM "sales.{table}""#),
                params: Vec::new(),
            },
        };
        let insert = |table: &str, n: u8| Operation::Execute {
            statement: Statement {
                sql: format!(r#"INSERT INTO "sales.{table}" VALUES ('{table}_00000000{n:012}')"#),
                params: Vec::new(),
            },
        };
        let done = |reply| {
            assert!(
                matches!(
                    reply,
                    Reply::Result {
                        outcome: Outcome::Executed { .. },
                        ..
                    }
                ),
                "{reply:?}"
            );
        };
        let version = |reply| match reply {
            Reply::Result {
                outcome: Outcome::Reset { watch, version, .. },
                ..
            } => (watch, version),
            reply => panic!("{reply:?}"),
        };
        let changed = |db: &mut Database, registry: &mut Registry, (watch, after)| {
            let after = (watch, Some(after));
            let next = next(db, registry, peer, &actor, sequence, after).unwrap();
            assert!(matches!(next, Next::Ready(_)));
        };

        run(&mut db, &mut registry, define("Item"));
        let item = version(run(&mut db, &mut registry, watch("item")));
        done(run(&mut db, &mut registry, insert("item", 1)));
        changed(&mut db, &mut registry, item);

        run(&mut db, &mut registry, define("Extra"));
        done(run(&mut db, &mut registry, insert("item", 2)));
        // Another set of sources: the triggers are installed again.
        let extra = version(run(&mut db, &mut registry, watch("extra")));
        done(run(&mut db, &mut registry, insert("extra", 3)));
        changed(&mut db, &mut registry, extra);

        run(&mut db, &mut registry, define("Third"));
        assert!(matches!(
            run(&mut db, &mut registry, insert("item", 1)),
            Reply::Error {
                kind: Failure::Conflict,
                ..
            }
        ));
        done(run(&mut db, &mut registry, insert("extra", 4)));
        changed(&mut db, &mut registry, extra);
        changed(&mut db, &mut registry, item);
    }

    #[test]
    fn projected_worker_batches_and_reads_with_installed_triggers_under_writer() {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let mut registry = Registry::new(db.id());
        let sequence = NonZeroU64::MIN;
        let peer = Peer::new(sequence);
        let (sender, receiver) = UnixStream::pair().unwrap();
        receiver.set_read_timeout(Some(GUARD)).unwrap();
        sender.set_write_timeout(Some(GUARD)).unwrap();
        let mut receiver = BufReader::new(receiver);
        let mut receive = |mut output: Output| {
            assert!(output.write(&sender).unwrap());
            let mut line = String::new();
            receiver.read_line(&mut line).unwrap();
            protocol::decode::<Reply>(line.as_bytes()).unwrap()
        };
        let statement = |sql: &str| Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
        let mut run = |op| {
            receive(
                execute(
                    &mut db,
                    &mut registry,
                    sequence,
                    peer,
                    &actor,
                    op,
                    &Cancel::new(),
                )
                .unwrap(),
            )
        };
        assert!(matches!(
            run(Operation::Define { definition }),
            Reply::Result {
                outcome: Outcome::Defined {},
                ..
            }
        ));
        let Reply::Result {
            outcome: Outcome::Reset { watch, version, .. },
            ..
        } = run(Operation::Watch {
            statement: statement(r#"SELECT id FROM "sales.item" ORDER BY id"#),
        })
        else {
            panic!("expected a watch")
        };
        let values = (1..=70)
            .map(|n| format!("('item_00000000{n:012}')"))
            .collect::<Vec<_>>()
            .join(",");
        let insert = format!(r#"INSERT INTO "sales.item" (id) VALUES {values}"#);
        let read = statement(r#"SELECT count(*) FROM "sales.item""#);
        assert!(matches!(
            run(Operation::ExecuteBatch {
                statements: vec![statement(&insert), read.clone()]
            }),
            Reply::Result {
                outcome: Outcome::Batch { .. },
                ..
            }
        ));
        assert_eq!(registry.plan(peer, watch).unwrap(), WatchPlan::Incremental);
        let Next::Ready(_) = next(
            &mut db,
            &mut registry,
            peer,
            &actor,
            sequence,
            (watch, Some(version)),
        )
        .unwrap() else {
            panic!("expected a projected update")
        };
        assert_eq!(registry.stats().direct_rows, 70);
        assert_eq!(registry.stats().key_probes, 0);
        let triggers: u32 = db
            .store
            .connection
            .query_one(
                "SELECT count(*) FROM temp.sqlite_schema WHERE type = 'trigger'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(triggers, 3);

        let mut pool = Pool::open(&mut db).unwrap();
        let mut slots = pool.slots();
        let key = Key::new(sequence);
        slots.begin(&mut db, key).unwrap().unwrap();
        slots
            .execute(
                &mut db,
                &registry,
                key,
                &actor,
                statement(r#"DELETE FROM "sales.item""#),
            )
            .unwrap()
            .unwrap();
        let Reply::Result {
            outcome: Outcome::Executed { result },
            ..
        } = receive(
            execute(
                &mut db,
                &mut registry,
                sequence,
                peer,
                &actor,
                Operation::Execute { statement: read },
                &Cancel::new(),
            )
            .unwrap(),
        )
        else {
            panic!("expected committed rows under the writer lock")
        };
        assert_eq!(
            result.rows,
            [Row(vec![Cell::Integer {
                value: "70".to_owned().try_into().unwrap()
            }])]
        );
        assert_eq!(
            slots.end(&mut db, &mut registry, key, false).unwrap(),
            Ok(false)
        );
        drop(slots);
        pool.close().unwrap();
        db.close().unwrap();
    }

    #[test]
    fn catalog_transactions_cannot_write_service_tables_and_leave_watches_current() {
        let project = Project::new();
        let mut db = project.open();
        let name: ko_wire::protocol::tools::ServiceName = "sales".to_owned().try_into().unwrap();
        let secret: ko_wire::protocol::tools::EnrollmentSecret = "1".repeat(64).try_into().unwrap();
        let actor = db
            .enroll(&name, &secret, None, None)
            .unwrap()
            .unwrap()
            .service;
        let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
        db.store
            .transaction(GUARD, |tx| sql::define(tx, &actor, &definition))
            .unwrap();
        for write in [
            r#"INSERT INTO "sales.item" VALUES ('item_00000000000000000001')"#,
            r#"DELETE FROM "sales.item""#,
            "DELETE FROM main.koapp_definitions",
        ] {
            let result = db
                .store
                .catalog_scoped(TransactionBehavior::Immediate, GUARD, |tx| {
                    tx.execute(write, [])
                });
            assert!(
                matches!(result, Err(TxnFailure::Rejected(ref error))
                    if error.sqlite_error_code() == Some(ErrorCode::AuthorizationForStatementDenied)),
                "{write}"
            );
        }

        let mut registry = Registry::new(db.id());
        let peer = Peer::new(NonZeroU64::MIN);
        let statement = sql::Statement {
            sql: r#"SELECT id FROM "sales.item" ORDER BY id"#.to_owned(),
            params: Vec::new(),
        };
        let reset = db
            .store
            .transaction(GUARD, |tx| {
                Ok(registry
                    .watch(tx, &sql::compiled(tx), peer, &actor, statement)
                    .unwrap())
            })
            .unwrap();
        let Outcome::Reset { watch, version, .. } = reset else {
            panic!("expected a watch")
        };
        let before = registry.stats();
        let other: ko_wire::protocol::tools::ServiceName = "other".to_owned().try_into().unwrap();
        db.enroll(&other, &secret, None, None).unwrap().unwrap();
        let credential = ko_wire::protocol::tools::Credential {
            service: actor.clone(),
            secret,
        };
        let title = "New title".to_owned().try_into().unwrap();
        db.authenticate(&credential, Some(&title), None)
            .unwrap()
            .unwrap();
        let tools = protocol::decode(
            br#"{"type":"register","tools":[{"name":"Run","description":"d","input":"true","output":"true"}]}"#,
        )
        .unwrap();
        tool(&mut db, &mut registry, NonZeroU64::MIN, &actor, tools).unwrap();
        assert!(!registry.needs_refresh(peer, watch, Some(version)).unwrap());
        let Next::Current(current) = next(
            &mut db,
            &mut registry,
            peer,
            &actor,
            NonZeroU64::MIN,
            (watch, Some(version)),
        )
        .unwrap() else {
            panic!("expected a current watch")
        };
        assert_eq!(current, version);
        let after = registry.stats();
        assert_eq!(
            (after.refreshes, after.reseeds, after.resets),
            (before.refreshes, before.reseeds, before.resets)
        );
        db.close().unwrap();
    }

    #[test]
    fn every_commit_path_leaves_a_watch_equal_to_sqlite() {
        let project = Project::new();
        let mut db = project.open();
        let name: ko_wire::protocol::tools::ServiceName = "sales".to_owned().try_into().unwrap();
        let secret: ko_wire::protocol::tools::EnrollmentSecret = "1".repeat(64).try_into().unwrap();
        let actor = db
            .enroll(&name, &secret, None, None)
            .unwrap()
            .unwrap()
            .service;
        let definition = |name: &str| -> sql::Definition {
            let table = crate::table_name::row_prefix(name);
            protocol::decode(format!(r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}}}},"required":["id"]}}}}"#).as_bytes()).unwrap()
        };
        db.store
            .transaction(GUARD, |tx| {
                sql::define(tx, &actor, &definition("Item"))?;
                sql::define(tx, &actor, &definition("Other"))
            })
            .unwrap();
        let mut registry = Registry::new(db.id());
        let sequence = NonZeroU64::MIN;
        let peer = Peer::new(sequence);
        let query = sql::Statement {
            sql: r#"SELECT id FROM "sales.item" ORDER BY id"#.to_owned(),
            params: Vec::new(),
        };
        let reset = db
            .store
            .transaction(GUARD, |tx| {
                Ok(registry
                    .watch(tx, &sql::compiled(tx), peer, &actor, query.clone())
                    .unwrap())
            })
            .unwrap();
        let mut client = Consumer::new(reset);
        let mut check = |db: &mut Database, registry: &mut Registry, rows: usize, path: &str| {
            let (outcome, expected) = db
                .store
                .transaction(GUARD, |tx| {
                    let next = registry
                        .next(
                            tx,
                            &sql::compiled(tx),
                            peer,
                            client.watch,
                            Some(client.version),
                        )
                        .unwrap();
                    let outcome = match next {
                        watch::Next::Ready(outcome) => Some(outcome),
                        watch::Next::Current(_) => None,
                    };
                    let result = sql::execute(tx, &query, sql::Mode::Watch)?;
                    let result = ko_wire::protocol::tools::data::Query::try_from(result).unwrap();
                    Ok((outcome, result.rows))
                })
                .unwrap();
            if let Some(outcome) = outcome {
                client.deliver(outcome).unwrap();
            }
            assert_eq!(client.rows(), expected, "{path}");
            assert_eq!(expected.len(), rows, "{path}");
            (client.version, client.keys())
        };
        let insert = |table: &str, n: u32| Statement {
            sql: format!(r#"INSERT INTO "sales.{table}" VALUES ('{table}_00000000{n:012}')"#),
            params: Vec::new(),
        };
        let run = |db: &mut Database, registry: &mut Registry, op: Operation| {
            execute(db, registry, sequence, peer, &actor, op, &Cancel::new()).unwrap();
        };

        let statement = insert("item", 1);
        run(&mut db, &mut registry, Operation::Execute { statement });
        check(&mut db, &mut registry, 1, "execute");
        let statements = vec![insert("item", 2), insert("item", 3)];
        run(
            &mut db,
            &mut registry,
            Operation::ExecuteBatch { statements },
        );
        check(&mut db, &mut registry, 3, "batch");

        let mut pool = Pool::open(&mut db).unwrap();
        let mut slots = pool.slots();
        let key = Key::new(sequence);
        for (n, commit, rows, path) in [(4, true, 4, "commit"), (5, false, 4, "rollback")] {
            slots.begin(&mut db, key).unwrap().unwrap();
            slots
                .execute(&mut db, &registry, key, &actor, insert("item", n))
                .unwrap()
                .unwrap();
            assert_eq!(
                slots.end(&mut db, &mut registry, key, commit).unwrap(),
                Ok(commit)
            );
            check(&mut db, &mut registry, rows, path);
        }

        // Commits which touch no watched table.
        let unchanged = check(&mut db, &mut registry, 4, "before");
        let view = |registry: &Registry| {
            let stats = registry.stats();
            (
                stats.refreshes,
                stats.reseeds,
                stats.resets,
                stats.retained_bytes,
            )
        };
        let before = view(&registry);
        let statement = insert("other", 1);
        run(&mut db, &mut registry, Operation::Execute { statement });
        assert_eq!(check(&mut db, &mut registry, 4, "other table"), unchanged);
        let other: ko_wire::protocol::tools::ServiceName = "other".to_owned().try_into().unwrap();
        db.enroll(&other, &secret, None, None).unwrap().unwrap();
        assert_eq!(check(&mut db, &mut registry, 4, "enroll"), unchanged);
        let credential = ko_wire::protocol::tools::Credential {
            service: actor.clone(),
            secret: secret.clone(),
        };
        let title = "New title".to_owned().try_into().unwrap();
        db.authenticate(&credential, Some(&title), None)
            .unwrap()
            .unwrap();
        assert_eq!(check(&mut db, &mut registry, 4, "authenticate"), unchanged);
        let tools = protocol::decode(
            br#"{"type":"register","tools":[{"name":"Run","description":"d","input":"true","output":"true"}]}"#,
        )
        .unwrap();
        tool(&mut db, &mut registry, sequence, &actor, tools).unwrap();
        assert_eq!(check(&mut db, &mut registry, 4, "register"), unchanged);
        assert_eq!(view(&registry), before);

        let definition = definition("Third");
        run(&mut db, &mut registry, Operation::Define { definition });
        check(&mut db, &mut registry, 4, "define");
        drop(slots);
        pool.close().unwrap();
        db.close().unwrap();
    }

    #[test]
    fn each_capture_method_refuses_a_private_table_behind_using() {
        use std::num::NonZeroU64;

        use crate::storage::watch::{Peer, Registry};
        use ko_wire::protocol::tools::{EnrollmentSecret, ServiceName};

        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &ServiceName::try_from("sales".to_owned()).unwrap(),
                &EnrollmentSecret::try_from("1".repeat(64)).unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
        let mut registry = Registry::new(db.id());
        let statement = |sql: &str| sql::Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        db.store
            .transaction(GUARD, |tx| {
                sql::define(tx, &actor, &definition)?;
                let watched = statement(r#"SELECT id FROM "sales.item""#);
                let peer = Peer::new(NonZeroU64::MIN);
                registry
                    .watch(tx, &sql::compiled(tx), peer, &actor, watched)
                    .unwrap();
                Ok(())
            })
            .unwrap();
        let private = [
            r#"INSERT INTO "sales.item" (id) SELECT 'item_00000000000000000009'
               FROM (SELECT 'n' AS digest) FULL JOIN koapp_services USING (digest)
               WHERE hex(digest) = '6E'"#,
            r#"UPDATE "sales.item" SET id = 'item_00000000000000000008'
               FROM (SELECT digest FROM (SELECT 'n' AS digest)
               FULL JOIN koapp_services USING (digest)) AS s"#,
        ];
        let strategies = [
            Some(sql::CaptureStrategy::PerWrite),
            Some(sql::CaptureStrategy::PersistentHeap),
            Some(sql::CaptureStrategy::PersistentRust),
            None,
        ];
        for (n, strategy) in strategies.into_iter().enumerate() {
            let mut write = |sql: &str| {
                let statements = [statement(sql)];
                match strategy {
                    Some(strategy) => {
                        db.capture_write(strategy, &actor, &mut registry, &statements)
                    }
                    None => db.capture_write_projected(&actor, &mut registry, &statements),
                }
            };
            let id = format!("item_0000000000000000000{n}");
            write(&format!(r#"INSERT INTO "sales.item" (id) VALUES ('{id}')"#)).unwrap();
            for sql in private {
                assert!(write(sql).is_err(), "{strategy:?}: {sql}");
            }
            let (results, _) = write(&format!(
                r#"UPDATE "sales.item" SET id = '{id}' FROM (SELECT id AS found
                   FROM (SELECT 'n' AS id) FULL JOIN "sales.item" USING (id)) AS s
                   WHERE "sales.item".id = '{id}' RETURNING id"#
            ))
            .unwrap();
            assert_eq!(results.len(), 1, "{strategy:?}");
            let (results, _) = write(r#"SELECT count(*) FROM "sales.item""#).unwrap();
            let count = i64::try_from(n + 1).unwrap();
            assert_eq!(
                results.first().unwrap().rows,
                [[sql::Scalar::Integer(count)]],
                "{strategy:?}"
            );
        }
        db.close().unwrap();
    }
}
