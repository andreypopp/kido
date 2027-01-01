use crate::TableName;
use crate::ivm_plan::ColumnSpec;
use crate::storage::hooks::Transaction;
use crate::table_name::row_prefix;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, OnceLock},
};

use ko_wire::protocol::{
    decode, json,
    tools::{Service, ServiceId, ServiceName},
};
use rusqlite::{
    ffi,
    hooks::{AuthAction, AuthContext, Authorization},
    params,
};
use sha2::{Digest, Sha256};

use super::super::{Incompatible, catalog::bounded_text, function_error};
#[cfg(test)]
use super::check_transaction;
#[cfg(test)]
use super::store::SchemaStore;
use super::store::{Compiled, Schema, SchemaTx};
use super::{
    Rejection, capture, check,
    query::{Class, class},
    refused, row_id,
};

pub(in crate::storage) const DEFINITIONS_DDL: &str = "CREATE TABLE koapp_definitions (
    source TEXT PRIMARY KEY NOT NULL COLLATE NOCASE,
    service_name TEXT NOT NULL,
    service_id TEXT NOT NULL,
    definition TEXT NOT NULL
) STRICT";
pub(super) const MAX_DEFINITIONS: usize = 256;
const MAX_FIELDS: usize = 128;
pub(super) const MAX_DEFINITION_BYTES: usize = 1024 * 1024;
// The SQL holds the rule of each field once, with each quote twice.
const MAX_DDL_BYTES: usize = 4 * 1024 * 1024;

use ko_wire::protocol::tools::data::{Additional, Index};
pub use ko_wire::protocol::tools::data::{
    Definition, Field, FieldType, Format, NullType, ObjectSchema, ObjectType,
};

#[derive(Debug)]
pub(super) struct Table {
    pub(super) owner: Service,
    pub(super) definition: Definition,
    pub(super) schema: BTreeSet<Entry>,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Entry {
    pub(super) kind: String,
    pub(super) name: String,
    table: String,
    pub(super) ddl: Option<String>,
}

/// A table function, which stores no row.
#[derive(Debug, PartialEq)]
pub(super) struct Function {
    pub(super) owner: Service,
    /// Without annotations.
    pub(super) definition: Definition,
    /// The columns of the output, and whether each holds a list or an object as JSON text.
    pub(super) columns: Vec<(ColumnSpec, bool)>,
}

impl Function {
    /// The name in SQL.
    pub(super) fn name(&self) -> String {
        format!("{}.{}", self.owner.name.as_ref(), self.definition.name)
    }

    pub(super) fn compile(
        owner: Service,
        mut definition: Definition,
    ) -> Result<(String, Self), String> {
        let source = checked(&owner, &mut definition)?;
        let schema = &definition.schema;
        let columns = schema
            .properties
            .iter()
            .map(|(name, field)| {
                let required = schema.required.binary_search(name).is_ok();
                (column_spec(name, field, required), is_json(field))
            })
            .collect();
        let definition = without_annotations(&definition);
        Ok((
            source,
            Self {
                owner,
                definition,
                columns,
            },
        ))
    }
}

/// The checks of the names and fields of each definition. It returns the name in SQL, and sorts
/// `required`.
fn checked(owner: &Service, definition: &mut Definition) -> Result<String, String> {
    const NAME: &str = "must be a letter or _, then letters, digits and _, at most 63";
    if !identifier(&definition.name) {
        return Err(format!("table name \"{}\" {NAME}", definition.name));
    }
    if owner.name.as_ref().contains(':') {
        return Err("a service with \":\" in its name cannot define a table".into());
    }
    let schema = &mut definition.schema;
    schema.required.sort_unstable();
    if schema.additional_properties {
        return Err("a table takes no additional properties".into());
    }
    if schema.properties.len() > MAX_FIELDS {
        return Err(format!("too many fields, a table has at most {MAX_FIELDS}"));
    }
    if let Some(name) = schema.required.iter().enumerate().find_map(|(at, name)| {
        let twice = schema.required.get(at.saturating_add(1)) == Some(name);
        (twice || !schema.properties.contains_key(name)).then_some(name)
    }) {
        return Err(format!(
            "\"required\" names \"{name}\", which is no field or is twice there"
        ));
    }
    let mut names = BTreeSet::new();
    for (name, field) in &schema.properties {
        if !identifier(name) {
            return Err(format!("field name \"{name}\" {NAME}"));
        }
        if !names.insert(name.to_ascii_lowercase()) {
            return Err(format!(
                "field \"{name}\": another field differs from it only in case"
            ));
        }
        let ty = field.kind();
        if !ty.valid() {
            return Err(format!(
                "field \"{name}\": keyword \"enum\", \"required\" or a length is not valid"
            ));
        }
        if !patterns(ty) {
            return Err(format!(
                "field \"{name}\": keyword \"pattern\" is not supported, only \"\\S\" and \
                 the row id pattern of a table"
            ));
        }
    }
    Ok(format!("{}.{}", owner.name.as_ref(), definition.name))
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
        FieldType::String { .. } | FieldType::Array { .. } | FieldType::Object { .. } => Kind::Text,
    };
    ColumnSpec {
        name: name.into(),
        kind,
        nullable,
    }
}

/// Whether the field holds a list or an object as JSON text.
fn is_json(field: &Field) -> bool {
    matches!(
        field.kind(),
        FieldType::Array { .. } | FieldType::Object { .. }
    )
}

impl Table {
    /// Whether the column holds a list or an object as JSON text.
    pub(super) fn is_json(&self, name: &str) -> bool {
        self.definition
            .schema
            .properties
            .get(name)
            .is_some_and(is_json)
    }

    pub(super) fn column_spec(&self, name: &str) -> Option<crate::ivm_plan::ColumnSpec> {
        let schema = &self.definition.schema;
        let field = schema.properties.get(name)?;
        let required = schema
            .required
            .binary_search_by(|field| field.as_str().cmp(name))
            .is_ok();
        Some(column_spec(name, field, required))
    }

    /// The error says which part of the definition is refused.
    pub(super) fn compile(
        owner: Service,
        mut definition: Definition,
    ) -> Result<(String, Self), String> {
        let source = checked(&owner, &mut definition)?;
        let schema = &definition.schema;
        let table = row_prefix(&definition.name);
        let source_table = definition.source;
        let id = if source_table {
            "field \"id\": must be a required string".to_owned()
        } else {
            format!(
                "field \"id\": must be the required row id of the table: id: id(\"{}\")",
                definition.name
            )
        };
        if !schema.properties.contains_key("id") {
            return Err(id);
        }
        let mut columns = Vec::new();
        for (name, field) in &schema.properties {
            let nullable = matches!(field, Field::Nullable { .. });
            let ty = field.kind();
            let required = schema.required.binary_search(name).is_ok() && !nullable;
            let row = match ty {
                FieldType::String {
                    pattern: Some(pattern),
                    ..
                } => row_id::table(pattern),
                _ => None,
            };
            // Another constraint could refuse every default id.
            let default_id = name == "id"
                && required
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
                );
            if name == "id"
                && !default_id
                && !(source_table && required && matches!(ty, FieldType::String { .. }))
            {
                return Err(id);
            }
            let storage = match ty {
                FieldType::Boolean { .. } => "INT",
                FieldType::Integer { .. } => "INTEGER",
                FieldType::Number { .. } => "REAL",
                FieldType::String { .. } | FieldType::Array { .. } | FieldType::Object { .. } => {
                    "TEXT"
                }
            };
            let col = format!("\"{name}\"");
            let mut ddl = format!("{col} {storage}");
            if name == "id" {
                ddl.push_str(" PRIMARY KEY");
            }
            if required {
                ddl.push_str(" NOT NULL");
            }
            if default_id {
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
            return Err("the index list is not in canonical order, or has an entry twice".into());
        }
        let mut indexes = Vec::new();
        for index in &definition.indexes {
            let mut fields = BTreeSet::new();
            let wrong = |reason: String| format!("{}: {reason}", label(index));
            if index.on.is_empty() {
                return Err(wrong("it names no field".into()));
            }
            for column in &index.on {
                let field = &column.field;
                if !schema.properties.contains_key(field) {
                    return Err(wrong(format!("\"{field}\" is not a field of the table")));
                }
                if !fields.insert(field) {
                    return Err(wrong(format!("field \"{field}\" is twice in it")));
                }
            }
            let empty = |text: &String| text.is_empty() || text.contains('\0');
            if index.condition.as_ref().is_some_and(empty) {
                return Err(wrong("\"where\" is empty or has a NUL character".into()));
            }
            let name = index_name(&source, index);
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
            return Err("the definition is too large: its SQL is above 4 MiB".into());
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

/// Whether each `pattern` in the type is one that the CHECK knows.
fn patterns(ty: &FieldType) -> bool {
    match ty {
        FieldType::String {
            pattern: Some(pattern),
            ..
        } => pattern == r"\S" || row_id::table(pattern).is_some(),
        FieldType::Array { items, .. } => patterns(items.kind()),
        FieldType::Object {
            properties,
            additional_properties,
            ..
        } => {
            properties.values().all(|field| patterns(field.kind()))
                && match additional_properties {
                    Additional::Any(_) => true,
                    Additional::Field(field) => patterns(field.kind()),
                }
        }
        _ => true,
    }
}

fn index_name(source: &str, index: &Index) -> String {
    let digest = Sha256::digest(json(index));
    let hex: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("{source}:{hex}")
}

/// An index as a text for the app names it, such as `unique index on a, b desc`.
fn label(index: &Index) -> String {
    let fields: Vec<_> = index
        .on
        .iter()
        .map(|column| {
            let order = if column.desc { " desc" } else { "" };
            format!("{}{order}", column.field)
        })
        .collect();
    let unique = if index.unique { "unique " } else { "" };
    format!("{unique}index on {}", fields.join(", "))
}

pub(super) type Functions = BTreeMap<TableName, Arc<Function>>;

pub(super) fn tables(
    tx: &Transaction<'_>,
) -> rusqlite::Result<(BTreeMap<TableName, Table>, Functions)> {
    let invalid = || function_error("invalid SQL schema");
    let incompatible = || rusqlite::Error::UserFunctionError(Box::new(Incompatible));
    let mut statement = tx.prepare(
        "SELECT source, service_name, service_id, definition, json_valid(definition)
         FROM main.koapp_definitions NOT INDEXED",
    )?;
    let mut rows = statement.query([])?;
    let mut tables = BTreeMap::new();
    let mut functions = Functions::new();
    while let Some(row) = rows.next()? {
        if tables.len().saturating_add(functions.len()) >= MAX_DEFINITIONS {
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
        let definition: Definition = decode(json.as_bytes()).map_err(|_| incompatible())?;
        let fresh = if definition.args.is_some() {
            let (expected, function) =
                Function::compile(owner, definition).map_err(|_| incompatible())?;
            source == expected
                && functions
                    .insert(source.into(), Arc::new(function))
                    .is_none()
        } else {
            let (expected, table) =
                Table::compile(owner, definition).map_err(|_| incompatible())?;
            source == expected && tables.insert(source.into(), table).is_none()
        };
        if !fresh {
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
    Ok((tables, functions))
}

#[cfg(test)]
pub(in crate::storage) fn active_definitions(
    tx: &Transaction<'_>,
) -> rusqlite::Result<BTreeMap<TableName, Definition>> {
    check_transaction(tx)?;
    Ok(tables(tx)?
        .0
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
pub(in crate::storage) fn define(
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
    let (source, table) = Table::compile(owner.clone(), definition.clone())
        .map_err(|reason| refused(Rejection::Invalid, &reason))?;
    let json = json(&table.definition);
    if json.is_empty() || json.len() > MAX_DEFINITION_BYTES {
        let text = "the definition is too large, the limit is 1 MiB";
        return Err(refused(Rejection::Invalid, text));
    }
    if compiled
        .schema
        .functions
        .contains_key(&source.as_str().into())
    {
        let text = format!("table \"{source}\": a table function has this name");
        return Err(refused(Rejection::Conflict, &text));
    }
    if let Some((declared, existing)) = tables.get_key_value(&source.as_str().into()) {
        let bare = without_annotations(&table.definition);
        if declared.as_str() != source {
            let text = format!(
                "table \"{declared}\" exists: \"{}\" differs from its name only in case",
                bare.name
            );
            return Err(refused(Rejection::Conflict, &text));
        }
        if existing.owner != table.owner {
            let text = format!("table \"{source}\" exists: it belongs to another service");
            return Err(refused(Rejection::Conflict, &text));
        }
        let changed = changed_field(&existing.definition.schema, &bare.schema).or_else(|| {
            (existing.definition.source != bare.source).then(|| "its source differs".into())
        });
        if let Some(changed) = changed {
            let text = format!(
                "table \"{source}\" exists: {changed}. Write the SQL and run koapp migrate."
            );
            return Err(refused(Rejection::Conflict, &text));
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
    if tables.len().saturating_add(compiled.schema.functions.len()) >= MAX_DEFINITIONS {
        let text = format!("too many tables, the limit is {MAX_DEFINITIONS}");
        return Err(refused(Rejection::Invalid, &text));
    }
    Ok(Difference::Table {
        source,
        table,
        json,
    })
}

/// The stored definitions and the wanted ones of the functions of one service, each as the JSON
/// by the name.
type FunctionSets = (BTreeMap<String, String>, BTreeMap<String, String>);

/// `None` if the stored functions of `owner` are the complete set already.
fn function_changes(
    schema: &SchemaTx,
    tx: &Transaction<'_>,
    owner: &Service,
    definitions: &[Definition],
) -> rusqlite::Result<Option<FunctionSets>> {
    let compiled = schema.load(tx)?;
    verify_owner(tx, owner)?;
    let Schema {
        tables, functions, ..
    } = &*compiled.schema;
    let invalid = |text: &str| refused(Rejection::Invalid, text);
    let conflict = |text: String| refused(Rejection::Conflict, &text);
    let mut wanted = BTreeMap::new();
    for definition in definitions {
        let mut definition = definition.clone();
        let source = checked(owner, &mut definition)
            .map_err(|reason| refused(Rejection::Invalid, &reason))?;
        let name = TableName::from(source.as_str());
        if tables.contains_key(&name) {
            return Err(conflict(format!(
                "table function \"{source}\": a table has this name. Remove it with koapp \
                 migrate --drop {source}."
            )));
        }
        if functions.get(&name).is_some_and(|old| old.owner != *owner) {
            return Err(conflict(format!(
                "table function \"{source}\": it belongs to another service"
            )));
        }
        let json = json(&definition);
        if json.is_empty() || json.len() > MAX_DEFINITION_BYTES {
            return Err(invalid("the definition is too large, the limit is 1 MiB"));
        }
        if wanted.insert(name, (source, json)).is_some() {
            return Err(invalid(
                "two table functions differ in their name only in case",
            ));
        }
    }
    let others = functions
        .values()
        .filter(|function| function.owner != *owner)
        .count();
    if tables
        .len()
        .saturating_add(others)
        .saturating_add(wanted.len())
        > MAX_DEFINITIONS
    {
        return Err(invalid(&format!(
            "too many tables and table functions, the limit is {MAX_DEFINITIONS}"
        )));
    }
    let mut stored = BTreeMap::new();
    let mut statement = tx.prepare_cached(
        "SELECT source, definition FROM main.koapp_definitions WHERE service_id = ?1",
    )?;
    let mut rows = statement.query([owner.id.as_ref()])?;
    while let Some(row) = rows.next()? {
        let source = bounded_text(row, 0, 320)?;
        if functions.contains_key(&TableName::from(source.as_str())) {
            stored.insert(source, bounded_text(row, 1, MAX_DEFINITION_BYTES)?);
        }
    }
    let wanted = wanted.into_values().collect();
    Ok((stored != wanted).then_some((stored, wanted)))
}

/// Whether the service has exactly this set of functions. It writes nothing.
pub(in crate::storage) fn functions_defined(
    schema: &SchemaTx,
    tx: &Transaction<'_>,
    owner: &Service,
    definitions: &[Definition],
) -> rusqlite::Result<bool> {
    Ok(function_changes(schema, tx, owner, definitions)?.is_none())
}

pub(in crate::storage) fn define_functions(
    schema: &SchemaTx,
    tx: &Transaction<'_>,
    owner: &Service,
    definitions: &[Definition],
) -> rusqlite::Result<()> {
    let Some((stored, wanted)) = function_changes(schema, tx, owner, definitions)? else {
        return Ok(());
    };
    schema.mark_ddl();
    for source in stored.keys() {
        tx.execute(
            "DELETE FROM main.koapp_definitions WHERE source = ?1",
            [source],
        )?;
    }
    for (source, json) in &wanted {
        tx.execute(
            "INSERT INTO main.koapp_definitions VALUES (?1, ?2, ?3, ?4)",
            params![source, owner.name.as_ref(), owner.id.as_ref(), json],
        )?;
    }
    // A change of the definitions alone has no DDL, and each connection must see it.
    let version: i64 = tx.query_one("PRAGMA main.schema_version", [], |row| row.get(0))?;
    tx.execute_batch(&format!(
        "PRAGMA main.schema_version = {}",
        version.wrapping_add(1)
    ))?;
    Ok(())
}

/// The first field by name in which two schemas differ.
pub(super) fn changed_field(old: &ObjectSchema, new: &ObjectSchema) -> Option<String> {
    let names: BTreeSet<_> = old.properties.keys().chain(new.properties.keys()).collect();
    names.into_iter().find_map(|name| {
        let how = match (old.properties.get(name), new.properties.get(name)) {
            (None, _) => "is new",
            (_, None) => "is missing",
            (a, b) if a != b => "has another type or constraint",
            _ if old.required.contains(name) != new.required.contains(name) => {
                "differs in whether it is required"
            }
            _ => return None,
        };
        Some(format!("field \"{name}\" {how}"))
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
        let loaded = schema.load(tx).map_err(|error| match &error {
            rusqlite::Error::UserFunctionError(source) if source.is::<Rejection>() => refused(
                Rejection::Invalid,
                "the schema has too many tables and indexes",
            ),
            _ => error,
        })?;
        if loaded.version == compiled.version {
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
            let existing = compiled.schema.tables.get(&source.as_str().into());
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
pub(super) fn create_index(
    tx: &Transaction<'_>,
    table: &Table,
    entry: &Entry,
) -> rusqlite::Result<()> {
    // The index of the primary key has no DDL of its own.
    let Some(ddl) = &entry.ddl else {
        return Ok(());
    };
    let index = table
        .definition
        .indexes
        .iter()
        .find(|index| index_name(&entry.table, index) == entry.name)
        .ok_or_else(|| function_error("an index without its definition"))?;
    let refuse = |kind, reason: &str| {
        let condition = index
            .condition
            .as_ref()
            .map_or(String::new(), |text| format!(", in where \"{text}\""));
        refused(kind, &format!("{}: {reason}{condition}", label(index)))
    };
    let (name, source) = (entry.name.clone(), entry.table.clone());
    // SQLite also takes the rowid, which is no field.
    let fields: BTreeSet<String> = table.definition.schema.properties.keys().cloned().collect();
    let denied = Arc::<OnceLock<String>>::default();
    let reason = Arc::clone(&denied);
    let guard = tx.hooks().authorize(move |ctx: AuthContext<'_>| {
        use AuthAction::*;
        let catalog = |name: &str| name == "sqlite_master" || name == "sqlite_schema";
        let allowed = match ctx.action {
            CreateIndex {
                index_name,
                table_name,
            } => index_name == name && table_name == source,
            Insert { table_name } => catalog(table_name),
            Read {
                table_name,
                column_name,
            } => catalog(table_name) || table_name == source && fields.contains(column_name),
            Reindex { index_name } => index_name == name,
            // An index keeps results, so each function must give what its arguments alone
            // give in each build and connection: a `Scalar` of SQLite itself, not of koapp
            // (`koapp_`, `to_timestamp`, `to_uuid`), of the full-text module or about the library (`sqlite_`).
            // SQLite checks the `DEFAULT` of an indexed column, which for `id` calls `new_id`. In
            // a condition it refuses `new_id` itself, as not deterministic.
            Function {
                function_name: "new_id",
            } => true,
            Function { function_name } => {
                class(function_name) == Class::Scalar
                    && !["koapp_", "fts5_", "sqlite_"]
                        .iter()
                        .any(|prefix| function_name.starts_with(prefix))
                    && !["to_timestamp", "to_uuid"]
                        .iter()
                        .any(|name| function_name.eq_ignore_ascii_case(name))
            }
            _ => false,
        };
        if allowed {
            return Authorization::Allow;
        }
        // The names of other tables stay out of the text.
        let _ = reason.set(match ctx.action {
            Function { function_name } => format!("function {function_name} is not available"),
            _ => "a condition reads only the fields of its table".into(),
        });
        Authorization::Deny
    });
    let prepared = tx.prepare(ddl);
    drop(guard);
    let mut statement = prepared.map_err(|error| match &error {
        rusqlite::Error::MultipleStatement => {
            refuse(Rejection::Invalid, "the condition must be one expression")
        }
        _ if !of_the_app(&error) => error,
        rusqlite::Error::SqlInputError { msg, .. }
        | rusqlite::Error::SqliteFailure(_, Some(msg)) => {
            refuse(Rejection::Invalid, denied.get().unwrap_or(msg))
        }
        _ => refuse(Rejection::Invalid, "SQLite refuses it"),
    })?;
    statement.execute([]).map_err(|error| match &error {
        rusqlite::Error::SqliteFailure(failure, _)
            if failure.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            refuse(Rejection::Conflict, "two rows have the same values")
        }
        // The message of an error of a row can have a value of the row.
        rusqlite::Error::SqliteFailure(failure, _) if of_the_app(&error) => refuse(
            Rejection::Invalid,
            ffi::code_to_str(failure.extended_code.get()),
        ),
        _ => error,
    })?;
    // SQLite leaves a final `;` out of the schema, so the next open would differ.
    let stored: String = tx.query_one(
        "SELECT sql FROM main.sqlite_schema WHERE name = ?1",
        [&entry.name],
        |row| row.get(0),
    )?;
    if stored != *ddl {
        let reason = "the condition must be one expression, without a \";\" after it";
        return Err(refuse(Rejection::Invalid, reason));
    }
    Ok(())
}

/// Whether the statement is at fault, and not the storage.
fn of_the_app(error: &rusqlite::Error) -> bool {
    let (rusqlite::Error::SqliteFailure(failure, _)
    | rusqlite::Error::SqlInputError { error: failure, .. }) = error
    else {
        return false;
    };
    matches!(
        failure.extended_code.get() & 0xff,
        ffi::SQLITE_ERROR
            | ffi::SQLITE_AUTH
            | ffi::SQLITE_TOOBIG
            | ffi::SQLITE_MISMATCH
            | ffi::SQLITE_RANGE
    )
}
