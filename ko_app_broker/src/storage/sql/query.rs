use crate::TableName;
use crate::storage::hooks::{Authorizer, Guard, Hooks, Transaction};
use std::ops::ControlFlow;
use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

use rusqlite::{
    Batch,
    fallible_iterator::FallibleIterator,
    hooks::{AuthAction, AuthContext, Authorization},
    types::{Null, ValueRef},
};
use serde::{Deserialize, Serialize};

use super::super::{cancel::Cancel, catalog::bounded_text, function_error};
use super::functions;
#[cfg(test)]
use super::verdicts;
use crate::ivm_plan::ColumnSpec;
use ko_wire::protocol::tools::{Service, data::Rows};

use super::{
    capture, check, explain,
    schema::without_annotations,
    store::{Compiled, Schema},
    verdicts::{Tables, Verdicts},
};

pub(super) const MAX_SQL: usize = 64 * 1024;
const MAX_PARAMS: usize = 256;
const MAX_PARAM_BYTES: usize = 1024 * 1024;
// Above what the largest permitted schema needs: 256 tables, each with as many indexes as
// its definition has room for.
const MAX_SCHEMA_NAME_BYTES: usize = 32 * 1024 * 1024;
const MAX_COLUMNS: usize = 128;
const MAX_COLUMN_NAME_BYTES: usize = 256;
pub(in crate::storage) const MAX_ROWS: usize = 10_000;
const MAX_CELLS: usize = 250_000;
const MAX_BYTES: usize = 8 * 1024 * 1024;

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
    /// The statements of `rows`: `Execute` which also writes a source table.
    Rows,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Column {
    pub name: String,
    /// The column of a table which holds lists or objects.
    pub json: bool,
}

#[cfg(test)]
impl QueryResult {
    pub(in crate::storage) fn names(&self) -> Vec<&str> {
        self.columns.iter().map(|c| c.name.as_str()).collect()
    }
}

#[cfg(test)]
impl PartialEq<&str> for Column {
    fn eq(&self, name: &&str) -> bool {
        self.name == *name
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct QueryResult {
    pub columns: Vec<Column>,
    pub rows: Vec<Vec<Scalar>>,
    pub row_count: usize,
    pub sources: BTreeSet<TableName>,
}

/// Takes one row of a result. `Break` ends the query.
pub(in crate::storage) type RowSink<'a> = &'a mut dyn FnMut(&[Scalar]) -> ControlFlow<()>;

/// Each table that SQLite read, with the columns that it reported.
type Reads = BTreeMap<TableName, BTreeSet<String>>;

/// What the authorizer saw of one statement.
#[derive(Default)]
struct Seen {
    reads: Mutex<Reads>,
    /// The text of the first refusal.
    refused: OnceLock<String>,
    /// An `Execute` statement writes a source table.
    source: AtomicBool,
}

/// The reads, and the refusal.
fn recorded(seen: Arc<Seen>) -> Result<(Reads, OnceLock<String>), QueryError> {
    let seen = Arc::try_unwrap(seen)
        .map_err(|_| QueryError::Storage(function_error("SQL authorizer still active")))?;
    let reads = seen
        .reads
        .into_inner()
        .map_err(|_| QueryError::Storage(function_error("invalid SQL authorizer state")))?;
    Ok((reads, seen.refused))
}

#[derive(Debug)]
struct Policy {
    schema: Arc<Schema>,
    /// The new tables of a migration, the only ones which its statements write.
    new: Option<New>,
    /// The table of each b-tree of `temp`, where only a capture of the tests has tables.
    /// An empty map refuses each open in `temp`.
    temp_roots: BTreeMap<i64, TableName>,
    capture: capture::Access,
}

#[derive(Debug)]
struct New {
    tables: Arc<BTreeMap<TableName, super::schema::Table>>,
    roots: BTreeMap<i64, TableName>,
}

/// The table of each b-tree of `main`, by root page, with the name as declared.
fn roots(tx: &Transaction<'_>) -> rusqlite::Result<BTreeMap<i64, TableName>> {
    schema_roots(tx, "main")
}

fn schema_roots(tx: &Transaction<'_>, schema: &str) -> rusqlite::Result<BTreeMap<i64, TableName>> {
    // A view and a trigger have page 0.
    let mut statement = tx.prepare(&format!(
        "SELECT rootpage, tbl_name FROM {schema}.sqlite_schema WHERE rootpage > 0"
    ))?;
    let mut rows = statement.query([])?;
    let mut roots = BTreeMap::new();
    // The b-trees of one table share its name.
    let mut names = BTreeSet::<TableName>::new();
    let mut remaining = MAX_SCHEMA_NAME_BYTES;
    while let Some(row) = rows.next()? {
        let table = TableName::from(bounded_text(row, 1, MAX_SQL)?);
        let (table, bytes) = match names.get(&table) {
            Some(shared) => (shared.clone(), 32),
            None => {
                let shared = table;
                names.insert(shared.clone());
                let bytes = 32_usize.saturating_add(shared.as_str().len());
                (shared, bytes)
            }
        };
        // A define answers this as invalid.
        charge(&mut remaining, bytes).map_err(|_| super::Rejection::Invalid)?;
        roots.insert(row.get(0)?, table);
    }
    Ok(roots)
}

pub(super) fn schema(
    tx: &Transaction<'_>,
    (mut tables, functions): (
        BTreeMap<TableName, super::schema::Table>,
        super::schema::Functions,
    ),
) -> rusqlite::Result<Arc<Schema>> {
    for table in tables.values_mut() {
        table.definition = without_annotations(&table.definition);
    }
    let mut statement = tx.prepare(
        "SELECT name FROM main.sqlite_schema WHERE type IN ('table', 'view')
         UNION ALL SELECT name FROM pragma_module_list WHERE instr(name, '.') = 0",
    )?;
    let mut rows = statement.query([])?;
    // The capture tables are the only objects in `temp`.
    let mut non_ctes = BTreeSet::from([capture::HEAP, capture::CONTROL].map(TableName::from));
    let mut remaining = MAX_SCHEMA_NAME_BYTES;
    while let Some(row) = rows.next()? {
        let name = TableName::from(bounded_text(row, 0, MAX_SQL)?);
        charge(&mut remaining, 32_usize.saturating_add(name.as_str().len()))
            .map_err(|_| super::Rejection::Invalid)?;
        // SQLite also registers these at their first use. Each reader of the set
        // decides on both groups by the name, before it looks here.
        if !table_function(&name) && !name.has_prefix("pragma_") {
            non_ctes.insert(name);
        }
    }
    Ok(Arc::new(Schema {
        sources: tables.values().any(|table| table.definition.source),
        tables,
        functions: Arc::new(functions),
        non_ctes,
        roots: roots(tx)?,
        verdicts: Verdicts::default(),
    }))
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
        ("fts5_locale", Refused),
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
        ("koapp_valid", Scalar),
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
        ("new_id", Volatile),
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
        ("to_timestamp", Scalar),
        ("to_uuid", Scalar),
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
const TABLE_FUNCTIONS: [&str; 4] = ["json_each", "json_tree", "jsonb_each", "jsonb_tree"];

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

/// Which of `changes()`, `total_changes()` and `last_insert_rowid()` a statement can call.
/// They are values of one connection, which other apps also use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Counters {
    /// A single `execute` and a watch.
    Refused,
    /// A batch or a transaction, with whether a statement before this one wrote.
    Work { written: bool },
}

impl Counters {
    /// The text of the refusal of a call of `name`.
    fn refusal(self, name: &str) -> Option<&'static str> {
        macro_rules! after_a_write {
            ($name:literal) => {
                concat!(
                    $name,
                    "() works only after a write in the same executeBatch() or transact(); ",
                    "use RETURNING or transact()"
                )
            };
        }
        let written = self == Self::Work { written: true };
        match name.to_ascii_lowercase().as_str() {
            "changes" => (!written).then_some(after_a_write!("changes")),
            "last_insert_rowid" => (!written).then_some(after_a_write!("last_insert_rowid")),
            "total_changes" => (self == Self::Refused).then_some(concat!(
                "total_changes() works only in the same executeBatch() or transact(); ",
                "use RETURNING or transact()"
            )),
            _ => None,
        }
    }
}

fn authorize<'db>(
    hooks: &'db Hooks,
    mode: Mode,
    policy: Arc<Policy>,
    seen: Arc<Seen>,
    counters: Counters,
) -> Guard<'db, Authorizer> {
    hooks.authorize(move |ctx: AuthContext<'_>| {
        use AuthAction::*;
        let database = ctx.database_name;
        let main = database.is_some_and(|db| db.eq_ignore_ascii_case("main"));
        let capture_source = ctx.accessor.and_then(|name| policy.capture.source(name));
        let allowed = if let Some(source) = capture_source {
            match ctx.action {
                Select => mode != Mode::Watch,
                Read {
                    table_name,
                    column_name,
                } => {
                    mode != Mode::Watch
                        && ((main
                            && table_name.eq_ignore_ascii_case(source)
                            && policy.capture.main_column(column_name, source))
                            || policy.capture.read(table_name, column_name, database))
                }
                Insert { table_name } => {
                    mode != Mode::Watch && policy.capture.insert(table_name, database)
                }
                Function { function_name } => {
                    mode != Mode::Watch && policy.capture.function(function_name)
                }
                _ => false,
            }
        } else {
            let new = policy
                .new
                .as_ref()
                .filter(|_| database.is_some_and(|db| db.eq_ignore_ascii_case("new")));
            match ctx.action {
                Read { table_name, .. } if new.is_some() => {
                    new.is_some_and(|new| new.tables.contains_key(&table_name.into()))
                }
                Select | Recursive => true,
                Function { function_name } => match counters.refusal(function_name) {
                    Some(text) => {
                        // The first refusal ends the statement.
                        let _ = seen.refused.set(text.to_owned());
                        false
                    }
                    None => function_allowed(function_name),
                },
                Read {
                    table_name,
                    column_name,
                } => {
                    let empty_read = database.is_none() && column_name.is_empty();
                    let name = TableName::from(table_name);
                    let defined = policy.schema.table(&name);
                    let function = policy.schema.functions.get(&name);
                    if let Some(function) = function.filter(|_| main || empty_read) {
                        let full = function.name();
                        let declared = |column: &(ColumnSpec, bool)| column.0.name == column_name;
                        if mode == Mode::Watch {
                            let _ = seen.refused.set(format!(
                                "a live query cannot read \"{full}\" yet; use execute"
                            ));
                            false
                        } else if column_name.is_empty() || function.columns.iter().any(declared) {
                            true
                        } else {
                            // The hidden columns of the arguments, and the rowid.
                            let _ = seen.refused.set(format!("no such column: {column_name}"));
                            false
                        }
                    } else if let Some(declared) = defined.filter(|_| main || empty_read) {
                        seen.reads.lock().is_ok_and(|mut reads| {
                            let columns = reads.entry(declared.clone()).or_default();
                            if !column_name.is_empty() && !columns.contains(column_name) {
                                columns.insert(column_name.to_owned());
                            }
                            true
                        })
                    } else if (main || empty_read) && table_function(&name) {
                        true
                    } else if empty_read || main {
                        // SQLite sends an empty column and no database for some CTE and table
                        // reads, and `main` for a CTE or subquery column that `FULL JOIN USING`
                        // merges. A table, view or module of that name stays refused.
                        !name.has_prefix("sqlite_")
                            && !name.has_prefix("pragma_")
                            && !policy.schema.non_ctes.contains(&name)
                    } else {
                        false
                    }
                }
                Insert { table_name } | Delete { table_name } | Update { table_name, .. } => {
                    let name = TableName::from(table_name);
                    #[cfg(test)]
                    if policy.new.is_some() && MIGRATE_GUARD_OFF.get() {
                        return Authorization::Allow;
                    }
                    mode != Mode::Watch
                        && policy.capture.allows_write()
                        && match &policy.new {
                            Some(_) => new.is_some_and(|new| new.tables.contains_key(&name)),
                            None => {
                                main && policy.schema.tables.get(&name).is_some_and(|table| {
                                    if table.definition.source && mode == Mode::Execute {
                                        seen.source.store(true, Ordering::Relaxed);
                                    }
                                    true
                                })
                            }
                        }
                }
                _ => false,
            }
        };
        if allowed {
            Authorization::Allow
        } else {
            // The text of a write does not depend on the table.
            let write = matches!(ctx.action, Insert { table_name } | Delete { table_name }
                | Update { table_name, .. } if !table_name.starts_with("sqlite_"));
            let target = match ctx.action {
                Insert { table_name } | Delete { table_name } | Update { table_name, .. } => policy
                    .new
                    .as_ref()
                    .and_then(|new| new.tables.get_key_value(&table_name.into())),
                _ => None,
            };
            let _ = seen.refused.set(match target {
                _ if mode == Mode::Watch && write => "a watch can only read".to_owned(),
                Some((name, _)) => format!(
                    "a migration writes only the new tables: write new.\"{}\"",
                    name.as_str()
                ),
                None => explain::denial(&ctx.action),
            });
            Authorization::Deny
        }
    })
}

fn charge(left: &mut usize, bytes: usize) -> rusqlite::Result<()> {
    *left = left.checked_sub(bytes).ok_or_else(|| {
        let limit = MAX_BYTES / (1024 * 1024);
        let text =
            format!("the result is larger than {limit} MiB; read or write fewer rows at a time");
        rusqlite::Error::UserFunctionError(text.into())
    })?;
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
        left = left
            .checked_sub(16_usize.saturating_add(bytes))
            .ok_or_else(|| function_error("the parameters of a statement are larger than 1 MiB"))?;
    }
    Ok(32_usize
        .saturating_add(statement.sql.len())
        .saturating_add(MAX_PARAM_BYTES.saturating_sub(left)))
}

enum Lexeme<'sql> {
    /// A `;` outside quotes and comments, at this byte.
    End(usize),
    /// A `?` with a number.
    Numbered,
    /// Each other character outside quotes and comments.
    Mark(char),
    /// A keyword, a name or a number outside quotes and comments.
    Word(&'sql str),
    Quoted {
        body: &'sql str,
        quote: char,
        /// The token before it is `=`, `<`, `>` or `|`.
        operand: bool,
    },
}

/// The opcodes of the bundled SQLite that a statement can run without a check: none of
/// them opens a b-tree by its root page or a virtual table. An opcode that is not here
/// and not in `opened` refuses the statement, so a new one of a later version does too.
pub(super) const OPCODES: &[&str] = &[
    "Add",
    "AddImm",
    "Affinity",
    "AggFinal",
    "AggInverse",
    "AggStep",
    "AggStep1",
    "AggValue",
    "And",
    "BeginSubrtn",
    "BitAnd",
    "BitNot",
    "BitOr",
    "Blob",
    "Cast",
    "Close",
    "ClrSubtype",
    "CollSeq",
    "Column",
    "ColumnsUsed",
    "Compare",
    "Concat",
    "Copy",
    "Count",
    "CursorHint",
    "CursorLock",
    "CursorUnlock",
    "DecrJumpZero",
    "DeferredSeek",
    "Delete",
    "Divide",
    "ElseEq",
    "EndCoroutine",
    "Eq",
    "Explain",
    "Filter",
    "FilterAdd",
    "FinishSeek",
    "FkCheck",
    "FkCounter",
    "FkIfZero",
    "Found",
    "Function",
    "Ge",
    "GetSubtype",
    "Gosub",
    "Goto",
    "Gt",
    "Halt",
    "HaltIfNull",
    "IFindKey",
    "IdxDelete",
    "IdxGE",
    "IdxGT",
    "IdxInsert",
    "IdxLE",
    "IdxLT",
    "IdxRowid",
    "If",
    "IfEmpty",
    "IfNoHope",
    "IfNot",
    "IfNotZero",
    "IfNullRow",
    "IfPos",
    "IfSizeBetween",
    "Init",
    "InitCoroutine",
    "Insert",
    "Int64",
    "IntCopy",
    "Integer",
    "IsNull",
    "IsTrue",
    "IsType",
    "Jump",
    "Last",
    "Le",
    "Lt",
    "MakeRecord",
    "MemMax",
    "Move",
    "Multiply",
    "MustBeInt",
    "Ne",
    "NewRowid",
    "Next",
    "NoConflict",
    "Noop",
    "Not",
    "NotExists",
    "NotFound",
    "NotNull",
    "Null",
    "NullRow",
    "Offset",
    "OffsetLimit",
    "Once",
    "OpenAutoindex",
    "OpenDup",
    "OpenEphemeral",
    "OpenPseudo",
    "Or",
    "Param",
    "Permutation",
    "Prev",
    "Program",
    "PureFunc",
    "Real",
    "RealAffinity",
    "Remainder",
    "ResetCount",
    "ResetSorter",
    "ResultRow",
    "Return",
    "Rewind",
    "RowCell",
    "RowData",
    "RowSetAdd",
    "RowSetRead",
    "RowSetTest",
    "Rowid",
    "SCopy",
    "SeekEnd",
    "SeekGE",
    "SeekGT",
    "SeekHit",
    "SeekLE",
    "SeekLT",
    "SeekRowid",
    "SeekScan",
    "Sequence",
    "SequenceTest",
    "SetSubtype",
    "ShiftLeft",
    "ShiftRight",
    "SoftNull",
    "Sort",
    "SorterCompare",
    "SorterData",
    "SorterInsert",
    "SorterNext",
    "SorterOpen",
    "SorterSort",
    "Stale",
    "String",
    "String8",
    "Subtract",
    "Trace",
    "Transaction",
    "TypeCheck",
    "VColumn",
    "VFilter",
    "VInitIn",
    "VNext",
    "Variable",
    "Yield",
    "ZeroOrNull",
];

fn lex<'sql>(
    sql: &'sql str,
    mut each: impl FnMut(Lexeme<'sql>) -> rusqlite::Result<()>,
) -> rusqlite::Result<()> {
    // SQLite reads a byte order mark as space.
    let word = |ch: char| {
        ch.is_ascii_alphanumeric()
            || matches!(ch, '_' | '$')
            || (!ch.is_ascii() && ch != '\u{feff}')
    };
    let mut chars = sql.char_indices().peekable();
    let mut after_operator = false;
    while let Some((start, ch)) = chars.next() {
        let operand = after_operator;
        match ch {
            '?' if chars.peek().is_some_and(|(_, next)| next.is_ascii_digit()) => {
                after_operator = false;
                each(Lexeme::Numbered)?;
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
                after_operator = false;
                let close = if ch == '[' { ']' } else { ch };
                while let Some((end, _)) = chars.by_ref().find(|(_, ch)| *ch == close) {
                    if ch != '[' && chars.next_if(|(_, next)| *next == close).is_some() {
                        continue;
                    }
                    if let Some(body) = sql.get(start.saturating_add(1)..end) {
                        each(Lexeme::Quoted {
                            body,
                            quote: close,
                            operand,
                        })?;
                    }
                    break;
                }
            }
            ch if word(ch) => {
                after_operator = false;
                let mut end = start.saturating_add(ch.len_utf8());
                while let Some((at, next)) = chars.next_if(|(_, next)| word(*next)) {
                    end = at.saturating_add(next.len_utf8());
                }
                if let Some(text) = sql.get(start..end) {
                    each(Lexeme::Word(text))?;
                }
            }
            ch if ch.is_ascii_whitespace() || ch == '\u{feff}' => (),
            ';' => {
                after_operator = false;
                each(Lexeme::End(start))?;
            }
            ch => {
                after_operator = matches!(ch, '=' | '<' | '>' | '|');
                each(Lexeme::Mark(ch))?;
            }
        }
    }
    Ok(())
}

/// The statements of a text without triggers, in which each `;` ends one. A part without a
/// statement is left out. A part which SQLite splits further is refused when it runs.
pub(super) fn statements(sql: &str) -> rusqlite::Result<Vec<&str>> {
    let mut ends = Vec::new();
    lex(sql, |lexeme| {
        if let Lexeme::End(at) = lexeme {
            ends.push(at);
        }
        Ok(())
    })?;
    ends.push(sql.len());
    let mut start = 0;
    let mut parts = Vec::new();
    for end in ends {
        let part = sql.get(start..end).map(first_statement).unwrap_or_default();
        if !part.is_empty() {
            parts.push(part);
        }
        start = end.saturating_add(1);
    }
    Ok(parts)
}

fn table_function(name: &TableName) -> bool {
    TABLE_FUNCTIONS.iter().any(|function| name.is(function))
}

/// What a text with a join that merges columns says.
struct Merging {
    /// Each name in it.
    names: BTreeSet<TableName>,
    /// Which columns a NATURAL join merges, the text does not say.
    natural: bool,
}

/// Checks the text. SQLite sends no READ for the merged column of a join with USING
/// or NATURAL, so for such a statement this returns what it says.
fn preflight(sql: &str, capture: &capture::Access) -> rusqlite::Result<Option<Merging>> {
    if capture.contains_tag(sql) {
        return Err(function_error("reserved SQL capture name"));
    }
    let (mut using, mut natural) = (false, false);
    lex(sql, |lexeme| {
        match lexeme {
            // A numbered question mark can alias a named parameter without changing its SQLite name.
            Lexeme::End(_) | Lexeme::Mark(_) => (),
            Lexeme::Numbered => return Err(function_error(PARAMETER_FORM)),
            Lexeme::Word(word) => {
                using |= word.eq_ignore_ascii_case("using");
                natural |= word.eq_ignore_ascii_case("natural");
            }
            // SQLite reports a CTE name in the same authorizer field as a trigger name.
            Lexeme::Quoted { body, quote, .. } => {
                if !body.contains(quote)
                    && body
                        .get(..capture::HEAP.len())
                        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(capture::HEAP))
                    && capture.baseline_name(body)
                {
                    return Err(function_error("reserved SQL capture name"));
                }
            }
        }
        Ok(())
    })?;
    if !using && !natural {
        return Ok(None);
    }
    #[cfg(test)]
    if NAME_GUARD_OFF.get() {
        return Ok(None);
    }
    let names = names(sql)?;
    Ok(Some(Merging { names, natural }))
}

fn unquoted(body: &str, quote: char) -> TableName {
    let doubled = [quote, quote].iter().collect::<String>();
    body.replace(&doubled, quote.encode_utf8(&mut [0; 4]))
        .into()
}

/// Refuses a call of a table function with an argument that is no value and no parameter.
/// Without this, SQLite can call the function once for each row of another table, and the job
/// would not end. The rows of each call that SQLite makes are right without it.
fn constant_arguments(sql: &str, functions: &super::schema::Functions) -> rusqlite::Result<()> {
    let mut name = None::<String>;
    let mut arguments = None::<String>;
    // Whether the names between parentheses after `USING` come now.
    let mut using = None;
    // A function of the statement, which is before each `USING` that joins it.
    let mut called = None::<String>;
    lex(sql, |lexeme| {
        // A join on a hidden column gives it the value of each row, without a READ.
        match (using, &lexeme) {
            (_, Lexeme::Word(word)) if word.eq_ignore_ascii_case("using") => using = Some(false),
            (Some(false), Lexeme::Mark('(')) => using = Some(true),
            (Some(true), Lexeme::Quoted { body, .. })
                if !body.is_empty() && body.bytes().all(|byte| byte.is_ascii_digit()) =>
            {
                if let Some(function) = &called {
                    return Err(not_constant(function));
                }
            }
            (Some(true), Lexeme::Quoted { .. } | Lexeme::Word(_) | Lexeme::Mark(',')) => (),
            _ => using = None,
        }
        if let Some(function) = &arguments {
            let constant = match lexeme {
                Lexeme::Mark(')') => {
                    arguments = None;
                    return Ok(());
                }
                Lexeme::Mark(mark) => matches!(mark, '?' | ',' | '.' | '+' | '-'),
                Lexeme::Word(word) => {
                    word.starts_with(|ch: char| ch.is_ascii_digit() || ch == '$')
                        || ["null", "true", "false"]
                            .iter()
                            .any(|value| word.eq_ignore_ascii_case(value))
                }
                Lexeme::Quoted { quote, .. } => quote == '\'',
                Lexeme::End(_) | Lexeme::Numbered => false,
            };
            return constant.then_some(()).ok_or_else(|| not_constant(function));
        }
        match lexeme {
            Lexeme::Mark('(') => arguments = name.take(),
            Lexeme::Quoted { body, quote, .. } => {
                let found = functions.get_key_value(&unquoted(body, quote));
                name = found.map(|(name, _)| name.as_str().to_owned());
                called = name.clone().or(called.take());
            }
            _ => name = None,
        }
        Ok(())
    })
}

fn not_constant(function: &str) -> rusqlite::Error {
    functions::refusal(format!(
        "the arguments of \"{function}\" must be values or parameters, not columns or expressions"
    ))
}

/// Each name in the text.
fn names(sql: &str) -> rusqlite::Result<BTreeSet<TableName>> {
    let mut names = BTreeSet::new();
    lex(sql, |lexeme| {
        match lexeme {
            Lexeme::Numbered | Lexeme::End(_) | Lexeme::Mark(_) => (),
            Lexeme::Word(word) => {
                names.insert(word.into());
            }
            // No table name can follow these characters in the grammar of SQLite.
            Lexeme::Quoted {
                quote: '\'',
                operand: true,
                ..
            } => (),
            Lexeme::Quoted { body, quote, .. } => {
                names.insert(unquoted(body, quote));
            }
        }
        Ok(())
    })?;
    Ok(names)
}

#[cfg(test)]
thread_local! {
    /// The switches with which a test shows that each guard refuses alone.
    pub(super) static NAME_GUARD_OFF: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    pub(super) static PROGRAM_GUARD_OFF: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Lets the authorizer of a migration pass each write.
    pub(in crate::storage) static MIGRATE_GUARD_OFF: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
}

/// `sql` without the empty statements in front, which `Batch` skips but which cannot
/// come after `EXPLAIN`.
fn first_statement(mut sql: &str) -> &str {
    loop {
        sql = sql.trim_start_matches(|ch: char| {
            ch.is_ascii_whitespace() || matches!(ch, ';' | '\u{b}' | '\u{feff}')
        });
        sql = if let Some(rest) = sql.strip_prefix("--") {
            rest.split_once('\n').map_or("", |(_, rest)| rest)
        } else if let Some(rest) = sql.strip_prefix("/*") {
            rest.split_once("*/").map_or("", |(_, rest)| rest)
        } else {
            return sql;
        };
    }
}

fn denied(table: Option<&str>) -> rusqlite::Error {
    functions::refusal(table.map_or_else(
        || "the statement reads data which is not available to apps".to_owned(),
        explain::unavailable,
    ))
}

/// The error with the text for the app, from the refusal of the authorizer if there is one.
fn explained(error: rusqlite::Error, sql: &str, refused: &OnceLock<String>) -> rusqlite::Error {
    explain::explained(error, sql, refused.get().map(String::as_str))
}

impl Policy {
    fn private(&self, name: &TableName) -> bool {
        !self.schema.tables.contains_key(name)
            && !self.schema.functions.contains_key(name)
            && !table_function(name)
            && (self.schema.non_ctes.contains(name)
                || ["sqlite_", "pragma_", "koapp_"]
                    .iter()
                    .any(|prefix| name.has_prefix(prefix))
                || self.capture.baseline_name(name.as_str()))
    }

    /// The defined tables that a join can read without a READ. A name of a private
    /// object refuses the statement, as its READ would.
    fn joined(&self, names: BTreeSet<TableName>) -> rusqlite::Result<Vec<TableName>> {
        let mut tables = Vec::new();
        for name in names {
            if let Some(declared) = self.schema.table(&name) {
                tables.push(declared.clone());
            } else if self.private(&name) {
                return Err(denied(Some(name.as_str())));
            }
        }
        Ok(tables)
    }
}

const PARAMETER_FORM: &str = "use ? or $1, $2 for parameters, and not both in one statement";

fn bind(stmt: &mut rusqlite::Statement<'_>, params: &[Scalar]) -> rusqlite::Result<()> {
    let invalid = || function_error(PARAMETER_FORM);
    if stmt.parameter_count() != params.len() {
        // A form which is never accepted says more than the count.
        let number = |name: &str| {
            name.strip_prefix('$')
                .is_some_and(|n| n.parse::<usize>().is_ok_and(|p| p.to_string() == n))
        };
        let mut names = (1..=stmt.parameter_count()).map(|i| stmt.parameter_name(i));
        let named = names.clone().any(|name| name.is_some());
        if named && !names.all(|name| name.is_some_and(number)) {
            return Err(invalid());
        }
        return Err(explain::refused(format!(
            "the statement has {} parameters, but {} values were given",
            stmt.parameter_count(),
            params.len()
        )));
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
        let missing = || {
            let number = index.saturating_add(1);
            explain::refused(format!("parameter ${number} has no value"))
        };
        match params.get(index).ok_or_else(missing)? {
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
    context: &QueryContext<'_, '_>,
    statement: &Statement,
    mode: Mode,
    bytes: &mut usize,
    prepared: impl FnOnce(bool) -> rusqlite::Result<()>,
    check: impl FnOnce() -> rusqlite::Result<()>,
    mut sink: Option<RowSink<'_>>,
) -> rusqlite::Result<QueryResult> {
    let tx = context.tx;
    let mut batch = Batch::new(tx, &statement.sql);
    let mut stmt = batch
        .next()?
        .ok_or_else(|| function_error("the SQL text has no statement"))?;
    if batch.next()?.is_some() {
        return Err(function_error(
            "only one statement is allowed; use executeBatch for several",
        ));
    }
    if stmt.is_explain() != 0 {
        return Err(function_error("EXPLAIN is not allowed"));
    }
    if mode == Mode::Watch && !stmt.readonly() {
        return Err(function_error("a watch can only read"));
    }
    prepared(stmt.readonly())?;
    bind(&mut stmt, &statement.params)?;
    if stmt.column_count() > MAX_COLUMNS {
        return Err(explain::refused(format!(
            "the result has {} columns; the limit is {MAX_COLUMNS}",
            stmt.column_count()
        )));
    }
    let mut columns = Vec::new();
    let mut booleans = Vec::new();
    for (column, origin) in stmt.columns().zip(stmt.columns_with_metadata()) {
        let name = column.name();
        if name.len() > MAX_COLUMN_NAME_BYTES {
            return Err(explain::refused(format!(
                "a column name of the result is longer than {MAX_COLUMN_NAME_BYTES} bytes; \
                 give it an alias with AS"
            )));
        }
        if columns.iter().any(|column: &Column| column.name == name) {
            let name = name.chars().take(64).collect::<String>();
            return Err(explain::refused(format!(
                "the result has two columns with the name \"{name}\"; give one an alias with AS"
            )));
        }
        charge(bytes, 32_usize.saturating_add(name.len().saturating_mul(6)))?;
        let json = origin.database_name() == Some("main")
            && origin
                .table_name()
                .zip(origin.origin_name())
                .is_some_and(|(table, column)| {
                    context
                        .policy
                        .schema
                        .is_json(&TableName::from(table), column)
                });
        columns.push(Column {
            name: name.to_owned(),
            json,
        });
        booleans.push(column.decl_type() == Some("INT"));
    }
    check()?;
    let mut rows = Vec::new();
    let mut streamed = 0_usize;
    // A sink keeps no result here, so the limits of a result do not apply to it.
    let limited = sink.is_none();
    let row_count = if columns.is_empty() {
        if mode == Mode::Watch {
            return Err(function_error(
                "a watch needs a query which returns columns",
            ));
        }
        stmt.raw_execute()?
    } else {
        let mut cursor = stmt.raw_query();
        while let Some(row) = cursor.next()? {
            if limited
                && rows.len()
                    >= MAX_ROWS.min(MAX_CELLS.checked_div(columns.len()).unwrap_or_default())
            {
                return Err(explain::refused(format!(
                    "the result has too many rows; the limit is {MAX_ROWS} rows and \
                     {MAX_CELLS} values"
                )));
            }
            let mut spent = |size: usize| if limited { charge(bytes, size) } else { Ok(()) };
            spent(32)?;
            let mut values = Vec::with_capacity(columns.len());
            for (i, boolean) in booleans.iter().enumerate() {
                spent(32)?;
                let scalar = match row.get_ref(i)? {
                    ValueRef::Null => Scalar::Null,
                    ValueRef::Integer(n) if *boolean && matches!(n, 0 | 1) => {
                        Scalar::Boolean(n == 1)
                    }
                    ValueRef::Integer(n) if !boolean => Scalar::Integer(n),
                    ValueRef::Real(n) if n.is_finite() && !boolean => Scalar::Real(n),
                    ValueRef::Text(s) if !boolean => {
                        spent(s.len().saturating_mul(6))?;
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
            match &mut sink {
                Some(sink) => {
                    streamed = streamed.saturating_add(1);
                    if sink(&values).is_break() {
                        break;
                    }
                }
                None => rows.push(values),
            }
        }
        rows.len().saturating_add(streamed)
    };
    Ok(QueryResult {
        columns,
        rows,
        row_count,
        sources: BTreeSet::new(),
    })
}

#[derive(Debug)]
pub(in crate::storage) enum QueryError {
    Statement(rusqlite::Error),
    Storage(rusqlite::Error),
    /// The statement writes a source table and this context does not take it. No step ran.
    Held,
    /// A refusal of the broker with its text.
    Refused(String),
}

pub(in crate::storage) const MIXED: &str =
    "SQL and rows cannot write a table with a source in one transaction";

/// What a context does with a statement which writes a source table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum Sources {
    Stop,
    Take,
    Taken,
}

impl QueryError {
    pub(in crate::storage) fn into_sql(self) -> rusqlite::Error {
        match self {
            Self::Statement(error) | Self::Storage(error) => error,
            Self::Held => explain::refused(MIXED.to_owned()),
            Self::Refused(text) => explain::refused(text),
        }
    }
}

#[derive(Debug)]
pub(in crate::storage) struct QueryContext<'tx, 'conn> {
    tx: &'tx Transaction<'conn>,
    policy: Arc<Policy>,
    pub(in crate::storage) source_writes: Cell<Sources>,
}

impl<'tx, 'conn> QueryContext<'tx, 'conn> {
    /// The defined tables that the program of `sql` opens, its triggers included.
    /// SQLite does not promise a READ for each of them. Call it under the authorizer.
    pub(super) fn opened(
        &self,
        sql: &str,
        params: Option<&[Scalar]>,
    ) -> rusqlite::Result<BTreeSet<TableName>> {
        let mut tables = BTreeSet::new();
        #[cfg(test)]
        if PROGRAM_GUARD_OFF.get() {
            return Ok(tables);
        }
        let explain = format!("EXPLAIN {}", first_statement(sql));
        let mut batch = Batch::new(self.tx, &explain);
        let mut program = batch.next()?.ok_or_else(|| denied(None))?;
        if let Some(params) = params {
            bind(&mut program, params)?;
        }
        let mut rows = program.raw_query();
        let (mut first, mut trigger) = (true, false);
        while let Some(row) = rows.next()? {
            // Each program starts at address 0, and the main one is first.
            trigger |= !first && row.get::<_, i64>(0)? == 0;
            first = false;
            let opcode = row.get_ref(1)?.as_str()?;
            let p = |column| row.get::<_, i64>(column);
            let (database, root) = match opcode {
                // P5 0x10 is OPFLAG_P2ISREG: the page is not in the program.
                "OpenRead" | "ReopenIdx" | "OpenWrite" if p(6)? & 0x10 == 0 => (p(4)?, p(3)?),
                "Clear" => (p(3)?, p(2)?),
                "TableLock" => (p(2)?, p(3)?),
                "VOpen" if self.virtual_tables(sql)? => continue,
                _ if OPCODES.binary_search(&opcode).is_ok() => continue,
                _ => return Err(denied(None)),
            };
            let new = self.policy.new.as_ref();
            // The authorizer refuses a write of `main` in a migration. This also does.
            if new.is_some() && database == 0 && matches!(opcode, "OpenWrite" | "Clear") {
                return Err(denied(None));
            }
            let roots = match (database, new) {
                (0, _) => &self.policy.schema.roots,
                (1, _) => &self.policy.temp_roots,
                (2, Some(new)) => &new.roots,
                _ => return Err(denied(None)),
            };
            let table = roots.get(&root).ok_or_else(|| denied(None))?;
            if database == 0 && self.policy.schema.tables.contains_key(table) {
                tables.insert(table.clone());
            } else if database == 2 && new.is_some_and(|new| new.tables.contains_key(table)) {
            } else if !(database == 1
                && trigger
                && self.policy.capture.allows_write()
                && table.has_prefix("koapp_"))
            {
                return Err(denied(Some(table.as_str())));
            }
        }
        Ok(tables)
    }

    /// [`Self::opened`], which reads the program of a text once for each compiled
    /// schema.
    fn verdict(&self, sql: &str, params: &[Scalar], readonly: bool) -> rusqlite::Result<Tables> {
        let stored = !self.policy.capture.has_temp_tables() && self.policy.new.is_none();
        #[cfg(test)]
        let stored = stored && !PROGRAM_GUARD_OFF.get();
        if !stored {
            return self.opened(sql, Some(params)).map(Arc::new);
        };
        let verdicts = &self.policy.schema.verdicts;
        if let Some(tables) = verdicts.get(sql) {
            #[cfg(test)]
            self.check_hit(sql, params, &tables);
            return Ok(tables);
        }
        #[cfg(test)]
        verdicts::MISSES.set(verdicts::MISSES.get().saturating_add(1));
        let tables = Arc::new(self.opened(sql, Some(params))?);
        verdicts.insert(sql, &tables, readonly);
        Ok(tables)
    }

    /// Each hit of a test reads the program again, so that all tests check the store.
    #[cfg(test)]
    fn check_hit(&self, sql: &str, params: &[Scalar], stored: &Tables) {
        verdicts::HITS.set(verdicts::HITS.get().saturating_add(1));
        match self.opened(sql, Some(params)) {
            Ok(tables) => assert_eq!(&tables, stored.as_ref(), "{sql}"),
            Err(error) => assert_eq!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::OperationInterrupted),
                "{sql}: {error}"
            ),
        }
    }

    /// `VOpen` does not name its module, so the names of the statement must.
    fn virtual_tables(&self, sql: &str) -> rusqlite::Result<bool> {
        let names = names(sql)?;
        let functions = &self.policy.schema.functions;
        let known = TABLE_FUNCTIONS
            .iter()
            .any(|name| names.contains(&(*name).into()))
            || names.iter().any(|name| functions.contains_key(name));
        if !known || names.iter().any(|name| self.policy.private(name)) {
            return Ok(false);
        }
        constant_arguments(sql, functions)?;
        Ok(true)
    }

    #[cfg(test)]
    pub(in crate::storage) fn new(tx: &'tx Transaction<'conn>) -> rusqlite::Result<Self> {
        let compiled = super::store::SchemaStore::default()
            .transaction()
            .load(tx)?;
        Self::with(tx, &compiled)
    }

    /// For the capture that `temp` holds. `compiled` is from the snapshot of `tx`.
    pub(in crate::storage) fn with(
        tx: &'tx Transaction<'conn>,
        compiled: &Compiled,
    ) -> rusqlite::Result<Self> {
        let capture = capture::access(tx, &compiled.schema.tables)?;
        Self::with_capture(tx, compiled, capture)
    }

    /// For the queries of a watch. It cannot write, so no trigger can fire and it
    /// does not read `temp`. `compiled` is from the snapshot of `tx`.
    pub(in crate::storage) fn reading(
        tx: &'tx Transaction<'conn>,
        compiled: &Compiled,
    ) -> rusqlite::Result<Self> {
        Self::with_capture(tx, compiled, capture::Access::Reading)
    }

    /// For the statements of a migration. `tables` are those of the attached database `new`.
    pub(super) fn migrating(
        tx: &'tx Transaction<'conn>,
        compiled: &Compiled,
        tables: Arc<BTreeMap<TableName, super::schema::Table>>,
    ) -> rusqlite::Result<Self> {
        // A migration calls no function.
        tx.functions().install(tx, &Default::default())?;
        Ok(Self {
            tx,
            source_writes: Cell::new(Sources::Stop),
            policy: Arc::new(Policy {
                schema: compiled.schema.clone(),
                new: Some(New {
                    tables,
                    roots: schema_roots(tx, "new")?,
                }),
                temp_roots: BTreeMap::new(),
                capture: capture::Access::Baseline(None),
            }),
        })
    }

    /// Runs one statement of a migration and drops its rows.
    pub(super) fn migrate(&self, sql: &str) -> Result<(), QueryError> {
        let statement = Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        input(&statement).map_err(QueryError::Statement)?;
        let mut bytes = MAX_BYTES;
        self.run_one(
            &statement,
            Mode::Execute,
            &mut bytes,
            Counters::Refused,
            |_| Ok(()),
            Some(&mut |_| ControlFlow::Continue(())),
        )?;
        Ok(())
    }

    pub(super) fn with_capture(
        tx: &'tx Transaction<'conn>,
        compiled: &Compiled,
        capture: capture::Access,
    ) -> rusqlite::Result<Self> {
        if tx.is_autocommit() {
            return Err(function_error("invalid SQL transaction"));
        }
        tx.functions().install(tx, &compiled.schema.functions)?;
        let temp_roots = if capture.has_temp_tables() {
            schema_roots(tx, "temp")?
        } else {
            BTreeMap::new()
        };
        Ok(Self {
            tx,
            source_writes: Cell::new(Sources::Stop),
            policy: Arc::new(Policy {
                schema: compiled.schema.clone(),
                new: None,
                temp_roots,
                capture,
            }),
        })
    }

    /// Deletes and then upserts rows of a source table of `actor`. An equal row stays.
    pub(in crate::storage) fn write_rows(
        &self,
        actor: &Service,
        rows: &Rows,
        cancel: &Cancel,
    ) -> Result<(), QueryError> {
        let statement = |text: String| QueryError::Statement(explain::refused(text));
        let name = format!("{}.{}", actor.name.as_ref(), rows.table);
        let (declared, table) = self
            .policy
            .schema
            .tables
            .get_key_value(&TableName::from(name.as_str()))
            .filter(|(_, table)| table.owner == *actor)
            .ok_or_else(|| statement(explain::unavailable(&name)))?;
        if !table.definition.source {
            let text = format!("\"{name}\" has no source, so rows cannot write it");
            return Err(statement(text));
        }
        let fields = &table.definition.schema.properties;
        let columns = &rows.columns;
        if !rows.put.is_empty()
            && (!columns.iter().any(|column| column == "id")
                || !columns.iter().all(|column| fields.contains_key(column)))
        {
            return Err(statement(format!(
                "the columns of \"{name}\" must be its fields, with id"
            )));
        }
        let seen = Arc::<Seen>::default();
        let _guard = authorize(
            self.tx.hooks(),
            Mode::Rows,
            self.policy.clone(),
            Arc::clone(&seen),
            Counters::Refused,
        );
        let target = format!("main.\"{}\"", declared.as_str());
        let failed = |error: rusqlite::Error, sql: &str| {
            let error = explain::refused_id(error, &self.policy.schema.tables);
            QueryError::Statement(explained(error, sql, &seen.refused))
        };
        if !rows.delete.is_empty() {
            let sql = format!("DELETE FROM {target} WHERE \"id\" = $1");
            let mut delete = self.tx.prepare(&sql).map_err(|error| failed(error, &sql))?;
            for id in &rows.delete {
                running(cancel).map_err(QueryError::Statement)?;
                delete.execute([id]).map_err(|error| failed(error, &sql))?;
            }
        }
        if !rows.put.is_empty() {
            let quoted: Vec<_> = columns.iter().map(|c| format!("\"{c}\"")).collect();
            let values: Vec<_> = (1..=columns.len()).map(|n| format!("${n}")).collect();
            let others: Vec<_> = quoted.iter().filter(|c| *c != "\"id\"").collect();
            let action = if others.is_empty() {
                "DO NOTHING".to_owned()
            } else {
                let set: Vec<_> = others
                    .iter()
                    .map(|c| format!("{c} = excluded.{c}"))
                    .collect();
                let old: Vec<_> = others.iter().map(|c| c.as_str()).collect();
                let new: Vec<_> = others.iter().map(|c| format!("excluded.{c}")).collect();
                format!(
                    "DO UPDATE SET {} WHERE ({}) IS NOT ({})",
                    set.join(", "),
                    old.join(", "),
                    new.join(", ")
                )
            };
            let sql = format!(
                "INSERT INTO {target} ({}) VALUES ({}) ON CONFLICT (\"id\") {action}",
                quoted.join(", "),
                values.join(", ")
            );
            let mut put = self.tx.prepare(&sql).map_err(|error| failed(error, &sql))?;
            for row in &rows.put {
                running(cancel).map_err(QueryError::Statement)?;
                let values = row
                    .0
                    .iter()
                    .map(|cell| Scalar::try_from(cell.clone()))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| QueryError::Statement(function_error("invalid SQL number")))?;
                bind(&mut put, &values).map_err(|error| failed(error, &sql))?;
                put.raw_execute().map_err(|error| failed(error, &sql))?;
            }
        }
        Ok(())
    }

    pub(super) fn finish_baseline(&self) -> rusqlite::Result<Option<capture::Changes>> {
        match &self.policy.capture {
            capture::Access::Baseline(names) => names
                .as_ref()
                .map(|names| capture::finish_baseline(self.tx, &self.policy.schema.tables, names))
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
    ) -> impl Iterator<Item = (&TableName, &super::schema::Definition)> {
        self.policy
            .schema
            .tables
            .iter()
            .map(|(name, table)| (name, &table.definition))
    }

    pub(in crate::storage) fn watch(
        &self,
        statement: &Statement,
    ) -> Result<QueryResult, QueryError> {
        input(statement).map_err(QueryError::Statement)?;
        let mut bytes = MAX_BYTES;
        self.run(statement, Mode::Watch, &mut bytes)
    }

    /// [`Self::watch`] that gives each row to `sink` and keeps none, without
    /// the limits of a result. `Break` ends the query. The result has no rows.
    pub(in crate::storage) fn watch_rows(
        &self,
        statement: &Statement,
        sink: RowSink<'_>,
    ) -> Result<QueryResult, QueryError> {
        input(statement).map_err(QueryError::Statement)?;
        let mut bytes = MAX_BYTES;
        self.run_one(
            statement,
            Mode::Watch,
            &mut bytes,
            Counters::Refused,
            |_| Ok(()),
            Some(sink),
        )
    }

    /// What a watch query reads. It prepares the statement and does not run it.
    /// `None`: SQLite does not report each column, as in a NATURAL join. A plan of
    /// a join with USING must have the columns that it names, so for such a
    /// statement each table that it opens counts, also without a column.
    pub(in crate::storage) fn reads(
        &self,
        statement: &Statement,
    ) -> Result<Option<Reads>, QueryError> {
        input(statement).map_err(QueryError::Statement)?;
        let merging = preflight(&statement.sql, &self.policy.capture)
            .and_then(|merging| {
                merging
                    .map(|merging| {
                        self.policy.joined(merging.names)?;
                        Ok(merging.natural)
                    })
                    .transpose()
            })
            .map_err(QueryError::Statement)?;
        let seen = Arc::<Seen>::default();
        let guard = authorize(
            self.tx.hooks(),
            Mode::Watch,
            self.policy.clone(),
            Arc::clone(&seen),
            Counters::Refused,
        );
        let opened = self
            .tx
            .prepare(&statement.sql)
            .and_then(|prepared| match prepared.is_explain() {
                0 => Ok(()),
                _ => Err(function_error("EXPLAIN is not allowed")),
            })
            .and_then(|()| self.opened(&statement.sql, Some(&statement.params)));
        drop(guard);
        let opened = opened
            .map_err(|error| explained(error, &statement.sql, &seen.refused))
            .map_err(QueryError::Statement)?;
        let (mut reads, _) = recorded(seen)?;
        if merging == Some(false) {
            for table in &opened {
                reads.entry(table.clone()).or_default();
            }
        }
        // A NATURAL join reads columns, and a program can open tables, without a READ.
        let complete =
            merging != Some(true) && opened.iter().all(|table| reads.contains_key(table));
        Ok(complete.then_some(reads))
    }

    pub(super) fn run(
        &self,
        statement: &Statement,
        mode: Mode,
        bytes: &mut usize,
    ) -> Result<QueryResult, QueryError> {
        self.run_one(statement, mode, bytes, Counters::Refused, |_| Ok(()), None)
    }

    /// A statement of a transaction. `written` says whether a statement before it wrote.
    pub(in crate::storage) fn run_in_transaction(
        &self,
        statement: &Statement,
        written: &mut bool,
    ) -> Result<QueryResult, QueryError> {
        let mut bytes = statement_budget(statement)?;
        let counters = Counters::Work { written: *written };
        let mut writes = false;
        let result = self.run_one(
            statement,
            Mode::Execute,
            &mut bytes,
            counters,
            |readonly| {
                writes = !readonly;
                Ok(())
            },
            None,
        )?;
        *written |= writes;
        Ok(result)
    }

    /// The statements of one `execute`, or of one batch. It calls `prepared` for each
    /// statement before its first step, with whether the statement only reads. An error
    /// of `prepared` ends the work.
    pub(in crate::storage) fn run_prepared(
        &self,
        statements: &[Statement],
        batch: bool,
        cancel: &Cancel,
        prepared: &mut dyn FnMut(bool) -> rusqlite::Result<()>,
    ) -> Result<Vec<QueryResult>, QueryError> {
        let mut bytes = if batch {
            batch_budget(statements)?
        } else {
            for statement in statements {
                input(statement).map_err(QueryError::Statement)?;
            }
            MAX_BYTES
        };
        self.run_all(statements, batch, &mut bytes, cancel, prepared)
    }

    /// Whether each statement only reads. It prepares them and runs no step, so the
    /// statements after the first one that writes are not checked.
    pub(in crate::storage) fn only_reads(
        &self,
        statements: &[Statement],
        batch: bool,
        cancel: &Cancel,
    ) -> Result<bool, QueryError> {
        let counters = if batch {
            Counters::Work { written: false }
        } else {
            Counters::Refused
        };
        for statement in statements {
            running(cancel).map_err(QueryError::Statement)?;
            input(statement).map_err(QueryError::Statement)?;
            preflight(&statement.sql, &self.policy.capture)
                .and_then(|merging| {
                    merging
                        .map(|merging| self.policy.joined(merging.names))
                        .transpose()
                })
                .map_err(QueryError::Statement)?;
            let seen = Arc::<Seen>::default();
            let guard = authorize(
                self.tx.hooks(),
                Mode::Execute,
                self.policy.clone(),
                Arc::clone(&seen),
                counters,
            );
            let readonly = self
                .tx
                .prepare(&statement.sql)
                .map(|prepared| prepared.readonly());
            drop(guard);
            let readonly =
                readonly.map_err(|error| explained(error, &statement.sql, &seen.refused));
            if !readonly.map_err(QueryError::Statement)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn run_all(
        &self,
        statements: &[Statement],
        batch: bool,
        bytes: &mut usize,
        cancel: &Cancel,
        prepared: &mut dyn FnMut(bool) -> rusqlite::Result<()>,
    ) -> Result<Vec<QueryResult>, QueryError> {
        let mut written = false;
        statements
            .iter()
            .zip(1..)
            .map(|(statement, number)| {
                let counters = if batch {
                    Counters::Work { written }
                } else {
                    Counters::Refused
                };
                self.run_one(
                    statement,
                    Mode::Execute,
                    bytes,
                    counters,
                    |readonly| {
                        running(cancel)?;
                        written |= !readonly;
                        prepared(readonly)
                    },
                    None,
                )
                .map_err(|error| match error {
                    QueryError::Statement(error) if batch && statements.len() > 1 => {
                        QueryError::Statement(explain::numbered(error, number))
                    }
                    error => error,
                })
            })
            .collect()
    }

    fn run_one(
        &self,
        statement: &Statement,
        mode: Mode,
        bytes: &mut usize,
        counters: Counters,
        prepared: impl FnOnce(bool) -> rusqlite::Result<()>,
        sink: Option<RowSink<'_>>,
    ) -> Result<QueryResult, QueryError> {
        let joined = preflight(&statement.sql, &self.policy.capture)
            .and_then(|merging| {
                merging.map_or(Ok(Vec::new()), |merging| self.policy.joined(merging.names))
            })
            .map_err(QueryError::Statement)?;
        let seen = Arc::<Seen>::default();
        let guard = authorize(
            self.tx.hooks(),
            mode,
            self.policy.clone(),
            Arc::clone(&seen),
            counters,
        );
        let mut opened = None;
        check::clear_refusal();
        let readonly = Cell::new(false);
        let stopped = Cell::new(false);
        let written = &seen.source;
        let prepared = |value| {
            readonly.set(value);
            // The refusals of the caller come first: a reader says that the statement writes.
            prepared(value)?;
            if written.load(Ordering::Relaxed) {
                if self.source_writes.get() == Sources::Stop {
                    stopped.set(true);
                    return Err(explain::refused(MIXED.to_owned()));
                }
                self.source_writes.set(Sources::Taken);
            }
            Ok(())
        };
        let check = || {
            opened = Some(self.verdict(&statement.sql, &statement.params, readonly.get())?);
            Ok(())
        };
        let result =
            run_statement(self, statement, mode, bytes, prepared, check, sink).map_err(|error| {
                let tables = self.policy.new.as_ref().map(|new| new.tables.as_ref());
                explain::refused_id(error, tables.unwrap_or(&self.policy.schema.tables))
            });
        drop(guard);
        if stopped.get() {
            return Err(QueryError::Held);
        }
        let (reads, refused) = recorded(seen)?;
        let mut sources = reads.into_keys().collect::<BTreeSet<_>>();
        sources.extend(joined);
        let mut result = result
            .map_err(|error| explained(error, &statement.sql, &refused))
            .map_err(QueryError::Statement)?;
        for table in opened.iter().flat_map(|tables| tables.iter()) {
            if !sources.contains(table) {
                sources.insert(table.clone());
            }
        }
        for source in &sources {
            charge(
                bytes,
                32_usize.saturating_add(source.as_str().len().saturating_mul(6)),
            )
            .map_err(QueryError::Statement)?;
        }
        result.sources = sources;
        Ok(result)
    }
}

#[cfg(test)]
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
            Projection::Scan => "",
            Projection::Probe => "WHERE \"id\" = ?1",
        };
        let quote = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
        let _guard = authorize(
            self.tx.hooks(),
            Mode::Watch,
            self.policy.clone(),
            Arc::default(),
            Counters::Refused,
        );
        let mut statements = Vec::new();
        for source in sources {
            let Some(source) = source else {
                statements.push(None);
                continue;
            };
            if !self.policy.schema.tables.contains_key(&source.name)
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
                quote(source.name.as_str())
            );
            let prepared = self.tx.prepare(&sql)?;
            self.opened(&sql, None)?;
            statements.push(Some(prepared));
        }
        read(&mut statements)
    }
}

#[cfg(test)]
pub(in crate::storage) fn execute_batch_checked(
    tx: &Transaction<'_>,
    statements: &[Statement],
) -> Result<Vec<QueryResult>, QueryError> {
    let mut bytes = batch_budget(statements)?;
    QueryContext::new(tx)
        .map_err(QueryError::Storage)?
        .run_batch(statements, &mut bytes, &Cancel::new())
}

pub(super) fn batch_budget(statements: &[Statement]) -> Result<usize, QueryError> {
    if statements.is_empty() {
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
        cancel: &Cancel,
    ) -> Result<Vec<QueryResult>, QueryError> {
        self.run_all(statements, true, bytes, cancel, &mut |_| Ok(()))
    }
}

/// A short statement ends before SQLite calls the progress handler, so each loop of
/// statements asks this.
pub(super) fn running(cancel: &Cancel) -> rusqlite::Result<()> {
    if cancel.stops() {
        let code = rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_INTERRUPT);
        return Err(rusqlite::Error::SqliteFailure(code, None));
    }
    Ok(())
}

pub(super) fn statement_budget(statement: &Statement) -> Result<usize, QueryError> {
    input(statement).map_err(QueryError::Statement)?;
    Ok(MAX_BYTES)
}
