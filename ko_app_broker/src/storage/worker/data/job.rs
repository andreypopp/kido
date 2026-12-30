use std::io;
use std::num::NonZeroU64;
use std::time::Duration;

use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome, Version, Watch},
};
use rusqlite::{Error, ErrorCode, Transaction};

use crate::storage::{
    Database, TxnFailure, sql, sql_error,
    watch::{self, Peer, Registry, WatchError},
};

use super::frame::Output;
use super::{Failure, Reply, invalid};

const BUDGET: Duration = Duration::from_secs(2);

enum Rejection {
    Job(Failure),
    Fatal(io::Error),
}

type Work<T> = Result<T, Rejection>;

fn verify(tx: &Transaction<'_>, database: uuid::Uuid, actor: Option<&Service>) -> Work<()> {
    if sql::check_transaction(tx).map_err(storage)? != database {
        return Err(Rejection::Fatal(invalid()));
    }
    if let Some(actor) = actor {
        sql::verify_owner(tx, actor).map_err(|error| match error {
            Error::QueryReturnedNoRows => Rejection::Job(Failure::Refused),
            _ => storage(error),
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

fn verified(error: Error) -> Rejection {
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

fn query_error(error: sql::QueryError) -> Rejection {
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

fn finish_write<T>(
    registry: &mut Registry,
    result: Result<sql::WriteResult<T>, TxnFailure<sql::WriteError<Rejection>>>,
) -> io::Result<Result<sql::WriteResult<T>, Failure>> {
    use sql::WriteError::*;
    finish(
        registry,
        match result {
            Ok(value) => Ok(value),
            Err(TxnFailure::Rejected(error)) => Err(TxnFailure::Rejected(match error {
                Transaction(error) => storage(error),
                Owner(Error::QueryReturnedNoRows) => Rejection::Job(Failure::Refused),
                Owner(error) => storage(error),
                Query(error) => query_error(error),
                InvalidInput => Rejection::Job(Failure::Invalid),
                Preflight(error) => error,
            })),
            Err(TxnFailure::BeginBusy) => Err(TxnFailure::BeginBusy),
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
        BUDGET,
        actor,
        registry,
        (
            sql::CapturePlan::Keys(sql::CaptureStrategy::PerWrite),
            write,
        ),
        sql::Observer::OFF,
        |rows| encode(sequence, outcome(rows)?),
    );
    match finish_write(registry, result)? {
        Ok(write) => {
            if let Some((changes, projected)) = write.capture {
                registry.commit_projected(changes, projected);
            }
            Ok(write.value)
        }
        Err(kind) => Output::record(&Reply::Error { sequence, kind }),
    }
}

pub(super) fn execute(
    database: &mut Database,
    registry: &mut Registry,
    sequence: NonZeroU64,
    peer: Peer,
    actor: &Service,
    op: Operation,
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
                |mut rows| {
                    let result = rows
                        .pop()
                        .ok_or_else(|| Rejection::Fatal(invalid()))?
                        .try_into()
                        .map_err(|_| Rejection::Job(Failure::Refused))?;
                    Ok(Outcome::Executed { result })
                },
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
                |rows| {
                    let results = rows
                        .into_iter()
                        .map(TryInto::try_into)
                        .collect::<Result<_, _>>()
                        .map_err(|_| Rejection::Job(Failure::Refused))?;
                    Ok(Outcome::Batch { results })
                },
            );
        }
        op => op,
    };
    let id = database.id();
    let mut registration = None;
    let mut watch_recovery = false;
    let result = database
        .store
        .checked_capture_transaction(BUDGET, |tx, capture| {
            verify(tx, id, Some(actor))?;
            let mut invalidate = false;
            let outcome = match op {
                Operation::Define { definition } => {
                    capture.uninstall(tx).map_err(verified)?;
                    sql::define(tx, actor, &definition).map_err(definition_error)?;
                    invalidate = true;
                    Outcome::Defined {}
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
            Ok((output, invalidate))
        });
    if result.is_err() && watch_recovery {
        if let Some(watch) = registration {
            registry.unwatch(peer, watch);
        }
        registry.invalidate();
    }
    match finish(registry, result)? {
        Ok((buffer, invalidate)) => {
            if invalidate {
                registry.invalidate();
            }
            Ok(buffer)
        }
        Err(kind) => Output::record(&Reply::Error { sequence, kind }),
    }
}

#[cfg(test)]
type ProjectedWrite = (
    Vec<sql::QueryResult>,
    sql::Changes,
    crate::storage::watch::ProjectedRows,
);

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
        .map(|(results, changes, _)| (results, changes))
    }

    pub(in crate::storage) fn capture_write_projected(
        &mut self,
        actor: &Service,
        registry: &mut Registry,
        statements: &[sql::Statement],
    ) -> io::Result<ProjectedWrite> {
        self.capture_write_projected_timed(actor, registry, statements, |_| {})
    }

    pub(in crate::storage) fn capture_write_projected_timed(
        &mut self,
        actor: &Service,
        registry: &mut Registry,
        statements: &[sql::Statement],
        observe: impl FnMut(sql::CapturePhase),
    ) -> io::Result<ProjectedWrite> {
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
    ) -> io::Result<ProjectedWrite> {
        let result = self.sealed_write(
            BUDGET,
            actor,
            registry,
            (plan, Some(sql::Write::Batch(statements))),
            sql::Observer::timed(&mut observe),
            Ok,
        );
        let write = finish_write(registry, result)?
            .map_err(|kind| io::Error::other(format!("SQL write refused: {kind:?}")))?;
        let (changes, projected) = write
            .capture
            .unwrap_or_else(|| (sql::Changes::Keys(Default::default()), Default::default()));
        Ok((write.value, changes, projected))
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
    let result = database.store.checked_transaction(BUDGET, |tx| {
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
    let result = database.store.checked_transaction(BUDGET, |tx| {
        verify(tx, id, None)?;
        registry.sample(tx).map_err(verified)
    });
    if result.is_err() {
        registry.invalidate();
    }
    finish(registry, result).map(|_| ())
}
