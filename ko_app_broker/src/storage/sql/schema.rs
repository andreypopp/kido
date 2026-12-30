use std::collections::{BTreeMap, BTreeSet};

use ko_wire::protocol::{
    decode, json,
    tools::{Service, ServiceId, ServiceName},
};
use rusqlite::{ErrorCode, Transaction, params};
use serde::{Deserialize, Serialize};

use super::super::{catalog::bounded_text, function_error};
use super::{capture, check_transaction};

pub(in crate::storage) const DEFINITIONS_DDL: &str = "CREATE TABLE koapp_definitions (
    source TEXT PRIMARY KEY NOT NULL,
    service_name TEXT NOT NULL,
    service_id TEXT NOT NULL,
    definition TEXT NOT NULL
) STRICT";
const MAX_DEFINITIONS: usize = 256;
const MAX_FIELDS: usize = 128;
const MAX_DEFINITION_BYTES: usize = 32 * 1024;
const MAX_DDL_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub name: String,
    pub schema: ObjectSchema,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ObjectSchema {
    #[serde(rename = "type")]
    pub kind: ObjectType,
    pub properties: BTreeMap<String, Field>,
    pub required: Vec<String>,
    pub additional_properties: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectType {
    Object,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Field {
    Nullable {
        #[serde(rename = "anyOf")]
        any_of: NullableField,
    },
    Value(FieldType),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum NullableField {
    ValueFirst(FieldType, NullType),
    NullFirst(NullType, FieldType),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum NullType {
    Null {},
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum FieldType {
    Boolean {},
    Integer {},
    String {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        format: Option<StringFormat>,
        #[serde(
            rename = "minLength",
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        min_length: Option<i32>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        pattern: Option<String>,
    },
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StringFormat {
    Uuid,
    DateTime,
}

#[derive(Debug)]
pub(super) struct Table {
    owner: Service,
    pub(super) definition: Definition,
    schema: BTreeSet<Entry>,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Entry {
    kind: String,
    name: String,
    table: String,
    ddl: Option<String>,
}

fn identifier(name: &str) -> bool {
    let mut bytes = name.bytes();
    name.len() <= 63
        && bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn verify_owner(tx: &Transaction<'_>, service: &Service) -> rusqlite::Result<()> {
    tx.query_one(
        "SELECT 1 FROM main.koapp_services WHERE name = ?1 AND id = ?2",
        params![service.name.as_ref(), service.id.as_ref()],
        |_| Ok(()),
    )
}

impl Table {
    fn compile(owner: Service, mut definition: Definition) -> rusqlite::Result<(String, Self)> {
        let invalid = || function_error("invalid table definition");
        if !identifier(&definition.name) || owner.name.as_ref().contains(':') {
            return Err(invalid());
        }
        let source = format!(
            "{}.{}",
            owner.name.as_ref(),
            definition.name.to_ascii_lowercase()
        );
        let schema = &mut definition.schema;
        schema.required.sort_unstable();
        if schema.additional_properties
            || schema.properties.len() > MAX_FIELDS
            || !schema.properties.contains_key("id")
            || schema
                .required
                .windows(2)
                .any(|pair| matches!(pair, [a, b] if a == b))
            || !schema
                .required
                .iter()
                .all(|name| schema.properties.contains_key(name))
        {
            return Err(invalid());
        }
        let mut columns = Vec::new();
        let mut names = BTreeSet::new();
        for (name, field) in &mut schema.properties {
            if !identifier(name) || !names.insert(name.to_ascii_lowercase()) {
                return Err(invalid());
            }
            if let Field::Nullable {
                any_of: any @ NullableField::NullFirst(..),
            } = field
                && let NullableField::NullFirst(null, value) = any.clone()
            {
                *any = NullableField::ValueFirst(value, null);
            }
            let (ty, nullable) = match field {
                Field::Value(ty) => (ty, false),
                Field::Nullable {
                    any_of: NullableField::ValueFirst(ty, _) | NullableField::NullFirst(_, ty),
                } => (ty, true),
            };
            let required = schema.required.binary_search(name).is_ok() && !nullable;
            if name == "id"
                && !(required
                    && matches!(
                        ty,
                        FieldType::String {
                            format: Some(StringFormat::Uuid),
                            ..
                        }
                    ))
            {
                return Err(invalid());
            }
            let storage = match ty {
                FieldType::Boolean {} => "INT",
                FieldType::Integer {} => "INTEGER",
                FieldType::String { .. } => "TEXT",
            };
            let col = format!("\"{name}\"");
            let mut ddl = format!("{col} {storage}");
            if name == "id" {
                ddl.push_str(" PRIMARY KEY");
            }
            if required {
                ddl.push_str(" NOT NULL");
            }
            match ty {
                FieldType::Boolean {} => ddl.push_str(&format!(" CHECK ({col} IN (0, 1))")),
                FieldType::Integer {} => {
                    ddl.push_str(&format!(" CHECK ({col} BETWEEN 0 AND 9007199254740991)"))
                }
                FieldType::String {
                    format: Some(format),
                    min_length: None,
                    pattern: None,
                } => {
                    let function = match format {
                        StringFormat::Uuid => "kodb_uuid",
                        StringFormat::DateTime => "kodb_timestamp",
                    };
                    ddl.push_str(&format!(
                        " CHECK ({col} IS NULL OR {function}({col}) IS NOT NULL)"
                    ));
                }
                FieldType::String {
                    format: None,
                    min_length,
                    pattern,
                } => {
                    ddl.push_str(&format!(" CHECK ({col} IS NULL OR koapp_utf8({col}))"));
                    if let Some(min) = min_length {
                        if *min < 0 {
                            return Err(invalid());
                        }
                        ddl.push_str(&format!(" CHECK (length({col}) >= {min})"));
                    }
                    if let Some(pattern) = pattern {
                        if pattern != "\\S" {
                            return Err(invalid());
                        }
                        ddl.push_str(&format!(" CHECK (trim({col}, char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)) <> '')"));
                    }
                }
                FieldType::String { .. } => return Err(invalid()),
            }
            columns.push(ddl);
        }
        let entry = |kind: &str, name: String, ddl| Entry {
            kind: kind.into(),
            name,
            table: source.clone(),
            ddl,
        };
        let ddl = format!("CREATE TABLE \"{source}\" ({}) STRICT", columns.join(", "));
        if ddl.len() > MAX_DDL_BYTES {
            return Err(function_error("table DDL limit exceeded"));
        }
        let schema = BTreeSet::from([
            entry("table", source.clone(), Some(ddl)),
            entry("index", format!("sqlite_autoindex_{source}_1"), None),
        ]);
        Ok((
            source,
            Self {
                owner,
                definition,
                schema,
            },
        ))
    }
}

pub(super) fn tables(tx: &Transaction<'_>) -> rusqlite::Result<BTreeMap<String, Table>> {
    let invalid = || function_error("invalid SQL schema");
    let mut statement = tx.prepare("SELECT source, service_name, service_id, definition FROM main.koapp_definitions NOT INDEXED")?;
    let mut rows = statement.query([])?;
    let mut tables = BTreeMap::new();
    while let Some(row) = rows.next()? {
        if tables.len() >= MAX_DEFINITIONS {
            return Err(invalid());
        }
        let source = bounded_text(row, 0, 320)?;
        let owner = Service {
            name: ServiceName::try_from(bounded_text(row, 1, 256)?).map_err(function_error)?,
            id: ServiceId::try_from(bounded_text(row, 2, 36)?).map_err(function_error)?,
        };
        verify_owner(tx, &owner)?;
        let json = bounded_text(row, 3, MAX_DEFINITION_BYTES)?;
        let definition = decode(json.as_bytes()).map_err(|_| invalid())?;
        let (expected, table) = Table::compile(owner, definition)?;
        if source != expected || tables.insert(source, table).is_some() {
            return Err(invalid());
        }
    }
    let mut schema = tx.prepare(
        "SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE
         instr(name, '.') != 0 OR instr(tbl_name, '.') != 0 OR lower(name) GLOB 'koapp_sql_*' OR
         lower(name) GLOB ?1",
    )?;
    let mut expected = tables
        .values()
        .flat_map(|table| &table.schema)
        .collect::<BTreeSet<_>>();
    let mut rows = schema.query([format!("{}*", capture::HEAP)])?;
    while let Some(row) = rows.next()? {
        let entry = Entry {
            kind: bounded_text(row, 0, 7)?,
            name: bounded_text(row, 1, 400)?,
            table: bounded_text(row, 2, 320)?,
            ddl: match row.get_ref(3)? {
                rusqlite::types::ValueRef::Null => None,
                _ => Some(bounded_text(row, 3, MAX_DDL_BYTES)?),
            },
        };
        if !expected.remove(&entry) {
            return Err(invalid());
        }
    }
    if !expected.is_empty() {
        return Err(invalid());
    }
    tx.query_one(
        "SELECT 1 WHERE NOT EXISTS (
            SELECT 1 FROM main.sqlite_schema AS entry, pragma_foreign_key_list(entry.name, 'main') AS fk
            WHERE entry.type = 'table' AND instr(fk.\"table\", '.') != 0
        )",
        [], |_| Ok(()),
    )?;
    Ok(tables)
}

pub(in crate::storage) fn validate_contents(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tables(tx)?;
    let invalid = || function_error("invalid database integrity");
    tx.query_one("PRAGMA main.integrity_check", [], |row| {
        if bounded_text(row, 0, 2)? != "ok" {
            return Err(invalid());
        }
        Ok(())
    })
    .map_err(|error| match error.sqlite_error_code() {
        Some(ErrorCode::ConstraintViolation | ErrorCode::Unknown) => invalid(),
        _ => error,
    })
}

pub fn active_definitions(tx: &Transaction<'_>) -> rusqlite::Result<BTreeMap<String, Definition>> {
    check_transaction(tx)?;
    Ok(tables(tx)?
        .into_iter()
        .map(|(source, table)| (source, table.definition))
        .collect())
}

pub fn define(
    tx: &Transaction<'_>,
    owner: &Service,
    definition: &Definition,
) -> rusqlite::Result<()> {
    check_transaction(tx)?;
    let tables = tables(tx)?;
    if capture::verified(tx, &tables)?.is_some() {
        return Err(function_error("cannot define a table during capture"));
    }
    verify_owner(tx, owner)?;
    let (source, table) = Table::compile(owner.clone(), definition.clone())?;
    if let Some(existing) = tables.get(&source) {
        if existing.owner == table.owner && existing.definition == table.definition {
            return Ok(());
        }
        return Err(function_error("table definition already exists"));
    }
    let json = json(&table.definition);
    if tables.len() >= MAX_DEFINITIONS || json.is_empty() || json.len() > MAX_DEFINITION_BYTES {
        return Err(function_error("table definition limit exceeded"));
    }
    for ddl in table.schema.iter().filter_map(|entry| entry.ddl.as_ref()) {
        tx.execute(ddl, [])?;
    }
    tx.execute(
        "INSERT INTO main.koapp_definitions VALUES (?1, ?2, ?3, ?4)",
        params![source, owner.name.as_ref(), owner.id.as_ref(), json],
    )?;
    Ok(())
}
