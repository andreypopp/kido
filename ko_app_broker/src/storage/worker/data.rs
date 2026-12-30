use std::io;
use std::num::NonZeroU64;

use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome},
};
use serde::{Deserialize, Serialize};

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
    Error {
        sequence: NonZeroU64,
        kind: Failure,
    },
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
