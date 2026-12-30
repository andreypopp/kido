use std::{
    error::Error,
    fmt,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Instant,
};

use rusqlite::{
    Connection, ffi,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    types::ValueRef,
};

use super::super::configure_expressions;
use super::query::scalar_function_allowed;
use crate::ivm_plan::{
    execute::{Real, Value},
    scalar::{ALIAS, Affinity, Input, Parameters, Program, ScalarError, Scalars},
};

const MAX_PROGRAMS: usize = 32;
const MAX_SQL: usize = 64 * 1024;
const PROGRESS_OPS: i32 = 100;
const CONNECTION_BYTES: usize = 80 * 1024;
const STATEMENT_BYTES: usize = 8 * 1024;
const BIND: &str = ":koapp_ivm_";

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
    constant_bytes: usize,
}

#[derive(Debug)]
pub(in crate::storage) struct Evaluator {
    db: Connection,
    programs: Vec<Prepared>,
    deadline: Instant,
}

impl Evaluator {
    pub(in crate::storage) fn new(
        programs: &[Program],
        deadline: Instant,
    ) -> Result<Self, PrepareError> {
        if programs.is_empty() || programs.len() > MAX_PROGRAMS {
            return Err(PrepareError::Refused);
        }
        let (db, selects) = open(programs.len()).map_err(storage)?;
        let mut evaluator = Self {
            db,
            programs: Vec::with_capacity(programs.len()),
            deadline,
        };
        interrupt_at(&evaluator.db, deadline);
        for program in programs {
            let prepared = evaluator.prepare(program, &selects)?;
            evaluator.programs.push(prepared);
        }
        Ok(evaluator)
    }

    pub(in crate::storage) fn set_deadline(&mut self, deadline: Instant) {
        self.deadline = deadline;
        interrupt_at(&self.db, deadline);
    }

    pub(in crate::storage) fn retained_bytes(&self) -> usize {
        self.programs
            .iter()
            .fold(CONNECTION_BYTES, |bytes, program| {
                bytes
                    .saturating_add(STATEMENT_BYTES)
                    .saturating_add(program.constant_bytes)
                    // The plan and the statement cache each keep the text.
                    .saturating_add(program.sql.len().saturating_mul(2))
            })
    }

    fn prepare(&self, program: &Program, selects: &AtomicUsize) -> Result<Prepared, PrepareError> {
        let (sql, probe, aliases) = text(program).ok_or(PrepareError::Refused)?;
        let outputs = program.expressions.len();
        // An equal text passed the checks already, and the cache does not compile it again.
        let checked = self.programs.iter().any(|other| other.sql == sql);
        selects.store(0, Ordering::Relaxed);
        let statement = self.db.prepare_cached(&sql).map_err(refused)?;
        if !checked {
            if selects.load(Ordering::Relaxed) != aliases.saturating_add(1)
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
            constant_bytes,
        })
    }
}

impl Scalars for Evaluator {
    fn eval(
        &mut self,
        program: usize,
        args: &[&Value],
        budget: &mut usize,
        out: &mut Vec<Value>,
    ) -> Result<bool, ScalarError> {
        if Instant::now() >= self.deadline {
            return Err(ScalarError::Deadline);
        }
        let program = self
            .programs
            .get(program)
            .filter(|program| program.inputs == args.len())
            .ok_or_else(|| ScalarError::Storage("invalid scalar call".into()))?;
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
        let mut rows = statement.raw_query();
        let Some(row) = rows.next().map_err(failed)? else {
            return Ok(false);
        };
        let mut left = *budget;
        for column in 0..program.outputs {
            let bytes = match row.get_ref(column).map_err(failed)? {
                ValueRef::Text(text) => text.len(),
                _ => 0,
            };
            left = left
                .checked_sub(size_of::<Value>().saturating_add(bytes))
                .ok_or(ScalarError::Budget)?;
        }
        let length = out.len();
        let copied = (0..program.outputs).try_for_each(|column| {
            out.push(match row.get_ref(column).map_err(failed)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(value) => Value::Integer(value),
                ValueRef::Real(value) => {
                    Value::Real(Real::new(value).ok_or(ScalarError::Evaluation)?)
                }
                ValueRef::Text(text) => Value::Text(Rc::from(
                    std::str::from_utf8(text).map_err(|_| ScalarError::Evaluation)?,
                )),
                ValueRef::Blob(_) => return Err(ScalarError::Evaluation),
            });
            Ok(())
        });
        let done = copied.and_then(|()| match rows.next().map_err(failed)? {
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

fn interrupt_at(db: &Connection, deadline: Instant) {
    db.progress_handler(PROGRESS_OPS, Some(move || Instant::now() >= deadline));
}

/// The connection and the number of SELECTs that its authorizer has seen.
fn open(programs: usize) -> rusqlite::Result<(Connection, Arc<AtomicUsize>)> {
    let db = Connection::open_in_memory()?;
    configure_expressions(&db)?;
    db.execute_batch("PRAGMA cache_size=1")?;
    db.set_prepared_statement_cache_capacity(programs);
    let selects = Arc::new(AtomicUsize::new(0));
    let seen = selects.clone();
    db.authorizer(Some(move |ctx: AuthContext<'_>| match ctx.action {
        AuthAction::Select => {
            seen.fetch_add(1, Ordering::Relaxed);
            Authorization::Allow
        }
        AuthAction::Function { function_name } if scalar_function_allowed(function_name) => {
            Authorization::Allow
        }
        _ => Authorization::Deny,
    }));
    Ok((db, selects))
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// The statement, the statement that probes for an aggregate, and the number of aliases.
fn text(program: &Program) -> Option<(String, String, usize)> {
    let texts = || program.expressions.iter().chain(&program.filter);
    let names = program.inputs.iter().flat_map(|i| [&i.alias, &i.name]);
    let bytes = texts()
        .chain(names.clone())
        .try_fold(MAX_SQL, |left, text| left.checked_sub(text.len()))?;
    if bytes == 0 || texts().chain(names).any(|text| text.contains('\0')) {
        return None;
    }
    // A replaced aggregate or subquery has no collation, but an input column has BINARY.
    if program.inputs.iter().any(|input| input.alias == ALIAS)
        && texts().any(|text| text.to_ascii_lowercase().contains("collate"))
    {
        return None;
    }
    let same = |a: &Input, b: &Input| {
        a.alias.eq_ignore_ascii_case(&b.alias) && a.name.eq_ignore_ascii_case(&b.name)
    };
    let mut aliases: Vec<(&str, Vec<String>)> = Vec::new();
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
            Affinity::Text => format!("CAST({bind} AS TEXT)"),
            Affinity::None => bind,
        };
        let column = format!("{value} AS {}", quote(&input.name));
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
    let count = aliases.len();
    if count > 0 {
        let from = aliases
            .into_iter()
            .map(|(alias, columns)| format!("(SELECT {}) AS {}", columns.join(", "), quote(alias)))
            .collect::<Vec<_>>()
            .join(", ");
        sql = format!("{sql} FROM {from}");
    }
    let probe = format!("{sql} WHERE 0");
    if let Some(filter) = &program.filter {
        sql = format!("{sql} WHERE ({filter}\n)");
    }
    (sql.len() <= MAX_SQL).then_some((sql, probe, count))
}

fn primary(error: &rusqlite::Error) -> Option<i32> {
    match error {
        rusqlite::Error::SqliteFailure(error, _) | rusqlite::Error::SqlInputError { error, .. } => {
            Some(error.extended_code & 0xff)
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
    use std::{fs::File, os::fd::AsFd, path::Path, time::Duration};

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
                    alias: alias.into(),
                    name: name.into(),
                    affinity: match affinity {
                        "i" => Affinity::Integer,
                        "t" => Affinity::Text,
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
            inputs: inputs(names),
            parameters: Parameters::Positional(Vec::new()),
        }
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
        let db = Connection::open_in_memory().unwrap();
        configure(&db, File::open("/dev/urandom").unwrap()).unwrap();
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
            (&[r#"kodb_uuid("t"."id")"#], None, positional(&[])),
            (&[r#"kodb_timestamp("t"."id")"#], None, positional(&[])),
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
            (&["1 -> '$'"], None, &names),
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
            (&["'collate'"], None, &["koapp_ivm.v0:t"]),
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
        for programs in [
            vec![],
            vec![program(&["1"], None, &[]); MAX_PROGRAMS + 1],
            vec![program(&[&" ".repeat(MAX_SQL)], None, &[])],
        ] {
            let result = Evaluator::new(&programs, later());
            assert!(matches!(result, Err(PrepareError::Refused)));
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
            "properties":{"id":{"type":"string","format":"uuid"}},"required":["id"]}}"#;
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

        let mut evaluator = Evaluator::new(&programs, later()).unwrap();
        for (program, name) in ["cheap", "mixed", "json", "filter"].into_iter().enumerate() {
            let seconds = median(|| (0..16_384).for_each(|_| one(&mut evaluator, program)));
            println!("eval {name}: {:.1} ns/row", seconds / 16_384.0 * 1e9);
        }
        let micros = |seconds: f64| seconds / 64.0 * 1e6;
        let opened = median(|| (0..64).for_each(|_| drop(open(4).unwrap())));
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
}
