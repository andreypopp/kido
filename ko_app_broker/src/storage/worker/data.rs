use std::io;
use std::num::NonZeroU64;

use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome, Query, Statement},
};
use serde::{Deserialize, Deserializer, Serialize, de};

mod child;
mod frame;
pub(in crate::storage) mod job;
mod link;

pub(super) use child::Child;
pub use link::{Completion, DataLink, Dispatch, PeerHandle, Receipt};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    Invalid,
    Busy,
    Conflict,
    Refused,
    Cancelled,
    UnknownOutcome,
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
    PrepareTx {
        sequence: NonZeroU64,
        key: NonZeroU64,
        op: TxOp,
    },
    Cancel {
        target: NonZeroU64,
    },
    Retire {
        peer: NonZeroU64,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Reply {
    Parked {
        sequence: NonZeroU64,
    },
    Result {
        sequence: NonZeroU64,
        outcome: Outcome,
    },
    TxResult {
        sequence: NonZeroU64,
        outcome: TxResult,
    },
    Error {
        sequence: NonZeroU64,
        kind: Failure,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum TxOp {
    Begin,
    Execute {
        actor: Service,
        #[serde(deserialize_with = "decode_statement")]
        statement: Statement,
    },
    Commit,
    Rollback,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum TxResult {
    Begun,
    Executed {
        #[serde(deserialize_with = "decode_query")]
        result: Query,
    },
    Committed,
    RolledBack,
}

fn decode_statement<'de, D: Deserializer<'de>>(decoder: D) -> Result<Statement, D::Error> {
    let op = Operation::Execute {
        statement: Statement::deserialize(decoder)?,
    };
    op.validate().map_err(de::Error::custom)?;
    match op {
        Operation::Execute { statement } => Ok(statement),
        _ => Err(de::Error::custom("expected execute operation")),
    }
}

fn decode_query<'de, D: Deserializer<'de>>(decoder: D) -> Result<Query, D::Error> {
    let outcome = Outcome::Executed {
        result: Query::deserialize(decoder)?,
    };
    outcome.validate().map_err(de::Error::custom)?;
    match outcome {
        Outcome::Executed { result } => Ok(result),
        _ => Err(de::Error::custom("expected executed outcome")),
    }
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
