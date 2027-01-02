//! Each table function is an eponymous virtual table on the connections. A job which has no rows
//! for a call stops there, and runs again with them.
#![allow(unsafe_code)]

use std::borrow::Cow;
use std::cell::RefCell;
use std::ffi::{CStr, CString, c_int};
use std::marker::PhantomData;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use ko_wire::protocol::tools::Service;
use ko_wire::protocol::tools::data::{Cell, FunctionRows, read_json};
use rusqlite::types::{Value, ValueRef};
use rusqlite::vtab::{
    Context, Filters, IndexConstraintOp, IndexInfo, Module, VTab, VTabConnection, VTabCursor,
    sqlite3_vtab, sqlite3_vtab_cursor,
};
use serde::de::IgnoredAny;

use super::Scalar;
use super::schema::{self, Function};
use crate::TableName;
use crate::ivm_plan::Kind;

/// The rows of all jobs which wait or run.
const ROWS_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Call {
    pub(super) function: Arc<Function>,
    pub(super) args: Arc<[Cell]>,
}

impl Call {
    /// A call without arguments, for a test which has no reader to miss one.
    #[cfg(test)]
    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn fixture(
        owner: &Service,
        definition: &ko_wire::protocol::tools::data::Definition,
    ) -> Self {
        let function = Function::compile(owner.clone(), definition.clone())
            .unwrap()
            .1;
        Self {
            function: Arc::new(function),
            args: Arc::default(),
        }
    }

    pub(in crate::storage) fn owner(&self) -> &Service {
        &self.function.owner
    }

    /// The name of the function without the name of its service.
    pub(in crate::storage) fn function(&self) -> &str {
        &self.function.definition.name
    }

    pub(in crate::storage) fn args(&self) -> &[Cell] {
        &self.args
    }

    /// The name in SQL.
    pub(in crate::storage) fn name(&self) -> TableName {
        TableName::from(self.function.name().as_str())
    }

    pub(in crate::storage) fn bytes(&self) -> usize {
        cell_bytes(self.args.iter())
    }

    /// Why a transaction, which keeps its snapshot or lock, cannot make the call.
    pub(in crate::storage) fn in_transaction(&self) -> String {
        let name = self.function.name();
        format!("\"{name}\" cannot run in a transaction; read it before transact()")
    }
}

fn cell_bytes<'a>(cells: impl IntoIterator<Item = &'a Cell>) -> usize {
    cells
        .into_iter()
        .map(|cell| match cell {
            Cell::Text { value } | Cell::Json { value } => value.len().saturating_add(32),
            _ => 32,
        })
        .fold(0, usize::saturating_add)
}

/// The part of the rows of one call in `ROWS_BYTES`.
#[derive(Debug)]
pub(in crate::storage) struct Memory {
    bytes: usize,
    total: Arc<AtomicUsize>,
}

impl Memory {
    /// `None` if the other rows leave no room. One call alone always has room.
    pub(in crate::storage) fn new(rows: &FunctionRows, total: &Arc<AtomicUsize>) -> Option<Self> {
        let bytes = cell_bytes(rows.rows.iter().flat_map(|row| &row.0));
        total
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                (used == 0 || used.saturating_add(bytes) <= ROWS_BYTES)
                    .then(|| used.saturating_add(bytes))
            })
            .ok()?;
        Some(Self {
            bytes,
            total: Arc::clone(total),
        })
    }
}

impl Drop for Memory {
    fn drop(&mut self) {
        self.total.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

/// The answer to a call, checked against the columns of its function.
#[derive(Debug)]
pub struct Rows {
    call: Call,
    rows: Vec<Vec<Scalar>>,
    memory: Memory,
}

impl Rows {
    pub(in crate::storage) fn bytes(&self) -> usize {
        self.memory.bytes
    }

    /// The call comes back if the rows have another form than the output of the function.
    pub(in crate::storage) fn new(
        call: Call,
        rows: FunctionRows,
        memory: Memory,
    ) -> Result<Self, Call> {
        let columns = &call.function.columns;
        let names = columns.iter().map(|(column, _)| &column.name);
        if !names.eq(rows.columns.iter()) {
            return Err(call);
        }
        let value = |(cell, (column, json)): (Cell, &(crate::ivm_plan::ColumnSpec, bool))| {
            let value = Scalar::try_from(cell).ok()?;
            Some(match (column.kind, value) {
                (_, Scalar::Null) if column.nullable => Scalar::Null,
                (Kind::Bool, value @ Scalar::Boolean(_))
                | (Kind::Integer, value @ Scalar::Integer(_))
                | (Kind::Real, value @ Scalar::Real(_)) => value,
                (Kind::Real, Scalar::Integer(n)) => Scalar::Real(n as f64),
                (Kind::Text, Scalar::Text(text))
                    if !json || read_json(&text, PhantomData::<IgnoredAny>).is_ok() =>
                {
                    Scalar::Text(text)
                }
                _ => return None,
            })
        };
        let checked = rows
            .rows
            .into_iter()
            .map(|row| {
                (row.0.len() == columns.len())
                    .then(|| row.0.into_iter().zip(columns).map(value).collect())
                    .flatten()
            })
            .collect::<Option<Vec<_>>>();
        match checked {
            Some(rows) => Ok(Self { call, rows, memory }),
            None => Err(call),
        }
    }
}

/// What the run of one job has and misses.
#[derive(Debug, Default)]
struct Run {
    rows: Vec<Arc<Rows>>,
    missing: Option<Call>,
}

type State = Arc<Mutex<Run>>;

/// The modules of one connection. No connection has a global.
#[derive(Debug, Default)]
pub(in crate::storage) struct Modules {
    installed: RefCell<Arc<schema::Functions>>,
    state: State,
}

/// The rows of the run of one job. The drop removes them, so the next job cannot read them.
#[derive(Debug)]
pub(in crate::storage) struct Loaded(State);

impl Loaded {
    /// The call which made the run fail.
    pub(in crate::storage) fn take_missing(&self) -> Option<Call> {
        self.0.lock().ok()?.missing.take()
    }
}

impl Drop for Loaded {
    fn drop(&mut self) {
        if let Ok(mut run) = self.0.lock() {
            run.rows.clear();
            run.missing = None;
        }
    }
}

impl Modules {
    /// A removed function stays as a module which refuses, as SQLite has no call to drop one
    /// that is safe.
    pub(super) fn install(
        &self,
        db: &rusqlite::Connection,
        wanted: &Arc<schema::Functions>,
    ) -> rusqlite::Result<()> {
        let mut installed = self.installed.borrow_mut();
        if Arc::ptr_eq(&installed, wanted) {
            return Ok(());
        }
        for name in installed.keys().filter(|name| !wanted.contains_key(*name)) {
            db.create_module(name.as_str(), MODULE, Some(None))?;
        }
        for (name, function) in wanted.iter() {
            let same = installed
                .get_key_value(name)
                .is_some_and(|(old, existing)| {
                    old.as_str() == name.as_str() && existing == function
                });
            if !same {
                let aux = (Arc::clone(function), Arc::clone(&self.state));
                db.create_module(name.as_str(), MODULE, Some(Some(aux)))?;
            }
        }
        *installed = Arc::clone(wanted);
        Ok(())
    }

    pub(in crate::storage) fn load(&self, rows: Vec<Arc<Rows>>) -> Loaded {
        if let Ok(mut run) = self.state.lock() {
            *run = Run {
                rows,
                missing: None,
            };
        }
        Loaded(Arc::clone(&self.state))
    }
}

/// A refusal which keeps its text for the app.
pub(super) fn refusal(text: String) -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_AUTH),
        Some(text),
    )
}

type Aux = Option<(Arc<Function>, State)>;

const MODULE: &Module<Tab> = &Module::eponymous_only_module();

/// The index of a constraint and of an argument from which SQLite compares the value again,
/// although the module says `omit` (sqlite3.c, `sqlite3WhereCodeOneLoopStart`).
const OMIT_LIMIT: usize = 16;

#[repr(C)]
struct Tab {
    base: sqlite3_vtab,
    function: Arc<Function>,
    state: State,
}

#[repr(C)]
struct Cursor<'a> {
    base: sqlite3_vtab_cursor,
    tab: &'a Tab,
    rows: Option<Arc<Rows>>,
    args: Vec<Cell>,
    row: usize,
}

// SAFETY: only SQLite uses the raw pointers of `base`, under the connection which owns the table,
// and one thread at a time uses a connection. All other fields are `Send`.
unsafe impl Send for Tab {}

// SAFETY: `Tab` is `repr(C)` with `sqlite3_vtab` first, so SQLite's pointer points to a `Tab`.
unsafe impl VTab for Tab {
    type Aux = Aux;
    type Cursor<'a> = Cursor<'a>;

    fn connect(
        _: &mut VTabConnection,
        aux: Option<&Aux>,
        module_name: &str,
        _: &str,
        _: &str,
        _: &[&str],
    ) -> rusqlite::Result<(Cow<'static, CStr>, Self)> {
        let Some(Some((function, state))) = aux else {
            let text = format!("no such table: {module_name}");
            return Err(rusqlite::Error::ModuleError(text));
        };
        let outputs = function.columns.iter().map(|(column, _)| {
            let storage = match column.kind {
                Kind::Bool => "INT",
                Kind::Integer => "INTEGER",
                Kind::Real => "REAL",
                Kind::Text => "TEXT",
            };
            format!("\"{}\" {storage}", column.name)
        });
        // No field has such a name.
        let args = function.definition.args.iter().flatten().count();
        let hidden = (1..=args).map(|at| format!("\"{at}\" HIDDEN"));
        let columns: Vec<_> = outputs.chain(hidden).collect();
        let sql = CString::new(format!("CREATE TABLE x({})", columns.join(", ")))?;
        let tab = Self {
            base: sqlite3_vtab::default(),
            function: Arc::clone(function),
            state: Arc::clone(state),
        };
        Ok((Cow::Owned(sql), tab))
    }

    fn best_index(&self, info: &mut IndexInfo) -> rusqlite::Result<bool> {
        let outputs = self.function.columns.len();
        let constraints: Vec<_> = info
            .constraints()
            .enumerate()
            .filter_map(|(at, constraint)| {
                let column = usize::try_from(constraint.column()).ok()?;
                let argument = column.checked_sub(outputs)?;
                let equal = matches!(
                    constraint.operator(),
                    IndexConstraintOp::SQLITE_INDEX_CONSTRAINT_EQ
                );
                equal.then_some((at, argument, constraint.is_usable()))
            })
            .collect();
        let mut taken = Vec::new();
        for (at, argument, usable) in constraints {
            if !usable || taken.contains(&argument) {
                return Ok(false);
            }
            taken.push(argument);
            let mut usage = info.constraint_usage(at);
            usage.set_argv_index(c_int::try_from(argument.saturating_add(1)).unwrap_or(c_int::MAX));
            usage.set_omit(true);
            if at >= OMIT_LIMIT || argument >= OMIT_LIMIT {
                info.set_idx_num(1);
            }
        }
        info.set_estimated_cost(1000.0);
        info.set_estimated_rows(1000);
        Ok(true)
    }

    fn open(&self) -> rusqlite::Result<Cursor<'_>> {
        Ok(Cursor {
            base: sqlite3_vtab_cursor::default(),
            tab: self,
            rows: None,
            args: Vec::new(),
            row: 0,
        })
    }
}

// SAFETY: `Cursor` is `repr(C)` with `sqlite3_vtab_cursor` first, so SQLite's pointer points to a
// `Cursor`.
unsafe impl VTabCursor for Cursor<'_> {
    fn filter(
        &mut self,
        idx_num: c_int,
        _: Option<&CStr>,
        args: &Filters<'_>,
    ) -> rusqlite::Result<()> {
        let function = &self.tab.function;
        let name = function.name();
        let invalid = || refusal(format!("an argument of \"{name}\" is not a value"));
        let mut cells = args
            .iter()
            .map(|value| {
                let value = match value {
                    ValueRef::Null => Scalar::Null,
                    ValueRef::Integer(n) => Scalar::Integer(n),
                    ValueRef::Real(n) => Scalar::Real(n),
                    ValueRef::Text(text) => {
                        Scalar::Text(std::str::from_utf8(text).map_err(|_| invalid())?.to_owned())
                    }
                    ValueRef::Blob(_) => return Err(invalid()),
                };
                Cell::try_from(&value).map_err(|_| invalid())
            })
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if idx_num == 1 && cells.contains(&Cell::Null {}) {
            return Err(refusal(format!(
                "a query with this many conditions cannot give NULL to \"{name}\"; leave the \
                 argument out or use a subquery"
            )));
        }
        cells.resize(
            function.definition.args.iter().flatten().count(),
            Cell::Null {},
        );
        let mut run = self
            .tab
            .state
            .lock()
            .map_err(|_| rusqlite::Error::ModuleError("the rows are lost".to_owned()))?;
        self.row = 0;
        self.rows = run
            .rows
            .iter()
            .find(|rows| *rows.call.args == *cells && *rows.call.function == **function)
            .cloned();
        if self.rows.is_none() {
            let call = Call {
                function: Arc::clone(function),
                args: cells.into(),
            };
            // Where the rows can be fetched, the caller drops this refusal and runs again.
            let refused = refusal(call.in_transaction());
            run.missing = Some(call);
            return Err(refused);
        }
        self.args = cells;
        Ok(())
    }

    fn next(&mut self) -> rusqlite::Result<()> {
        self.row = self.row.saturating_add(1);
        Ok(())
    }

    fn eof(&self) -> bool {
        self.rows
            .as_ref()
            .is_none_or(|rows| self.row >= rows.rows.len())
    }

    fn column(&self, ctx: &mut Context, column: c_int) -> rusqlite::Result<()> {
        let missing = || rusqlite::Error::ModuleError("no such column".to_owned());
        let column = usize::try_from(column).map_err(|_| missing())?;
        let rows = self.rows.as_ref().ok_or_else(missing)?;
        let value = match column.checked_sub(self.tab.function.columns.len()) {
            None => rows
                .rows
                .get(self.row)
                .and_then(|row| row.get(column))
                .cloned(),
            Some(argument) => self
                .args
                .get(argument)
                .and_then(|cell| Scalar::try_from(cell.clone()).ok()),
        };
        ctx.set_result(match value.ok_or_else(missing)? {
            Scalar::Null => Value::Null,
            Scalar::Boolean(b) => Value::Integer(b.into()),
            Scalar::Integer(n) => Value::Integer(n),
            Scalar::Real(n) => Value::Real(n),
            Scalar::Text(text) => Value::Text(text),
        })
    }

    fn rowid(&self) -> rusqlite::Result<i64> {
        Ok(i64::try_from(self.row).unwrap_or(i64::MAX))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use ko_wire::protocol::{
        decode,
        tools::{EnrollmentSecret, Service, ServiceName, data::Row},
    };

    use super::super::query::MIGRATE_GUARD_OFF;
    use super::super::{Definition, Mode, QueryContext, SchemaStore, Statement, define_functions};
    use super::*;
    use crate::ipc::GUARD;
    use crate::storage::{Database, hooks::Transaction, tests::Project};
    use rusqlite::TransactionBehavior;

    /// `"sales.issues"(state, limit?)` with a column of each type, and a table with rows.
    struct Fixture {
        db: Database,
        actor: Service,
        store: SchemaStore,
        /// The arguments of each call which a run missed, as texts.
        calls: Vec<Vec<String>>,
        _project: Project,
    }

    fn function(name: &str, columns: &str, args: &str) -> Definition {
        let required = if columns == COLUMNS {
            r#""number""#
        } else {
            ""
        };
        let json = format!(
            r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,
            "properties":{{{columns}}},"required":[{required}]}},"args":[{args}]}}"#
        );
        decode(json.as_bytes()).unwrap()
    }

    const COLUMNS: &str = r#""number":{"type":"integer"},"title":{"type":"string"},
        "draft":{"anyOf":[{"type":"boolean"},{"type":"null"}]},
        "labels":{"type":"array","items":{"type":"string"}},
        "score":{"anyOf":[{"type":"number"},{"type":"null"}]}"#;
    const ARGS: &str = r#"{"name":"state","schema":{"type":"string"},"optional":false},
        {"name":"limit","schema":{"type":"integer"},"optional":true}"#;

    fn text(value: &str) -> Cell {
        Cell::try_from(&Scalar::Text(value.to_owned())).unwrap()
    }

    fn int(value: i64) -> Cell {
        Cell::try_from(&Scalar::Integer(value)).unwrap()
    }

    /// Rows 1 and 2, whose titles name the arguments.
    fn issues(args: &[Cell]) -> FunctionRows {
        let of = show(args).join(",");
        let row = |number: i64, draft: Cell| {
            Row(vec![
                draft,
                text(r#"["a"]"#),
                int(number),
                Cell::Null {},
                text(&format!("{number} {of}")),
            ])
        };
        FunctionRows {
            columns: ["draft", "labels", "number", "score", "title"]
                .map(str::to_owned)
                .to_vec(),
            rows: vec![row(1, Cell::Bool { value: true }), row(2, Cell::Null {})],
        }
    }

    fn show(args: &[Cell]) -> Vec<String> {
        args.iter()
            .map(|cell| match Scalar::try_from(cell.clone()).unwrap() {
                Scalar::Null => "NULL".to_owned(),
                Scalar::Boolean(b) => b.to_string(),
                Scalar::Integer(n) => n.to_string(),
                Scalar::Real(n) => format!("{n:?}"),
                Scalar::Text(text) => format!("'{text}'"),
            })
            .collect()
    }

    impl Fixture {
        fn new() -> Self {
            let project = Project::new();
            let mut db = project.open();
            let name = ServiceName::try_from("sales".to_owned()).unwrap();
            let secret = EnrollmentSecret::try_from("1".repeat(64)).unwrap();
            let actor = db
                .enroll(&name, &secret, None, None)
                .unwrap()
                .unwrap()
                .service;
            let table: Definition = decode(
                br#"{"name":"note","schema":{"type":"object","additionalProperties":false,
                "properties":{"id":{"type":"string","pattern":"^note_[0-9a-hjkmnp-tv-z]{20}$"},
                "n":{"type":"integer"}},"required":["id","n"]}}"#,
            )
            .unwrap();
            db.store
                .transaction(GUARD, |tx| super::super::define(tx, &actor, &table))
                .unwrap();
            let mut fixture = Self {
                db,
                actor,
                store: SchemaStore::default(),
                calls: Vec::new(),
                _project: project,
            };
            fixture.define(&[function("issues", COLUMNS, ARGS)]);
            fixture
                .db
                .store
                .connection
                .execute_batch(r#"INSERT INTO "sales.note"(n) VALUES (1), (3)"#)
                .unwrap();
            fixture
        }

        fn define(&mut self, functions: &[Definition]) {
            let db = &self.db.store.connection;
            let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate).unwrap();
            define_functions(&self.store.transaction(), &tx, &self.actor, functions).unwrap();
            tx.commit().unwrap();
        }

        /// Runs the statement with the rows of each call which it misses.
        fn run(&mut self, sql: &str, params: Vec<Scalar>) -> Result<Vec<Vec<Scalar>>, String> {
            self.calls.clear();
            let statement = Statement {
                sql: sql.to_owned(),
                params,
            };
            let total = Arc::<AtomicUsize>::default();
            let mut rows = Vec::new();
            loop {
                let db = &self.db.store.connection;
                let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred).unwrap();
                let compiled = self.store.transaction().load(&tx).unwrap();
                let context = QueryContext::with(&tx, &compiled).unwrap();
                let loaded = tx.functions().load(rows.clone());
                match context.run(&statement, Mode::Execute, &mut (1 << 20)) {
                    Ok(result) => return Ok(result.rows),
                    Err(error) => {
                        let Some(call) = loaded.take_missing() else {
                            return Err(error.into_sql().to_string());
                        };
                        assert!(self.calls.len() < 20, "{sql}");
                        self.calls.push(show(&call.args));
                        let answer = issues(&call.args);
                        let memory = Memory::new(&answer, &total).unwrap();
                        rows.push(Arc::new(Rows::new(call, answer, memory).unwrap()));
                    }
                }
            }
        }

        fn ints(&mut self, sql: &str) -> Vec<i64> {
            let rows = self.run(sql, vec![]).unwrap();
            rows.into_iter()
                .map(|row| match row.first() {
                    Some(&Scalar::Integer(n)) => n,
                    other => panic!("{sql}: {other:?}"),
                })
                .collect()
        }
    }

    #[test]
    fn each_form_of_a_call_runs_with_the_rows_of_its_arguments() {
        let mut f = Fixture::new();
        for sql in [
            r#"SELECT number FROM "sales.issues"('open') ORDER BY 1"#,
            r#"SELECT number FROM main."sales.issues" /* c */ ('open', NULL) ORDER BY 1"#,
            "SELECT number FROM [sales.issues]('open') ORDER BY 1",
            "SELECT number FROM `SALES.Issues`('open') ORDER BY 1",
            "SELECT number FROM 'sales.issues'('open') ORDER BY 1",
            r#"WITH "x" AS (SELECT * FROM "sales.issues"('open')) SELECT number FROM x ORDER BY 1"#,
        ] {
            assert_eq!(f.ints(sql), [1, 2], "{sql}");
            assert_eq!(f.calls, [["'open'", "NULL"]], "{sql}");
        }
        assert_eq!(
            f.ints(r#"SELECT number FROM "sales.issues" ORDER BY 1"#),
            [1, 2]
        );
        assert_eq!(f.calls, [["NULL", "NULL"]]);
        assert_eq!(
            f.ints(
                r#"SELECT "sales.issues".number FROM "sales.issues"('open') AS "sales.issues"
                   ORDER BY 1"#
            ),
            [1, 2]
        );
        let all = f
            .run(
                r#"SELECT * FROM "sales.issues"('open', 5) WHERE number = 1"#,
                vec![],
            )
            .unwrap();
        assert_eq!(
            all,
            [[
                Scalar::Boolean(true),
                Scalar::Text(r#"["a"]"#.into()),
                Scalar::Integer(1),
                Scalar::Null,
                Scalar::Text("1 'open',5".into()),
            ]]
        );
    }

    #[test]
    fn joins_and_subqueries_give_each_call_its_arguments() {
        let mut f = Fixture::new();
        let from = r#""sales.note" AS n"#;
        let issues = r#""sales.issues"('open') AS i"#;
        for (sql, expected, calls) in [
            (
                format!("SELECT n.n FROM {from} JOIN {issues} ON i.number = n.n"),
                vec![1],
                1,
            ),
            (
                format!("SELECT n.n FROM {from} LEFT JOIN {issues} ON i.number = n.n ORDER BY 1"),
                vec![1, 3],
                1,
            ),
            (
                format!(
                    "SELECT i.number FROM {from} RIGHT JOIN {issues} ON i.number = n.n ORDER BY 1"
                ),
                vec![1, 2],
                1,
            ),
            (
                format!("SELECT count(*) FROM {from} FULL JOIN {issues} ON i.number = n.n"),
                vec![3],
                1,
            ),
            (
                format!("SELECT count(*) FROM {from} JOIN {issues} ON i.number = n.n OR n.n = 3"),
                vec![3],
                1,
            ),
            (
                format!(
                    "SELECT (SELECT count(*) FROM {issues} WHERE number <= n.n) FROM {from} ORDER BY 1"
                ),
                vec![1, 2],
                1,
            ),
            (
                r#"SELECT count(*) FROM "sales.issues"('a') a, "sales.issues"('b') b"#.to_owned(),
                vec![4],
                2,
            ),
        ] {
            assert_eq!(f.ints(&sql), expected, "{sql}");
            assert_eq!(f.calls.len(), calls, "{sql}");
        }
    }

    #[test]
    fn the_arguments_of_a_call_keep_their_values() {
        let mut f = Fixture::new();
        for (sql, params, expected) in [
            ("1.0, -0.0", vec![], ["1.0", "-0.0"]),
            ("9007199254740993, TRUE", vec![], ["9007199254740993", "1"]),
            (
                "1-2, $1",
                vec![Scalar::Text("a\0b".into())],
                ["-1", "'a\0b'"],
            ),
            (
                "?, ?",
                vec![Scalar::Boolean(true), Scalar::Null],
                ["1", "NULL"],
            ),
        ] {
            let sql = format!(r#"SELECT number FROM "sales.issues"({sql})"#);
            f.run(&sql, params).unwrap();
            assert_eq!(f.calls, [expected], "{sql}");
        }
    }

    #[test]
    fn no_join_gives_an_argument_the_value_of_a_row() {
        let mut f = Fixture::new();
        let rows = r#"(SELECT n AS "1" FROM "sales.note")"#;
        let issues = r#""sales.issues""#;
        let refused = "the arguments of \"sales.issues\" must be values or parameters, not \
                       columns or expressions";
        for sql in [
            format!(r#"SELECT count(*) FROM {rows} JOIN {issues} USING ("1")"#),
            format!("SELECT count(*) FROM {rows} JOIN {issues} using /* c */ ('1')"),
            format!("SELECT count(*) FROM {rows} LEFT JOIN {issues} USING ([1])"),
            format!("SELECT count(*) FROM {rows} RIGHT JOIN {issues} USING (`1`)"),
            format!(r#"SELECT count(*) FROM {issues} FULL JOIN {rows} USING ("1")"#),
        ] {
            let result = f.run(&sql, vec![]);
            assert_eq!(
                result,
                Err(refused.to_owned()),
                "{sql}: calls {:?}",
                f.calls
            );
            assert!(f.calls.is_empty(), "{sql}");
        }
        let sql = format!(r#"SELECT count(*) FROM {rows} JOIN {rows} USING ("1")"#);
        assert_eq!(f.ints(&sql), [2], "{sql}");
        // SQLite leaves the hidden columns out of a NATURAL JOIN: there is one call.
        let sql = format!("SELECT count(*) FROM {rows} NATURAL JOIN {issues}");
        assert_eq!(f.ints(&sql), [4], "{sql}");
        assert_eq!(f.calls, [["NULL", "NULL"]]);
        for sql in [
            r#"INSERT INTO "sales.issues" ("1") SELECT n FROM "sales.note""#,
            r#"SELECT * FROM "sales.issues"('a') AS x("1")"#,
        ] {
            assert!(f.run(sql, vec![]).is_err(), "{sql}");
            assert!(f.calls.is_empty(), "{sql}");
        }
    }

    #[test]
    fn null_beside_more_conditions_than_sqlite_omits_is_refused() {
        let mut f = Fixture::new();
        let many = " AND number > 0".repeat(17);
        let query = |args: &str| {
            format!(r#"SELECT number FROM "sales.issues"({args}) WHERE 1=1{many} ORDER BY 1"#)
        };
        assert_eq!(f.ints(&query("'open', 1")), [1, 2]);
        assert_eq!(f.ints(&query("'open'")), [1, 2]);
        assert_eq!(
            f.run(&query("'open', NULL"), vec![]).unwrap_err(),
            "a query with this many conditions cannot give NULL to \"sales.issues\"; leave the \
             argument out or use a subquery"
        );
    }

    #[test]
    fn only_values_and_parameters_are_arguments_and_the_hidden_columns_are_refused() {
        let mut f = Fixture::new();
        let constant = "the arguments of \"sales.issues\" must be values or parameters, not \
                        columns or expressions";
        for args in ["n.id", "lower('a')", "(SELECT 'a')", "X'00'", "'a' || 'b'"] {
            let sql = format!(r#"SELECT i.number FROM "sales.note" n, "sales.issues"({args}) i"#);
            assert_eq!(f.run(&sql, vec![]).unwrap_err(), constant, "{sql}");
            assert!(f.calls.is_empty(), "{sql}");
        }
        for sql in [
            r#"SELECT "1" FROM "sales.issues"('a')"#,
            r#"SELECT number FROM "sales.issues" WHERE "1" = 'a'"#,
            r#"SELECT rowid FROM "sales.issues"('a')"#,
            r#"SELECT n FROM "sales.note" n JOIN "sales.issues" i ON i."2" = n.n"#,
        ] {
            let error = f.run(sql, vec![]).unwrap_err();
            assert!(error.starts_with("no such column: "), "{sql}: {error}");
        }
        for sql in [
            r#"SELECT * FROM "sales.issues"('a'), dbstat"#,
            r#"SELECT * FROM "sales.issues"('a'), pragma_table_info('sales.note')"#,
            r#"SELECT * FROM "sales.issues"('a'), sqlite_schema"#,
            r#"DELETE FROM "sales.issues""#,
            r#"SELECT * FROM "sales.issues"('a', 1, 2)"#,
            // The two forms of a parameter cannot be mixed.
            r#"SELECT * FROM "sales.issues"($1, ?)"#,
        ] {
            assert!(f.run(sql, vec![]).is_err(), "{sql}");
        }
    }

    #[test]
    fn a_watch_reads_a_function_and_a_migration_calls_none() {
        let f = Fixture::new();
        let db = &f.db.store.connection;
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred).unwrap();
        let compiled = f.store.transaction().load(&tx).unwrap();
        let statement = Statement {
            sql: r#"SELECT number FROM "sales.issues"('a')"#.to_owned(),
            params: Vec::new(),
        };
        let watch = QueryContext::reading(&tx, &compiled).unwrap();
        let _loaded = tx.functions().load(vec![]);
        let run = |sql: &str| {
            let statement = Statement {
                sql: sql.to_owned(),
                params: Vec::new(),
            };
            watch.run(&statement, Mode::Watch, &mut (1 << 20))
        };
        let error = run(r#"SELECT "1" FROM "sales.issues"('a')"#).unwrap_err();
        assert_eq!(error.into_sql().to_string(), "no such column: 1");
        let result = run(r#"SELECT number FROM "sales.issues"('a') LIMIT 0"#).unwrap();
        assert!(result.sources.contains(&TableName::from("sales.issues")));
        let result = run(r#"SELECT n FROM "sales.note""#).unwrap();
        assert!(!result.sources.contains(&TableName::from("sales.issues")));
        drop(tx);
        db.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_ATTACHED, 1)
            .unwrap();
        db.execute_batch("ATTACH ':memory:' AS new").unwrap();
        MIGRATE_GUARD_OFF.set(false);
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred).unwrap();
        let migration = QueryContext::migrating(&tx, &compiled, Arc::default()).unwrap();
        let error = migration.migrate(&statement.sql).unwrap_err().into_sql();
        assert!(
            error.to_string().contains("no such table: sales.issues"),
            "{error}"
        );
    }

    #[test]
    fn a_change_of_the_functions_reaches_a_connection_which_had_them() {
        let mut f = Fixture::new();
        let sql = r#"SELECT count(*) FROM "sales.issues"('a')"#;
        assert_eq!(f.ints(sql), [2]);
        f.define(&[
            function("issues", COLUMNS, ARGS),
            function("pulls", COLUMNS, ""),
        ]);
        assert_eq!(f.ints(r#"SELECT count(*) FROM "sales.pulls""#), [2]);
        f.define(&[function("issues", r#""n":{"type":"integer"}"#, "")]);
        // The rows of `issues` have the columns of the old definition.
        let error = f
            .run(r#"SELECT count(*) FROM "sales.pulls""#, vec![])
            .unwrap_err();
        assert_eq!(error, "no such table: sales.pulls");
        f.define(&[]);
        assert_eq!(
            f.run(sql, vec![]).unwrap_err(),
            "no such table: sales.issues"
        );
        let table: Definition = decode(
            br#"{"name":"issues","schema":{"type":"object","additionalProperties":false,
            "properties":{"id":{"type":"string","pattern":"^issues_[0-9a-hjkmnp-tv-z]{20}$"}},
            "required":["id"]}}"#,
        )
        .unwrap();
        f.db.store
            .transaction(GUARD, |tx| super::super::define(tx, &f.actor, &table))
            .unwrap();
        assert_eq!(f.ints(r#"SELECT count(*) FROM "sales.issues""#), [0]);
    }

    #[test]
    fn rows_of_another_form_are_refused() {
        let total = Arc::<AtomicUsize>::default();
        let definition = function("issues", COLUMNS, ARGS);
        let (_, compiled) = super::super::schema::Function::compile(
            Service {
                id: "7fb96693-d270-4b6a-9c70-39d56576c92b"
                    .to_owned()
                    .try_into()
                    .unwrap(),
                name: "sales".to_owned().try_into().unwrap(),
            },
            definition,
        )
        .unwrap();
        let compiled = Arc::new(compiled);
        let checked = |answer: FunctionRows| {
            let call = Call {
                function: Arc::clone(&compiled),
                args: Arc::default(),
            };
            let memory = Memory::new(&answer, &total).unwrap();
            Rows::new(call, answer, memory).is_ok()
        };
        assert!(checked(issues(&[])));
        for (column, cell) in [
            (0, int(1)),
            (1, text("no json")),
            (2, Cell::Null {}),
            (2, Cell::try_from(&Scalar::Real(1.0)).unwrap()),
            (4, int(1)),
        ] {
            let mut answer = issues(&[]);
            answer.rows[1].0[column] = cell.clone();
            assert!(!checked(answer), "{column}: {cell:?}");
        }
        let mut answer = issues(&[]);
        answer.columns.swap(0, 1);
        assert!(!checked(answer));
        assert_eq!(total.load(Ordering::Relaxed), 0);
    }
}
