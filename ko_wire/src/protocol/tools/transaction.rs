#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::{borrow::Cow, fmt};

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Serialize};

use super::{invoke::InvocationId, lower_hex};

checked!(
    Handle,
    String,
    |s: &String| s.len() == 32 && s.bytes().all(lower_hex),
    json_schema!({"type":"string","pattern":"^[0-9a-f]{32}$"})
);

impl fmt::Debug for Handle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Handle([redacted])")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Begin {
        #[serde(
            default,
            deserialize_with = "super::present",
            skip_serializing_if = "Option::is_none"
        )]
        invocation: Option<InvocationId>,
    },
    Commit {
        tx: Handle,
    },
    Rollback {
        tx: Handle,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Outcome {
    Begun { tx: Handle },
    Committed {},
    RolledBack {},
}
