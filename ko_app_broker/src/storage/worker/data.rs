use std::io;
use std::num::NonZeroU64;

use ko_wire::protocol::{
    json,
    tools::{
        Message, Service, ToolName,
        data::{Cell, FunctionRows, Operation, Outcome, Rows, Statement, TableChange},
        invoke::{Contract, Definitions, Query as ToolQuery, Summaries},
        tables::{TableDescription, TableName, TableSummaries},
    },
};
use serde::{Deserialize, Deserializer, Serialize, de};

use crate::invocations::MAX_NAMES_BYTES;

/// Why the service of a source table did not take a change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Refused {
    pub(crate) kind: Failure,
    pub(crate) message: Option<Message>,
}

/// What one request of a transaction runs.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Command {
    Statement(Statement),
    Rows(Rows),
}

mod child;
mod frame;
pub(in crate::storage) mod job;
mod link;
mod migrate;
pub(in crate::storage) mod read;
mod relay;
mod watches;

pub(super) use child::Child;
pub use link::{Completion, DataLink, Dispatch, PeerHandle, Receipt};
pub(crate) use link::{FunctionCall, SourceWrite};
pub(super) use read::Readers;
pub(super) use relay::Relay;

pub(crate) const TABLES_TOO_LARGE: &str = "The list of tables is too large. Use a narrower query.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    Invalid,
    Busy,
    Conflict,
    Unavailable,
    Refused,
    Cancelled,
    UnknownOutcome,
    /// The transaction ended for silence: nothing was saved, and it is closed.
    Expired,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Prepare {
        sequence: NonZeroU64,
        peer: NonZeroU64,
        actor: Service,
        op: Operation,
    },
    PrepareTool {
        sequence: NonZeroU64,
        peer: NonZeroU64,
        actor: Option<Service>,
        op: ToolOp,
    },
    PrepareTx {
        sequence: NonZeroU64,
        key: NonZeroU64,
        op: TxOp,
    },
    /// The supervisor verified the prepared job: it can start.
    Go {
        sequence: NonZeroU64,
    },
    Cancel {
        target: NonZeroU64,
    },
    Retire {
        peer: NonZeroU64,
    },
    /// The answer to `Reply::Call`: the rows, or why the function gave none.
    Called {
        sequence: NonZeroU64,
        answer: Result<FunctionRows, Refused>,
    },
    /// The answer to `Reply::Write`.
    Settle {
        sequence: NonZeroU64,
        refused: Option<Refused>,
    },
    Ping {
        sequence: NonZeroU64,
    },
}

/// With the number of a call of a watch: its `sequence`. No job has this bit.
pub(in crate::storage) const WATCH_CALL: u64 = 1 << 60;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Reply {
    Parked {
        sequence: NonZeroU64,
    },
    /// The job changed a source table. Its transaction stays open until `Request::Settle`.
    Write {
        sequence: NonZeroU64,
        owner: Service,
        change: TableChange,
    },
    /// The job needs the rows of a table function. Nothing of it is saved, and it runs again
    /// with them after `Request::Called`.
    Call {
        sequence: NonZeroU64,
        caller: Service,
        owner: Service,
        function: String,
        args: Vec<Cell>,
    },
    /// The view which asked with `Reply::Call` is gone. Only for the call of a watch.
    StopCall {
        sequence: NonZeroU64,
    },
    Pong {
        sequence: NonZeroU64,
    },
    Result {
        sequence: NonZeroU64,
        outcome: Outcome,
    },
    ToolResult {
        sequence: NonZeroU64,
        outcome: ToolResult,
    },
    TxResult {
        sequence: NonZeroU64,
        outcome: TxResult,
    },
    Error {
        sequence: NonZeroU64,
        kind: Failure,
        /// The text of SQLite for the app, only for an error of its own statement.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<Message>,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum ToolOp {
    /// `keep` has the tools that the same connection registered before this batch.
    Register {
        tools: Definitions,
        #[serde(deserialize_with = "decode_names")]
        keep: Vec<ToolName>,
    },
    Search {
        query: ToolQuery,
    },
    Describe {
        name: ToolName,
    },
    Tables {
        query: ToolQuery,
    },
    DescribeTable {
        name: TableName,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum ToolResult {
    Registered {},
    Found { tools: Summaries },
    Described { contract: Contract },
    Tables { tables: TableSummaries },
    Table { table: TableDescription },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum TxOp {
    Begin {
        read_only: bool,
    },
    Execute {
        actor: Service,
        #[serde(deserialize_with = "decode_command")]
        command: Command,
    },
    #[serde(deserialize_with = "decode_empty")]
    Commit,
    #[serde(deserialize_with = "decode_empty")]
    Rollback,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum TxResult {
    #[serde(deserialize_with = "decode_empty")]
    Begun,
    Executed {
        #[serde(deserialize_with = "decode_executed")]
        outcome: Outcome,
    },
    #[serde(deserialize_with = "decode_empty")]
    Committed,
    #[serde(deserialize_with = "decode_empty")]
    RolledBack,
}

fn decode_names<'de, D: Deserializer<'de>>(decoder: D) -> Result<Vec<ToolName>, D::Error> {
    let names = Vec::<ToolName>::deserialize(decoder)?;
    if json(&names).len() > MAX_NAMES_BYTES {
        return Err(de::Error::custom("too many tool names"));
    }
    Ok(names)
}

fn decode_empty<'de, D: Deserializer<'de>>(decoder: D) -> Result<(), D::Error> {
    #[derive(Debug, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Empty {}
    Empty::deserialize(decoder).map(|_| ())
}

fn decode_command<'de, D: Deserializer<'de>>(decoder: D) -> Result<Command, D::Error> {
    checked_command(Command::deserialize(decoder)?).map_err(de::Error::custom)
}

fn checked_command(command: Command) -> Result<Command, &'static str> {
    let op = match command {
        Command::Statement(statement) => Operation::Execute { statement },
        Command::Rows(rows) => Operation::Rows { rows },
    };
    op.validate()?;
    match op {
        Operation::Execute { statement } => Ok(Command::Statement(statement)),
        Operation::Rows { rows } => Ok(Command::Rows(rows)),
        _ => Err("expected a transaction command"),
    }
}

fn decode_executed<'de, D: Deserializer<'de>>(decoder: D) -> Result<Outcome, D::Error> {
    let outcome = Outcome::deserialize(decoder)?;
    outcome.validate().map_err(de::Error::custom)?;
    match outcome {
        Outcome::Executed { .. } | Outcome::Rows {} => Ok(outcome),
        _ => Err(de::Error::custom("expected a transaction outcome")),
    }
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

#[cfg(test)]
mod tests {
    use ko_wire::protocol::decode;

    use super::*;

    #[test]
    fn transaction_unit_records_reject_extra_fields() {
        assert!(matches!(
            decode::<TxOp>(br#"{"type":"begin","read_only":false}"#),
            Ok(TxOp::Begin { .. })
        ));
        assert!(matches!(
            decode::<TxResult>(br#"{"type":"committed"}"#),
            Ok(TxResult::Committed)
        ));
        assert!(decode::<TxOp>(br#"{"type":"begin","clock":1}"#).is_err());
        assert!(decode::<TxResult>(br#"{"type":"committed","key":1}"#).is_err());
    }

    #[test]
    fn transaction_payloads_obey_data_envelope_limits() {
        let sql = "x".repeat(65_537);
        let execute = format!(
            r#"{{"type":"execute","actor":{{"id":"55555555-5555-4555-8555-555555555555","name":"notes"}},"command":{{"statement":{{"sql":"{sql}","params":[]}}}}}}"#
        );
        assert!(decode::<TxOp>(execute.as_bytes()).is_err());
        assert!(
            decode::<TxResult>(
                br#"{"type":"executed","outcome":{"type":"executed","result":{"columns":["n"],"rows":[],"row_count":"1"}}}"#
            )
            .is_err()
        );
    }
}

/// Tells a test that a thread starts the SQL of a statement.
#[cfg(test)]
pub(in crate::storage) mod probe {
    use std::collections::BTreeMap;
    use std::sync::{Condvar, Mutex, PoisonError};

    static STARTED: (Mutex<BTreeMap<String, usize>>, Condvar) =
        (Mutex::new(BTreeMap::new()), Condvar::new());

    pub(super) fn started(sql: &str) {
        let mut started = STARTED.0.lock().unwrap_or_else(PoisonError::into_inner);
        let count = started.entry(sql.to_owned()).or_default();
        *count = count.saturating_add(1);
        STARTED.1.notify_all();
    }

    /// Each test uses statement texts of its own.
    pub(in crate::storage) fn wait(sql: &str) {
        wait_for(sql, 1);
    }

    pub(in crate::storage) fn wait_for(sql: &str, starts: usize) {
        let started = STARTED.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (mut started, timeout) = STARTED
            .1
            .wait_timeout_while(started, crate::ipc::GUARD, |started| {
                started.get(sql).is_none_or(|count| *count < starts)
            })
            .unwrap_or_else(PoisonError::into_inner);
        assert!(!timeout.timed_out(), "the statement did not start: {sql}");
        started.remove(sql);
    }
}
