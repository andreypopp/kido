use std::collections::{BTreeMap, BTreeSet};

use ko_wire::protocol::{
    decode, json,
    tools::{Service, ServiceId, ServiceName},
};
use rusqlite::{
    ErrorCode, Transaction, ffi,
    hooks::{AuthAction, AuthContext, Authorization},
    params,
};
use sha2::{Digest, Sha256};

use super::super::{Incompatible, catalog::bounded_text, function_error};
#[cfg(test)]
use super::check_transaction;
#[cfg(test)]
use super::store::SchemaStore;
use super::store::{Compiled, SchemaTx};
use super::{
    Rejection, capture, check,
    query::{Class, class},
    row_id,
};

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
            // Another constraint could refuse every default id.
            if name == "id"
                && !(required
                    && row == Some(table.as_str())
                    && matches!(
                        ty,
                        FieldType::String {
                            values: None,
                            min_length: None,
                            max_length: None,
                            format: None,
                            ..
                        }
                    ))
            {
                return Err(invalid());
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
            if name == "id" {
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
        if !definition.indexes.is_sorted_by(|a, b| a < b) {
            return Err(invalid());
        }
        let mut indexes = Vec::new();
        for index in &definition.indexes {
            let mut fields = BTreeSet::new();
            if index.on.is_empty()
                || !index.on.iter().all(|column| {
                    schema.properties.contains_key(&column.field) && fields.insert(&column.field)
                })
                || index
                    .condition
                    .as_ref()
                    .is_some_and(|text| text.is_empty() || text.contains('\0'))
            {
                return Err(invalid());
            }
            let digest = Sha256::digest(json(index));
            let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
            let name = format!("{source}:{hex}");
            let on: Vec<_> = index
                .on
                .iter()
                .map(|column| {
                    let order = if column.desc { " DESC" } else { "" };
                    format!("\"{}\"{order}", column.field)
                })
                .collect();
            let unique = if index.unique { "UNIQUE " } else { "" };
            let condition = index
                .condition
                .as_ref()
                .map_or(String::new(), |text| format!(" WHERE {text}"));
            let ddl = format!(
                "CREATE {unique}INDEX \"{name}\" ON \"{source}\" ({}){condition}",
                on.join(", ")
            );
            indexes.push((name, ddl));
        }
        let ddl = format!("CREATE TABLE \"{source}\" ({}) STRICT", columns.join(", "));
        if ddl.len() > MAX_DDL_BYTES {
            return Err(function_error("table DDL limit exceeded"));
        }
        let mut schema = BTreeSet::from([
            entry("table", source.clone(), Some(ddl)),
            entry("index", format!("sqlite_autoindex_{source}_1"), None),
        ]);
        schema.extend(
            indexes
                .into_iter()
                .map(|(name, ddl)| entry("index", name, Some(ddl))),
        );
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
    let incompatible = || rusqlite::Error::UserFunctionError(Box::new(Incompatible));
    let mut statement = tx.prepare(
        "SELECT source, service_name, service_id, definition, json_valid(definition)
         FROM main.koapp_definitions NOT INDEXED",
    )?;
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
        // Text that is no JSON is damage, not the work of another version.
        if !row.get::<_, bool>(4)? {
            return Err(invalid());
        }
        let definition = decode(json.as_bytes()).map_err(|_| incompatible())?;
        let (expected, table) = Table::compile(owner, definition).map_err(|_| incompatible())?;
        if source != expected || tables.insert(source, table).is_some() {
            return Err(incompatible());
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
            return Err(incompatible());
        }
    }
    if !expected.is_empty() {
        return Err(incompatible());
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
    Indexes {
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
        let bare = without_annotations(&table.definition);
        if existing.owner != table.owner
            || existing.definition.name != bare.name
            || existing.definition.schema != bare.schema
        {
            return Err(Rejection::Conflict.into());
        }
        // `Compiled` holds no annotations.
        let stored = tx
            .prepare_cached("SELECT definition FROM main.koapp_definitions WHERE source = ?1")?
            .query_one([&source], |row| bounded_text(row, 0, MAX_DEFINITION_BYTES))?;
        return Ok(if stored == json {
            Difference::None
        } else if existing.definition.indexes != bare.indexes {
            Difference::Indexes {
                source,
                table,
                json,
            }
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
    let changed_version = || {
        if schema.load(tx)?.version == compiled.version {
            return Err(function_error("table change kept the schema version"));
        }
        Ok(())
    };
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
            for entry in table.schema.iter().filter(|entry| entry.kind == "table") {
                if let Some(ddl) = &entry.ddl {
                    tx.execute(ddl, [])?;
                }
            }
            for entry in table.schema.iter().filter(|entry| entry.kind == "index") {
                create_index(tx, &table, entry)?;
            }
            tx.execute(
                "INSERT INTO main.koapp_definitions VALUES (?1, ?2, ?3, ?4)",
                params![source, owner.name.as_ref(), owner.id.as_ref(), json],
            )?;
            changed_version()?;
        }
        Difference::Indexes {
            source,
            table,
            json,
        } => {
            let existing = compiled.schema.tables.get(&source);
            let existing = &existing.ok_or(Rejection::Conflict)?.schema;
            schema.mark_ddl();
            for entry in existing.difference(&table.schema) {
                tx.execute(&format!("DROP INDEX main.\"{}\"", entry.name), [])?;
            }
            for entry in table.schema.difference(existing) {
                create_index(tx, &table, entry)?;
            }
            tx.execute(
                "UPDATE main.koapp_definitions SET definition = ?2 WHERE source = ?1",
                params![source, json],
            )?;
            changed_version()?;
        }
    }
    Ok(())
}

/// Creates a secondary index. Its condition is SQL of the app.
fn create_index(tx: &Transaction<'_>, table: &Table, entry: &Entry) -> rusqlite::Result<()> {
    let Some(ddl) = &entry.ddl else {
        return Ok(());
    };
    let (index, source) = (entry.name.clone(), entry.table.clone());
    // SQLite also takes the rowid, which is no field.
    let fields: BTreeSet<String> = table.definition.schema.properties.keys().cloned().collect();
    tx.authorizer(Some(move |ctx: AuthContext<'_>| {
        use AuthAction::*;
        let catalog = |name: &str| name == "sqlite_master" || name == "sqlite_schema";
        let allowed = match ctx.action {
            CreateIndex {
                index_name,
                table_name,
            } => index_name == index && table_name == source,
            Insert { table_name } => catalog(table_name),
            Read {
                table_name,
                column_name,
            } => catalog(table_name) || table_name == source && fields.contains(column_name),
            Reindex { index_name } => index_name == index,
            // An index keeps results, so each function must give what its arguments alone
            // give in each build and connection: a `Scalar` of SQLite itself, not of koapp
            // (`koapp_`, `kodb_`), of the full-text module or about the library (`sqlite_`).
            Function { function_name } => {
                class(function_name) == Class::Scalar
                    && !["koapp_", "kodb_", "fts5_", "sqlite_"]
                        .iter()
                        .any(|prefix| function_name.starts_with(prefix))
            }
            _ => false,
        };
        if allowed {
            Authorization::Allow
        } else {
            Authorization::Deny
        }
    }))?;
    let created = tx.execute(ddl, []);
    tx.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
    created.map_err(|error| match &error {
        rusqlite::Error::SqliteFailure(failure, _)
        | rusqlite::Error::SqlInputError { error: failure, .. } => match failure.code {
            ErrorCode::ConstraintViolation => Rejection::Conflict.into(),
            ErrorCode::AuthorizationForStatementDenied => Rejection::Invalid.into(),
            // Also the extended codes, such as for an unknown collation.
            _ if failure.extended_code & 0xff == ffi::SQLITE_ERROR => Rejection::Invalid.into(),
            _ => rusqlite::Error::SqliteFailure(*failure, None),
        },
        rusqlite::Error::MultipleStatement => Rejection::Invalid.into(),
        _ => error,
    })?;
    // SQLite leaves a final `;` or comment out of the schema, so the next open would differ.
    let stored: String = tx.query_one(
        "SELECT sql FROM main.sqlite_schema WHERE name = ?1",
        [&entry.name],
        |row| row.get(0),
    )?;
    if stored != *ddl {
        return Err(Rejection::Invalid.into());
    }
    Ok(())
}
