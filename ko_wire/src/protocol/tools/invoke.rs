#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::{
    borrow::Cow,
    collections::{BTreeMap, HashSet},
    fmt, io,
};

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor},
};

use super::{Description, Service, ToolName, lower_hex};

const TEXT_BYTES: usize = 4096;
const FAILURE_BYTES: usize = 8192;
const SCHEMA_BYTES: usize = 64 * 1024;
const JSON_BYTES: usize = 1024 * 1024;
const NESTED_BYTES: usize = super::MAX_FRAME_BYTES - SCHEMA_BYTES;
const MAX_DEFINITIONS: usize = 64;
const MAX_DEPTH: usize = 64;
const MAX_VALUES: usize = 65_536;

checked!(
    InvocationId,
    String,
    |s: &String| s.len() == 32 && s.bytes().all(lower_hex),
    json_schema!({"type":"string","pattern":"^[0-9a-f]{32}$"}),
    Debug
);
checked!(
    LocalName,
    String,
    |s: &String| {
        let mut bytes = s.bytes();
        s.len() <= 48
            && bytes.next().is_some_and(|byte| byte.is_ascii_alphabetic())
            && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    },
    json_schema!({"type":"string","pattern":"^[A-Za-z][A-Za-z0-9_]{0,47}$"}),
    Debug
);
checked!(
    Query,
    String,
    |s: &String| s.len() <= TEXT_BYTES,
    json_schema!({"type":"string","maxLength":TEXT_BYTES}),
    Debug
);
checked!(
    SchemaText,
    String,
    |s: &String| matches!(json(s, SCHEMA_BYTES), Some(Json::Map(_) | Json::Bool(_))),
    json_schema!({"type":"string","maxLength":SCHEMA_BYTES}),
    Debug
);
checked!(
    Args,
    String,
    |s: &String| matches!(json(s, JSON_BYTES), Some(Json::Map(_))),
    json_schema!({"type":"string","maxLength":JSON_BYTES}),
    Debug
);
checked!(
    ResultText,
    String,
    |s: &String| json(s, JSON_BYTES).is_some(),
    json_schema!({"type":"string","maxLength":JSON_BYTES}),
    Debug
);

checked!(
    FailureText,
    String,
    |s: &String| !s.is_empty() && s.len() <= FAILURE_BYTES,
    json_schema!({"type":"string","minLength":1,"maxLength":FAILURE_BYTES}),
    Debug
);

impl SchemaText {
    pub fn equivalent(&self, other: &Self) -> bool {
        matches!(
            (json(self.as_ref(), SCHEMA_BYTES), json(other.as_ref(), SCHEMA_BYTES)),
            (Some(left), Some(right)) if left == right
        )
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(untagged)]
enum Json {
    Null,
    Bool(bool),
    Unsigned(u64),
    Signed(i64),
    Float(f64),
    String(String),
    List(Vec<Self>),
    Map(BTreeMap<String, Self>),
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut remaining = MAX_VALUES;
        JsonSeed {
            remaining: &mut remaining,
            depth: 0,
        }
        .deserialize(deserializer)
    }
}

#[derive(Debug)]
struct JsonSeed<'a> {
    remaining: &'a mut usize,
    depth: usize,
}

impl<'de> DeserializeSeed<'de> for JsonSeed<'_> {
    type Value = Json;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Json, D::Error> {
        *self.remaining = self
            .remaining
            .checked_sub(1)
            .ok_or_else(|| de::Error::custom("invocation JSON exceeds value limit"))?;
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for JsonSeed<'_> {
    type Value = Json;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("an invocation JSON value")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }
    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Json, E> {
        Ok(Json::Bool(value))
    }
    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Json, E> {
        Ok(Json::Unsigned(value))
    }
    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Json, E> {
        Ok(Json::Signed(value))
    }
    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Json, E> {
        if value.is_finite() {
            Ok(Json::Float(value))
        } else {
            Err(E::custom("non-finite number"))
        }
    }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<Json, E> {
        Ok(Json::String(value.to_owned()))
    }
    fn visit_string<E: de::Error>(self, value: String) -> Result<Json, E> {
        Ok(Json::String(value))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
        if self.depth >= MAX_DEPTH {
            return Err(de::Error::custom("invocation JSON exceeds depth limit"));
        }
        let mut values = Vec::new();
        while let Some(value) = seq.next_element_seed(JsonSeed {
            remaining: self.remaining,
            depth: self.depth.saturating_add(1),
        })? {
            values.push(value);
        }
        Ok(Json::List(values))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
        if self.depth >= MAX_DEPTH {
            return Err(de::Error::custom("invocation JSON exceeds depth limit"));
        }
        let mut values = BTreeMap::new();
        while let Some(key) = map.next_key()? {
            let std::collections::btree_map::Entry::Vacant(slot) = values.entry(key) else {
                return Err(de::Error::custom("duplicate invocation JSON key"));
            };
            slot.insert(map.next_value_seed(JsonSeed {
                remaining: self.remaining,
                depth: self.depth.saturating_add(1),
            })?);
        }
        Ok(Json::Map(values))
    }
}

fn json(text: &str, limit: usize) -> Option<Json> {
    if text.len() > limit {
        return None;
    }
    crate::protocol::decode(text.as_bytes()).ok()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub name: LocalName,
    pub description: Description,
    pub input: SchemaText,
    pub output: SchemaText,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Contract {
    pub name: ToolName,
    pub description: Description,
    pub input: SchemaText,
    pub output: SchemaText,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Summary {
    pub name: ToolName,
    pub description: Description,
}

#[derive(Debug)]
struct ByteBudget(usize);

impl io::Write for ByteBudget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or_else(|| io::Error::other("invocation exceeds byte limit"))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(try_from = "Vec<Definition>")]
#[schemars(!try_from)]
pub struct Definitions(#[schemars(length(min = 1, max = 64))] Vec<Definition>);

impl TryFrom<Vec<Definition>> for Definitions {
    type Error = &'static str;

    fn try_from(tools: Vec<Definition>) -> Result<Self, Self::Error> {
        if tools.is_empty() || tools.len() > MAX_DEFINITIONS {
            return Err("invalid registration length");
        }
        let mut names = HashSet::new();
        if tools.iter().any(|tool| !names.insert(tool.name.as_ref())) {
            return Err("duplicate local tool name");
        }
        let register = Operation::Register { tools: Self(tools) };
        serde_json::to_writer(ByteBudget(JSON_BYTES), &register)
            .map_err(|_| "registration exceeds byte limit")?;
        let Operation::Register { tools } = register else {
            return Err("invalid registration");
        };
        Ok(tools)
    }
}

impl AsRef<[Definition]> for Definitions {
    fn as_ref(&self) -> &[Definition] {
        &self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(try_from = "Vec<Summary>")]
#[schemars(!try_from)]
pub struct Summaries(Vec<Summary>);

impl TryFrom<Vec<Summary>> for Summaries {
    type Error = &'static str;

    fn try_from(tools: Vec<Summary>) -> Result<Self, Self::Error> {
        let outcome = Outcome::Found { tools: Self(tools) };
        serde_json::to_writer(ByteBudget(NESTED_BYTES), &outcome)
            .map_err(|_| "search outcome exceeds byte limit")?;
        let Outcome::Found { tools } = outcome else {
            return Err("invalid search outcome");
        };
        Ok(tools)
    }
}

impl AsRef<[Summary]> for Summaries {
    fn as_ref(&self) -> &[Summary] {
        &self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Register {
        tools: Definitions,
    },
    Search {
        query: Query,
    },
    Describe {
        name: ToolName,
    },
    Call {
        name: ToolName,
        args: Args,
    },
    Return {
        invocation: InvocationId,
        outcome: Completion,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
    InvalidArguments,
    InvalidResult,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Completion {
    Success {
        result: ResultText,
    },
    Failure {
        kind: FailureKind,
        message: FailureText,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Outcome {
    Registered {},
    Found {
        tools: Summaries,
    },
    Described {
        contract: Contract,
    },
    Called {
        result: ResultText,
    },
    Returned {},
    /// The reply to a call whose tool did not give a result.
    Failed {
        kind: FailureKind,
        message: FailureText,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Event {
    Invoke {
        invocation: InvocationId,
        caller: Service,
        name: LocalName,
        args: Args,
        /// The inherited transaction is read-only.
        #[serde(
            default,
            deserialize_with = "super::only_true",
            skip_serializing_if = "std::ops::Not::not"
        )]
        read_only: bool,
    },
    Interrupt {
        invocation: InvocationId,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::decode;
    use serde_json::Value;

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Direction {
        Operation,
        Outcome,
        Event,
    }

    fn roundtrip<T: Serialize + serde::de::DeserializeOwned>(
        bytes: &[u8],
    ) -> serde_json::Result<Value> {
        serde_json::to_value(decode::<T>(bytes)?)
    }

    #[test]
    fn shared_vectors() {
        let vectors: Vec<(Direction, bool, Value)> = serde_json::from_str(include_str!(
            "../../../../webview/app/tools/invoke-wire.json"
        ))
        .unwrap();
        for (index, (direction, valid, value)) in vectors.into_iter().enumerate() {
            let bytes = serde_json::to_vec(&value).unwrap();
            let decoded = match direction {
                Direction::Operation => roundtrip::<Operation>(&bytes),
                Direction::Outcome => roundtrip::<Outcome>(&bytes),
                Direction::Event => roundtrip::<Event>(&bytes),
            };
            assert_eq!(
                decoded.is_ok(),
                valid,
                "vector {index}: {value}: {decoded:?}"
            );
            if valid {
                assert_eq!(decoded.unwrap(), value, "vector {index}");
            }
        }
        assert!(decode::<Operation>(b"{\"type\":\"search\",\"query\":\"\xff\"}").is_err());
        assert!(decode::<Operation>(br#"{"type":"search","query":"\ud800"}"#).is_err());
    }

    fn string_text(n: usize) -> String {
        format!("\"{}\"", "a".repeat(n.saturating_sub(2)))
    }

    fn object_text(n: usize) -> String {
        format!("{{\"a\":{}}}", string_text(n.saturating_sub(6)))
    }

    #[test]
    fn schema_equivalence() {
        let schema = |text: &str| SchemaText::try_from(text.to_owned()).unwrap();
        let left = schema(r#"{"b":[1,2],"a":9007199254740993}"#);
        assert!(left.equivalent(&schema(r#" { "a":9007199254740993, "b":[1,2] } "#)));
        assert!(!left.equivalent(&schema(r#"{"a":9007199254740992,"b":[1,2]}"#)));
        assert!(!left.equivalent(&schema(r#"{"a":9007199254740993,"b":[1.0,2]}"#)));
        assert!(!left.equivalent(&schema(r#"{"a":9007199254740993,"b":[2,1]}"#)));
    }

    #[test]
    fn text_limits() {
        for (offset, valid) in [(0, true), (1, false)] {
            let depth = MAX_DEPTH.saturating_add(offset);
            let count = MAX_VALUES.saturating_sub(2).saturating_add(offset);
            assert_eq!(
                ResultText::try_from(format!("{}0{}", "[".repeat(depth), "]".repeat(depth)))
                    .is_ok(),
                valid
            );
            assert_eq!(
                ResultText::try_from(format!("[{}0]", "0,".repeat(count))).is_ok(),
                valid
            );
            assert_eq!(
                ResultText::try_from(string_text(JSON_BYTES.saturating_add(offset))).is_ok(),
                valid
            );
            assert_eq!(
                Args::try_from(object_text(JSON_BYTES.saturating_add(offset))).is_ok(),
                valid
            );
            assert_eq!(
                SchemaText::try_from(object_text(SCHEMA_BYTES.saturating_add(offset))).is_ok(),
                valid
            );
            assert_eq!(
                FailureText::try_from("é".repeat(FAILURE_BYTES / 2) + &"a".repeat(offset)).is_ok(),
                valid
            );
            assert_eq!(
                Query::try_from("é".repeat(2048) + &"a".repeat(offset)).is_ok(),
                valid
            );
        }
    }

    fn definition(index: usize, input: String) -> Definition {
        Definition {
            name: format!("Get{index}").try_into().unwrap(),
            description: String::new().try_into().unwrap(),
            input: input.try_into().unwrap(),
            output: "true".to_owned().try_into().unwrap(),
        }
    }

    #[test]
    fn batch_limits() {
        assert!(
            Definitions::try_from(
                (0..64)
                    .map(|i| definition(i, "{}".to_owned()))
                    .collect::<Vec<_>>()
            )
            .is_ok()
        );
        assert!(
            Definitions::try_from(
                (0..65)
                    .map(|i| definition(i, "{}".to_owned()))
                    .collect::<Vec<_>>()
            )
            .is_err()
        );

        let mut batch: Vec<_> = (0..15)
            .map(|i| definition(i, object_text(SCHEMA_BYTES)))
            .collect();
        batch.push(definition(15, object_text(8)));
        let register = Operation::Register {
            tools: Definitions(batch.clone()),
        };
        let small = serde_json::to_vec(&register).unwrap().len();
        let last = JSON_BYTES.saturating_sub(small).saturating_add(8);
        for (offset, valid) in [(0, true), (1, false)] {
            *batch.last_mut().unwrap() = definition(15, object_text(last.saturating_add(offset)));
            let register = Operation::Register {
                tools: Definitions(batch.clone()),
            };
            let bytes = serde_json::to_vec(&register).unwrap();
            assert_eq!(bytes.len(), JSON_BYTES.saturating_add(offset));
            assert_eq!(decode::<Operation>(&bytes).is_ok(), valid);
        }
    }

    #[test]
    fn nested_limit() {
        fn row(index: usize, n: usize) -> Summary {
            Summary {
                name: format!("app.Get{index:04}").try_into().unwrap(),
                description: "a".repeat(n).try_into().unwrap(),
            }
        }
        let per_row = serde_json::to_vec(&row(0, TEXT_BYTES))
            .unwrap()
            .len()
            .saturating_add(1);
        let mut rows: Vec<_> = (0..NESTED_BYTES
            .saturating_sub(64)
            .checked_div(per_row)
            .unwrap())
            .map(|i| row(i, TEXT_BYTES))
            .collect();
        let index = rows.len();
        rows.push(row(index, 0));
        let mut found = Outcome::Found {
            tools: Summaries(rows),
        };
        let last = NESTED_BYTES.saturating_sub(serde_json::to_vec(&found).unwrap().len());
        for (offset, valid) in [(0, true), (1, false)] {
            let Outcome::Found { tools } = &mut found else {
                unreachable!();
            };
            *tools.0.last_mut().unwrap() = row(index, last.saturating_add(offset));
            let bytes = serde_json::to_vec(&found).unwrap();
            assert_eq!(bytes.len(), NESTED_BYTES.saturating_add(offset));
            assert_eq!(decode::<Outcome>(&bytes).is_ok(), valid);
        }
    }
}
