use std::collections::{BTreeMap, BTreeSet};

use ko_wire::protocol::{
    decode, json,
    tools::{Service, ServiceId, ServiceName},
};
use rusqlite::{Transaction, params};

use super::super::{catalog::bounded_text, function_error};
#[cfg(test)]
use super::check_transaction;
#[cfg(test)]
use super::store::SchemaStore;
use super::store::{Compiled, SchemaTx};
use super::{Rejection, capture, check, row_id};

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

pub use ko_wire::protocol::tools::data::{
    Definition, Field, FieldType, Format, NullType, ObjectSchema, ObjectType,
};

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

pub(super) fn identifier(name: &str) -> bool {
    let mut bytes = name.bytes();
    name.len() <= 63
        && bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

pub(in crate::storage) fn verify_owner(
    tx: &Transaction<'_>,
    service: &Service,
) -> rusqlite::Result<()> {
    tx.prepare_cached("SELECT 1 FROM main.koapp_services WHERE name = ?1 AND id = ?2")?
        .query_one(params![service.name.as_ref(), service.id.as_ref()], |_| {
            Ok(())
        })
}

pub(in crate::storage) fn column_spec(
    name: &str,
    field: &Field,
    required: bool,
) -> crate::ivm_plan::ColumnSpec {
    use crate::ivm_plan::{ColumnSpec, Kind};
    let (ty, nullable) = match field {
        Field::Value(ty) => (ty, !required),
        Field::Nullable { any_of: (ty, _) } => (ty, true),
    };
    let kind = match ty {
        FieldType::Boolean { .. } => Kind::Bool,
        FieldType::Integer { .. } => Kind::Integer,
        FieldType::Number { .. } => Kind::Real,
        FieldType::String { .. } => Kind::Text,
    };
    ColumnSpec {
        name: name.into(),
        kind,
        nullable,
    }
}

impl Table {
    pub(super) fn column_spec(&self, name: &str) -> Option<crate::ivm_plan::ColumnSpec> {
        let schema = &self.definition.schema;
        let field = schema.properties.get(name)?;
        let required = schema
            .required
            .binary_search_by(|field| field.as_str().cmp(name))
            .is_ok();
        Some(column_spec(name, field, required))
    }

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
        let table = definition.name.to_ascii_lowercase();
        for (name, field) in &mut schema.properties {
            if !identifier(name) || !names.insert(name.to_ascii_lowercase()) {
                return Err(invalid());
            }
            let nullable = matches!(field, Field::Nullable { .. });
            let ty = field.kind();
            if !ty.valid() {
                return Err(invalid());
            }
            let required = schema.required.binary_search(name).is_ok() && !nullable;
            let row = match ty {
                FieldType::String {
                    pattern: Some(pattern),
                    ..
                } if pattern != r"\S" => Some(row_id::table(pattern).ok_or_else(invalid)?),
                _ => None,
            };
            if name == "id" {
                let valid = match row {
                    // Another constraint could refuse every default id.
                    Some(of) => {
                        of == table
                            && matches!(
                                ty,
                                FieldType::String {
                                    values: None,
                                    min_length: None,
                                    max_length: None,
                                    format: None,
                                    ..
                                }
                            )
                    }
                    // Step 2 of the row ids removes this form of `id`.
                    None => matches!(
                        ty,
                        FieldType::String {
                            format: Some(Format::Uuid),
                            ..
                        }
                    ),
                };
                if !(required && valid) {
                    return Err(invalid());
                }
            }
            let storage = match ty {
                FieldType::Boolean { .. } => "INT",
                FieldType::Integer { .. } => "INTEGER",
                FieldType::Number { .. } => "REAL",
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
            if name == "id" && row.is_some() {
                ddl.push_str(&format!(" DEFAULT (new_id('{table}'))"));
            }
            ddl.push_str(&check::checks(ty, &source, name));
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

#[cfg(test)]
pub fn active_definitions(tx: &Transaction<'_>) -> rusqlite::Result<BTreeMap<String, Definition>> {
    check_transaction(tx)?;
    Ok(tables(tx)?
        .into_iter()
        .map(|(source, table)| (source, table.definition))
        .collect())
}

pub(super) fn without_annotations(definition: &Definition) -> Definition {
    let mut bare = definition.clone();
    bare.schema.title = None;
    bare.schema.description = None;
    for field in bare.schema.properties.values_mut() {
        match field {
            Field::Value(kind) | Field::Nullable { any_of: (kind, _) } => {
                *kind = kind.without_annotations()
            }
        }
    }
    bare
}

#[cfg(test)]
pub fn define(
    tx: &Transaction<'_>,
    owner: &Service,
    definition: &Definition,
) -> rusqlite::Result<()> {
    let schema = SchemaStore::default().transaction();
    define_in(&schema, tx, owner, definition)
}

#[derive(Debug)]
enum Difference {
    None,
    Annotations {
        source: String,
        json: String,
    },
    Table {
        source: String,
        table: Table,
        json: String,
    },
}

fn difference(
    compiled: &Compiled,
    tx: &Transaction<'_>,
    owner: &Service,
    definition: &Definition,
) -> rusqlite::Result<Difference> {
    let tables = &compiled.schema.tables;
    verify_owner(tx, owner)?;
    let (source, table) =
        Table::compile(owner.clone(), definition.clone()).map_err(|_| Rejection::Invalid)?;
    let json = json(&table.definition);
    if json.is_empty() || json.len() > MAX_DEFINITION_BYTES {
        return Err(Rejection::Invalid.into());
    }
    if let Some(existing) = tables.get(&source) {
        if existing.owner != table.owner
            || existing.definition != without_annotations(&table.definition)
        {
            return Err(Rejection::Conflict.into());
        }
        // `Compiled` holds no annotations.
        let stored = tx
            .prepare_cached("SELECT definition FROM main.koapp_definitions WHERE source = ?1")?
            .query_one([&source], |row| bounded_text(row, 0, MAX_DEFINITION_BYTES))?;
        return Ok(if stored == json {
            Difference::None
        } else {
            Difference::Annotations { source, json }
        });
    }
    if tables.len() >= MAX_DEFINITIONS {
        return Err(Rejection::Invalid.into());
    }
    Ok(Difference::Table {
        source,
        table,
        json,
    })
}

/// Whether the table exists with exactly this definition. It writes nothing.
pub(in crate::storage) fn defined(
    schema: &SchemaTx,
    tx: &Transaction<'_>,
    owner: &Service,
    definition: &Definition,
) -> rusqlite::Result<bool> {
    let compiled = schema.load(tx)?;
    Ok(matches!(
        difference(&compiled, tx, owner, definition)?,
        Difference::None
    ))
}

pub(in crate::storage) fn define_in(
    schema: &SchemaTx,
    tx: &Transaction<'_>,
    owner: &Service,
    definition: &Definition,
) -> rusqlite::Result<()> {
    let compiled = schema.load(tx)?;
    let difference = difference(&compiled, tx, owner, definition)?;
    if matches!(difference, Difference::None) {
        return Ok(());
    }
    if capture::verified(tx, &compiled.schema.tables)?.is_some() {
        return Err(function_error("cannot define a table during capture"));
    }
    match difference {
        Difference::None => (),
        Difference::Annotations { source, json } => {
            tx.execute(
                "UPDATE main.koapp_definitions SET definition = ?2 WHERE source = ?1",
                params![source, json],
            )?;
        }
        Difference::Table {
            source,
            table,
            json,
        } => {
            schema.mark_ddl();
            for ddl in table.schema.iter().filter_map(|entry| entry.ddl.as_ref()) {
                tx.execute(ddl, [])?;
            }
            tx.execute(
                "INSERT INTO main.koapp_definitions VALUES (?1, ?2, ?3, ?4)",
                params![source, owner.name.as_ref(), owner.id.as_ref(), json],
            )?;
            if schema.load(tx)?.version == compiled.version {
                return Err(function_error("table creation kept the schema version"));
            }
        }
    }
    Ok(())
}
