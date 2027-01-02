use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::io;
use std::marker::PhantomData;
use std::num::NonZeroU64;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::de::{DeserializeSeed, Error, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::{
    MAX_FRAME_BYTES, ServiceName,
    invoke::Query as TableQuery,
    present,
    tables::{TableDescription, TableName, TableSummaries},
};

const KIB: usize = 1024;
const MIB: usize = 1024 * KIB;
const MAX_COLUMNS: usize = 128;
const MAX_ROWS: usize = 10_000;
const MAX_CELLS: usize = 250_000;
const RESULT_BYTES: usize = 8 * MIB;
const BATCH_INPUT_BYTES: usize = 8 * MIB;
const MAX_PARAMS: usize = 256;

fn bounded<'de, D, T, const LIMIT: usize>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Bounded<T, const LIMIT: usize>(PhantomData<T>);

    impl<'de, T: Deserialize<'de>, const LIMIT: usize> Visitor<'de> for Bounded<T, LIMIT> {
        type Value = Vec<T>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(formatter, "a list of at most {LIMIT} entries")
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut list = Vec::new();
            while list.len() < LIMIT {
                let Some(item) = seq.next_element()? else {
                    return Ok(list);
                };
                list.push(item);
            }
            if seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                return Err(A::Error::custom("too many entries"));
            }
            Ok(list)
        }
    }

    deserializer.deserialize_seq(Bounded::<T, LIMIT>(PhantomData))
}

/// Reads the whole of a JSON text with `seed`.
pub fn read_json<'de, S: DeserializeSeed<'de>>(
    text: &'de str,
    seed: S,
) -> serde_json::Result<S::Value> {
    let mut json = serde_json::Deserializer::from_str(text);
    let value = seed.deserialize(&mut json)?;
    json.end()?;
    Ok(value)
}

/// Whether the compact JSON of `value` has at most `limit` bytes. It makes no text.
pub fn compact_fits(value: &impl Serialize, limit: usize) -> bool {
    struct Budget(usize);

    impl io::Write for Budget {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            self.0 = self
                .0
                .checked_sub(data.len())
                .ok_or_else(|| io::Error::other("data byte limit"))?;
            Ok(data.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    serde_json::to_writer(Budget(limit), value).is_ok()
}

fn canonical_unsigned(value: &str) -> bool {
    value == "0"
        || (!value.starts_with('0')
            && !value.is_empty()
            && value.bytes().all(|b| b.is_ascii_digit()))
}

fn identifier(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 63
        && bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

macro_rules! token {
    ($name:ident) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(NonZeroU64);

        impl TryFrom<String> for $name {
            type Error = &'static str;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                if canonical_unsigned(&value) {
                    value.parse().map(Self).map_err(|_| "invalid data token")
                } else {
                    Err("invalid data token")
                }
            }
        }

        impl From<$name> for String {
            fn from(value: $name) -> Self {
                value.0.to_string()
            }
        }

        impl From<NonZeroU64> for $name {
            fn from(value: NonZeroU64) -> Self {
                Self(value)
            }
        }

        impl From<$name> for NonZeroU64 {
            fn from(value: $name) -> Self {
                value.0
            }
        }

        impl JsonSchema for $name {
            fn schema_name() -> Cow<'static, str> {
                stringify!($name).into()
            }

            fn json_schema(_: &mut SchemaGenerator) -> Schema {
                json_schema!({"type":"string","pattern":"^[1-9][0-9]{0,19}$"})
            }
        }
    };
}

token!(Watch);
token!(Version);
token!(Key);
checked!(
    RowCount,
    String,
    |s: &String| s.parse::<i64>().is_ok() && canonical_unsigned(s),
    json_schema!({"type":"string","pattern":"^(0|[1-9][0-9]{0,18})$"}),
    Debug
);
checked!(
    Integer,
    String,
    |s: &String| s.parse::<i64>().is_ok()
        && (canonical_unsigned(s)
            || s.strip_prefix('-')
                .is_some_and(|s| s != "0" && canonical_unsigned(s))),
    json_schema!({"type":"string","pattern":"^(0|-?[1-9][0-9]{0,18})$"}),
    Debug
);
checked!(
    Real,
    String,
    |s: &String| s.len() == 16
        && s.bytes().all(super::lower_hex)
        && u64::from_str_radix(s, 16).is_ok_and(|bits| f64::from_bits(bits).is_finite()),
    json_schema!({"type":"string","pattern":"^(?![7f]ff)[0-9a-f]{16}$"}),
    Debug
);
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Cell {
    Null {},
    Bool {
        value: bool,
    },
    Text {
        value: String,
    },
    Integer {
        value: Integer,
    },
    Real {
        value: Real,
    },
    /// A list or an object of a result, as its JSON text. A parameter cannot be one.
    Json {
        value: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ObjectType {
    Object,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FieldType {
    Boolean {
        #[serde(
            rename = "enum",
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Vec<bool>")]
        values: Option<Vec<bool>>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        title: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        description: Option<String>,
    },
    Integer {
        #[serde(
            rename = "enum",
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Vec<Number>")]
        values: Option<Vec<Number>>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        title: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        description: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        minimum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        maximum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        exclusive_minimum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        exclusive_maximum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        multiple_of: Option<Number>,
    },
    Number {
        #[serde(
            rename = "enum",
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Vec<Number>")]
        values: Option<Vec<Number>>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        title: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        description: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        minimum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        maximum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        exclusive_minimum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        exclusive_maximum: Option<Number>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Number")]
        multiple_of: Option<Number>,
    },
    String {
        #[serde(
            rename = "enum",
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Vec<String>")]
        values: Option<Vec<String>>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        title: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        description: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "i32", range(min = 0))]
        min_length: Option<u32>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "i32", range(min = 0))]
        max_length: Option<u32>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        pattern: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Format")]
        format: Option<Format>,
    },
    Array {
        items: Box<Field>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        title: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        description: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "i32", range(min = 0))]
        min_items: Option<u32>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "i32", range(min = 0))]
        max_items: Option<u32>,
    },
    Object {
        properties: BTreeMap<String, Field>,
        /// Strictly ascending names of `properties`.
        required: Vec<String>,
        additional_properties: Additional,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        title: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "String")]
        description: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum Additional {
    Any(bool),
    Field(Box<Field>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum Format {
    Uuid,
    DateTime,
    Date,
    Time,
    Email,
    Uri,
}

/// A finite number. An integer up to 2^53 has the JSON text that JavaScript writes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Number(f64);

impl Eq for Number {}

impl Number {
    pub fn get(self) -> f64 {
        self.0
    }
}

impl JsonSchema for Number {
    fn schema_name() -> Cow<'static, str> {
        "Number".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({"type":"number"})
    }
}

impl Serialize for Number {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.0.fract() == 0.0 && self.0.abs() <= 9_007_199_254_740_992.0 {
            serializer.serialize_i64(self.0 as i64)
        } else {
            serializer.serialize_f64(self.0)
        }
    }
}

impl<'de> Deserialize<'de> for Number {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let number = f64::deserialize(deserializer)?;
        if !number.is_finite() {
            return Err(D::Error::custom("a number must be finite"));
        }
        Ok(Self(number))
    }
}

impl FieldType {
    pub fn valid(&self) -> bool {
        match self {
            Self::Boolean { values, .. } => values.as_ref().is_none_or(|v| !v.is_empty()),
            Self::Integer {
                values,
                multiple_of,
                ..
            } => {
                values
                    .as_ref()
                    .is_none_or(|v| !v.is_empty() && v.iter().all(|n| n.0.fract() == 0.0))
                    && multiple_of.is_none_or(|n| n.0 > 0.0)
            }
            Self::Number {
                values,
                multiple_of,
                ..
            } => {
                values.as_ref().is_none_or(|v| !v.is_empty())
                    && multiple_of.is_none_or(|n| n.0 > 0.0)
            }
            Self::String {
                values,
                min_length,
                max_length,
                ..
            } => values.as_ref().is_none_or(|v| !v.is_empty()) && lengths(min_length, max_length),
            Self::Array {
                items,
                min_items,
                max_items,
                ..
            } => items.kind().valid() && lengths(min_items, max_items),
            Self::Object {
                properties,
                required,
                additional_properties,
                ..
            } => {
                properties.values().all(|field| field.kind().valid())
                    && required.is_sorted_by(|a, b| a < b)
                    && required.iter().all(|name| properties.contains_key(name))
                    && match additional_properties {
                        Additional::Any(_) => true,
                        Additional::Field(field) => field.kind().valid(),
                    }
            }
        }
    }

    /// The title and the description.
    pub fn annotations(&self) -> [Option<&str>; 2] {
        let (Self::Boolean {
            title, description, ..
        }
        | Self::Integer {
            title, description, ..
        }
        | Self::Number {
            title, description, ..
        }
        | Self::String {
            title, description, ..
        }
        | Self::Array {
            title, description, ..
        }
        | Self::Object {
            title, description, ..
        }) = self;
        [title.as_deref(), description.as_deref()]
    }

    pub fn without_annotations(&self) -> Self {
        let mut bare = self.clone();
        bare.strip();
        bare
    }

    fn strip(&mut self) {
        match self {
            Self::Array { items, .. } => items.kind_mut().strip(),
            Self::Object {
                properties,
                additional_properties,
                ..
            } => {
                for field in properties.values_mut() {
                    field.kind_mut().strip();
                }
                if let Additional::Field(field) = additional_properties {
                    field.kind_mut().strip();
                }
            }
            Self::Boolean { .. }
            | Self::Integer { .. }
            | Self::Number { .. }
            | Self::String { .. } => (),
        }
        let (Self::Boolean {
            title, description, ..
        }
        | Self::Integer {
            title, description, ..
        }
        | Self::Number {
            title, description, ..
        }
        | Self::String {
            title, description, ..
        }
        | Self::Array {
            title, description, ..
        }
        | Self::Object {
            title, description, ..
        }) = self;
        *title = None;
        *description = None;
    }
}

fn lengths(min: &Option<u32>, max: &Option<u32>) -> bool {
    [min, max]
        .iter()
        .all(|n| n.is_none_or(|n| i32::try_from(n).is_ok()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum NullType {
    Null {},
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
pub enum Field {
    Value(FieldType),
    Nullable {
        #[serde(rename = "anyOf")]
        any_of: (FieldType, NullType),
    },
}

impl Field {
    pub fn kind(&self) -> &FieldType {
        match self {
            Self::Value(kind) | Self::Nullable { any_of: (kind, _) } => kind,
        }
    }

    fn kind_mut(&mut self) -> &mut FieldType {
        match self {
            Self::Value(kind) | Self::Nullable { any_of: (kind, _) } => kind,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ObjectSchema {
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
    #[serde(rename = "type")]
    pub kind: ObjectType,
    pub properties: BTreeMap<String, Field>,
    #[serde(deserialize_with = "bounded::<_, _, MAX_COLUMNS>")]
    pub required: Vec<String>,
    #[serde(rename = "additionalProperties")]
    pub additional_properties: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub name: String,
    pub schema: ObjectSchema,
    /// The complete set of secondary indexes, strictly ascending.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub indexes: Vec<Index>,
    /// The table gets its rows from its service.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub source: bool,
    /// A table function: `schema` is its output, and it stores no row.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Vec<Argument>")]
    pub args: Option<Vec<Argument>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Argument {
    pub name: String,
    pub schema: Field,
    pub optional: bool,
}

/// The order of the fields is the canonical order of a list of indexes.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Index {
    pub unique: bool,
    pub on: Vec<IndexColumn>,
    /// The condition of a partial index, as SQL.
    #[serde(
        rename = "where",
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String")]
    pub condition: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct IndexColumn {
    pub field: String,
    pub desc: bool,
}

impl Definition {
    pub(super) fn valid(&self) -> bool {
        let schema = &self.schema;
        let function = self.args.as_ref().is_none_or(|args| {
            !self.source
                && self.indexes.is_empty()
                && args.len() <= MAX_COLUMNS
                && unique(args.iter().map(|argument| &argument.name))
                && args.iter().all(|argument| {
                    let kind = argument.schema.kind();
                    identifier(&argument.name)
                        && kind.valid()
                        && !matches!(kind, FieldType::Array { .. } | FieldType::Object { .. })
                })
        });
        function
            && identifier(&self.name)
            && !schema.additional_properties
            && !schema.properties.is_empty()
            && schema.properties.len() <= MAX_COLUMNS
            && schema
                .properties
                .iter()
                .all(|(name, field)| identifier(name) && field.kind().valid())
            && schema.required.len() <= MAX_COLUMNS
            && unique(schema.required.iter())
            && schema
                .required
                .iter()
                .all(|name| schema.properties.contains_key(name))
            && self.indexes.is_sorted_by(|a, b| a < b)
            && self.indexes.iter().all(|index| {
                !index.on.is_empty()
                    && unique(index.on.iter().map(|column| &column.field))
                    && index
                        .on
                        .iter()
                        .all(|column| schema.properties.contains_key(&column.field))
                    && index
                        .condition
                        .as_ref()
                        .is_none_or(|text| !text.is_empty() && !text.contains('\0'))
            })
            && compact_fits(self, MIB)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Statement {
    pub sql: String,
    #[serde(deserialize_with = "bounded::<_, _, MAX_PARAMS>")]
    pub params: Vec<Cell>,
}

impl Statement {
    fn charge(&self) -> Option<usize> {
        if self.sql.len() > 64 * KIB
            || self.params.len() > MAX_PARAMS
            || self.params.iter().any(|c| matches!(c, Cell::Json { .. }))
        {
            return None;
        }
        let params = self.params.iter().fold(0usize, |total, cell| {
            total.saturating_add(16).saturating_add(text_bytes(cell))
        });
        (params <= MIB).then_some(
            32usize
                .saturating_add(self.sql.len())
                .saturating_add(params),
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct Row(#[serde(deserialize_with = "bounded::<_, _, MAX_COLUMNS>")] pub Vec<Cell>);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Query {
    #[serde(deserialize_with = "bounded::<_, _, MAX_COLUMNS>")]
    pub columns: Vec<String>,
    #[serde(deserialize_with = "bounded::<_, _, MAX_ROWS>")]
    pub rows: Vec<Row>,
    pub row_count: RowCount,
}

fn text_bytes(cell: &Cell) -> usize {
    match cell {
        Cell::Text { value } | Cell::Json { value } => value.len(),
        _ => 0,
    }
}

fn columns_valid(columns: &[String]) -> bool {
    columns.len() <= MAX_COLUMNS
        && unique(columns.iter())
        && columns.iter().all(|column| column.len() <= 256)
}

fn result_charge<'a>(columns: &[String], rows: impl Iterator<Item = &'a Row>) -> usize {
    let base = columns.iter().fold(0usize, |total, column| {
        total
            .saturating_add(32)
            .saturating_add(column.len().saturating_mul(6))
    });
    rows.fold(base, |total, Row(row)| {
        row.iter().fold(total.saturating_add(32), |total, cell| {
            total
                .saturating_add(32)
                .saturating_add(text_bytes(cell).saturating_mul(6))
        })
    })
}

fn rows_fit<'a>(mut rows: impl ExactSizeIterator<Item = &'a Row>, width: usize) -> bool {
    rows.len() <= MAX_ROWS
        && width <= MAX_COLUMNS
        && rows.len().saturating_mul(width) <= MAX_CELLS
        && rows.all(|row| row.0.len() == width)
}

fn unique<T: Eq + std::hash::Hash>(mut entries: impl Iterator<Item = T>) -> bool {
    let mut seen = HashSet::new();
    entries.all(|entry| seen.insert(entry))
}

fn batch_fits<T>(entries: &[T], mut budget: usize, charge: impl Fn(&T) -> Option<usize>) -> bool {
    !entries.is_empty()
        && entries.iter().all(|entry| {
            let Some(left) = charge(entry).and_then(|charge| budget.checked_sub(charge)) else {
                return false;
            };
            budget = left;
            true
        })
}

impl Query {
    fn charge(&self) -> Option<usize> {
        if !columns_valid(&self.columns)
            || !(if self.columns.is_empty() {
                self.rows.is_empty()
            } else {
                self.row_count.as_ref() == &self.rows.len().to_string()
                    && rows_fit(self.rows.iter(), self.columns.len())
            })
        {
            return None;
        }
        let charge = result_charge(&self.columns, self.rows.iter());
        (charge <= RESULT_BYTES).then_some(charge)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Item {
    pub key: Key,
    pub row: Row,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Put {
    pub key: Key,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Key")]
    pub after: Option<Key>,
    pub row: Row,
}

/// The change of one source table of the service which asks for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Rows {
    pub table: String,
    /// The columns of each row of `put`.
    #[serde(deserialize_with = "bounded::<_, _, MAX_COLUMNS>")]
    pub columns: Vec<String>,
    pub put: Vec<Row>,
    pub delete: Vec<String>,
}

impl Rows {
    fn valid(&self) -> bool {
        identifier(&self.table)
            && columns_valid(&self.columns)
            && self.put.iter().all(|Row(row)| {
                row.len() == self.columns.len()
                    && !row.iter().any(|cell| matches!(cell, Cell::Json { .. }))
            })
    }
}

/// The net change of one source table in one transaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, remote = "Self")]
pub struct TableChange {
    /// The name without the service.
    pub table: String,
    /// The columns of each row.
    #[serde(deserialize_with = "bounded::<_, _, MAX_COLUMNS>")]
    pub columns: Vec<String>,
    pub rows: Vec<RowChange>,
}

impl Serialize for TableChange {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for TableChange {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let change = Self::deserialize(deserializer)?;
        let fits = |row: &Option<Row>| {
            row.as_ref()
                .is_none_or(|row| row.0.len() == change.columns.len())
        };
        let valid = change.rows.iter().all(|row| {
            (row.before.is_some() || row.after.is_some()) && fits(&row.before) && fits(&row.after)
        });
        if !valid {
            return Err(serde::de::Error::custom("invalid row change"));
        }
        Ok(change)
    }
}

/// An insert has no `before`, and a delete has no `after`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RowChange {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Row")]
    pub before: Option<Row>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Row")]
    pub after: Option<Row>,
}

/// The rows of one call of a table function.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, remote = "Self")]
pub struct FunctionRows {
    /// The columns of each row.
    #[serde(deserialize_with = "bounded::<_, _, MAX_COLUMNS>")]
    pub columns: Vec<String>,
    pub rows: Vec<Row>,
}

impl Serialize for FunctionRows {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for FunctionRows {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let rows = Self::deserialize(deserializer)?;
        let width = rows.columns.len();
        if !rows.rows.iter().all(|row| row.0.len() == width) {
            return Err(serde::de::Error::custom("invalid rows of a function"));
        }
        Ok(rows)
    }
}

/// The table definitions of one service file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ServiceTables {
    pub name: ServiceName,
    pub tables: Vec<Definition>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Rebuilt,
    Created,
    Dropped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MigratedTable {
    pub name: TableName,
    pub old: RowCount,
    pub new: RowCount,
    /// The old rows whose id is in the new table.
    pub kept: RowCount,
    pub kind: Change,
}

macro_rules! data_enum {
    ($name:ident, $remote:literal { $($variant:ident { $($(#[$attr:meta])* $field:ident: $ty:ty),* $(,)? }),* $(,)? }) => {
        #[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
        #[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
        pub enum $name { $($variant { $($(#[$attr])* $field: $ty),* }),* }

        impl $name {
            pub fn validate(&self) -> Result<(), &'static str> {
                if self.valid() && compact_fits(self, MAX_FRAME_BYTES - 64 * KIB) {
                    Ok(())
                } else {
                    Err("invalid data payload")
                }
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                #[derive(Deserialize, JsonSchema)]
                #[serde(remote = $remote, tag = "type", rename_all = "snake_case", deny_unknown_fields)]
                enum Unchecked { $($variant { $($(#[$attr])* $field: $ty),* }),* }
                let unchecked = Unchecked::deserialize(deserializer)?;
                unchecked.validate().map_err(D::Error::custom)?;
                Ok(unchecked)
            }
        }
    };
}

data_enum!(Operation, "Operation" {
    Define { definition: Definition },
    Functions { functions: Vec<Definition> },
    Rows { rows: Rows },
    Execute { statement: Statement },
    ExecuteBatch {
        statements: Vec<Statement>,
    },
    Watch { statement: Statement },
    Next {
        watch: Watch,
        #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Version")]
        after: Option<Version>,
    },
    Unwatch { watch: Watch },
    Changed { functions: Vec<String> },
    Tables { query: TableQuery },
    DescribeTable { name: TableName },
    Migrate {
        root: String,
        sql: String,
        services: Vec<ServiceTables>,
        drop: Vec<TableName>,
        empty: Vec<TableName>,
        check: bool,
        backup: bool,
    },
});

impl Operation {
    fn valid(&self) -> bool {
        match self {
            Self::Define { definition } => definition.valid() && definition.args.is_none(),
            Self::Functions { functions } => functions
                .iter()
                .all(|function| function.valid() && function.args.is_some()),
            Self::Rows { rows } => rows.valid(),
            Self::Execute { statement } | Self::Watch { statement } => statement.charge().is_some(),
            Self::ExecuteBatch { statements } => {
                batch_fits(statements, BATCH_INPUT_BYTES, Statement::charge)
            }
            Self::Changed { functions } => functions.iter().all(|name| identifier(name)),
            Self::Migrate { services, .. } => services.iter().all(|service| {
                service
                    .tables
                    .iter()
                    .all(|table| table.valid() && table.args.is_none())
            }),
            Self::Next { .. }
            | Self::Unwatch { .. }
            | Self::Tables { .. }
            | Self::DescribeTable { .. } => true,
        }
    }

    pub fn matches(&self, outcome: &Outcome) -> bool {
        match self {
            Self::Define { .. } | Self::Functions { .. } => {
                matches!(outcome, Outcome::Defined {})
            }
            Self::Rows { .. } => matches!(outcome, Outcome::Rows {}),
            Self::Execute { .. } => matches!(outcome, Outcome::Executed { .. }),
            Self::ExecuteBatch { .. } => matches!(outcome, Outcome::Batch { .. }),
            Self::Watch { .. } => matches!(outcome, Outcome::Reset { .. }),
            Self::Next { .. } => matches!(
                outcome,
                Outcome::Reset { .. } | Outcome::Patch { .. } | Outcome::Idle { .. }
            ),
            Self::Unwatch { .. } => matches!(outcome, Outcome::Unwatched { .. }),
            Self::Changed { .. } => matches!(outcome, Outcome::Changed {}),
            Self::Tables { .. } => matches!(outcome, Outcome::Tables { .. }),
            Self::Migrate { .. } => matches!(outcome, Outcome::Migrated { .. }),
            Self::DescribeTable { name } => matches!(
                outcome,
                Outcome::Table { table } if name.as_ref().eq_ignore_ascii_case(table.name.as_ref())
            ),
        }
    }
}

data_enum!(Outcome, "Outcome" {
    Defined {},
    Changed {},
    Rows {},
    Executed { result: Query },
    Batch {
        results: Vec<Query>,
    },
    Reset {
        watch: Watch,
        version: Version,
        #[serde(deserialize_with = "bounded::<_, _, MAX_COLUMNS>")]
        columns: Vec<String>,
        #[serde(deserialize_with = "bounded::<_, _, MAX_ROWS>")]
        items: Vec<Item>,
    },
    Patch {
        watch: Watch,
        from: Version,
        to: Version,
        #[serde(deserialize_with = "bounded::<_, _, MAX_ROWS>")]
        remove: Vec<Key>,
        #[serde(deserialize_with = "bounded::<_, _, MAX_ROWS>")]
        put: Vec<Put>,
    },
    Idle { watch: Watch, version: Version },
    Unwatched { watch: Watch },
    Tables { tables: TableSummaries },
    Table { table: Box<TableDescription> },
    Migrated {
        tables: Vec<MigratedTable>,
        #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
        #[schemars(with = "String")]
        backup: Option<String>,
    },
});

impl Outcome {
    fn valid(&self) -> bool {
        match self {
            Self::Defined {}
            | Self::Changed {}
            | Self::Rows {}
            | Self::Idle { .. }
            | Self::Unwatched { .. }
            | Self::Tables { .. }
            | Self::Table { .. }
            | Self::Migrated { .. } => true,
            Self::Executed { result } => result.charge().is_some(),
            Self::Batch { results } => batch_fits(results, RESULT_BYTES, Query::charge),
            Self::Reset { columns, items, .. } => {
                columns_valid(columns)
                    && rows_fit(items.iter().map(|item| &item.row), columns.len())
                    && unique(items.iter().map(|item| item.key))
                    && result_charge(columns, items.iter().map(|item| &item.row)) <= RESULT_BYTES
            }
            Self::Patch {
                from,
                to,
                remove,
                put,
                ..
            } => {
                if from.0.get().checked_add(1) != Some(to.0.get())
                    || remove.len() > MAX_ROWS
                    || !rows_fit(
                        put.iter().map(|put| &put.row),
                        put.first().map_or(0, |put| put.row.0.len()),
                    )
                {
                    return false;
                }
                let mut removed: HashSet<_> = remove.iter().copied().collect();
                let mut pending: HashSet<_> = put.iter().map(|put| put.key).collect();
                let mut predecessors = HashSet::new();
                removed.len() == remove.len()
                    && pending.len() == put.len()
                    && put.iter().all(|put| {
                        let after = put.after;
                        if !predecessors.insert(after)
                            || after
                                .is_some_and(|key| pending.contains(&key) || removed.contains(&key))
                        {
                            return false;
                        }
                        pending.remove(&put.key);
                        removed.remove(&put.key);
                        true
                    })
                    && result_charge(&[], put.iter().map(|put| &put.row)) <= RESULT_BYTES
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Cell, Operation, Outcome, Query, Row, RowCount, Statement, Version, Watch};
    use crate::protocol::decode;
    use serde::{Deserialize, Serialize, de::DeserializeOwned};
    use serde_json::{Value, json};
    use std::num::NonZeroU64;

    #[derive(Deserialize)]
    struct Shape {
        label: String,
        valid: bool,
        value: Value,
    }

    #[derive(Deserialize)]
    struct Match {
        label: String,
        matches: bool,
        operation: Value,
        result: Value,
    }

    #[derive(Deserialize)]
    struct Vectors {
        operations: Vec<Shape>,
        results: Vec<Shape>,
        matches: Vec<Match>,
    }

    fn check_shapes<T: Serialize + DeserializeOwned>(cases: Vec<Shape>) {
        for Shape {
            label,
            valid,
            value,
        } in cases
        {
            let decoded = decode::<T>(&serde_json::to_vec(&value).unwrap());
            assert_eq!(
                decoded.is_ok(),
                valid,
                "{label}: {:?}",
                decoded.as_ref().err()
            );
            if let Ok(decoded) = decoded {
                assert_eq!(serde_json::to_value(decoded).unwrap(), value, "{label}");
            }
        }
    }

    #[test]
    fn shared_vectors() {
        let vectors: Vectors =
            serde_json::from_str(include_str!("../../../../webview/app/tools/data-wire.json"))
                .unwrap();
        check_shapes::<Operation>(vectors.operations);
        check_shapes::<Outcome>(vectors.results);
        for Match {
            label,
            matches,
            operation,
            result,
        } in vectors.matches
        {
            let operation: Operation = decode(&serde_json::to_vec(&operation).unwrap()).unwrap();
            let result: Outcome = decode(&serde_json::to_vec(&result).unwrap()).unwrap();
            assert_eq!(operation.matches(&result), matches, "{label}");
        }
    }

    #[test]
    fn tokens_use_numeric_order_and_values() {
        let early = Version::try_from("2".to_owned()).unwrap();
        let late = Version::try_from("10".to_owned()).unwrap();
        assert_eq!(early.cmp(&late), std::cmp::Ordering::Less);
        assert_eq!(NonZeroU64::from(late).get(), 10);
        let watch = Watch::try_from("18446744073709551615".to_owned()).unwrap();
        assert_eq!(NonZeroU64::from(watch).get(), u64::MAX);
    }

    #[test]
    fn parameter_budgets() {
        let exact = "é".repeat((super::MIB - 16) / 2);
        for (text, valid) in [(exact.clone(), true), (exact + "x", false)] {
            let op = json!({"type":"execute", "statement":{"sql":"SELECT ?", "params":[{"type":"text", "value":text}]}});
            assert_eq!(
                decode::<Operation>(&serde_json::to_vec(&op).unwrap()).is_ok(),
                valid
            );
        }
        for (len, valid) in [(256, true), (257, false)] {
            let op = json!({"type":"execute", "statement":{"sql":"SELECT ?", "params":vec![json!({"type":"null"}); len]}});
            assert_eq!(
                decode::<Operation>(&serde_json::to_vec(&op).unwrap()).is_ok(),
                valid
            );
        }
    }

    #[test]
    fn result_accounting() {
        let text = "x".repeat((super::RESULT_BYTES - 172) / 6);
        for (name, valid) in [("é", true), ("éx", false)] {
            let result = json!({"type":"executed", "result":{"columns":[name], "rows":[[{"type":"text", "value":text}], [{"type":"null"}]], "row_count":"2"}});
            assert_eq!(
                decode::<Outcome>(&serde_json::to_vec(&result).unwrap()).is_ok(),
                valid
            );
        }
    }

    #[test]
    fn batch_accounting() {
        let small = Query {
            columns: vec!["x".into()],
            rows: vec![Row(vec![Cell::Null {}]); 6000],
            row_count: RowCount::try_from("6000".to_owned()).unwrap(),
        };
        let outcome = Outcome::Batch {
            results: vec![small.clone(), small],
        };
        assert_eq!(
            decode::<Outcome>(&serde_json::to_vec(&outcome).unwrap()).unwrap(),
            outcome
        );

        let large = Query {
            columns: vec!["x".into()],
            rows: vec![Row(vec![Cell::Text {
                value: "x".repeat(700_000),
            }])],
            row_count: RowCount::try_from("1".to_owned()).unwrap(),
        };
        assert_eq!(
            Outcome::Executed {
                result: large.clone()
            }
            .validate(),
            Ok(())
        );
        let outcome = Outcome::Batch {
            results: vec![large.clone(), large],
        };
        assert_eq!(outcome.validate(), Err("invalid data payload"));
        assert_eq!(
            decode::<Outcome>(&serde_json::to_vec(&outcome).unwrap()).ok(),
            None
        );
    }

    #[test]
    fn validation_rejects_malformed_outbound_data() {
        let query = |rows: Vec<Row>| Query {
            columns: vec!["x".into()],
            row_count: RowCount::try_from(rows.len().to_string()).unwrap(),
            rows,
        };
        for result in [
            query(vec![Row(vec![])]),
            query(vec![Row(vec![Cell::Null {}]); 10_001]),
        ] {
            assert_eq!(
                Outcome::Executed { result }.validate(),
                Err("invalid data payload")
            );
        }
        let statement = Statement {
            sql: "SELECT ?".into(),
            params: vec![Cell::Text {
                value: "\0".repeat(super::MIB - 16),
            }],
        };
        assert_eq!(
            Operation::Execute {
                statement: statement.clone()
            }
            .validate(),
            Ok(())
        );
        assert_eq!(
            Operation::ExecuteBatch {
                statements: vec![statement; 3]
            }
            .validate(),
            Err("invalid data payload")
        );
    }
}
