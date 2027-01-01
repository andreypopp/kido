#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::borrow::Cow;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Deserializer, Serialize, de::Error};

use super::{Service, data::Definition, present};

/// A list leaves room for its data outcome inside the budget of a data payload.
const NESTED_BYTES: usize =
    super::MAX_FRAME_BYTES - 64 * 1024 - r#"{"type":"tables","tables":}"#.len();

/// The name of a table in SQL: `service.table`. A service with a suffix defines no table.
fn table_name(s: &str) -> bool {
    s.split_once('.').is_some_and(|(service, table)| {
        let mut service_bytes = service.bytes();
        let mut table_bytes = table.bytes();
        service.len() <= 48
            && service_bytes.next().is_some_and(|b| b.is_ascii_lowercase())
            && service_bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            && table.len() <= 63
            && table_bytes
                .next()
                .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
            && table_bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

checked!(
    TableName,
    String,
    |s: &String| table_name(s),
    json_schema!({"type":"string","pattern":"^[a-z][a-z0-9_]{0,47}\\.[A-Za-z_][A-Za-z0-9_]{0,62}$"}),
    Debug
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TableField {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TableSummary {
    pub name: TableName,
    pub owner: Service,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String")]
    pub title: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String")]
    pub description: Option<String>,
    pub fields: Vec<TableField>,
    /// The arguments of a table function. A table has none.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Vec<TableField>")]
    pub args: Option<Vec<TableField>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(try_from = "Vec<TableSummary>")]
#[schemars(!try_from)]
pub struct TableSummaries(Vec<TableSummary>);

impl TryFrom<Vec<TableSummary>> for TableSummaries {
    type Error = &'static str;

    fn try_from(tables: Vec<TableSummary>) -> Result<Self, Self::Error> {
        if crate::protocol::json(&tables).len() > NESTED_BYTES {
            return Err("table list exceeds byte limit");
        }
        Ok(Self(tables))
    }
}

impl AsRef<[TableSummary]> for TableSummaries {
    fn as_ref(&self) -> &[TableSummary] {
        &self.0
    }
}

fn definition<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Definition, D::Error> {
    let definition = Definition::deserialize(deserializer)?;
    if !definition.valid() {
        return Err(D::Error::custom("invalid table definition"));
    }
    Ok(definition)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TableDescription {
    pub name: TableName,
    pub owner: Service,
    #[serde(deserialize_with = "definition")]
    pub definition: Definition,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::protocol::decode;
    use serde_json::Value;

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Kind {
        List,
        Description,
    }

    fn roundtrip<T: Serialize + serde::de::DeserializeOwned>(
        bytes: &[u8],
    ) -> serde_json::Result<Value> {
        serde_json::to_value(decode::<T>(bytes)?)
    }

    #[test]
    fn shared_vectors() {
        let vectors: Vec<(Kind, bool, Value)> = serde_json::from_str(include_str!(
            "../../../../webview/app/tools/table-wire.json"
        ))
        .unwrap();
        for (index, (kind, valid, value)) in vectors.into_iter().enumerate() {
            let bytes = serde_json::to_vec(&value).unwrap();
            let decoded = match kind {
                Kind::List => roundtrip::<TableSummaries>(&bytes),
                Kind::Description => roundtrip::<TableDescription>(&bytes),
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
    }

    #[test]
    fn list_limit() {
        let row = |title: usize| TableSummary {
            name: "app.item".to_owned().try_into().unwrap(),
            owner: Service {
                id: "7fb96693-d270-4b6a-9c70-39d56576c92b"
                    .to_owned()
                    .try_into()
                    .unwrap(),
                name: "app".to_owned().try_into().unwrap(),
            },
            title: Some("a".repeat(title)),
            description: None,
            fields: Vec::new(),
            args: None,
        };
        let last = NESTED_BYTES.saturating_sub(crate::protocol::json(&[row(0)]).len());
        assert!(TableSummaries::try_from(vec![row(last)]).is_ok());
        assert!(TableSummaries::try_from(vec![row(last.saturating_add(1))]).is_err());
    }
}
