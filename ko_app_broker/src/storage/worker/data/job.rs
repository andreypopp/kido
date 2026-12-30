use std::io;
use std::num::NonZeroU64;
use std::time::Duration;

use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome, Version, Watch},
};
use rusqlite::{Error, ErrorCode, Transaction, TransactionBehavior};

use crate::storage::{
    Database, TxnFailure, sql, sql_error,
    watch::{self, Peer, Registry, WatchError},
};

use super::frame::Output;
use super::{Failure, Reply, ToolOp, invalid};

const BUDGET: Duration = Duration::from_secs(2);

pub(in crate::storage) enum Rejection {
    Job(Failure),
    Fatal(io::Error),
}

pub(in crate::storage) type Work<T> = Result<T, Rejection>;

pub(in crate::storage) fn verify(
    tx: &Transaction<'_>,
    database: uuid::Uuid,
    actor: Option<&Service>,
) -> Work<()> {
    if sql::check_transaction(tx).map_err(verified)? != database {
        return Err(Rejection::Fatal(invalid()));
    }
    if let Some(actor) = actor {
        sql::verify_owner(tx, actor).map_err(|error| match error {
            Error::QueryReturnedNoRows => Rejection::Job(Failure::Refused),
            _ => verified(error),
        })?;
    }
    Ok(())
}

fn storage(error: Error) -> Rejection {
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
    match error.sqlite_error_code() {
        Some(ErrorCode::ConstraintViolation) => Rejection::Job(Failure::Conflict),
        Some(ErrorCode::OperationInterrupted | ErrorCode::AuthorizationForStatementDenied) => {
            Rejection::Job(Failure::Refused)
        }
        Some(ErrorCode::Unknown | ErrorCode::TypeMismatch | ErrorCode::TooBig) => {
            Rejection::Job(Failure::Invalid)
        }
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
    if let Error::UserFunctionError(source) = &error
        && let Some(kind) = source.downcast_ref::<sql::Rejection>()
    {
        return Rejection::Job(match kind {
            sql::Rejection::Invalid => Failure::Invalid,
            sql::Rejection::Conflict => Failure::Conflict,
        });
    }
    verified(error)
}

pub(in crate::storage) fn query_error(error: sql::QueryError) -> Rejection {
    match error {
        sql::QueryError::Statement(error) => statement(error),
        sql::QueryError::Storage(error) => verified(error),
    }
}

fn watch_error(error: WatchError) -> Rejection {
    Rejection::Job(match error {
        WatchError::Limit | WatchError::Busy => Failure::Busy,
        WatchError::Unknown | WatchError::Future => Failure::Invalid,
        WatchError::Rejected | WatchError::Interrupted => Failure::Refused,
        WatchError::Exhausted => return Rejection::Fatal(invalid()),
        WatchError::Storage(error) => return verified(error),
    })
}

fn finish<T>(
    registry: &mut Registry,
    result: Result<T, TxnFailure<Rejection>>,
) -> io::Result<Result<T, Failure>> {
    match result {
        Ok(value) => Ok(Ok(value)),
        Err(TxnFailure::BeginBusy) => Ok(Err(Failure::Busy)),
        Err(TxnFailure::Rejected(Rejection::Job(kind))) => Ok(Err(kind)),
        Err(TxnFailure::Commit(error)) => {
            registry.invalidate();
            Err(sql_error(error))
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

fn encode(sequence: NonZeroU64, outcome: Outcome) -> Work<Output> {
    outcome
        .validate()
        .map_err(|_| Rejection::Job(Failure::Refused))?;
    Output::record(&Reply::Result { sequence, outcome })
        .map_err(|_| Rejection::Job(Failure::Refused))
}

pub(super) fn execute(
    database: &mut Database,
    registry: &mut Registry,
    sequence: NonZeroU64,
    peer: Peer,
    actor: &Service,
    op: Operation,
) -> io::Result<Output> {
    let id = database.id();
    let mut registration = None;
    let mut watch_recovery = false;
    let behavior = if matches!(&op, Operation::Define { .. }) {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let result = database.store.checked_transaction(behavior, BUDGET, |tx| {
        verify(tx, id, Some(actor))?;
        let mut captured = false;
        let mut invalidate = false;
        let outcome = match op {
            Operation::Define { definition } => {
                sql::define(tx, actor, &definition).map_err(definition_error)?;
                invalidate = true;
                Outcome::Defined {}
            }
            Operation::Execute { statement: command } => {
                let command = command
                    .try_into()
                    .map_err(|_| Rejection::Job(Failure::Invalid))?;
                captured = capture(tx, registry)?;
                let result =
                    sql::execute_checked(tx, &command, sql::Mode::Execute).map_err(query_error)?;
                Outcome::Executed {
                    result: result
                        .try_into()
                        .map_err(|_| Rejection::Job(Failure::Refused))?,
                }
            }
            Operation::ExecuteBatch { statements } => {
                let commands = statements
                    .into_iter()
                    .map(sql::Statement::try_from)
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| Rejection::Job(Failure::Invalid))?;
                captured = capture(tx, registry)?;
                let results = sql::execute_batch_checked(tx, &commands)
                    .map_err(query_error)?
                    .into_iter()
                    .map(TryInto::try_into)
                    .collect::<Result<_, _>>()
                    .map_err(|_| Rejection::Job(Failure::Refused))?;
                Outcome::Batch { results }
            }
            Operation::Watch { statement: command } => {
                let command = command
                    .try_into()
                    .map_err(|_| Rejection::Job(Failure::Invalid))?;
                let outcome = registry.watch(tx, peer, actor, command).map_err(|error| {
                    watch_recovery =
                        matches!(error, WatchError::Storage(_) | WatchError::Interrupted);
                    watch_error(error)
                })?;
                watch_recovery = true;
                let Outcome::Reset { watch, .. } = outcome else {
                    return Err(Rejection::Fatal(invalid()));
                };
                registration = Some(watch);
                outcome
            }
            _ => return Err(Rejection::Fatal(invalid())),
        };
        let output = encode(sequence, outcome)?;
        let changes = captured
            .then(|| sql::finish_capture(tx))
            .transpose()
            .map_err(verified)?;
        Ok((output, changes, invalidate))
    });
    if result.is_err() && watch_recovery {
        if let Some(watch) = registration {
            registry.unwatch(peer, watch);
        }
        registry.invalidate();
    }
    match finish(registry, result)? {
        Ok((buffer, changes, invalidate)) => {
            if let Some(changes) = changes {
                registry.commit(changes);
            }
            if invalidate {
                registry.invalidate();
            }
            Ok(buffer)
        }
        Err(kind) => Output::record(&Reply::Error { sequence, kind }),
    }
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
    let result = database.store.checked_transaction(behavior, BUDGET, |tx| {
        verify(tx, id, Some(actor))?;
        let deadline = crate::ipc::until(BUDGET).map_err(Rejection::Fatal)?;
        let outcome = crate::storage::catalog::tool_operation(tx, actor, op, deadline)
            .map_err(verified)?
            .map_err(Rejection::Job)?;
        Output::record(&Reply::ToolResult { sequence, outcome })
            .map_err(|_| Rejection::Job(Failure::Busy))
    });
    match finish(registry, result)? {
        Ok(output) => Ok(output),
        Err(kind) => Output::record(&Reply::Error { sequence, kind }),
    }
}

fn capture(tx: &Transaction<'_>, registry: &mut Registry) -> Work<bool> {
    if !registry.has_watches() {
        return Ok(false);
    }
    registry.sample(tx).map_err(|error| {
        registry.invalidate();
        verified(error)
    })?;
    sql::begin_capture(tx).map_err(verified)?;
    Ok(true)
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
    let result = database
        .store
        .checked_transaction(TransactionBehavior::Deferred, BUDGET, |tx| {
            verify(tx, id, Some(actor))?;
            registry
                .needs_refresh(peer, watch, after)
                .map_err(watch_error)?;
            refresh_started = true;
            match registry.next(tx, peer, watch, after).map_err(watch_error)? {
                watch::Next::Current(version) => Ok(Next::Current(version)),
                watch::Next::Ready(outcome) => encode(sequence, outcome).map(Next::Ready),
            }
        });
    if result.is_err() && refresh_started {
        registry.invalidate();
    }
    Ok(finish(registry, result)?.unwrap_or_else(Next::Error))
}

pub(super) fn sample(database: &mut Database, registry: &mut Registry) -> io::Result<()> {
    let id = database.id();
    let result = database
        .store
        .checked_transaction(TransactionBehavior::Deferred, BUDGET, |tx| {
            verify(tx, id, None)?;
            registry.sample(tx).map_err(verified)
        });
    if result.is_err() {
        registry.invalidate();
    }
    finish(registry, result).map(|_| ())
}
