use std::{
    error::Error,
    fmt,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Instant,
};

use rusqlite::{
    CachedStatement, Connection, ffi,
    functions::{Context, FunctionFlags},
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    types::ValueRef,
};

use super::super::{configure_expressions, function_error};
use super::query::{Class, FUNCTIONS, class};
use crate::ivm_plan::{
    execute::{Real, Value},
    scalar::{
        AGGREGATES, ALIAS, Affinity, Input, Parameters, Program, ScalarError, Scalars, Subtype,
    },
};

const PROGRESS_OPS: i32 = 100;
const CONNECTION_BYTES: usize = 80 * 1024;
const STATEMENT_BYTES: usize = 8 * 1024;
/// A compiled statement of short terms takes about 50 bytes for each byte of text.
const TEXT_BYTE_BYTES: usize = 64;
/// The second connection, which only a program with a date or time function has.
const TIME_BYTES: usize = 80 * 1024;
const BIND: &str = ":koapp_ivm_";
/// A column of an alias: with its value, without one, the value, and whether it
/// is a BLOB.
type Selected = (String, String, String, bool);
/// The SELECTs that the authorizer sees of a compound query of two arms.
const COMPOUND_SELECTS: usize = 3;

#[derive(Debug)]
pub(in crate::storage) enum PrepareError {
    /// SQLite evaluates the query instead.
    Refused,
    Storage(Box<dyn Error + Send + Sync>),
}

impl fmt::Display for PrepareError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused => f.write_str("scalar program refused"),
            Self::Storage(error) => write!(f, "scalar storage failed: {error}"),
        }
    }
}

impl Error for PrepareError {}

#[derive(Debug)]
enum Bind {
    Input(usize),
    Constant(Value),
}

#[derive(Debug)]
struct Prepared {
    sql: String,
    inputs: usize,
    outputs: usize,
    binds: Vec<Bind>,
    /// The inputs with REAL affinity.
    reals: Vec<usize>,
    queries: bool,
    /// It has a table function and can give many rows.
    table: bool,
    constant_bytes: usize,
}

#[derive(Debug)]
pub(in crate::storage) struct Evaluator {
    db: Connection,
    programs: Vec<Prepared>,
    /// Whether the authorizer takes aggregates, for a program with a subquery.
    aggregates: Arc<AtomicBool>,
    deadline: Instant,
    time: bool,
}

impl Evaluator {
    pub(in crate::storage) fn new(
        programs: &[Program],
        deadline: Instant,
    ) -> Result<Self, PrepareError> {
        if programs.is_empty() {
            return Err(PrepareError::Refused);
        }
        let time = programs.iter().any(uses_time);
        let aggregates = Arc::new(AtomicBool::new(false));
        let (db, selects) = open(programs.len(), time, aggregates.clone()).map_err(storage)?;
        let mut evaluator = Self {
            db,
            programs: Vec::with_capacity(programs.len()),
            aggregates,
            deadline,
            time,
        };
        interrupt_at(&mut evaluator.db, deadline).map_err(storage)?;
        for program in programs {
            let prepared = evaluator.prepare(program, &selects)?;
            evaluator.programs.push(prepared);
        }
        Ok(evaluator)
    }

    fn prepare(&self, program: &Program, selects: &AtomicUsize) -> Result<Prepared, PrepareError> {
        let (sql, probe, aliases) = text(program).ok_or(PrepareError::Refused)?;
        let queries = aliases.saturating_add(program.queries);
        let outputs = program.expressions.len();
        // An equal text passed the checks already, and the cache does not compile it again.
        let checked = self.programs.iter().any(|other| other.sql == sql);
        selects.store(0, Ordering::Relaxed);
        self.aggregates
            .store(program.queries > 0, Ordering::Relaxed);
        let statement = self.db.prepare_cached(&sql).map_err(refused)?;
        if !checked {
            // Another subquery adds a SELECT, and so does a window.
            if selects.load(Ordering::Relaxed) != queries.saturating_add(1)
                || statement.column_count() != outputs.max(1)
                || !statement.readonly()
                || statement.is_explain() != 0
            {
                return Err(PrepareError::Refused);
            }
            // Only an aggregate query gives a row when no row passes the filter.
            let mut probe = self.db.prepare(&probe).map_err(refused)?;
            if probe.raw_query().next().map_err(refused)?.is_some() {
                return Err(PrepareError::Refused);
            }
        }
        let mut positional = match &program.parameters {
            Parameters::Positional(values) => values.iter(),
            Parameters::Numbered(_) => [].iter(),
        };
        let numbered = match &program.parameters {
            Parameters::Positional(_) => &[][..],
            Parameters::Numbered(entries) => entries,
        };
        let mut used = vec![false; numbered.len()];
        let mut binds = Vec::with_capacity(statement.parameter_count());
        for index in 1..=statement.parameter_count() {
            let bind = match statement.parameter_name(index) {
                None => positional.next().map(|value| Bind::Constant(value.clone())),
                Some(name) => {
                    if let Some(input) = name.strip_prefix(BIND) {
                        input
                            .parse()
                            .ok()
                            .filter(|input| *input < program.inputs.len())
                            .map(Bind::Input)
                    } else {
                        name.strip_prefix('$')
                            .and_then(|number| number.parse::<usize>().ok())
                            .and_then(|number| number.checked_sub(1))
                            .and_then(|number| {
                                let at = numbered.iter().position(|entry| entry.0 == number)?;
                                *used.get_mut(at)? = true;
                                Some(Bind::Constant(numbered.get(at)?.1.clone()))
                            })
                    }
                }
            };
            binds.push(bind.ok_or(PrepareError::Refused)?);
        }
        if positional.next().is_some() || used.contains(&false) {
            return Err(PrepareError::Refused);
        }
        let longest = self.db.limit(Limit::SQLITE_LIMIT_LENGTH).map_err(storage)?;
        let longest = usize::try_from(longest).unwrap_or(0);
        if binds
            .iter()
            .any(|bind| matches!(bind, Bind::Constant(Value::Text(text)) if text.len() > longest))
        {
            return Err(PrepareError::Refused);
        }
        drop(statement);
        let constant_bytes = binds.iter().fold(0_usize, |bytes, bind| match bind {
            Bind::Constant(Value::Text(text)) => bytes.saturating_add(text.len()),
            _ => bytes,
        });
        Ok(Prepared {
            sql,
            inputs: program.inputs.len(),
            outputs,
            binds,
            reals: (0..)
                .zip(&program.inputs)
                .filter(|(_, input)| input.affinity == Affinity::Real)
                .map(|(index, _)| index)
                .collect(),
            queries: program.queries > 0,
            table: program.table.is_some(),
            constant_bytes,
        })
    }
}

impl Scalars for Evaluator {
    fn set_deadline(&mut self, deadline: Instant) {
        self.deadline = deadline;
        // It fails only for a connection that rusqlite does not own, and then the earlier
        // deadline stays.
        let _ = interrupt_at(&mut self.db, deadline);
    }

    fn retained_bytes(&self) -> usize {
        let connections = if self.time {
            CONNECTION_BYTES.saturating_add(TIME_BYTES)
        } else {
            CONNECTION_BYTES
        };
        self.programs.iter().fold(connections, |bytes, program| {
            bytes
                .saturating_add(STATEMENT_BYTES)
                .saturating_add(program.constant_bytes)
                .saturating_add(program.sql.len().saturating_mul(TEXT_BYTE_BYTES))
        })
    }

    fn rows(
        &mut self,
        program: usize,
        args: &[&Value],
        budget: &mut usize,
    ) -> Result<Vec<Vec<Value>>, ScalarError> {
        let (mut statement, outputs) = self.bound(program, args, true)?;
        let mut rows = statement.raw_query();
        let mut found = Vec::new();
        while let Some(row) = rows.next().map_err(failed)? {
            let mut left = *budget;
            charge(row, outputs, ROW_BYTES, TEXT_BYTES, &mut left)?;
            *budget = left;
            let mut cells = Vec::with_capacity(outputs.saturating_add(1));
            copy(row, outputs, &mut cells)?;
            found.push(cells);
        }
        Ok(found)
    }

    fn eval(
        &mut self,
        program: usize,
        args: &[&Value],
        budget: &mut usize,
        out: &mut Vec<Value>,
    ) -> Result<bool, ScalarError> {
        let (mut statement, outputs) = self.bound(program, args, false)?;
        let mut rows = statement.raw_query();
        let Some(row) = rows.next().map_err(failed)? else {
            return Ok(false);
        };
        let mut left = *budget;
        charge(row, outputs, 0, 0, &mut left)?;
        let length = out.len();
        let done = copy(row, outputs, out).and_then(|()| match rows.next().map_err(failed)? {
            None => Ok(true),
            Some(_) => Err(ScalarError::Storage("scalar program gave two rows".into())),
        });
        match done {
            Ok(_) => *budget = left,
            Err(_) => out.truncate(length),
        }
        done
    }
}

/// The memory of a row of a table function beside its values: a spare cell,
/// its place in the list of rows, which can have as much spare room and an old
/// buffer while it grows, and what the allocator adds.
const ROW_BYTES: usize = size_of::<Value>() + 3 * size_of::<Vec<Value>>() + 64;
/// The two counts of an `Rc` text and what the allocator adds.
const TEXT_BYTES: usize = 4 * size_of::<usize>();

fn charge(
    row: &rusqlite::Row<'_>,
    outputs: usize,
    fixed: usize,
    header: usize,
    budget: &mut usize,
) -> Result<(), ScalarError> {
    let mut left = budget.checked_sub(fixed).ok_or(ScalarError::Budget)?;
    for column in 0..outputs {
        let bytes = match row.get_ref(column).map_err(failed)? {
            ValueRef::Text(text) => text.len().saturating_add(header),
            _ => 0,
        };
        left = left
            .checked_sub(size_of::<Value>().saturating_add(bytes))
            .ok_or(ScalarError::Budget)?;
    }
    *budget = left;
    Ok(())
}

fn copy(row: &rusqlite::Row<'_>, outputs: usize, out: &mut Vec<Value>) -> Result<(), ScalarError> {
    for column in 0..outputs {
        out.push(match row.get_ref(column).map_err(failed)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(value) => Value::Integer(value),
            ValueRef::Real(value) => Value::Real(Real::new(value).ok_or(ScalarError::Evaluation)?),
            ValueRef::Text(text) => Value::Text(Rc::from(
                std::str::from_utf8(text).map_err(|_| ScalarError::Evaluation)?,
            )),
            ValueRef::Blob(_) => return Err(ScalarError::Evaluation),
        });
    }
    Ok(())
}

impl Evaluator {
    /// The statement of a program with its values, and the number of its outputs.
    fn bound(
        &mut self,
        program: usize,
        args: &[&Value],
        table: bool,
    ) -> Result<(CachedStatement<'_>, usize), ScalarError> {
        if Instant::now() >= self.deadline {
            return Err(ScalarError::Deadline);
        }
        let program = self
            .programs
            .get(program)
            .filter(|program| program.inputs == args.len() && program.table == table)
            .ok_or_else(|| ScalarError::Storage("invalid scalar call".into()))?;
        // Only SQLite answers for a -0.0 from a REAL column.
        let negative_zero = |value: &&Value| matches!(value, Value::Real(real) if real.get().to_bits() == (-0.0_f64).to_bits());
        if program
            .reals
            .iter()
            .any(|&input| args.get(input).is_some_and(negative_zero))
        {
            return Err(ScalarError::Evaluation);
        }
        // SQLite can compile the statement again for a bound value.
        self.aggregates.store(program.queries, Ordering::Relaxed);
        let mut statement = self.db.prepare_cached(&program.sql).map_err(failed)?;
        for (index, bind) in (1..).zip(&program.binds) {
            let value = match bind {
                Bind::Input(input) => args
                    .get(*input)
                    .copied()
                    .ok_or_else(|| ScalarError::Storage("invalid scalar input".into()))?,
                Bind::Constant(value) => value,
            };
            match value {
                Value::Null => statement.raw_bind_parameter(index, rusqlite::types::Null),
                Value::Bool(value) => statement.raw_bind_parameter(index, i64::from(*value)),
                Value::Integer(value) => statement.raw_bind_parameter(index, value),
                Value::Real(value) => statement.raw_bind_parameter(index, value.get()),
                Value::Text(value) => statement.raw_bind_parameter(index, &**value),
            }
            .map_err(failed)?;
        }
        Ok((statement, program.outputs))
    }
}

fn interrupt_at(db: &mut Connection, deadline: Instant) -> rusqlite::Result<()> {
    db.progress_handler(PROGRESS_OPS, Some(move || Instant::now() >= deadline))
}

/// The connection and the number of SELECTs that its authorizer has seen.
fn open(
    programs: usize,
    time: bool,
    aggregates: Arc<AtomicBool>,
) -> rusqlite::Result<(Connection, Arc<AtomicUsize>)> {
    let mut db = Connection::open_in_memory()?;
    configure_expressions(&db)?;
    db.execute_batch("PRAGMA cache_size=1")?;
    db.set_prepared_statement_cache_capacity(programs);
    if time {
        guard_time(&db)?;
    }
    let selects = Arc::new(AtomicUsize::new(0));
    let seen = selects.clone();
    db.authorizer(Some(move |ctx: AuthContext<'_>| match ctx.action {
        AuthAction::Select => {
            seen.fetch_add(1, Ordering::Relaxed);
            Authorization::Allow
        }
        AuthAction::Function { function_name }
            if aggregates.load(Ordering::Relaxed) && AGGREGATES.contains(&function_name) =>
        {
            Authorization::Allow
        }
        AuthAction::Function { function_name } => match class(function_name) {
            Class::Scalar => Authorization::Allow,
            // Only the guarded functions of `guard_time`, never the built-in ones.
            Class::Time if time => Authorization::Allow,
            _ => Authorization::Deny,
        },
        // The only tables: functions that read only their arguments.
        AuthAction::Read {
            table_name: "json_each" | "json_tree",
            ..
        } if matches!(ctx.database_name, None | Some("main")) => Authorization::Allow,
        _ => Authorization::Deny,
    }))?;
    Ok((db, selects))
}

fn time_functions() -> impl Iterator<Item = &'static str> {
    FUNCTIONS
        .iter()
        .filter(|function| function.1 == Class::Time)
        .map(|function| function.0)
}

fn texts(program: &Program) -> impl Iterator<Item = &String> {
    let texts = program.expressions.iter().chain(&program.filter);
    texts.chain(&program.table)
}

fn has_word(program: &Program, matches: impl Fn(&str) -> bool) -> bool {
    texts(program).flat_map(|text| words(text)).any(matches)
}

fn uses_time(program: &Program) -> bool {
    has_word(program, |word| {
        time_functions().any(|name| word.eq_ignore_ascii_case(name))
    })
}

/// Whether the text, as SQLite reads it up to the first NUL, is one of `words`.
fn is_one_of(text: &[u8], words: &[&str]) -> bool {
    let text = text.split(|byte| *byte == 0).next().unwrap_or_default();
    words
        .iter()
        .any(|word| text.eq_ignore_ascii_case(word.as_bytes()))
}

/// The text constants that make a seed fail. The check of each call is the real one.
fn has_clock_word(program: &Program) -> bool {
    const WORDS: [&str; 3] = ["now", "localtime", "utc"];
    let constant =
        |value: &Value| matches!(value, Value::Text(text) if is_one_of(text.as_bytes(), &WORDS));
    has_word(program, |word| is_one_of(word.as_bytes(), &WORDS))
        || match &program.parameters {
            Parameters::Positional(values) => values.iter().any(constant),
            Parameters::Numbered(entries) => entries.iter().any(|entry| constant(&entry.1)),
        }
}

/// Follows `isDate` of SQLite: whether the call reads the clock or the time zone.
/// It is also true where an invalid argument before such a word gives NULL.
fn reads_the_clock(name: &str, context: &Context<'_>) -> bool {
    let is = |at: usize, words: &[&str]| match context.get_raw(at) {
        ValueRef::Text(text) | ValueRef::Blob(text) => is_one_of(text, words),
        _ => false,
    };
    let null = |at: usize| matches!(context.get_raw(at), ValueRef::Null);
    let now = |at: usize| is(at, &["now", "subsec", "subsecond"]);
    let time = match name {
        "timediff" => return now(0) || (!null(0) && now(1)),
        "strftime" if context.is_empty() || null(0) => return false,
        "strftime" => 1,
        _ => 0,
    };
    if context.len() == time || now(time) {
        return true;
    }
    !null(time)
        && (time.saturating_add(1)..context.len())
            .take_while(|at| !null(*at))
            .any(|at| is(at, &["localtime", "utc"]))
}

fn built_in(
    source: &Mutex<Connection>,
    name: &str,
    context: &Context<'_>,
) -> rusqlite::Result<rusqlite::types::Value> {
    let source = source
        .lock()
        .map_err(|_| function_error("invalid time function state"))?;
    let marks = vec!["?"; context.len()].join(",");
    let mut statement = source.prepare_cached(&format!("SELECT {name}({marks})"))?;
    for (index, at) in (1..).zip(0..context.len()) {
        statement.raw_bind_parameter(index, context.get_raw(at))?;
    }
    let mut rows = statement.raw_query();
    let row = rows
        .next()?
        .ok_or_else(|| function_error("no time function result"))?;
    row.get(0)
}

/// Replaces the date and time functions of `db`: a call that reads the clock or the
/// time zone is an error. A second connection gives the built-in results.
fn guard_time(db: &Connection) -> rusqlite::Result<()> {
    let source = Connection::open_in_memory()?;
    configure_expressions(&source)?;
    source.execute_batch("PRAGMA cache_size=1")?;
    let source = Arc::new(Mutex::new(source));
    let flags = FunctionFlags::SQLITE_UTF8
        | FunctionFlags::SQLITE_DETERMINISTIC
        | FunctionFlags::SQLITE_INNOCUOUS;
    for name in time_functions() {
        let source = Arc::clone(&source);
        // The built-in with two arguments would win over one for any number.
        let arguments = if name == "timediff" { 2 } else { -1 };
        db.create_scalar_function(name, arguments, flags, move |context| {
            if reads_the_clock(name, context) {
                return Err(function_error("time function reads the clock"));
            }
            built_in(&source, name, context)
        })?;
    }
    Ok(())
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| c.is_ascii() && !(c.is_ascii_alphanumeric() || c == '_'))
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Whether an input column in `text` could change what the text gives.
fn loses(program: &Program, text: &str) -> bool {
    let has = |wanted: &dyn Fn(&str) -> bool| words(text).any(wanted);
    let is = |name: &str| has(&|word| word.eq_ignore_ascii_case(name));
    // A replaced aggregate or subquery has no collation, but an input column has BINARY.
    let collation = is("collate") && is(ALIAS);
    // An input column has no JSON subtype, but the value that it replaces can have one.
    // These words read the same from a value with and without a subtype.
    const PLAIN: [&str; 5] = [
        "json_array_length",
        "json_each",
        "json_extract",
        "json_tree",
        "json_type",
    ];
    let subtype = has(&|word| {
        word.eq_ignore_ascii_case("subtype")
            || word
                .get(..4)
                .is_some_and(|start| start.eq_ignore_ascii_case("json"))
                && !PLAIN.iter().any(|plain| word.eq_ignore_ascii_case(plain))
    });
    collation
        || subtype
            && program.inputs.iter().any(|input| {
                matches!(input.affinity, Affinity::None | Affinity::Blob)
                    && input.subtype == Subtype::Unknown
                    && is(&input.name)
            })
}

/// The statement, the statement that probes for an aggregate, and the number of aliases.
fn text(program: &Program) -> Option<(String, String, usize)> {
    let texts = || texts(program);
    let names = program.inputs.iter().flat_map(|i| [&i.alias, &i.name]);
    if texts().chain(names).any(|text| text.contains('\0')) {
        return None;
    }
    if uses_time(program) && has_clock_word(program) {
        return None;
    }
    if texts().any(|text| loses(program, text)) {
        return None;
    }
    let same = |a: &Input, b: &Input| {
        a.alias.eq_ignore_ascii_case(&b.alias) && a.name.eq_ignore_ascii_case(&b.name)
    };
    let mut aliases: Vec<(&str, Vec<Selected>)> = Vec::new();
    for (index, input) in program.inputs.iter().enumerate() {
        if program
            .inputs
            .iter()
            .take(index)
            .any(|other| same(other, input))
        {
            return None;
        }
        let bind = format!("{BIND}{index}");
        let value = match input.affinity {
            Affinity::Integer => format!("CAST({bind} AS INTEGER)"),
            Affinity::Real => format!("CAST({bind} AS REAL)"),
            Affinity::Text => format!("CAST({bind} AS TEXT)"),
            Affinity::Blob | Affinity::None => bind,
        };
        let empty = match input.affinity {
            Affinity::Integer => "CAST(NULL AS INTEGER)",
            Affinity::Real => "CAST(NULL AS REAL)",
            Affinity::Text => "CAST(NULL AS TEXT)",
            Affinity::Blob => "CAST(NULL AS BLOB)",
            Affinity::None => "NULL",
        };
        let name = quote(&input.name);
        let column = (
            format!("{value} AS {name}"),
            format!("{empty} AS {name}"),
            value,
            input.affinity == Affinity::Blob,
        );
        match aliases.iter_mut().find(|alias| alias.0 == input.alias) {
            Some(alias) => alias.1.push(column),
            None => aliases.push((&input.alias, vec![column])),
        }
    }
    let mut sql = program
        .expressions
        .iter()
        .map(|expression| format!("({expression}\n)"))
        .collect::<Vec<_>>()
        .join(", ");
    if sql.is_empty() {
        sql.push('1');
    }
    sql.insert_str(0, "SELECT ");
    let mut count = 0_usize;
    let mut from = Vec::new();
    for (alias, columns) in aliases {
        let join = |part: fn(&Selected) -> &String| {
            let parts: Vec<&str> = columns.iter().map(|column| part(column).as_str()).collect();
            parts.join(", ")
        };
        // A value has no affinity, and a column of a compound query has that of
        // its first arm. A BLOB column keeps the value as it is.
        let select = if columns.iter().any(|column| column.3) {
            count = count.saturating_add(COMPOUND_SELECTS);
            format!(
                "SELECT {} WHERE 0 UNION ALL SELECT {}",
                join(|column| &column.1),
                join(|column| &column.2)
            )
        } else {
            count = count.saturating_add(1);
            format!("SELECT {}", join(|column| &column.0))
        };
        from.push(format!("({select}) AS {}", quote(alias)));
    }
    from.extend(program.table.clone());
    if !from.is_empty() {
        sql = format!("{sql} FROM {}", from.join(", "));
    }
    let probe = format!("{sql} WHERE 0");
    if let Some(filter) = &program.filter {
        // SQLite makes a join of an `EXISTS` over a table that is a term of
        // WHERE, and then does not report its SELECT to the authorizer.
        let each = has_word(program, |word| {
            ["json_each", "json_tree"]
                .iter()
                .any(|name| word.eq_ignore_ascii_case(name))
        });
        let truth = if each { " IS TRUE" } else { "" };
        sql = format!("{sql} WHERE ({filter}\n){truth}");
    }
    Some((sql, probe, count))
}

fn primary(error: &rusqlite::Error) -> Option<i32> {
    match error {
        rusqlite::Error::SqliteFailure(error, _) | rusqlite::Error::SqlInputError { error, .. } => {
            Some(error.extended_code.get() & 0xff)
        }
        _ => None,
    }
}

fn storage(error: rusqlite::Error) -> PrepareError {
    PrepareError::Storage(Box::new(error))
}

fn refused(error: rusqlite::Error) -> PrepareError {
    match primary(&error) {
        Some(ffi::SQLITE_ERROR | ffi::SQLITE_AUTH | ffi::SQLITE_TOOBIG) => PrepareError::Refused,
        None if matches!(error, rusqlite::Error::MultipleStatement) => PrepareError::Refused,
        _ => storage(error),
    }
}

fn failed(error: rusqlite::Error) -> ScalarError {
    match primary(&error) {
        Some(ffi::SQLITE_INTERRUPT) => ScalarError::Deadline,
        Some(ffi::SQLITE_TOOBIG) => ScalarError::Budget,
        Some(
            ffi::SQLITE_ERROR
            | ffi::SQLITE_MISMATCH
            | ffi::SQLITE_RANGE
            | ffi::SQLITE_CONSTRAINT
            | ffi::SQLITE_AUTH,
        ) => ScalarError::Evaluation,
        _ => ScalarError::Storage(Box::new(error)),
    }
}

#[cfg(test)]
#[allow(
    clippy::arithmetic_side_effects,
    clippy::unwrap_used,
    reason = "test code"
)]
mod tests {
    use std::{collections::BTreeSet, fs::File, os::fd::AsFd, path::Path, time::Duration};

    use ko_sys::{
        pid::{Exit, Waited},
        spawn::{self, Env},
    };
    use ko_wire::protocol::{
        decode,
        tools::{EnrollmentSecret, ServiceName},
    };

    use super::super::super::configure;
    use super::super::{Definition, QueryContext, define, query::Projection};
    use super::*;
    use crate::{
        ivm_plan::{ColumnSpec, Kind, SourceSpec},
        storage::tests::Project,
    };

    fn later() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    fn text_value(text: &str) -> Value {
        Value::Text(text.into())
    }

    /// `alias.name` with its affinity: `i` Integer, `t` Text, `n` None.
    fn inputs(list: &[&str]) -> Vec<Input> {
        list.iter()
            .map(|input| {
                let (path, affinity) = input.split_once(':').unwrap();
                let (alias, name) = path.split_once('.').unwrap();
                Input {
                    subtype: Subtype::Unknown,
                    alias: alias.into(),
                    name: name.into(),
                    affinity: match affinity {
                        "i" => Affinity::Integer,
                        "t" => Affinity::Text,
                        "b" => Affinity::Blob,
                        _ => Affinity::None,
                    },
                }
            })
            .collect()
    }

    fn program(expressions: &[&str], filter: Option<&str>, names: &[&str]) -> Program {
        Program {
            expressions: expressions.iter().map(|e| (*e).to_owned()).collect(),
            filter: filter.map(str::to_owned),
            table: None,
            inputs: inputs(names),
            parameters: Parameters::Positional(Vec::new()),
            queries: 0,
        }
    }

    fn each(expressions: &[&str], filter: Option<&str>, queries: usize) -> Program {
        Program {
            queries,
            ..program(expressions, filter, &["t.a:t"])
        }
    }

    #[test]
    fn the_only_table_is_json_each() {
        let has = "EXISTS (SELECT 1 FROM json_each(\"t\".\"a\") WHERE value = 'x')";
        let inside = "'x' IN (SELECT value FROM json_each(\"t\".\"a\"))";
        for accepted in [
            each(&[has], None, 1),
            each(&[], Some(has), 1),
            each(&[], Some(&format!("({has}) AND ({inside})")), 2),
            each(&[has, inside], Some(has), 3),
        ] {
            let mut evaluator = Evaluator::new(&[accepted], later()).unwrap();
            assert!(
                run(&mut evaluator, &[text_value(r#"["x"]"#)])
                    .unwrap()
                    .is_some()
            );
        }
        let other = |from: &str| format!("EXISTS (SELECT 1 FROM {from})");
        let two = format!("{has} AND (SELECT 1)");
        for refused in [
            each(&[has], None, 0),
            each(&[], Some(has), 0),
            each(&[&two], None, 1),
            each(&[], Some(&two), 1),
            each(&[&other("jsonb_each(\"t\".\"a\")")], None, 1),
            each(&[&other("sqlite_schema")], None, 1),
            each(&[&other("pragma_function_list")], None, 1),
        ] {
            let result = Evaluator::new(std::slice::from_ref(&refused), later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{refused:?}");
        }
    }

    /// A computed input of a table function needs no subtype.
    #[test]
    fn a_function_over_a_list_reads_an_input_with_and_without_a_subtype_alike() {
        let db = Connection::open_in_memory().unwrap();
        for function in ["json_each", "json_tree"] {
            let of = |list: &str| {
                format!(
                    "(SELECT group_concat(key || ':' || value || ':' || type) FROM {function}({list}))"
                )
            };
            let computed = Program {
                expressions: vec![of("\"koapp_ivm\".\"v0\"")],
                queries: 1,
                ..program(&[], None, &["koapp_ivm.v0:n"])
            };
            let mut evaluator = Evaluator::new(&[computed], later()).unwrap();
            for list in ["[1,\"a\",[2]]", "{\"a\":{\"b\":null}}", "5", "\"a\""] {
                let subtyped: Option<String> = db
                    .query_row(&format!("SELECT {}", of("json(?1)")), [list], |row| {
                        row.get(0)
                    })
                    .unwrap();
                let read = run(&mut evaluator, &[text_value(list)]).unwrap().unwrap();
                assert_eq!(
                    read,
                    [subtyped.map_or(Value::Null, |text| Value::Text(text.into()))],
                    "{function} {list}"
                );
            }
        }
    }

    #[test]
    fn a_function_that_reads_json_takes_an_input_with_and_without_a_subtype_alike() {
        let db = Connection::open_in_memory().unwrap();
        let values = [
            "[1,\"a\",[2]]",
            "{\"a\":[1,{\"a\":2}]}",
            "[]",
            "{}",
            "5",
            "1.5",
            "1e+300",
            "true",
            "null",
            "\"a\"",
            "\"[1]\"",
        ];
        for call in [
            "json_type({})",
            "json_type({}, '$.a')",
            "json_type({}, '$[0]')",
            "json_array_length({})",
            "json_array_length({}, '$.a')",
            "json_extract({}, '$')",
            "json_extract({}, '$.a')",
            "json_extract({}, '$[0]')",
            "json_extract({}, '$.a', '$[0]')",
        ] {
            let of = |value: &str| format!("quote({})", call.replace("{}", value));
            for name in ["koapp_ivm.v0:n", "koapp_ivm.v0:b"] {
                let computed = program(&[&of("\"koapp_ivm\".\"v0\"")], None, &[name]);
                let mut evaluator = Evaluator::new(&[computed], later()).unwrap();
                for value in values {
                    let subtyped: String = db
                        .query_row(&format!("SELECT {}", of("json(?1)")), [value], |row| {
                            row.get(0)
                        })
                        .unwrap();
                    let read = run(&mut evaluator, &[text_value(value)]).unwrap().unwrap();
                    assert_eq!(read, [text_value(&subtyped)], "{call} {value}");
                }
            }
        }
        for kept in ["json_array({})", "json_quote({})", "json_set({}, '$.b', 1)"] {
            let computed = program(
                &[&kept.replace("{}", "\"koapp_ivm\".\"v0\"")],
                None,
                &["koapp_ivm.v0:n"],
            );
            let result = Evaluator::new(&[computed], later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{kept}");
        }
    }

    #[test]
    fn a_subquery_takes_only_the_named_aggregates() {
        let of = |output: &str| format!("(SELECT {output} FROM json_each(\"t\".\"a\"))");
        for output in [
            "count(*)",
            "sum(value)",
            "total(value)",
            "avg(value)",
            "min(value)",
            "max(value)",
            "group_concat(value, ',' ORDER BY value)",
            "string_agg(value, ',')",
            "json_group_array(value)",
            "json_group_object(key, value)",
        ] {
            let program = each(&[&of(output)], None, 1);
            let mut evaluator = Evaluator::new(&[program], later()).unwrap();
            assert!(
                run(&mut evaluator, &[text_value("[1,2]")])
                    .unwrap()
                    .is_some(),
                "{output}"
            );
        }
        let tree = "(SELECT count(*) FROM json_tree(\"t\".\"a\"))";
        assert!(Evaluator::new(&[each(&[tree], None, 1)], later()).is_ok());
        let joined = "(SELECT count(*) FROM json_each(\"t\".\"a\") x, json_each(\"t\".\"a\") y)";
        assert!(Evaluator::new(&[each(&[], Some(joined), 1)], later()).is_ok());
        for refused in [
            // No subquery of the program.
            each(&[&of("count(*)")], None, 0),
            each(&["group_concat(\"t\".\"a\")"], None, 0),
            // An aggregate outside of the subquery, also beside one.
            each(&["count(*)", &of("count(*)")], None, 1),
            each(&["group_concat(\"t\".\"a\")", &of("1")], None, 1),
            each(&[&of("max(\"t\".\"a\")")], None, 1),
            // Not named.
            each(&[&of("jsonb_group_array(value)")], None, 1),
            each(&[&of("median(value)")], None, 1),
            each(&[&of("sum(value) OVER ()")], None, 1),
        ] {
            let result = Evaluator::new(std::slice::from_ref(&refused), later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{refused:?}");
        }
    }

    fn table_program(expressions: &[&str], table: &str, names: &[&str]) -> Program {
        Program {
            table: Some(format!("{table} AS \"koapp_ivm_each\"")),
            ..program(expressions, None, names)
        }
    }

    fn all_rows(
        evaluator: &mut Evaluator,
        args: &[Value],
        budget: &mut usize,
    ) -> Result<Vec<Vec<Value>>, ScalarError> {
        let args = args.iter().collect::<Vec<_>>();
        evaluator.rows(0, &args, budget)
    }

    #[test]
    fn a_table_function_gives_its_rows_within_the_budget() {
        let program = table_program(
            &["\"koapp_ivm_each\".\"key\"", "\"koapp_ivm_each\".\"value\""],
            "json_each(\"t\".\"a\")",
            &["t.a:t"],
        );
        let mut evaluator = Evaluator::new(&[program], later()).unwrap();
        let mut budget = usize::MAX;
        let found = all_rows(&mut evaluator, &[text_value(r#"["x",2]"#)], &mut budget).unwrap();
        assert_eq!(
            found,
            [
                vec![Value::Integer(0), text_value("x")],
                vec![Value::Integer(1), Value::Integer(2)],
            ]
        );
        let none = all_rows(&mut evaluator, &[Value::Null], &mut budget).unwrap();
        assert_eq!(none, Vec::<Vec<Value>>::new());
        // Two rows of two cells, one of them a text of one byte.
        let mut left = 10_000;
        all_rows(&mut evaluator, &[text_value(r#"["x",2]"#)], &mut left).unwrap();
        assert_eq!(
            10_000 - left,
            2 * ROW_BYTES + 4 * size_of::<Value>() + 1 + TEXT_BYTES
        );
        let long = text_value(&format!("[{}0]", "0,".repeat(1000)));
        let mut small = 10_000;
        assert!(matches!(
            all_rows(&mut evaluator, std::slice::from_ref(&long), &mut small),
            Err(ScalarError::Budget)
        ));
        assert!(matches!(
            all_rows(&mut evaluator, &[text_value("[")], &mut budget),
            Err(ScalarError::Evaluation)
        ));
        // A program of the other kind gives no rows, and this one no value.
        let mut out = Vec::new();
        assert!(matches!(
            evaluator.eval(0, &[&long], &mut budget, &mut out),
            Err(ScalarError::Storage(_))
        ));
    }

    #[test]
    fn a_long_list_in_from_stops_at_the_deadline() {
        let program = table_program(
            &["\"koapp_ivm_each\".\"key\""],
            "json_each(\"t\".\"a\")",
            &["t.a:t"],
        );
        let mut evaluator = Evaluator::new(&[program], later()).unwrap();
        let list = text_value(&format!("[{}0]", "0,".repeat(2_000_000)));
        evaluator.set_deadline(Instant::now() + Duration::from_millis(5));
        assert!(matches!(
            all_rows(&mut evaluator, &[list], &mut usize::MAX.clone()),
            Err(ScalarError::Deadline)
        ));
    }

    #[test]
    fn a_table_function_is_only_the_one_after_the_inputs() {
        let key = "\"koapp_ivm_each\".\"key\"";
        for table in [
            "jsonb_each('[]')",
            "sqlite_schema",
            "pragma_function_list",
            "json_each((SELECT 1))",
        ] {
            let refused = table_program(&[key], table, &[]);
            let result = Evaluator::new(&[refused], later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{table}");
        }
        let inside = program(&["(SELECT key FROM json_each('[1]'))"], None, &[]);
        assert!(matches!(
            Evaluator::new(&[inside], later()),
            Err(PrepareError::Refused)
        ));
        let subtype = table_program(
            &["json_array(\"j\".\"value\")"],
            "json_each('[]')",
            &["j.value:b"],
        );
        assert!(matches!(
            Evaluator::new(&[subtype], later()),
            Err(PrepareError::Refused)
        ));
    }

    /// A column of `json_each` converts nothing, so a BLOB input has no affinity
    /// against a TEXT one and keeps its value.
    #[test]
    fn a_blob_input_compares_as_a_column_of_json_each() {
        let comparison = program(
            &[
                "\"j\".\"value\"",
                "\"j\".\"value\" = \"t\".\"a\"",
                "typeof(\"j\".\"value\")",
            ],
            None,
            &["j.value:b", "t.a:t"],
        );
        let mut evaluator = Evaluator::new(&[comparison], later()).unwrap();
        let real = |value: f64| Value::Real(Real::new(value).unwrap());
        for value in [
            Value::Null,
            Value::Integer(1),
            Value::Integer(i64::MAX),
            real(1.0),
            real(-0.0),
            real(1e300),
            real(0.1 + 0.2),
            text_value("1"),
            text_value("a\0b"),
            text_value("it's \"q\""),
            text_value("[1]"),
        ] {
            let found = run(&mut evaluator, &[value.clone(), text_value("1")])
                .unwrap()
                .unwrap();
            let equal = match value {
                Value::Null => Value::Null,
                ref other => Value::Integer(i64::from(*other == text_value("1"))),
            };
            assert_eq!(found[..2], [value.clone(), equal]);
            let kind = match value {
                Value::Null => "null",
                Value::Integer(_) | Value::Bool(_) => "integer",
                Value::Real(_) => "real",
                Value::Text(_) => "text",
            };
            assert_eq!(found[2], text_value(kind));
        }
    }

    #[test]
    fn a_long_list_stops_at_the_deadline() {
        let long = "(SELECT count(*) FROM json_each(\"t\".\"a\") x, json_each(\"t\".\"a\") y)";
        let mut evaluator = Evaluator::new(&[each(&[long], None, 1)], later()).unwrap();
        evaluator.set_deadline(Instant::now() + Duration::from_millis(5));
        assert!(matches!(
            run(
                &mut evaluator,
                &[text_value(&format!("[{}0]", "0,".repeat(100_000)))]
            ),
            Err(ScalarError::Deadline)
        ));
    }

    #[test]
    fn a_long_list_in_exists_stops_at_the_deadline() {
        let has = "EXISTS (SELECT 1 FROM json_each(\"t\".\"a\") WHERE value = 'x')";
        let mut evaluator = Evaluator::new(&[each(&[has], None, 1)], later()).unwrap();
        let list = text_value(&format!("[{}0]", "0,".repeat(2_000_000)));
        evaluator.set_deadline(Instant::now() + Duration::from_millis(5));
        assert!(matches!(
            run(&mut evaluator, &[list]),
            Err(ScalarError::Deadline)
        ));
    }

    fn run(evaluator: &mut Evaluator, args: &[Value]) -> Result<Option<Vec<Value>>, ScalarError> {
        let mut out = Vec::new();
        let args = args.iter().collect::<Vec<_>>();
        let mut budget = usize::MAX;
        evaluator
            .eval(0, &args, &mut budget, &mut out)
            .map(|kept| kept.then_some(out))
    }

    fn table() -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        configure(&mut db, File::open("/dev/urandom").unwrap()).unwrap();
        for table in ["t", "u"] {
            db.execute_batch(&format!(
                "CREATE TABLE {table} (id TEXT, label TEXT, amount INTEGER, flag INT) STRICT"
            ))
            .unwrap();
        }
        db
    }

    fn sql_value(value: &Value) -> rusqlite::types::Value {
        use rusqlite::types::Value as Sql;
        match value {
            Value::Null => Sql::Null,
            Value::Bool(value) => Sql::Integer(i64::from(*value)),
            Value::Integer(value) => Sql::Integer(*value),
            Value::Real(value) => Sql::Real(value.get()),
            Value::Text(value) => Sql::Text(value.to_string()),
        }
    }

    /// The control result, with `None` for no row and `Err` for an SQLite error.
    fn control(
        db: &Connection,
        sql: &str,
        parameters: &Parameters,
    ) -> Result<Option<Vec<Value>>, ()> {
        let mut statement = db.prepare(sql).unwrap();
        match parameters {
            Parameters::Positional(values) => {
                for (index, value) in (1..).zip(values) {
                    statement
                        .raw_bind_parameter(index, sql_value(value))
                        .unwrap();
                }
            }
            Parameters::Numbered(entries) => {
                for (number, value) in entries {
                    let index = statement
                        .parameter_index(&format!("${}", number + 1))
                        .unwrap()
                        .unwrap();
                    statement
                        .raw_bind_parameter(index, sql_value(value))
                        .unwrap();
                }
            }
        }
        let columns = statement.column_count();
        let mut rows = statement.raw_query();
        let row = rows.next().map_err(drop)?;
        Ok(row.map(|row| {
            (0..columns)
                .map(|column| match row.get_ref(column).unwrap() {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(value) => Value::Integer(value),
                    ValueRef::Real(value) => Value::Real(Real::new(value).unwrap()),
                    ValueRef::Text(value) => text_value(std::str::from_utf8(value).unwrap()),
                    ValueRef::Blob(_) => unreachable!(),
                })
                .collect()
        }))
    }

    fn rows() -> Vec<[Value; 4]> {
        [
            (
                Some("018f47a0-0000-7000-8000-00000000000A"),
                Some("alpha"),
                Some(5),
                Some(true),
            ),
            (
                Some("2025-01-02T03:04:05+02:30"),
                Some("A"),
                Some(0),
                Some(false),
            ),
            (Some("bad"), Some("{bad"), Some(i64::MIN), None),
            (None, Some(r#"{"x":"5"}"#), None, Some(true)),
            (None, None, Some(-3), None),
        ]
        .map(|(id, label, amount, flag)| {
            [
                id.map_or(Value::Null, text_value),
                label.map_or(Value::Null, text_value),
                amount.map_or(Value::Null, Value::Integer),
                flag.map_or(Value::Null, Value::Bool),
            ]
        })
        .into()
    }

    const COLUMNS: [&str; 4] = ["t.id:t", "t.label:t", "t.amount:i", "t.flag:i"];

    fn positional(values: &[Value]) -> Parameters {
        Parameters::Positional(values.to_vec())
    }

    #[test]
    fn gives_the_results_and_errors_of_a_strict_table() {
        let db = table();
        let cases: &[(&[&str], Option<&str>, Parameters)] = &[
            (
                &[
                    r#""t"."label" = 'A'"#,
                    r#""t"."amount" = '5'"#,
                    r#""t"."flag""#,
                ],
                None,
                positional(&[]),
            ),
            (&[r#"to_uuid("t"."id")"#], None, positional(&[])),
            (&[r#"to_timestamp("t"."id")"#], None, positional(&[])),
            (&[r#"abs("t"."amount")"#], None, positional(&[])),
            (
                &[r#"json_extract("t"."label", '$.x')"#],
                None,
                positional(&[]),
            ),
            (&[], Some(r#""t"."amount" > 0"#), positional(&[])),
            (
                &[r#"json_extract("t"."label", '$.x') -- c"#],
                Some(r#""t"."label" <> '{bad' -- c"#),
                positional(&[]),
            ),
            (
                &[r#"coalesce("t"."label", ?)"#, r#""t"."amount" + ?"#],
                Some(r#""t"."amount" IS NOT ?"#),
                positional(&[text_value("z"), Value::Integer(1), Value::Integer(0)]),
            ),
            (
                &[r#""t"."amount" + $2"#, "$2 || $1", "$1 IS NULL"],
                Some(r#""t"."label" IS NOT $1"#),
                Parameters::Numbered(vec![(1, Value::Integer(7)), (0, text_value("A"))]),
            ),
            (&["1 + 1", "'x'"], None, positional(&[])),
        ];
        for (expressions, filter, parameters) in cases {
            let mut scalar = program(expressions, *filter, &COLUMNS);
            scalar.parameters = parameters.clone();
            let mut evaluator = Evaluator::new(&[scalar], later()).unwrap();
            let list = if expressions.is_empty() {
                "1".to_owned()
            } else {
                expressions
                    .iter()
                    .map(|e| format!("{e}\n"))
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            let filter = filter.map_or(String::new(), |f| format!("WHERE {f}\n"));
            let sql = format!("SELECT {list} FROM t AS t {filter}");
            for row in rows() {
                db.execute_batch("DELETE FROM t").unwrap();
                db.execute(
                    "INSERT INTO t VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params_from_iter(row.iter().map(sql_value)),
                )
                .unwrap();
                let mut expected = control(&db, &sql, parameters);
                if expressions.is_empty() {
                    expected = expected.map(|row| row.map(|_| Vec::new()));
                }
                let actual = run(&mut evaluator, &row).map_err(|error| {
                    assert!(matches!(error, ScalarError::Evaluation), "{sql}: {error}");
                });
                assert_eq!(actual, expected, "{sql} {row:?}");
            }
        }
    }

    #[test]
    fn a_real_input_compares_as_a_strict_real_column() {
        let expressions = [
            "score = '5'",
            "'5.0' = score",
            "score IN ('5', '1.5')",
            "max(score, '3')",
            "score || ''",
            "typeof(score)",
            "score / 2",
        ];
        let program = Program {
            expressions: expressions.map(str::to_owned).into(),
            filter: None,
            table: None,
            inputs: vec![Input {
                alias: "t".into(),
                name: "score".into(),
                affinity: Affinity::Real,
                subtype: Subtype::Unknown,
            }],
            parameters: Parameters::Positional(Vec::new()),
            queries: 0,
        };
        let mut evaluator = Evaluator::new(&[program], later()).unwrap();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t (score REAL) STRICT")
            .unwrap();
        for score in [Some(5.0), Some(1.5), Some(-2.25), Some(1e300), None] {
            db.execute("DELETE FROM t", []).unwrap();
            db.execute("INSERT INTO t VALUES (?)", [score]).unwrap();
            let expected = db
                .query_row(
                    &format!("SELECT {} FROM t", expressions.join(", ")),
                    [],
                    |row| {
                        (0..expressions.len())
                            .map(|at| row.get::<_, rusqlite::types::Value>(at))
                            .collect::<Result<Vec<_>, _>>()
                    },
                )
                .unwrap();
            let input = score.map_or(Value::Null, |score| Value::Real(Real::new(score).unwrap()));
            let values = run(&mut evaluator, &[input]).unwrap().unwrap();
            assert_eq!(
                values.iter().map(sql_value).collect::<Vec<_>>(),
                expected,
                "{score:?}"
            );
        }
    }

    #[test]
    fn joins_aliases_and_replaced_spans() {
        let db = table();
        db.execute_batch(
            "INSERT INTO t VALUES ('k', 'a', 5, 1); INSERT INTO u VALUES ('k', 'A', 6, 0)",
        )
        .unwrap();
        let joined = [
            r#""o"."label" = "c"."label""#,
            r#"coalesce("c"."amount", "o"."amount")"#,
        ];
        let names = ["o.label:t", "c.label:t", "o.amount:i", "c.amount:i"];
        let mut evaluator = Evaluator::new(&[program(&joined, None, &names)], later()).unwrap();
        let a = text_value("a");
        for (on, other) in [
            (1, [text_value("A"), Value::Integer(6)]),
            (0, [Value::Null, Value::Null]),
        ] {
            let [label, amount] = other;
            let args = [a.clone(), label, Value::Integer(5), amount];
            let sql = format!(
                "SELECT {} FROM t AS o LEFT JOIN u AS c ON {on}",
                joined.join(", ")
            );
            assert_eq!(
                run(&mut evaluator, &args).unwrap(),
                control(&db, &sql, &positional(&[])).unwrap()
            );
        }
        for span in ["max(amount)", "count(*)", "(SELECT max(label) FROM t)"] {
            let value = control(&db, &format!("SELECT {span} FROM t"), &positional(&[]))
                .unwrap()
                .unwrap();
            let around = |x: &str| format!("{x} = '5'");
            let replaced = around(r#""koapp_ivm"."v0""#);
            let mut evaluator = Evaluator::new(
                &[program(
                    &[&replaced, r#"typeof("koapp_ivm"."v0")"#],
                    None,
                    &["koapp_ivm.v0:n"],
                )],
                later(),
            )
            .unwrap();
            let sql = format!("SELECT {}, typeof({span}) FROM t", around(span));
            assert_eq!(
                run(&mut evaluator, &value).unwrap(),
                control(&db, &sql, &positional(&[])).unwrap(),
                "{span}"
            );
        }
    }

    #[test]
    fn refuses_what_is_not_one_scalar_row() {
        let names = ["t.a:i"];
        let refused: &[(&[&str], Option<&str>, &[&str])] = &[
            (&["1\0"], None, &names),
            (&["1, 2"], None, &names),
            (&["1); SELECT (2"], None, &[]),
            (&["1) /*"], None, &names),
            (&["1) /*"], Some("0"), &[]),
            (&["1) /*"], None, &[]),
            (&["EXPLAIN SELECT 1"], None, &[]),
            (&["(SELECT 1)"], None, &names),
            (&["1 IN (SELECT 1)"], None, &names),
            (&["EXISTS (SELECT 1)"], None, &[]),
            (&["(VALUES (1))"], None, &names),
            (&["1 IN (VALUES (1))"], None, &names),
            (&["main.t.a"], None, &names),
            (&["count(*)"], None, &names),
            (&["sum(\"t\".\"a\")"], None, &names),
            (&["max(\"t\".\"a\")"], None, &names),
            (&["min(1) + 1"], None, &[]),
            (&["1"], Some("max(\"t\".\"a\")"), &names),
            (&["random()"], None, &names),
            (&["CURRENT_TIME"], None, &names),
            (&["gen_random_uuid()"], None, &names),
            (&["max(\"t\".\"a\") OVER ()"], None, &names),
            (&["max(1) oVeR ()"], None, &[]),
            (&["max(\"t\".\"a\")OVER()"], None, &names),
            (&["max(\"t\".\"a\") OVER /* c */ ()"], None, &names),
            (&["max(\"t\".\"a\") OVER w"], None, &names),
            (&["json_array(\"t\".\"a\")"], None, &["t.a:n"]),
            (&["JSONB(\"koapp_ivm\".\"v0\")"], None, &["koapp_ivm.v0:n"]),
            (
                &["1"],
                Some("subtype(\"koapp_ivm\".\"v0\")"),
                &["koapp_ivm.v0:n"],
            ),
            (&["rowid"], None, &names),
            (&["\"t\".\"rowid\""], None, &names),
            (&["\"missing\""], None, &names),
            (&["?1"], None, &names),
            (&["@x"], None, &names),
            (&[":x"], None, &names),
            (&["?"], None, &names),
            (&["$1"], None, &names),
            (&[":koapp_ivm_1"], None, &names),
            (&["1"], None, &["t.a:i", "T.A:t"]),
            (
                &["nullif(\"koapp_ivm\".\"v0\", 'a' CoLLaTe NOCASE)"],
                None,
                &["koapp_ivm.v0:n"],
            ),
        ];
        for (expressions, filter, names) in refused {
            let result = Evaluator::new(&[program(expressions, *filter, names)], later());
            assert!(
                matches!(result, Err(PrepareError::Refused)),
                "{expressions:?} {filter:?} {names:?}: {result:?}"
            );
        }
        let mut wrong_parameters = [
            program(&["?"], None, &[]),
            program(&["1"], None, &[]),
            program(&["$1"], None, &[]),
            program(&["$1"], None, &[]),
        ];
        let values = [
            positional(&[Value::Null, Value::Null]),
            positional(&[Value::Null]),
            Parameters::Numbered(vec![(1, Value::Null)]),
            Parameters::Numbered(vec![(0, Value::Null), (1, Value::Null)]),
        ];
        for (scalar, parameters) in wrong_parameters.iter_mut().zip(values) {
            scalar.parameters = parameters;
            let result = Evaluator::new(std::slice::from_ref(scalar), later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{scalar:?}");
        }
        assert!(matches!(
            Evaluator::new(&[], later()),
            Err(PrepareError::Refused)
        ));
        // SQLite's own limits of columns and of expression depth.
        let deep = "1 + ".repeat(1500) + "1";
        for expressions in [vec!["1"; 2001], vec![deep.as_str()]] {
            let result = Evaluator::new(&[program(&expressions, None, &[])], later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{result:?}");
        }
        for (name, class) in FUNCTIONS {
            if *class != Class::Volatile {
                continue;
            }
            let call = match *name {
                "current_date" | "current_time" | "current_timestamp" => (*name).to_owned(),
                "randomblob" => "randomblob(1)".to_owned(),
                "new_id" => "new_id('a')".to_owned(),
                "strftime" => "strftime('%s')".to_owned(),
                "timediff" => "timediff('now', 'now')".to_owned(),
                _ => format!("{name}()"),
            };
            let result = Evaluator::new(&[program(&[&call], None, &[])], later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{call}");
        }
        let mut constant = program(&["?"], None, &[]);
        for (length, accepted) in [(16 * 1024 * 1024, true), (16 * 1024 * 1024 + 1, false)] {
            constant.parameters = positional(&[text_value(&"a".repeat(length))]);
            let result = Evaluator::new(std::slice::from_ref(&constant), later());
            match result {
                Ok(evaluator) => {
                    assert!(accepted && evaluator.retained_bytes() > CONNECTION_BYTES + length);
                }
                Err(error) => assert!(!accepted && matches!(error, PrepareError::Refused)),
            }
        }
        let same = program(&["max(1, 2)", "'collate'"], None, &["t.a:i"]);
        Evaluator::new(&[same.clone(), same], later()).unwrap();
        let words = program(
            &[
                r#""t"."overdue" || 'discover'"#,
                r#"json_extract("t"."doc", '$.x')"#,
            ],
            None,
            &["t.overdue:t", "t.doc:t"],
        );
        let collated = program(
            &[r#""koapp_ivm"."collated""#],
            None,
            &["koapp_ivm.collated:n"],
        );
        Evaluator::new(&[words, collated], later()).unwrap();
    }

    #[test]
    fn collate_and_json_count_for_each_expression_apart() {
        fn accepted(expressions: &[&str], filter: Option<&str>) -> bool {
            text(&program(expressions, filter, &["t.a:t", "koapp_ivm.v0:n"])).is_some()
        }
        for (other, span) in [
            (r#"json_valid("t"."a")"#, r#""koapp_ivm"."v0" + 1"#),
            (r#""t"."a" = 'a' COLLATE NOCASE"#, r#"KOAPP_IVM.V0 + 1"#),
        ] {
            assert!(accepted(&[other, span], None), "{other} {span}");
            assert!(accepted(&[other], Some(span)), "{other} {span}");
            assert!(accepted(&[span], Some(other)), "{other} {span}");
            let both = format!("({other}) + ({span})");
            assert!(!accepted(&[&both], None), "{both}");
            assert!(!accepted(&["1"], Some(&both)), "{both}");
        }
        for both in [
            r#""json_quote"(koapp_ivm.v0)"#,
            r#"[JSON_QUOTE]("KOAPP_IVM"."v0")"#,
            r#"subtype("koapp_ivm"."v0")"#,
        ] {
            assert!(!accepted(&[both], None), "{both}");
        }
    }

    /// What the bundled SQLite does. `COLLATE` with a replaced span is refused in any case.
    #[test]
    fn collation_differs_between_a_span_and_an_input_column() {
        let db = table();
        db.execute_batch("INSERT INTO t VALUES (NULL, 'A', NULL, NULL)")
            .unwrap();
        for span in ["max(label)", "(SELECT label FROM t)"] {
            let differs = [
                "nullif(@, 'a' COLLATE NOCASE)",
                "max(@, 'a' COLLATE NOCASE)",
                "@ IN ('a' COLLATE NOCASE)",
            ]
            .map(|around| {
                let original = format!("SELECT {} FROM t", around.replace('@', span));
                let column = format!(
                    "SELECT {} FROM (SELECT CAST('A' AS TEXT) AS x)",
                    around.replace('@', "x")
                );
                control(&db, &original, &positional(&[])) != control(&db, &column, &positional(&[]))
            });
            // A single element `IN` does not differ.
            assert_eq!(differs, [true, true, false], "{span}");
        }
    }

    /// What the bundled SQLite does with a JSON subtype, which an input column does not have.
    #[test]
    fn a_json_subtype_is_lost_in_an_input_column() {
        let db = table();
        db.execute_batch(r#"INSERT INTO t VALUES (NULL, '{"x":1}', NULL, NULL)"#)
            .unwrap();
        let differs = |span: &str, around: &str, input: &str| {
            let value = control(&db, &format!("SELECT {span} FROM t"), &positional(&[]))
                .unwrap()
                .unwrap();
            let original = format!("SELECT {} FROM t", around.replace('@', span));
            let column = format!(
                "SELECT {} FROM (SELECT {input} AS x)",
                around.replace('@', "x")
            );
            control(&db, &original, &positional(&[])) != control(&db, &column, &positional(&value))
        };
        for (span, around) in [
            ("json_group_array(label)", "json_array(@)"),
            ("max(json(label))", "json_object('k', @)"),
        ] {
            for input in ["?1", "CAST(?1 AS TEXT)"] {
                assert!(differs(span, around, input), "{span} {around}");
            }
        }
        // A scalar subquery loses the subtype, and a stored column has none.
        for (span, around) in [
            ("(SELECT json(label) FROM t)", "json_array(@)"),
            ("(SELECT json(label) FROM t)", "subtype(@)"),
            ("(SELECT CAST(json(label) AS TEXT) FROM t)", "json_array(@)"),
            ("(SELECT label FROM t)", "json_array(@)"),
        ] {
            assert!(
                !differs(span, around, "CAST(?1 AS TEXT)"),
                "{span} {around}"
            );
        }
        // A derived column has lost the subtype already.
        let derived = "SELECT json_array(x) FROM (SELECT json(label) AS x FROM t)";
        let stored = "SELECT json_array(label) FROM t";
        assert_eq!(
            control(&db, derived, &positional(&[])),
            control(&db, stored, &positional(&[]))
        );
    }

    #[test]
    fn an_error_leaves_the_output_and_the_budget() {
        let big = text_value(&"a".repeat(1024 * 1024));
        let cases: &[(&str, Value, usize, &str)] = &[
            (
                "\"t\".\"a\"",
                text_value("abc"),
                size_of::<Value>() * 2 + 2,
                "Budget",
            ),
            (
                "abs(-9223372036854775807 - \"t\".\"a\")",
                Value::Integer(1),
                usize::MAX,
                "Evaluation",
            ),
            ("x'00'", Value::Null, usize::MAX, "Evaluation"),
            (
                "\"t\".\"a\" * 1e308",
                Value::Integer(10),
                usize::MAX,
                "Evaluation",
            ),
            ("CAST(x'ff' AS TEXT)", Value::Null, usize::MAX, "Evaluation"),
            (
                "replace(\"t\".\"a\", 'a', 'aaaaaaaaaaaaaaaaaaaa')",
                big.clone(),
                usize::MAX,
                "Budget",
            ),
        ];
        for (expression, arg, budget, expected) in cases {
            let scalar = program(&["1", expression], None, &["t.a:n"]);
            let mut evaluator = Evaluator::new(&[scalar], later()).unwrap();
            let mut left = *budget;
            let mut out = vec![Value::Bool(true)];
            let Err(error) = evaluator.eval(0, &[arg], &mut left, &mut out) else {
                unreachable!("{expression} succeeded");
            };
            assert_eq!(
                format!("{error:?}").split('(').next(),
                Some(*expected),
                "{expression}"
            );
            assert_eq!(
                (left, out),
                (*budget, vec![Value::Bool(true)]),
                "{expression}"
            );
        }
        let mut evaluator = Evaluator::new(&[program(&["1"], None, &["t.a:t"])], later()).unwrap();
        assert!(matches!(
            run(&mut evaluator, &[]),
            Err(ScalarError::Storage(_))
        ));
    }

    #[test]
    fn stops_at_the_deadline() {
        let long = format!("\"t\".\"a\"{}", " + 1".repeat(200));
        let mut evaluator =
            Evaluator::new(&[program(&[&long], None, &["t.a:i"])], later()).unwrap();
        let args = [Value::Integer(1)];
        evaluator.set_deadline(Instant::now());
        assert!(matches!(
            run(&mut evaluator, &args),
            Err(ScalarError::Deadline)
        ));
        // Only the progress handler has the past deadline now.
        evaluator.deadline = later();
        assert!(matches!(
            run(&mut evaluator, &args),
            Err(ScalarError::Deadline)
        ));
        evaluator.set_deadline(later());
        assert!(run(&mut evaluator, &args).unwrap().is_some());
        assert!(evaluator.retained_bytes() > CONNECTION_BYTES + STATEMENT_BYTES);
    }

    #[test]
    fn runs_between_probes_under_the_storage_authorizer() {
        const ITEM: &str = r#"{"name":"item","schema":{"type":"object","additionalProperties":false,
            "properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#;
        let project = Project::new();
        let mut db = project.open();
        let service = db
            .enroll(
                &ServiceName::try_from("sales".to_owned()).unwrap(),
                &EnrollmentSecret::try_from("1".repeat(64)).unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let definition: Definition = decode(ITEM.as_bytes()).unwrap();
        db.store
            .transaction(Duration::from_secs(8), |tx| {
                define(tx, &service, &definition)
            })
            .unwrap();
        let mut evaluator =
            Evaluator::new(&[program(&["\"t\".\"a\" + 1"], None, &["t.a:i"])], later()).unwrap();
        let source = SourceSpec {
            name: "sales.item".into(),
            columns: vec![ColumnSpec {
                name: "id".into(),
                kind: Kind::Text,
                nullable: false,
            }],
            primary_key: 0,
        };
        db.store
            .transaction(Duration::from_secs(8), |tx| {
                QueryContext::new(tx)?.with_projections(
                    [Some(&source)],
                    Projection::Probe,
                    |probes| {
                        let probe = probes.first_mut().unwrap().as_mut().unwrap();
                        assert!(probe.query(["none"])?.next()?.is_none());
                        assert_eq!(
                            run(&mut evaluator, &[Value::Integer(1)]).unwrap(),
                            Some(vec![Value::Integer(2)])
                        );
                        assert!(probe.query(["none"])?.next()?.is_none());
                        assert!(tx.prepare("SELECT id FROM koapp_database").is_err());
                        Ok(())
                    },
                )
            })
            .unwrap();
    }

    #[test]
    fn each_function_of_the_class_table_has_its_class() {
        let db = table();
        let mut statement = db
            .prepare("SELECT DISTINCT name FROM pragma_function_list ORDER BY name")
            .unwrap();
        let built = statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        // Both directions, and the order that the search needs.
        assert_eq!(FUNCTIONS.iter().map(|f| f.0).collect::<Vec<_>>(), built);
    }

    #[test]
    fn gives_the_result_of_each_scalar_function() {
        const CALLS: &[(&str, &str)] = &[
            ("acos", r#"acos("t"."amount" / 10.0)"#),
            ("acosh", r#"acosh("t"."amount")"#),
            ("asin", r#"asin("t"."amount" / 10.0)"#),
            ("asinh", r#"asinh("t"."amount" / 10.0)"#),
            ("atan", r#"atan("t"."amount" / 10.0)"#),
            ("atan2", r#"atan2("t"."amount", 2)"#),
            ("atanh", r#"atanh("t"."amount" / 10.0)"#),
            ("ceil", r#"ceil("t"."amount" / 10.0)"#),
            ("ceiling", r#"ceiling("t"."amount" / 10.0)"#),
            ("cos", r#"cos("t"."amount" / 10.0)"#),
            ("cosh", r#"cosh("t"."amount" / 10.0)"#),
            ("degrees", r#"degrees("t"."amount" / 10.0)"#),
            ("exp", r#"exp("t"."amount" / 10.0)"#),
            ("floor", r#"floor("t"."amount" / 10.0)"#),
            (
                "json_array_insert",
                r#"json_array_insert("t"."doc", '$.a[0]', 9)"#,
            ),
            (
                "jsonb_array_insert",
                r#"jsonb_array_insert("t"."doc", '$.a[0]', 9)"#,
            ),
            ("ln", r#"ln("t"."amount" / 10.0)"#),
            ("log", r#"log("t"."amount" / 10.0)"#),
            ("log10", r#"log10("t"."amount" / 10.0)"#),
            ("log2", r#"log2("t"."amount" / 10.0)"#),
            ("mod", r#"mod("t"."amount", 2)"#),
            ("pi", r#"pi() * "t"."amount""#),
            ("pow", r#"pow("t"."amount", 2)"#),
            ("power", r#"power("t"."amount", 2)"#),
            ("radians", r#"radians("t"."amount" / 10.0)"#),
            ("sin", r#"sin("t"."amount" / 10.0)"#),
            ("sinh", r#"sinh("t"."amount" / 10.0)"#),
            ("sqrt", r#"sqrt("t"."amount" / 10.0)"#),
            ("tan", r#"tan("t"."amount" / 10.0)"#),
            ("tanh", r#"tanh("t"."amount" / 10.0)"#),
            ("trunc", r#"trunc("t"."amount" / 10.0)"#),
            ("->", r#""t"."doc" -> '$.x'"#),
            ("->>", r#""t"."doc" ->> '$.x'"#),
            ("abs", r#"abs("t"."amount")"#),
            ("char", r#"char("t"."amount")"#),
            ("coalesce", r#"coalesce("t"."label", 'z')"#),
            ("concat", r#"concat("t"."label", "t"."amount")"#),
            ("concat_ws", r#"concat_ws(',', "t"."label", "t"."amount")"#),
            ("format", r#"format('%05d', "t"."amount")"#),
            ("fts5_insttoken", r#"fts5_insttoken("t"."label")"#),
            ("fts5_source_id", "fts5_source_id()"),
            ("glob", r#"glob('a*', "t"."label")"#),
            ("hex", r#"hex("t"."label")"#),
            ("if", r#"if("t"."flag", 1, 2)"#),
            ("ifnull", r#"ifnull("t"."label", 1)"#),
            ("iif", r#"iif("t"."flag", 1, 2)"#),
            ("instr", r#"instr("t"."label", 'p')"#),
            ("json", r#"json("t"."doc")"#),
            ("json_array", r#"json_array("t"."label")"#),
            (
                "json_array_length",
                r#"json_array_length("t"."doc", '$.a')"#,
            ),
            ("json_error_position", r#"json_error_position("t"."label")"#),
            ("json_extract", r#"json_extract("t"."doc", '$.x')"#),
            ("json_insert", r#"json_insert("t"."doc", '$.y', 1)"#),
            ("json_object", r#"json_object('k', "t"."label")"#),
            ("json_patch", r#"json_patch("t"."doc", '{"x":2}')"#),
            ("json_pretty", r#"json_pretty("t"."doc")"#),
            ("json_quote", r#"json_quote("t"."label")"#),
            ("json_remove", r#"json_remove("t"."doc", '$.x')"#),
            ("json_replace", r#"json_replace("t"."doc", '$.x', 2)"#),
            ("json_set", r#"json_set("t"."doc", '$.y', 2)"#),
            ("json_type", r#"json_type("t"."doc")"#),
            ("json_valid", r#"json_valid("t"."label")"#),
            ("jsonb", r#"jsonb("t"."doc")"#),
            ("jsonb_array", "jsonb_array(1)"),
            ("jsonb_extract", r#"jsonb_extract("t"."doc", '$.a')"#),
            ("jsonb_insert", r#"jsonb_insert("t"."doc", '$.y', 1)"#),
            ("jsonb_object", "jsonb_object('k', 1)"),
            ("jsonb_patch", r#"jsonb_patch("t"."doc", '{}')"#),
            ("jsonb_remove", r#"jsonb_remove("t"."doc", '$.x')"#),
            ("jsonb_replace", r#"jsonb_replace("t"."doc", '$.x', 2)"#),
            ("jsonb_set", r#"jsonb_set("t"."doc", '$.y', 2)"#),
            ("koapp_utf8", r#"koapp_utf8("t"."label")"#),
            (
                "koapp_valid",
                r#"koapp_valid('{"type":"string","minLength":2}', "t"."label")"#,
            ),
            ("to_timestamp", "to_timestamp(NULL)"),
            ("to_uuid", "to_uuid(NULL)"),
            ("length", r#"length("t"."label")"#),
            ("like", r#"like('A%', "t"."label")"#),
            ("likelihood", r#"likelihood("t"."amount", 0.5)"#),
            ("likely", r#"likely("t"."amount")"#),
            ("lower", r#"lower("t"."label")"#),
            ("ltrim", r#"ltrim("t"."label", 'a')"#),
            ("max", r#"max("t"."amount", 2)"#),
            ("min", r#"min("t"."amount", 2)"#),
            ("nullif", r#"nullif("t"."amount", 5)"#),
            ("octet_length", r#"octet_length("t"."label")"#),
            ("printf", r#"printf('%s', "t"."label")"#),
            ("quote", r#"quote("t"."label")"#),
            ("replace", r#"replace("t"."label", 'a', 'b')"#),
            ("round", r#"round("t"."amount" / 3.0, 2)"#),
            ("rtreedepth", "rtreedepth(x'0001')"),
            ("rtrim", r#"rtrim("t"."label", 'a')"#),
            ("sign", r#"sign("t"."amount")"#),
            ("soundex", r#"soundex("t"."label")"#),
            ("sqlite_compileoption_get", "sqlite_compileoption_get(0)"),
            (
                "sqlite_compileoption_used",
                "sqlite_compileoption_used('THREADSAFE')",
            ),
            ("sqlite_source_id", "sqlite_source_id()"),
            ("sqlite_version", "sqlite_version()"),
            ("substr", r#"substr("t"."label", 2)"#),
            ("substring", r#"substring("t"."label", 2)"#),
            ("subtype", r#"subtype(json("t"."doc"))"#),
            ("trim", r#"trim("t"."label")"#),
            ("typeof", r#"typeof("t"."amount")"#),
            ("unhex", r#"unhex("t"."label")"#),
            ("unicode", r#"unicode("t"."label")"#),
            ("unistr", r#"unistr("t"."label")"#),
            ("unistr_quote", r#"unistr_quote("t"."label")"#),
            ("unlikely", r#"unlikely("t"."amount")"#),
            ("upper", r#"upper("t"."label")"#),
            ("zeroblob", r#"zeroblob("t"."amount")"#),
        ];
        let db = table();
        db.execute_batch(r#"INSERT INTO t VALUES ('k', 'Alpha', 5, 1)"#)
            .unwrap();
        db.execute_batch("ALTER TABLE t ADD COLUMN doc TEXT")
            .unwrap();
        db.execute_batch(r#"UPDATE t SET doc = '{"x":1,"a":[1,2]}'"#)
            .unwrap();
        let names = ["t.label:t", "t.amount:i", "t.flag:i", "t.doc:t"];
        let args = [
            text_value("Alpha"),
            Value::Integer(5),
            Value::Bool(true),
            text_value(r#"{"x":1,"a":[1,2]}"#),
        ];
        let scalars = FUNCTIONS.iter().filter(|f| f.1 == Class::Scalar);
        assert_eq!(scalars.clone().count(), CALLS.len());
        for (name, _) in scalars {
            let expression = CALLS.iter().find(|call| call.0 == *name).unwrap().1;
            let mut evaluator =
                Evaluator::new(&[program(&[expression], None, &names)], later()).unwrap();
            let actual = run(&mut evaluator, &args);
            let sql = format!("SELECT {expression} FROM t AS t");
            let blob = db
                .query_row(&sql, [], |row| {
                    Ok(matches!(row.get_ref(0)?, ValueRef::Blob(_)))
                })
                .unwrap();
            if blob {
                assert!(
                    matches!(actual, Err(ScalarError::Evaluation)),
                    "{expression}"
                );
            } else {
                assert_eq!(
                    actual.unwrap(),
                    control(&db, &sql, &positional(&[])).unwrap(),
                    "{expression}"
                );
            }
        }
    }

    #[test]
    fn gives_the_math_results_of_a_strict_table() {
        let db = table();
        db.execute_batch("CREATE TABLE m (x ANY, y ANY) STRICT")
            .unwrap();
        let numbers = [
            Value::Null,
            Value::Integer(-1),
            Value::Integer(0),
            Value::Integer(1),
            Value::Integer(2),
            Value::Integer(400),
            Value::Integer(i64::MIN),
            Value::Integer(i64::MAX),
            Value::Real(Real::new(-0.0).unwrap()),
            Value::Real(Real::new(0.5).unwrap()),
            Value::Real(Real::new(-2.5).unwrap()),
            Value::Real(Real::new(1e300).unwrap()),
            text_value("2"),
            text_value("a"),
        ];
        let one = [
            "acos", "acosh", "asin", "asinh", "atan", "atanh", "ceil", "ceiling", "cos", "cosh",
            "degrees", "exp", "floor", "ln", "log", "log10", "log2", "radians", "sin", "sinh",
            "sqrt", "tan", "tanh", "trunc",
        ];
        let two = ["atan2", "log", "mod", "pow", "power"];
        let calls = one
            .iter()
            .map(|name| format!("{name}(@x)"))
            .chain(two.iter().map(|name| format!("{name}(@x, @y)")));
        let mut infinite = 0;
        for call in calls {
            let expression = call
                .replace("@x", "\"t\".\"x\"")
                .replace("@y", "\"t\".\"y\"");
            let mut evaluator = Evaluator::new(
                &[program(&[&expression], None, &["t.x:n", "t.y:n"])],
                later(),
            )
            .unwrap();
            let sql = format!("SELECT {expression} FROM m AS t");
            for x in &numbers {
                for y in &numbers {
                    db.execute_batch("DELETE FROM m").unwrap();
                    db.execute(
                        "INSERT INTO m VALUES (?1, ?2)",
                        [sql_value(x), sql_value(y)],
                    )
                    .unwrap();
                    let actual = run(&mut evaluator, &[x.clone(), y.clone()]);
                    let stored = db
                        .query_row(&sql, [], |row| row.get::<_, Option<f64>>(0))
                        .unwrap();
                    if stored.is_some_and(f64::is_infinite) {
                        infinite += 1;
                        assert!(
                            matches!(actual, Err(ScalarError::Evaluation)),
                            "{expression} {x:?} {y:?}"
                        );
                    } else {
                        assert_eq!(
                            actual.unwrap(),
                            control(&db, &sql, &positional(&[])).unwrap(),
                            "{expression} {x:?} {y:?}"
                        );
                    }
                }
            }
        }
        assert!(infinite > 0);
        // Outside the domain SQLite gives NULL.
        for expression in ["sqrt(-1)", "ln(0)", "log(-1)", "acos(2)", "mod(1, 0)"] {
            let mut evaluator =
                Evaluator::new(&[program(&[expression], None, &[])], later()).unwrap();
            assert_eq!(
                run(&mut evaluator, &[]).unwrap(),
                Some(vec![Value::Null]),
                "{expression}"
            );
        }
    }

    /// What `new` relies on if an aggregate passed the authorizer. A window adds a SELECT instead.
    #[test]
    fn the_probe_finds_each_aggregate_but_no_window() {
        let db = Connection::open_in_memory().unwrap();
        let rows = |expression: &str| {
            let sql = format!("SELECT {expression} FROM (SELECT 1 AS x) AS t WHERE 0");
            let mut statement = db.prepare(&sql).unwrap();
            statement.raw_query().next().unwrap().is_some()
        };
        for aggregate in [
            "avg(x)",
            "median(x)",
            "percentile(x, 50)",
            "percentile_cont(x, 0.5)",
            "percentile_disc(x, 0.5)",
            "count(*)",
            "group_concat(x)",
            "json_group_array(x)",
            "json_group_object(x, x)",
            "jsonb_group_array(x)",
            "jsonb_group_object(x, x)",
            "max(x)",
            "min(x)",
            "string_agg(x, ',')",
            "sum(x)",
            "total(x)",
            "max(x) FILTER (WHERE x)",
        ] {
            assert!(rows(aggregate), "{aggregate}");
        }
        for window in ["max(x) OVER ()", "row_number() OVER ()", "sum(x) OVER ()"] {
            assert!(!rows(window), "{window}");
        }
    }

    /// The calls of each date and time function, with the column `d` for the time value.
    const TIME_CALLS: &[&str] = &[
        "date(@)",
        "date(@, '+1 day')",
        "time(@)",
        "time(@, 'subsec')",
        "datetime(@)",
        "datetime(@, 'start of month', '+1 month')",
        "datetime(@, 'auto')",
        "julianday(@)",
        "unixepoch(@)",
        "unixepoch(@, 'subsecond')",
        "strftime('%Y-%m %H:%M:%f %s %J', @)",
        "strftime(@, '2025-01-02')",
        "strftime(NULL, @)",
        "strftime()",
        "timediff(@, '2025-01-01')",
        "timediff('2025-01-01', @)",
    ];

    #[test]
    fn gives_the_time_functions_of_a_strict_table() {
        let db = table();
        let values = [
            Value::Null,
            text_value("2025-01-31"),
            text_value("2025-01-31 23:59:59.123456+02:30"),
            text_value("12:34:56.5"),
            text_value("2460000.5"),
            text_value("1700000000"),
            text_value("no time"),
            text_value("+1 day"),
            text_value(""),
            Value::Integer(0),
            Value::Integer(2_460_000),
            Value::Integer(i64::MAX),
        ];
        let mut names = BTreeSet::new();
        for call in TIME_CALLS {
            names.insert(call.split('(').next().unwrap());
            let expression = call.replace('@', "\"t\".\"d\"");
            let mut evaluator =
                Evaluator::new(&[program(&[&expression], None, &["t.d:n"])], later()).unwrap();
            for value in &values {
                let sql = format!("SELECT {expression} FROM (SELECT ?1 AS d) AS t");
                let parameters = positional(std::slice::from_ref(value));
                assert_eq!(
                    run(&mut evaluator, std::slice::from_ref(value)).unwrap(),
                    control(&db, &sql, &parameters).unwrap(),
                    "{expression} {value:?}"
                );
            }
        }
        assert_eq!(names.into_iter().collect::<Vec<_>>(), {
            let mut all = time_functions().collect::<Vec<_>>();
            all.sort_unstable();
            all
        });
        let evaluator = Evaluator::new(&[program(&["date(1)"], None, &[])], later()).unwrap();
        assert!(evaluator.retained_bytes() > CONNECTION_BYTES + TIME_BYTES);
    }

    /// The argument lists of the calls with `word` in them, as SQL text of literals.
    fn clock_calls(word: &str) -> Vec<(&'static str, Vec<String>)> {
        let w = word.to_owned();
        let day = || "'2025-01-02'".to_owned();
        vec![
            ("date", vec![w.clone()]),
            ("time", vec![w.clone(), "'+1 day'".to_owned()]),
            ("datetime", vec![day(), w.clone()]),
            ("julianday", vec![day(), "'+1 day'".to_owned(), w.clone()]),
            ("unixepoch", vec!["NULL".to_owned(), w.clone()]),
            ("date", vec![day(), "NULL".to_owned(), w.clone()]),
            ("datetime", vec!["'no time'".to_owned(), w.clone()]),
            ("strftime", vec!["'%s'".to_owned(), w.clone()]),
            ("strftime", vec!["'%s'".to_owned(), day(), w.clone()]),
            ("strftime", vec!["NULL".to_owned(), w.clone()]),
            ("strftime", vec![w.clone(), day()]),
            ("timediff", vec![w.clone(), day()]),
            ("timediff", vec![day(), w.clone()]),
            ("timediff", vec!["NULL".to_owned(), w]),
        ]
    }

    /// SQLite's own check of purity, in a generated column, is the oracle.
    #[test]
    fn refuses_each_value_that_reads_the_clock() {
        let db = Connection::open_in_memory().unwrap();
        let words = [
            "'now'",
            "'NOW'",
            "' now'",
            "'now' || char(0)",
            "CAST('now' AS BLOB)",
            "'subsec'",
            "'SubSecond'",
            "'localtime'",
            "'UTC'",
            "'utc' || char(0) || 'x'",
            "'unixepoch'",
        ];
        let mut extra = Vec::new();
        let mut cases = words
            .iter()
            .flat_map(|word| clock_calls(word))
            .collect::<Vec<_>>();
        cases.extend([
            ("date", vec![]),
            ("strftime", vec![]),
            ("strftime", vec!["'%s'".into()]),
        ]);
        for (name, arguments) in &cases {
            let columns = (0..arguments.len())
                .map(|i| format!("a{i}"))
                .collect::<Vec<_>>();
            let list = columns.join(", ");
            let definition = columns.iter().map(|c| format!("{c}, ")).collect::<String>();
            db.execute_batch(&format!(
                "DROP TABLE IF EXISTS g;
                 CREATE TABLE g (k, {definition}r AS ({name}({list})));"
            ))
            .unwrap();
            let values = std::iter::once("1".to_owned())
                .chain(arguments.iter().cloned())
                .collect::<Vec<_>>()
                .join(", ");
            let stored = db
                .execute_batch(&format!("INSERT INTO g VALUES ({values}); SELECT r FROM g"))
                .and_then(|()| {
                    db.query_row("SELECT r FROM g", [], |row| {
                        Ok(row.get_ref(0)? == ValueRef::Null)
                    })
                });
            // The arguments come from a column, so that only the check of the call sees them.
            let inputs = (0..arguments.len())
                .map(|i| format!("t.a{i}:n"))
                .collect::<Vec<_>>();
            let inputs = inputs.iter().map(String::as_str).collect::<Vec<_>>();
            let call = columns
                .iter()
                .map(|c| format!("\"t\".\"{c}\""))
                .collect::<Vec<_>>()
                .join(", ");
            let call = format!("{name}({call})");
            let mut evaluator =
                Evaluator::new(&[program(&[&call], None, &inputs)], later()).unwrap();
            let values = arguments
                .iter()
                .map(|argument| {
                    db.query_row(&format!("SELECT {argument}"), [], |row| {
                        Ok(match row.get_ref(0)? {
                            ValueRef::Text(text) | ValueRef::Blob(text) => {
                                text_value(std::str::from_utf8(text).unwrap())
                            }
                            _ => Value::Null,
                        })
                    })
                    .unwrap()
                })
                .collect::<Vec<_>>();
            let refused = matches!(run(&mut evaluator, &values), Err(ScalarError::Evaluation));
            match stored {
                Err(error) => {
                    assert!(error.to_string().contains("non-deterministic"), "{error}");
                    assert!(refused, "{name} {arguments:?}");
                }
                Ok(null) if refused => {
                    assert!(null, "{name} {arguments:?}");
                    extra.push((*name, arguments[0].clone()));
                }
                Ok(_) => {}
            }
        }
        // Only an invalid time value before the word differs: SQLite gives NULL there.
        assert!(
            extra.iter().all(|(_, first)| first == "'no time'"),
            "{extra:?}"
        );
        assert!(!extra.is_empty());
    }

    #[test]
    fn allows_a_time_function_only_with_its_guard() {
        let sql = "SELECT strftime('%Y', 'now')";
        let (db, _) = open(1, false, Arc::default()).unwrap();
        assert!(db.prepare(sql).is_err());
        let (db, _) = open(1, true, Arc::default()).unwrap();
        let mut statement = db.prepare(sql).unwrap();
        assert!(statement.raw_query().next().is_err());
    }

    #[test]
    fn refuses_the_clock_in_each_position_of_a_program() {
        for (expression, filter, names, parameters) in [
            ("date('now')", None, &[][..], vec![]),
            ("date(\"t\".\"a\", 'UTC')", None, &["t.a:t"][..], vec![]),
            (
                "date(\"t\".\"a\", ?)",
                None,
                &["t.a:t"][..],
                vec![text_value("LocalTime")],
            ),
            ("date(?)", None, &[][..], vec![text_value("now\0")]),
            ("1", Some("date('now') > '1'"), &[][..], vec![]),
        ] {
            let mut scalar = program(&[expression], filter, names);
            scalar.parameters = positional(&parameters);
            let result = Evaluator::new(&[scalar], later());
            assert!(matches!(result, Err(PrepareError::Refused)), "{expression}");
        }
        // No word of these shows the clock, so only the call can see it.
        for expression in ["date('n' || 'ow')", "date()"] {
            let scalar = program(&[expression], None, &[]);
            let mut evaluator = Evaluator::new(&[scalar], later()).unwrap();
            assert!(
                matches!(run(&mut evaluator, &[]), Err(ScalarError::Evaluation)),
                "{expression}"
            );
        }
        let composed = program(&["date(\"t\".\"a\" || 'ow')"], None, &["t.a:t"]);
        let mut evaluator = Evaluator::new(&[composed], later()).unwrap();
        assert!(run(&mut evaluator, &[text_value("2025-01-0")]).is_ok());
        assert!(matches!(
            run(&mut evaluator, &[text_value("n")]),
            Err(ScalarError::Evaluation)
        ));
    }

    fn resident_bytes(project: &Path) -> u64 {
        let path = project.join("rss");
        let file = File::create(&path).unwrap();
        let pid = std::process::id().to_string();
        let child = spawn::program(
            Path::new("/bin/ps"),
            &["-o", "rss=", "-p", &pid],
            &[(file.as_fd(), 1)],
            Env::Only(&[]),
            None,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match child.try_wait().unwrap() {
                Waited::Running if Instant::now() < deadline => std::thread::yield_now(),
                done => {
                    assert_eq!(done, Waited::Ended(Exit::Exited(0)));
                    break;
                }
            }
        }
        let kib: u64 = std::fs::read_to_string(path)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        kib * 1024
    }

    fn median(mut run: impl FnMut()) -> f64 {
        run();
        let mut samples = [0.0; 7];
        for sample in &mut samples {
            let start = Instant::now();
            run();
            *sample = start.elapsed().as_secs_f64();
        }
        samples.sort_unstable_by(f64::total_cmp);
        samples[3]
    }

    /// Run alone, so that no other test changes the resident memory.
    #[test]
    #[ignore = "release measurement; run with --release -- --ignored --nocapture --test-threads=1"]
    #[allow(clippy::print_stdout, reason = "the measurement prints its report")]
    fn measure() {
        let programs = [
            program(&["\"t\".\"amount\" + 1"], None, &["t.amount:i"]),
            program(
                &[
                    "\"t\".\"label\" = 'a'",
                    "\"t\".\"amount\" * 2 + \"t\".\"qty\"",
                    "coalesce(\"t\".\"note\", \"t\".\"label\")",
                    "iif(\"t\".\"flag\", \"t\".\"amount\", 0)",
                    "\"t\".\"amount\" > \"t\".\"qty\"",
                ],
                None,
                &["t.label:t", "t.note:t", "t.amount:i", "t.qty:i", "t.flag:i"],
            ),
            program(
                &["json_extract(\"t\".\"note\", '$.x')"],
                None,
                &["t.note:t"],
            ),
            program(&[], Some("\"t\".\"amount\" > 0"), &["t.amount:i"]),
        ];
        let five = [
            text_value("alpha"),
            text_value("{\"x\":1}"),
            Value::Integer(7),
            Value::Integer(3),
            Value::Bool(true),
        ];
        let args: [&[Value]; 4] = [&five[2..3], &five, &five[1..2], &five[2..3]];
        let args = args.map(|args| args.iter().collect::<Vec<_>>());
        let one = |evaluator: &mut Evaluator, program: usize| {
            let mut out = Vec::new();
            let mut budget = usize::MAX;
            evaluator
                .eval(program, &args[program], &mut budget, &mut out)
                .unwrap();
            std::hint::black_box(out);
        };

        // Memory first: later measurements leave free pages that would hide growth.
        let project = Project::new();
        for count in [128, 1024] {
            let mut evaluators = Vec::with_capacity(count);
            let before = resident_bytes(&project.target().root);
            for _ in 0..count {
                let mut evaluator = Evaluator::new(&programs, later()).unwrap();
                for program in 0..programs.len() {
                    one(&mut evaluator, program);
                }
                evaluators.push(evaluator);
            }
            let after = resident_bytes(&project.target().root);
            println!(
                "{count} evaluators of 4 programs: resident +{} KiB, {} bytes each, retained_bytes {}",
                (after - before) / 1024,
                (after - before) / count as u64,
                evaluators[0].retained_bytes()
            );
            std::mem::forget(evaluators);
        }

        let month = program(&["strftime('%Y-%m', \"t\".\"d\")"], None, &["t.d:t"]);
        let day = text_value("2025-01-02 03:04:05");
        let mut timed = Evaluator::new(std::slice::from_ref(&month), later()).unwrap();
        let seconds = median(|| {
            for _ in 0..16_384 {
                let mut out = Vec::new();
                timed
                    .eval(0, &[&day], &mut usize::MAX.clone(), &mut out)
                    .unwrap();
                std::hint::black_box(out);
            }
        });
        let plain = Connection::open_in_memory().unwrap();
        let mut statement = plain.prepare("SELECT strftime('%Y-%m', ?1)").unwrap();
        let built = median(|| {
            for _ in 0..16_384 {
                let value: String = statement
                    .query_row(["2025-01-02 03:04:05"], |row| row.get(0))
                    .unwrap();
                std::hint::black_box(value);
            }
        });
        println!(
            "strftime: evaluator {:.1} ns/row, built-in {:.1} ns/row",
            seconds / 16_384.0 * 1e9,
            built / 16_384.0 * 1e9
        );
        let opened = |time: bool| {
            let before = resident_bytes(&project.target().root);
            let connections = (0..512)
                .map(|_| {
                    let (db, _) = open(1, time, Arc::default()).unwrap();
                    if time {
                        db.query_row("SELECT date(1)", [], |_| Ok(())).unwrap();
                    } else {
                        db.query_row("SELECT 1", [], |_| Ok(())).unwrap();
                    }
                    db
                })
                .collect::<Vec<_>>();
            let bytes = (resident_bytes(&project.target().root) - before) / 512;
            std::mem::forget(connections);
            bytes
        };
        let without = opened(false);
        println!(
            "second connection: {} bytes ({} with it, {without} without)",
            opened(true).saturating_sub(without),
            without + opened(true).saturating_sub(without)
        );

        // Short terms give the most operations for each byte of text.
        let dense = format!("\"t\".\"amount\"{}", "+1".repeat(990));
        let dense = program(&[dense.as_str(); 30], None, &["t.amount:i"]);
        let count = 64;
        let resident = |program: &Program| {
            let mut evaluators = Vec::with_capacity(count);
            let before = resident_bytes(&project.target().root);
            for _ in 0..count {
                let programs = std::slice::from_ref(program);
                let mut evaluator = Evaluator::new(programs, later()).unwrap();
                let mut budget = usize::MAX;
                let args = [&five[2]];
                evaluator
                    .eval(0, &args, &mut budget, &mut Vec::new())
                    .unwrap();
                evaluators.push(evaluator);
            }
            let bytes = (resident_bytes(&project.target().root) - before) / count as u64;
            let sql = evaluators[0].programs[0].sql.len();
            let retained = evaluators[0].retained_bytes();
            std::mem::forget(evaluators);
            (bytes, sql, retained)
        };
        let (small, _, _) = resident(&programs[0]);
        let (large, sql, retained) = resident(&dense);
        println!(
            "{sql} bytes of text: {large} bytes each, {small} for a short program, {} for each byte of text, retained_bytes {retained}",
            (large - small) / sql as u64
        );

        let mut evaluator = Evaluator::new(&programs, later()).unwrap();
        for (program, name) in ["cheap", "mixed", "json", "filter"].into_iter().enumerate() {
            let seconds = median(|| (0..16_384).for_each(|_| one(&mut evaluator, program)));
            println!("eval {name}: {:.1} ns/row", seconds / 16_384.0 * 1e9);
        }
        let micros = |seconds: f64| seconds / 64.0 * 1e6;
        let opened = median(|| (0..64).for_each(|_| drop(open(4, false, Arc::default()).unwrap())));
        println!("open with setup and authorizer: {:.1} us", micros(opened));
        for count in [1, 4] {
            let seconds = median(|| {
                for _ in 0..64 {
                    drop(Evaluator::new(&programs[..count], later()).unwrap());
                }
            });
            println!(
                "new with {count} programs: {:.1} us, of which prepare {:.1} us",
                micros(seconds),
                micros(seconds - opened)
            );
        }
    }

    #[test]
    fn a_negative_zero_is_for_sqlite_when_the_input_is_a_real_column() {
        let evaluator = |affinity| {
            let program = Program {
                expressions: vec!["atan2(score, -1)".to_owned()],
                filter: None,
                table: None,
                inputs: vec![Input {
                    alias: "t".into(),
                    name: "score".into(),
                    affinity,
                    subtype: Subtype::Unknown,
                }],
                parameters: Parameters::Positional(Vec::new()),
                queries: 0,
            };
            Evaluator::new(&[program], later()).unwrap()
        };
        let negative = Value::Real(Real::new(-0.0).unwrap());
        let angle = |value: f64| Value::Real(Real::new(value).unwrap());

        let mut column = evaluator(Affinity::Real);
        let mut out = vec![Value::Integer(7)];
        let mut budget = 1 << 20;
        let result = column.eval(0, &[&negative], &mut budget, &mut out);
        assert!(matches!(result, Err(ScalarError::Evaluation)), "{result:?}");
        assert_eq!((out, budget), (vec![Value::Integer(7)], 1 << 20));
        assert_eq!(
            run(&mut column, &[angle(0.0)]).unwrap(),
            Some(vec![angle(std::f64::consts::PI)])
        );

        let mut computed = evaluator(Affinity::None);
        assert_eq!(
            run(&mut computed, &[negative]).unwrap(),
            Some(vec![angle(-std::f64::consts::PI)])
        );
    }
}
