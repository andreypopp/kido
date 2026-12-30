use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};

use rusqlite::{
    Batch, Connection, Transaction,
    fallible_iterator::FallibleIterator,
    hooks::{AuthAction, AuthContext, Authorization},
    types::{Null, ValueRef},
};
use serde::{Deserialize, Serialize};

use super::super::{catalog::bounded_text, function_error};
use super::{capture, check_transaction, schema::tables};

const MAX_SQL: usize = 64 * 1024;
const MAX_PARAMS: usize = 256;
const MAX_PARAM_BYTES: usize = 1024 * 1024;
const MAX_SCHEMA_NAME_BYTES: usize = 1024 * 1024;
const MAX_COLUMNS: usize = 128;
const MAX_COLUMN_NAME_BYTES: usize = 256;
const MAX_ROWS: usize = 10_000;
const MAX_CELLS: usize = 250_000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_STATEMENTS: usize = 32;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Scalar {
    Null,
    Boolean(bool),
    Integer(i64),
    Real(f64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Statement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<Scalar>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Execute,
    Watch,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Scalar>>,
    pub row_count: usize,
    pub sources: BTreeSet<String>,
}

#[derive(Debug)]
struct Policy {
    tables: BTreeSet<String>,
    non_ctes: BTreeSet<String>,
    capture: Option<BTreeMap<String, String>>,
}

fn policy(tx: &Transaction<'_>) -> rusqlite::Result<Arc<Policy>> {
    check_transaction(tx)?;
    let tables = tables(tx)?;
    let capture = capture::verified(tx, &tables)?;
    let mut statement = tx.prepare(
        "SELECT name FROM main.sqlite_schema WHERE type IN ('table', 'view')
         UNION ALL SELECT name FROM temp.sqlite_schema WHERE type IN ('table', 'view')
         UNION ALL SELECT name FROM pragma_module_list",
    )?;
    let mut rows = statement.query([])?;
    let mut non_ctes = BTreeSet::new();
    let mut remaining = MAX_SCHEMA_NAME_BYTES;
    while let Some(row) = rows.next()? {
        let name = bounded_text(row, 0, MAX_SQL)?;
        charge(&mut remaining, 32_usize.saturating_add(name.len()))?;
        non_ctes.insert(name.to_ascii_lowercase());
    }
    Ok(Arc::new(Policy {
        tables: tables.into_keys().collect(),
        non_ctes,
        capture,
    }))
}

struct Authorized<'a>(&'a Connection);

impl Drop for Authorized<'_> {
    fn drop(&mut self) {
        self.0
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    }
}

fn function_allowed(name: &str, mode: Mode) -> bool {
    match name {
        "date" | "datetime" | "julianday" | "strftime" | "time" | "unixepoch"
        | "gen_random_uuid" => mode == Mode::Execute,
        "abs" | "avg" | "char" | "coalesce" | "count" | "dense_rank" | "glob" | "group_concat"
        | "hex" | "ifnull" | "iif" | "instr" | "json" | "json_array" | "json_extract"
        | "json_group_array" | "json_group_object" | "json_object" | "kodb_timestamp"
        | "kodb_uuid" | "koapp_utf8" | "length" | "like" | "lower" | "ltrim" | "max" | "min"
        | "nullif" | "rank" | "replace" | "round" | "row_number" | "rtrim" | "substr"
        | "substring" | "sum" | "total" | "trim" | "typeof" | "upper" => true,
        _ => false,
    }
}

fn authorize(
    db: &Connection,
    mode: Mode,
    policy: Arc<Policy>,
    sources: Arc<Mutex<BTreeSet<String>>>,
) -> Authorized<'_> {
    db.authorizer(Some(move |ctx: AuthContext<'_>| {
        use AuthAction::*;
        let database = ctx.database_name;
        let main = database.is_some_and(|db| db.eq_ignore_ascii_case("main"));
        let capture_source = ctx
            .accessor
            .and_then(|accessor| policy.capture.as_ref()?.get(accessor));
        let allowed = if let Some(source) = capture_source {
            match ctx.action {
                Select => true,
                Read {
                    table_name,
                    column_name,
                } => {
                    (main && table_name.eq_ignore_ascii_case(source) && column_name == "id")
                        || capture::heap_read(table_name, column_name, database)
                }
                Insert { table_name } => {
                    mode == Mode::Execute && capture::heap_insert(table_name, database)
                }
                _ => false,
            }
        } else {
            match ctx.action {
                Select | Recursive => true,
                Function { function_name } => function_allowed(function_name, mode),
                Read {
                    table_name,
                    column_name,
                } => {
                    let empty_read = database.is_none() && column_name.is_empty();
                    let name = table_name.to_ascii_lowercase();
                    if (main || empty_read) && policy.tables.contains(&name) {
                        sources.lock().is_ok_and(|mut sources| {
                            sources.insert(name);
                            true
                        })
                    } else if empty_read {
                        // SQLite sends an empty column and no database for some CTE and table reads.
                        !name.starts_with("sqlite_")
                            && !name.starts_with("pragma_")
                            && !policy.non_ctes.contains(&name)
                    } else {
                        false
                    }
                }
                Insert { table_name } | Delete { table_name } | Update { table_name, .. } => {
                    mode == Mode::Execute
                        && main
                        && policy.tables.contains(&table_name.to_ascii_lowercase())
                }
                _ => false,
            }
        };
        if allowed {
            Authorization::Allow
        } else {
            Authorization::Deny
        }
    }));
    Authorized(db)
}

fn charge(left: &mut usize, bytes: usize) -> rusqlite::Result<()> {
    *left = left
        .checked_sub(bytes)
        .ok_or_else(|| function_error("SQL byte limit exceeded"))?;
    Ok(())
}

fn input(statement: &Statement) -> rusqlite::Result<usize> {
    if statement.sql.len() > MAX_SQL
        || statement.sql.contains('\0')
        || statement.params.len() > MAX_PARAMS
    {
        return Err(function_error("invalid SQL input"));
    }
    let mut left = MAX_PARAM_BYTES;
    for value in &statement.params {
        let bytes = match value {
            Scalar::Text(s) => s.len(),
            Scalar::Real(n) if !n.is_finite() => return Err(function_error("invalid SQL number")),
            _ => 0,
        };
        charge(&mut left, 16_usize.saturating_add(bytes))?;
    }
    Ok(32_usize
        .saturating_add(statement.sql.len())
        .saturating_add(MAX_PARAM_BYTES.saturating_sub(left)))
}

fn preflight(sql: &str, capture: Option<&BTreeMap<String, String>>) -> rusqlite::Result<()> {
    let mut chars = sql.char_indices().peekable();
    while let Some((start, ch)) = chars.next() {
        match ch {
            '?' if chars.peek().is_some_and(|(_, next)| next.is_ascii_digit()) => {
                // A numbered question mark can alias a named parameter without changing its SQLite name.
                return Err(function_error("invalid SQL parameters"));
            }
            '-' if chars.next_if(|(_, next)| *next == '-').is_some() => {
                chars.by_ref().find(|(_, ch)| *ch == '\n');
            }
            '/' if chars.next_if(|(_, next)| *next == '*').is_some() => {
                while let Some((_, ch)) = chars.next() {
                    if ch == '*' && chars.next_if(|(_, next)| *next == '/').is_some() {
                        break;
                    }
                }
            }
            '\'' | '"' | '`' | '[' => {
                let close = if ch == '[' { ']' } else { ch };
                let mut escaped = false;
                while let Some((end, _)) = chars.by_ref().find(|(_, ch)| *ch == close) {
                    if ch != '[' && chars.next_if(|(_, next)| *next == close).is_some() {
                        escaped = true;
                        continue;
                    }
                    // SQLite reports a CTE name in the same authorizer field as a trigger name.
                    if !escaped
                        && let Some(accessors) = capture
                        && let Some(token) = sql.get(start.saturating_add(1)..end)
                        && token
                            .get(..capture::HEAP.len())
                            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(capture::HEAP))
                        && accessors.contains_key(&token.to_ascii_lowercase())
                    {
                        return Err(function_error("reserved SQL capture name"));
                    }
                    break;
                }
            }
            _ => (),
        }
    }
    Ok(())
}

fn bind(stmt: &mut rusqlite::Statement<'_>, params: &[Scalar]) -> rusqlite::Result<()> {
    let invalid = || function_error("invalid SQL parameters");
    if stmt.parameter_count() != params.len() {
        return Err(invalid());
    }
    let named = stmt.parameter_name(1).is_some();
    for i in 1..=params.len() {
        let index = match stmt.parameter_name(i) {
            None if !named => i,
            Some(name) if named => {
                let number = name.strip_prefix('$').ok_or_else(invalid)?;
                let n = number.parse::<usize>().map_err(|_| invalid())?;
                if n.to_string() != number {
                    return Err(invalid());
                }
                n
            }
            _ => return Err(invalid()),
        };
        let index = index.checked_sub(1).ok_or_else(invalid)?;
        match params.get(index).ok_or_else(invalid)? {
            Scalar::Null => stmt.raw_bind_parameter(i, Null)?,
            Scalar::Boolean(v) => stmt.raw_bind_parameter(i, v)?,
            Scalar::Integer(n) => stmt.raw_bind_parameter(i, n)?,
            Scalar::Real(n) => stmt.raw_bind_parameter(i, n)?,
            Scalar::Text(s) => stmt.raw_bind_parameter(i, s.as_str())?,
        }
    }
    Ok(())
}

fn run(
    tx: &Transaction<'_>,
    statement: &Statement,
    mode: Mode,
    policy: Arc<Policy>,
    bytes: &mut usize,
) -> rusqlite::Result<QueryResult> {
    preflight(&statement.sql, policy.capture.as_ref())?;
    let sources = Arc::new(Mutex::new(BTreeSet::new()));
    let guard = authorize(tx, mode, policy, sources.clone());
    let mut batch = Batch::new(tx, &statement.sql);
    let mut stmt = batch
        .next()?
        .ok_or_else(|| function_error("expected a SQL statement"))?;
    if batch.next()?.is_some()
        || stmt.is_explain() != 0
        || (mode == Mode::Watch && !stmt.readonly())
    {
        return Err(function_error("invalid SQL statement"));
    }
    bind(&mut stmt, &statement.params)?;
    if stmt.column_count() > MAX_COLUMNS {
        return Err(function_error("SQL column limit exceeded"));
    }
    let mut columns = Vec::new();
    for column in stmt.columns() {
        let name = column.name();
        if name.len() > MAX_COLUMN_NAME_BYTES || columns.iter().any(|(column, _)| column == name) {
            return Err(function_error("invalid SQL result column name"));
        }
        charge(bytes, 32_usize.saturating_add(name.len().saturating_mul(6)))?;
        columns.push((name.to_owned(), column.decl_type() == Some("INT")));
    }
    let mut rows = Vec::new();
    let row_count = if columns.is_empty() {
        if mode == Mode::Watch {
            return Err(function_error("expected a SQL query"));
        }
        stmt.raw_execute()?
    } else {
        let mut cursor = stmt.raw_query();
        while let Some(row) = cursor.next()? {
            if rows.len() >= MAX_ROWS.min(MAX_CELLS.checked_div(columns.len()).unwrap_or_default())
            {
                return Err(function_error("SQL row limit exceeded"));
            }
            charge(bytes, 32)?;
            let mut values = Vec::with_capacity(columns.len());
            for (i, (_, boolean)) in columns.iter().enumerate() {
                charge(bytes, 32)?;
                let scalar = match row.get_ref(i)? {
                    ValueRef::Null => Scalar::Null,
                    ValueRef::Integer(n) if *boolean && matches!(n, 0 | 1) => {
                        Scalar::Boolean(n == 1)
                    }
                    ValueRef::Integer(n) if !boolean => Scalar::Integer(n),
                    ValueRef::Real(n) if n.is_finite() && !boolean => Scalar::Real(n),
                    ValueRef::Text(s) if !boolean => {
                        charge(bytes, s.len().saturating_mul(6))?;
                        Scalar::Text(
                            std::str::from_utf8(s)
                                .map_err(|_| function_error("invalid SQL text"))?
                                .to_owned(),
                        )
                    }
                    _ => return Err(function_error("invalid SQL result value")),
                };
                values.push(scalar);
            }
            rows.push(values);
        }
        rows.len()
    };
    drop(stmt);
    drop(guard);
    let sources = Arc::try_unwrap(sources)
        .map_err(|_| function_error("SQL authorizer still active"))?
        .into_inner()
        .map_err(|_| function_error("invalid SQL authorizer state"))?;
    for source in &sources {
        charge(
            bytes,
            32_usize.saturating_add(source.len().saturating_mul(6)),
        )?;
    }
    Ok(QueryResult {
        columns: columns.into_iter().map(|(name, _)| name).collect(),
        rows,
        row_count,
        sources,
    })
}

pub fn execute(
    tx: &Transaction<'_>,
    statement: &Statement,
    mode: Mode,
) -> rusqlite::Result<QueryResult> {
    if mode == Mode::Watch {
        return watch_query(tx, statement)?;
    }
    input(statement)?;
    let mut bytes = MAX_BYTES;
    run(tx, statement, mode, policy(tx)?, &mut bytes)
}

pub(in crate::storage) fn watch_query(
    tx: &Transaction<'_>,
    statement: &Statement,
) -> rusqlite::Result<rusqlite::Result<QueryResult>> {
    if let Err(error) = input(statement) {
        return Ok(Err(error));
    }
    let policy = policy(tx)?;
    let mut bytes = MAX_BYTES;
    Ok(run(tx, statement, Mode::Watch, policy, &mut bytes))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum Projection {
    Scan,
    Probe,
}

pub(in crate::storage) fn with_projections<T>(
    tx: &Transaction<'_>,
    sources: &[crate::ivm_plan::SourceSpec],
    projection: Projection,
    read: impl FnOnce(&mut [rusqlite::Statement<'_>]) -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    let invalid = || function_error("invalid watch projection");
    let policy = policy(tx)?;
    let suffix = match projection {
        Projection::Scan => "ORDER BY \"id\"",
        Projection::Probe => "WHERE \"id\" = ?1",
    };
    let quote = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
    let _guard = authorize(tx, Mode::Watch, policy.clone(), Arc::default());
    let mut statements = Vec::new();
    for source in sources {
        if !policy.tables.contains(&source.name)
            || !source
                .columns
                .get(source.primary_key)
                .is_some_and(|column| column.name == "id")
            || source.columns.len() > MAX_COLUMNS
        {
            return Err(invalid());
        }
        let columns = source
            .columns
            .iter()
            .map(|column| {
                if column.name.len() > MAX_COLUMN_NAME_BYTES || column.name.contains('\0') {
                    return Err(invalid());
                }
                Ok(quote(&column.name))
            })
            .collect::<rusqlite::Result<Vec<_>>>()?
            .join(", ");
        let sql = format!(
            "SELECT {columns} FROM main.{} {suffix}",
            quote(&source.name)
        );
        statements.push(tx.prepare(&sql)?);
    }
    read(&mut statements)
}

pub fn execute_batch(
    tx: &Transaction<'_>,
    statements: &[Statement],
) -> rusqlite::Result<Vec<QueryResult>> {
    if statements.is_empty() || statements.len() > MAX_STATEMENTS {
        return Err(function_error("SQL batch job limit exceeded"));
    }
    let mut bytes = MAX_BYTES;
    for statement in statements {
        charge(&mut bytes, input(statement)?)?;
    }
    let policy = policy(tx)?;
    statements
        .iter()
        .map(|statement| run(tx, statement, Mode::Execute, policy.clone(), &mut bytes))
        .collect()
}
