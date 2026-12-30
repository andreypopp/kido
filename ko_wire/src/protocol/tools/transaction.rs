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
        #[schemars(with = "InvocationId")]
        invocation: Option<InvocationId>,
        #[serde(
            default,
            deserialize_with = "super::only_true",
            skip_serializing_if = "std::ops::Not::not"
        )]
        read_only: bool,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::decode;
    use serde_json::Value;

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Record {
        Handle,
        Operation,
        Outcome,
    }

    fn roundtrip<T: Serialize + serde::de::DeserializeOwned>(
        bytes: &[u8],
    ) -> serde_json::Result<Value> {
        serde_json::to_value(decode::<T>(bytes)?)
    }

    #[test]
    fn shared_vectors() {
        let vectors: Vec<(Record, bool, Value)> = serde_json::from_str(include_str!(
            "../../../../webview/app/tools/transaction-wire.json"
        ))
        .unwrap();
        for (index, (record, valid, value)) in vectors.into_iter().enumerate() {
            let bytes = serde_json::to_vec(&value).unwrap();
            let decoded = match record {
                Record::Handle => roundtrip::<Handle>(&bytes),
                Record::Operation => roundtrip::<Operation>(&bytes),
                Record::Outcome => roundtrip::<Outcome>(&bytes),
            };
            assert_eq!(decoded.is_ok(), valid, "vector {index}: {decoded:?}");
            if valid {
                assert_eq!(decoded.unwrap(), value, "vector {index}");
            }
        }
    }

    #[test]
    fn rejects_duplicate_fields() {
        let token = "0123456789abcdef0123456789abcdef";
        let begin = format!(r#"{{"type":"begin","invocation":"{token}","invocation":"{token}"}}"#);
        assert!(decode::<Operation>(begin.as_bytes()).is_err());
        assert!(decode::<Outcome>(br#"{"type":"committed","type":"rolled_back"}"#).is_err());
    }

    #[test]
    fn handle_redacts_debug() {
        let token = "0123456789abcdef0123456789abcdef".to_owned();
        let tx = Handle::try_from(token.clone()).unwrap();
        assert_eq!(tx.as_ref(), &token);
        assert_eq!(
            format!("{:?}", Operation::Commit { tx }),
            "Commit { tx: Handle([redacted]) }"
        );
    }
}
