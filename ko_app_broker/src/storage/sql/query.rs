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

/// Each table that SQLite read, with the columns that it reported.
type Reads = BTreeMap<String, BTreeSet<String>>;

fn recorded(reads: Arc<Mutex<Reads>>) -> Result<Reads, QueryError> {
    Arc::try_unwrap(reads)
        .map_err(|_| QueryError::Storage(function_error("SQL authorizer still active")))?
        .into_inner()
        .map_err(|_| QueryError::Storage(function_error("invalid SQL authorizer state")))
}

#[derive(Debug)]
struct Policy {
    tables: BTreeMap<String, super::schema::Table>,
    non_ctes: BTreeSet<String>,
    capture: capture::Access,
}

fn policy(tx: &Transaction<'_>) -> rusqlite::Result<Arc<Policy>> {
    check_transaction(tx)?;
    let tables = tables(tx)?;
    let capture = capture::access(tx, &tables)?;
    build_policy(tx, tables, capture)
}

fn build_policy(
    tx: &Transaction<'_>,
    tables: BTreeMap<String, super::schema::Table>,
    capture: capture::Access,
) -> rusqlite::Result<Arc<Policy>> {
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
        tables,
        non_ctes,
        capture,
    }))
}

struct Authorized<'a>(&'a Connection);

impl Drop for Authorized<'_> {
    fn drop(&mut self) {
        // It fails only for a connection that rusqlite does not own, and then the guard stays.
        let _ = self
            .0
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Class {
    /// A scalar result that only its arguments give. `min` and `max` are also aggregates.
    Scalar,
    /// An aggregate or window function.
    Rows,
    /// The date and time functions. The evaluator gives no value that depends on the clock.
    Time,
    /// The result can change while no table changes. A watch shows the value of its
    /// last refresh, and the evaluator refuses it.
    Volatile,
    /// `load_extension` and `fts3_tokenizer` reach code and pointers of the process.
    /// `rtreecheck` runs hidden SQL on the tables that its argument names.
    /// `rtreenode` can read past the end of its blob.
    /// `sqlite_log` writes to the log of the process.
    /// The others are helpers of full-text tables, which are private.
    Refused,
}

/// Each function of the bundled SQLite and of `configure`, sorted by name.
pub(super) const FUNCTIONS: &[(&str, Class)] = &{
    use Class::{Refused, Rows, Scalar, Time, Volatile};
    [
        ("->", Scalar),
        ("->>", Scalar),
        ("abs", Scalar),
        ("acos", Scalar),
        ("acosh", Scalar),
        ("asin", Scalar),
        ("asinh", Scalar),
        ("atan", Scalar),
        ("atan2", Scalar),
        ("atanh", Scalar),
        ("avg", Rows),
        ("bm25", Refused),
        ("ceil", Scalar),
        ("ceiling", Scalar),
        ("changes", Volatile),
        ("char", Scalar),
        ("coalesce", Scalar),
        ("concat", Scalar),
        ("concat_ws", Scalar),
        ("cos", Scalar),
        ("cosh", Scalar),
        ("count", Rows),
        ("cume_dist", Rows),
        ("current_date", Volatile),
        ("current_time", Volatile),
        ("current_timestamp", Volatile),
        ("date", Time),
        ("datetime", Time),
        ("degrees", Scalar),
        ("dense_rank", Rows),
        ("exp", Scalar),
        ("first_value", Rows),
        ("floor", Scalar),
        ("format", Scalar),
        ("fts3_tokenizer", Refused),
        ("fts5", Refused),
        ("fts5_get_locale", Refused),
        ("fts5_insttoken", Scalar),
        ("fts5_locale", Scalar),
        ("fts5_source_id", Scalar),
        ("gen_random_uuid", Volatile),
        ("glob", Scalar),
        ("group_concat", Rows),
        ("hex", Scalar),
        ("highlight", Refused),
        ("if", Scalar),
        ("ifnull", Scalar),
        ("iif", Scalar),
        ("instr", Scalar),
        ("json", Scalar),
        ("json_array", Scalar),
        ("json_array_insert", Scalar),
        ("json_array_length", Scalar),
        ("json_error_position", Scalar),
        ("json_extract", Scalar),
        ("json_group_array", Rows),
        ("json_group_object", Rows),
        ("json_insert", Scalar),
        ("json_object", Scalar),
        ("json_patch", Scalar),
        ("json_pretty", Scalar),
        ("json_quote", Scalar),
        ("json_remove", Scalar),
        ("json_replace", Scalar),
        ("json_set", Scalar),
        ("json_type", Scalar),
        ("json_valid", Scalar),
        ("jsonb", Scalar),
        ("jsonb_array", Scalar),
        ("jsonb_array_insert", Scalar),
        ("jsonb_extract", Scalar),
        ("jsonb_group_array", Rows),
        ("jsonb_group_object", Rows),
        ("jsonb_insert", Scalar),
        ("jsonb_object", Scalar),
        ("jsonb_patch", Scalar),
        ("jsonb_remove", Scalar),
        ("jsonb_replace", Scalar),
        ("jsonb_set", Scalar),
        ("julianday", Time),
        ("koapp_utf8", Scalar),
        ("kodb_timestamp", Scalar),
        ("kodb_uuid", Scalar),
        ("lag", Rows),
        ("last_insert_rowid", Volatile),
        ("last_value", Rows),
        ("lead", Rows),
        ("length", Scalar),
        ("like", Scalar),
        ("likelihood", Scalar),
        ("likely", Scalar),
        ("ln", Scalar),
        ("load_extension", Refused),
        ("log", Scalar),
        ("log10", Scalar),
        ("log2", Scalar),
        ("lower", Scalar),
        ("ltrim", Scalar),
        ("match", Refused),
        ("matchinfo", Refused),
        ("max", Scalar),
        ("median", Rows),
        ("min", Scalar),
        ("mod", Scalar),
        ("nth_value", Rows),
        ("ntile", Rows),
        ("nullif", Scalar),
        ("octet_length", Scalar),
        ("offsets", Refused),
        ("optimize", Refused),
        ("percent_rank", Rows),
        ("percentile", Rows),
        ("percentile_cont", Rows),
        ("percentile_disc", Rows),
        ("pi", Scalar),
        ("pow", Scalar),
        ("power", Scalar),
        ("printf", Scalar),
        ("quote", Scalar),
        ("radians", Scalar),
        ("random", Volatile),
        ("randomblob", Volatile),
        ("rank", Rows),
        ("replace", Scalar),
        ("round", Scalar),
        ("row_number", Rows),
        ("rtreecheck", Refused),
        ("rtreedepth", Scalar),
        ("rtreenode", Refused),
        ("rtrim", Scalar),
        ("sign", Scalar),
        ("sin", Scalar),
        ("sinh", Scalar),
        ("snippet", Refused),
        ("soundex", Scalar),
        ("sqlite_compileoption_get", Scalar),
        ("sqlite_compileoption_used", Scalar),
        ("sqlite_log", Refused),
        ("sqlite_source_id", Scalar),
        ("sqlite_version", Scalar),
        ("sqrt", Scalar),
        ("strftime", Time),
        ("string_agg", Rows),
        ("substr", Scalar),
        ("substring", Scalar),
        ("subtype", Scalar),
        ("sum", Rows),
        ("tan", Scalar),
        ("tanh", Scalar),
        ("time", Time),
        ("timediff", Time),
        ("total", Rows),
        ("total_changes", Volatile),
        ("trim", Scalar),
        ("trunc", Scalar),
        ("typeof", Scalar),
        ("unhex", Scalar),
        ("unicode", Scalar),
        ("unistr", Scalar),
        ("unistr_quote", Scalar),
        ("unixepoch", Time),
        ("unlikely", Scalar),
        ("upper", Scalar),
        ("zeroblob", Scalar),
    ]
};

/// The table-valued functions that read only their arguments.
const TABLE_FUNCTIONS: [&str; 2] = ["json_each", "json_tree"];

pub(super) fn class(name: &str) -> Class {
    FUNCTIONS
        .binary_search_by_key(&name, |function| function.0)
        .ok()
        .and_then(|at| FUNCTIONS.get(at))
        .map_or(Class::Refused, |function| function.1)
}

fn function_allowed(name: &str) -> bool {
    class(name) != Class::Refused
}

fn authorize(
    db: &Connection,
    mode: Mode,
    policy: Arc<Policy>,
    sources: Arc<Mutex<Reads>>,
) -> rusqlite::Result<Authorized<'_>> {
    db.authorizer(Some(move |ctx: AuthContext<'_>| {
        use AuthAction::*;
        let database = ctx.database_name;
        let main = database.is_some_and(|db| db.eq_ignore_ascii_case("main"));
        let capture_source = ctx.accessor.and_then(|name| policy.capture.source(name));
        let allowed = if let Some(source) = capture_source {
            match ctx.action {
                Select => mode == Mode::Execute,
                Read {
                    table_name,
                    column_name,
                } => {
                    mode == Mode::Execute
                        && ((main
                            && table_name.eq_ignore_ascii_case(source)
                            && policy.capture.main_column(column_name, source))
                            || policy.capture.read(table_name, column_name, database))
                }
                Insert { table_name } => {
                    mode == Mode::Execute && policy.capture.insert(table_name, database)
                }
                Function { function_name } => {
                    mode == Mode::Execute && policy.capture.function(function_name)
                }
                _ => false,
            }
        } else {
            match ctx.action {
                Select | Recursive => true,
                Function { function_name } => function_allowed(function_name),
                Read {
                    table_name,
                    column_name,
                } => {
                    let empty_read = database.is_none() && column_name.is_empty();
                    let name = table_name.to_ascii_lowercase();
                    if (main || empty_read) && policy.tables.contains_key(&name) {
                        sources.lock().is_ok_and(|mut sources| {
                            let columns = sources.entry(name).or_default();
                            if !column_name.is_empty() && !columns.contains(column_name) {
                                columns.insert(column_name.to_owned());
                            }
                            true
                        })
                    } else if (main || empty_read) && TABLE_FUNCTIONS.contains(&name.as_str()) {
                        true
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
                        && policy.capture.allows_write()
                        && main
                        && policy.tables.contains_key(&table_name.to_ascii_lowercase())
                }
                _ => false,
            }
        };
        if allowed {
            Authorization::Allow
        } else {
            Authorization::Deny
        }
    }))?;
    Ok(Authorized(db))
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

fn preflight(sql: &str, capture: &capture::Access) -> rusqlite::Result<()> {
    if capture.contains_tag(sql) {
        return Err(function_error("reserved SQL capture name"));
    }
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
                        && let Some(token) = sql.get(start.saturating_add(1)..end)
                        && token
                            .get(..capture::HEAP.len())
                            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(capture::HEAP))
                        && capture.baseline_name(token)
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

fn run_statement(
    tx: &Transaction<'_>,
    statement: &Statement,
    mode: Mode,
    bytes: &mut usize,
) -> rusqlite::Result<QueryResult> {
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
    Ok(QueryResult {
        columns: columns.into_iter().map(|(name, _)| name).collect(),
        rows,
        row_count,
        sources: BTreeSet::new(),
    })
}

#[derive(Debug)]
pub(in crate::storage) enum QueryError {
    Statement(rusqlite::Error),
    Storage(rusqlite::Error),
}

impl QueryError {
    pub(in crate::storage) fn into_sql(self) -> rusqlite::Error {
        match self {
            Self::Statement(error) | Self::Storage(error) => error,
        }
    }
}

#[derive(Debug)]
pub(in crate::storage) struct QueryContext<'tx, 'conn> {
    tx: &'tx Transaction<'conn>,
    policy: Arc<Policy>,
}

impl<'tx, 'conn> QueryContext<'tx, 'conn> {
    pub(in crate::storage) fn new(tx: &'tx Transaction<'conn>) -> rusqlite::Result<Self> {
        Ok(Self {
            tx,
            policy: policy(tx)?,
        })
    }

    pub(super) fn with_capture(
        tx: &'tx Transaction<'conn>,
        tables: BTreeMap<String, super::schema::Table>,
        capture: capture::Access,
    ) -> rusqlite::Result<Self> {
        Ok(Self {
            tx,
            policy: build_policy(tx, tables, capture)?,
        })
    }

    pub(super) fn finish_baseline(&self) -> rusqlite::Result<Option<capture::Changes>> {
        match &self.policy.capture {
            capture::Access::Baseline(names) => names
                .as_ref()
                .map(|names| capture::finish_baseline(self.tx, &self.policy.tables, names))
                .transpose(),
            _ => Err(function_error("invalid SQL capture mode")),
        }
    }

    pub(in crate::storage) fn is_utf8(&self) -> rusqlite::Result<bool> {
        self.tx
            .pragma_query_value(Some("main"), "encoding", |row| row.get::<_, String>(0))
            .map(|encoding| encoding == "UTF-8")
    }

    pub(in crate::storage) fn definitions(
        &self,
    ) -> impl Iterator<Item = (&str, &super::schema::Definition)> {
        self.policy
            .tables
            .iter()
            .map(|(name, table)| (name.as_str(), &table.definition))
    }

    pub(in crate::storage) fn watch(
        &self,
        statement: &Statement,
    ) -> Result<QueryResult, QueryError> {
        input(statement).map_err(QueryError::Statement)?;
        let mut bytes = MAX_BYTES;
        self.run(statement, Mode::Watch, &mut bytes)
    }

    /// What a watch query reads. It prepares the statement and does not run it.
    pub(in crate::storage) fn reads(&self, statement: &Statement) -> Result<Reads, QueryError> {
        input(statement).map_err(QueryError::Statement)?;
        preflight(&statement.sql, &self.policy.capture).map_err(QueryError::Statement)?;
        let reads = Arc::default();
        let guard = authorize(
            self.tx,
            Mode::Watch,
            self.policy.clone(),
            Arc::clone(&reads),
        )
        .map_err(QueryError::Storage)?;
        let prepared = self.tx.prepare(&statement.sql).map(drop);
        drop(guard);
        prepared.map_err(QueryError::Statement)?;
        recorded(reads)
    }

    pub(super) fn run(
        &self,
        statement: &Statement,
        mode: Mode,
        bytes: &mut usize,
    ) -> Result<QueryResult, QueryError> {
        preflight(&statement.sql, &self.policy.capture).map_err(QueryError::Statement)?;
        let sources = Arc::default();
        let guard = authorize(self.tx, mode, self.policy.clone(), Arc::clone(&sources))
            .map_err(QueryError::Storage)?;
        let result = run_statement(self.tx, statement, mode, bytes);
        drop(guard);
        let sources = recorded(sources)?.into_keys().collect::<BTreeSet<_>>();
        let mut result = result.map_err(QueryError::Statement)?;
        for source in &sources {
            charge(
                bytes,
                32_usize.saturating_add(source.len().saturating_mul(6)),
            )
            .map_err(QueryError::Statement)?;
        }
        result.sources = sources;
        Ok(result)
    }
}

pub(in crate::storage) fn execute_checked(
    tx: &Transaction<'_>,
    statement: &Statement,
    mode: Mode,
) -> Result<QueryResult, QueryError> {
    input(statement).map_err(QueryError::Statement)?;
    let mut bytes = MAX_BYTES;
    QueryContext::new(tx)
        .map_err(QueryError::Storage)?
        .run(statement, mode, &mut bytes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum Projection {
    Scan,
    Probe,
}

impl QueryContext<'_, '_> {
    pub(in crate::storage) fn with_projections<'source, T>(
        &self,
        sources: impl IntoIterator<Item = Option<&'source crate::ivm_plan::SourceSpec>>,
        projection: Projection,
        read: impl FnOnce(&mut [Option<rusqlite::Statement<'_>>]) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T> {
        let invalid = || function_error("invalid watch projection");
        let suffix = match projection {
            Projection::Scan => "ORDER BY \"id\"",
            Projection::Probe => "WHERE \"id\" = ?1",
        };
        let quote = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
        let _guard = authorize(self.tx, Mode::Watch, self.policy.clone(), Arc::default())?;
        let mut statements = Vec::new();
        for source in sources {
            let Some(source) = source else {
                statements.push(None);
                continue;
            };
            if !self.policy.tables.contains_key(&source.name)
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
            statements.push(Some(self.tx.prepare(&sql)?));
        }
        read(&mut statements)
    }
}

pub(in crate::storage) fn execute_batch_checked(
    tx: &Transaction<'_>,
    statements: &[Statement],
) -> Result<Vec<QueryResult>, QueryError> {
    let mut bytes = batch_budget(statements)?;
    QueryContext::new(tx)
        .map_err(QueryError::Storage)?
        .run_batch(statements, &mut bytes)
}

pub(super) fn batch_budget(statements: &[Statement]) -> Result<usize, QueryError> {
    if statements.is_empty() || statements.len() > MAX_STATEMENTS {
        return Err(QueryError::Statement(function_error(
            "SQL batch job limit exceeded",
        )));
    }
    let mut bytes = MAX_BYTES;
    for statement in statements {
        let size = input(statement).map_err(QueryError::Statement)?;
        charge(&mut bytes, size).map_err(QueryError::Statement)?;
    }
    Ok(bytes)
}

impl QueryContext<'_, '_> {
    pub(super) fn run_batch(
        &self,
        statements: &[Statement],
        bytes: &mut usize,
    ) -> Result<Vec<QueryResult>, QueryError> {
        statements
            .iter()
            .map(|statement| self.run(statement, Mode::Execute, bytes))
            .collect()
    }
}

pub(super) fn statement_budget(statement: &Statement) -> Result<usize, QueryError> {
    input(statement).map_err(QueryError::Statement)?;
    Ok(MAX_BYTES)
}
