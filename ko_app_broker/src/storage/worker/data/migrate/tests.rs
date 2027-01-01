#![allow(
    clippy::unwrap_used,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing
)]

use std::fs;
use std::io::{BufRead, BufReader};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use ko_wire::protocol::{
    self,
    tools::data::{Cell, Change, Definition, ServiceTables, Statement},
};
use rusqlite::ffi;

use super::super::Reply;
use super::super::job::direct::execute as job;
use super::*;
use crate::ipc::GUARD;
use crate::storage::sql::{Step, planted};
use crate::storage::tests::Project;
use crate::storage::transactions::{Key, Pool};
use crate::storage::watch::Peer;
use ko_wire::protocol::tools::data::{Row, Rows};

const ONE: NonZeroU64 = NonZeroU64::MIN;

/// A definition with the row id and the fields of `fields`, such as `"a":{"type":"string"}`.
pub(super) fn definition(name: &str, fields: &str, required: &str, indexes: &str) -> Definition {
    let prefix = crate::table_name::row_prefix(name);
    let fields = if fields.is_empty() {
        String::new()
    } else {
        format!(",{fields}")
    };
    let required = if required.is_empty() {
        String::new()
    } else {
        format!(",{required}")
    };
    let indexes = if indexes.is_empty() {
        String::new()
    } else {
        format!(r#","indexes":[{indexes}]"#)
    };
    let text = format!(
        r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^{prefix}_[0-9a-hjkmnp-tv-z]{{20}}$"}}{fields}}},"required":["id"{required}]}}{indexes}}}"#
    );
    protocol::decode(text.as_bytes()).unwrap()
}

const TITLE: &str = r#""title":{"type":"string"}"#;
const PRIORITY: &str = r#""title":{"type":"string"},"priority":{"type":"integer","minimum":1}"#;

fn todo() -> Definition {
    definition("Todo", TITLE, r#""title""#, "")
}

fn prioritized() -> Definition {
    definition("Todo", PRIORITY, r#""title","priority""#, "")
}

const ADD: &str = r#"INSERT INTO new."todo.Todo" (id, title, priority)
    SELECT id, title, 2 FROM "todo.Todo";"#;

pub(super) struct Fixture {
    pub(super) project: Project,
    pub(super) db: Database,
    pub(super) registry: Registry,
    pub(super) actor: Service,
}

#[derive(Debug, PartialEq)]
struct State {
    schema: Vec<String>,
    rows: Vec<String>,
}

pub(super) struct Ask {
    pub(super) sql: String,
    pub(super) tables: Vec<Definition>,
    pub(super) drop: Vec<&'static str>,
    pub(super) empty: Vec<&'static str>,
    pub(super) check: bool,
    pub(super) backup: bool,
}

impl Ask {
    pub(super) fn new(sql: &str, tables: Vec<Definition>) -> Self {
        Self {
            sql: sql.to_owned(),
            tables,
            drop: Vec::new(),
            empty: Vec::new(),
            check: false,
            backup: true,
        }
    }

    pub(super) fn op(&self, project: &Project) -> Operation {
        let names = |list: &[&str]| {
            list.iter()
                .map(|name| (*name).to_owned().try_into().unwrap())
                .collect()
        };
        Operation::Migrate {
            root: project.target().root.to_str().unwrap().to_owned(),
            sql: self.sql.clone(),
            services: vec![ServiceTables {
                name: "todo".to_owned().try_into().unwrap(),
                tables: self.tables.clone(),
            }],
            drop: names(&self.drop),
            empty: names(&self.empty),
            check: self.check,
            backup: self.backup,
        }
    }
}

pub(super) fn reply(mut output: Output) -> Reply {
    let (sender, receiver) = UnixStream::pair().unwrap();
    receiver.set_read_timeout(Some(GUARD)).unwrap();
    sender.set_nonblocking(true).unwrap();
    let reader = std::thread::spawn(move || {
        let mut line = String::new();
        BufReader::new(receiver).read_line(&mut line).unwrap();
        protocol::decode(line.as_bytes()).unwrap()
    });
    while !output.write(&sender).unwrap() {
        std::thread::yield_now();
    }
    reader.join().unwrap()
}

pub(super) fn statement(sql: &str) -> Operation {
    Operation::Execute {
        statement: Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        },
    }
}

impl Fixture {
    pub(super) fn open(project: Project) -> Self {
        let mut db = project.open();
        let actor = db
            .enroll(
                &"todo".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let registry = Registry::new(db.id());
        Self {
            project,
            db,
            registry,
            actor,
        }
    }

    /// `todo.Todo` with three rows.
    pub(super) fn new() -> Self {
        let mut this = Self::open(Project::new());
        this.define(todo());
        for n in 1..=3 {
            this.run(&format!(
                r#"INSERT INTO "todo.Todo" VALUES ('todo_{n:020}', 'title {n}')"#
            ));
        }
        this
    }

    pub(super) fn send(&mut self, op: Operation) -> Reply {
        let peer = Peer::new(ONE);
        reply(job(&mut self.db, &mut self.registry, ONE, peer, &self.actor, op).unwrap())
    }

    pub(super) fn define(&mut self, definition: Definition) {
        let reply = self.send(Operation::Define { definition });
        assert!(matches!(reply, Reply::Result { .. }), "{reply:?}");
    }

    pub(super) fn run(&mut self, sql: &str) -> Vec<Vec<Cell>> {
        match self.send(statement(sql)) {
            Reply::Result {
                outcome: Outcome::Executed { result },
                ..
            } => result.rows.into_iter().map(|row| row.0).collect(),
            reply => panic!("{sql}: {reply:?}"),
        }
    }

    pub(super) fn migrate(&mut self, ask: &Ask) -> Result<Outcome, (Failure, String)> {
        let op = ask.op(&self.project);
        match self.send(op) {
            Reply::Result { outcome, .. } => Ok(outcome),
            Reply::Error { kind, message, .. } => {
                let message = message.map_or_else(String::new, |text| text.as_ref().to_owned());
                Err((kind, message))
            }
            reply => panic!("{reply:?}"),
        }
    }

    fn texts(&self, sql: &str) -> Vec<String> {
        let db = &self.db.store.connection;
        let mut statement = db.prepare(sql).unwrap();
        let rows = statement.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }

    fn state(&self) -> State {
        let mut rows = Vec::new();
        for table in self.texts(
            "SELECT name FROM main.sqlite_schema WHERE type = 'table' AND instr(name, '.') \
             ORDER BY name",
        ) {
            let columns = self.texts(&format!(
                "SELECT name FROM pragma_table_info('{table}') ORDER BY cid"
            ));
            let all = columns
                .iter()
                .map(|name| format!("quote(\"{name}\")"))
                .collect::<Vec<_>>()
                .join(" || '|' || ");
            rows.extend(self.texts(&format!(
                "SELECT '{table}|' || {all} FROM \"{table}\" ORDER BY id"
            )));
        }
        let mut schema = self
            .texts("SELECT type || name || ifnull(sql, '') FROM main.sqlite_schema ORDER BY name");
        schema.extend(self.texts(
            "SELECT source || service_name || definition FROM main.koapp_definitions \
             ORDER BY source",
        ));
        State { schema, rows }
    }

    /// No attached database, no limit left over, no file of the failed run, and the
    /// database still works, also for a write and the next migration.
    fn assert_unharmed(&mut self, before: &State) {
        assert_eq!(&self.state(), before);
        assert_eq!(self.backups(), Vec::<String>::new());
        assert_eq!(
            self.texts("SELECT name FROM pragma_database_list WHERE name != 'temp'"),
            ["main"]
        );
        let db = &self.db.store.connection;
        assert_eq!(db.limit(Limit::SQLITE_LIMIT_ATTACHED).unwrap(), 0);
        assert!(db.is_autocommit());
        assert!(db.execute_batch("ATTACH '' AS other").is_err());
        planted::clear(&self.project.state());
        self.run(r#"UPDATE "todo.Todo" SET title = title"#);
        let mut ask = Ask::new(ADD, vec![prioritized()]);
        ask.backup = false;
        self.migrate(&ask).unwrap();
    }

    fn backups(&self) -> Vec<String> {
        let Ok(entries) = fs::read_dir(self.project.state().join("backups")) else {
            return Vec::new();
        };
        let mut names: Vec<_> = entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }
}

fn migrated(outcome: &Outcome) -> Vec<(String, String, String, Change)> {
    let Outcome::Migrated { tables, .. } = outcome else {
        panic!("{outcome:?}")
    };
    tables
        .iter()
        .map(|table| {
            (
                table.name.as_ref().clone(),
                table.old.as_ref().to_owned(),
                table.new.as_ref().to_owned(),
                table.kind,
            )
        })
        .collect()
}

fn row(name: &str, old: i64, new: i64, change: Change) -> (String, String, String, Change) {
    (name.into(), old.to_string(), new.to_string(), change)
}

fn text(value: &str) -> Cell {
    Cell::Text {
        value: value.to_owned(),
    }
}

fn integer(value: i64) -> Cell {
    Cell::Integer {
        value: value.to_string().try_into().unwrap(),
    }
}

#[test]
fn adds_renames_retypes_and_removes_columns() {
    let mut fix = Fixture::new();
    let ids = fix.texts(r#"SELECT id FROM "todo.Todo" ORDER BY id"#);
    let outcome = fix.migrate(&Ask::new(ADD, vec![prioritized()])).unwrap();
    assert_eq!(
        migrated(&outcome),
        [row("todo.Todo", 3, 3, Change::Rebuilt)]
    );
    assert_eq!(
        fix.run(r#"SELECT title, priority FROM "todo.Todo" ORDER BY id LIMIT 1"#),
        [[text("title 1"), integer(2)]]
    );

    let renamed = definition(
        "Todo",
        r#""name":{"type":"string"},"priority":{"type":"string"}"#,
        r#""name","priority""#,
        "",
    );
    let sql = r#"INSERT INTO new."todo.Todo" (id, name, priority)
        SELECT id, title, CAST(priority AS TEXT) || '!' FROM "todo.Todo""#;
    fix.migrate(&Ask::new(sql, vec![renamed])).unwrap();
    assert_eq!(
        fix.run(r#"SELECT name, priority FROM "todo.Todo" ORDER BY id LIMIT 1"#),
        [[text("title 1"), text("2!")]]
    );

    let bare = definition("Todo", "", "", "");
    let sql = r#"INSERT INTO new."todo.Todo" SELECT id FROM "todo.Todo""#;
    fix.migrate(&Ask::new(sql, vec![bare.clone()])).unwrap();
    assert_eq!(fix.texts(r#"SELECT id FROM "todo.Todo" ORDER BY id"#), ids);
    // The definition is the one of a define, and the database opens again with it.
    fix.define(bare);
    let Fixture { project, db, .. } = fix;
    db.close().unwrap();
    project.open().close().unwrap();
}

#[test]
fn keeps_the_exact_values() {
    let fields = r#""real":{"type":"number"},"json":{"type":"array","items":{"type":"string"}},"flag":{"type":"boolean"}"#;
    let mut fix = Fixture::open(Project::new());
    fix.define(definition("Value", fields, "", ""));
    for (n, real) in [(1, "-0.0"), (2, "1e300"), (3, "0.1")] {
        fix.run(&format!(
            r#"INSERT INTO "todo.Value" (id, "real", "json", flag)
               VALUES ('value_{n:020}', {real}, '[ "a","b" ]', true)"#
        ));
    }
    fix.run(r#"INSERT INTO "todo.Value" (id, flag) VALUES ('value_00000000000000000004', false)"#);
    let read = r#"SELECT id, "real", "json", flag FROM "todo.Value" ORDER BY id"#;
    let before = fix.run(read);
    let wider = definition(
        "Value",
        &format!(r#"{fields},"extra":{{"type":"string"}}"#),
        "",
        "",
    );
    let sql = r#"INSERT INTO new."todo.Value" (id, "real", "json", flag)
        SELECT id, "real", "json", flag FROM "todo.Value""#;
    fix.migrate(&Ask::new(sql, vec![wider])).unwrap();
    assert_eq!(fix.run(read), before);
    assert_eq!(
        fix.texts(r#"SELECT "json" FROM "todo.Value" ORDER BY id LIMIT 1"#),
        [r#"[ "a","b" ]"#]
    );
    let bits = |value: f64| Cell::Real {
        value: format!("{:016x}", value.to_bits()).try_into().unwrap(),
    };
    let reals: Vec<_> = before.iter().map(|row| row[1].clone()).collect();
    assert_eq!(reals, [bits(-0.0), bits(1e300), bits(0.1), Cell::Null {}]);
    // A default id is new.
    let sql = r#"INSERT INTO new."todo.Value" SELECT flag, id, "json", "real" FROM "todo.Value";
        INSERT INTO new."todo.Value" (flag) VALUES (true)"#;
    let widest = definition("Value", fields, "", "");
    fix.migrate(&Ask::new(sql, vec![widest])).unwrap();
    assert_eq!(
        fix.run(r#"SELECT count(*) FROM "todo.Value""#),
        [[integer(5)]]
    );
}

#[test]
fn splits_renames_and_drops_tables() {
    let mut fix = Fixture::new();
    let task = definition("Task", TITLE, r#""title""#, "");
    let done = definition("Done", TITLE, "", "");
    let sql = r#"
        -- A row id has the prefix of its table.
        INSERT INTO new."todo.Task" SELECT 'task_' || substr(id, 6), title FROM "todo.Todo"
            WHERE title != 'title 3';
        INSERT INTO "todo.Done" SELECT 'done_' || substr(id, 6), title FROM "todo.Todo"
            WHERE title = 'title 3';
    "#;
    let mut ask = Ask::new(sql, vec![task, done]);
    ask.drop = vec!["todo.Todo"];
    let outcome = fix.migrate(&ask).unwrap();
    assert_eq!(
        migrated(&outcome),
        [
            row("todo.Done", 0, 1, Change::Created),
            row("todo.Task", 0, 2, Change::Created),
            row("todo.Todo", 3, 0, Change::Dropped),
        ]
    );
    assert_eq!(
        fix.run(r#"SELECT id FROM "todo.Done""#),
        [[text("done_00000000000000000003")]]
    );
    assert_eq!(
        fix.send(statement(r#"SELECT * FROM "todo.Todo""#)).kind(),
        Failure::Invalid
    );

    // A drop alone needs no SQL.
    let mut ask = Ask::new("", vec![definition("Task", TITLE, r#""title""#, "")]);
    ask.drop = vec!["todo.Done"];
    assert_eq!(
        migrated(&fix.migrate(&ask).unwrap()),
        [row("todo.Done", 1, 0, Change::Dropped)]
    );
}

impl Reply {
    fn kind(&self) -> Failure {
        match self {
            Self::Error { kind, .. } => *kind,
            reply => panic!("{reply:?}"),
        }
    }
}

#[test]
fn refuses_what_it_cannot_do() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let mut refused = |ask: Ask, expected: &str| {
        let (_, text) = fix.migrate(&ask).unwrap_err();
        assert!(text.contains(expected), "{expected}: {text}");
        assert_eq!(fix.state(), before, "{expected}");
    };
    refused(Ask::new("", vec![todo()]), "there is nothing to migrate");
    let mut ask = Ask::new("", vec![todo()]);
    ask.drop = vec!["todo.Todo"];
    refused(ask, "a service file declares it");
    let mut ask = Ask::new("", vec![todo()]);
    ask.drop = vec!["todo.None"];
    refused(ask, "no such table");
    let mut ask = Ask::new("", vec![todo()]);
    ask.empty = vec!["todo.Todo"];
    refused(ask, "does not rebuild");
    refused(
        Ask::new("", vec![definition("todo", TITLE, "", "")]),
        "differs from its name only in case. Rename in two steps, through another name.",
    );
    refused(
        Ask::new("", vec![prioritized()]),
        "table \"todo.Todo\" would keep none of its 3 rows: copy them with their id into new.\"todo.Todo\", \
         or --empty todo.Todo",
    );
    let mut ask = Ask::new(ADD, vec![prioritized()]);
    ask.tables.push(prioritized());
    refused(ask, "is declared twice");

    let mut ask = Ask::new("", vec![prioritized()]);
    ask.empty = vec!["todo.Todo"];
    assert_eq!(
        migrated(&fix.migrate(&ask).unwrap()),
        [row("todo.Todo", 3, 0, Change::Rebuilt)]
    );

    let mut op = Ask::new("", vec![todo()]).op(&fix.project);
    if let Operation::Migrate { root, .. } = &mut op {
        root.push_str("/sub");
    }
    let reply = fix.send(op);
    let Reply::Error {
        message: Some(message),
        ..
    } = reply
    else {
        panic!("{reply:?}")
    };
    let root = fix.project.target().root;
    assert_eq!(
        *message.as_ref(),
        format!(
            "this broker serves the project {}: run koapp migrate there",
            root.display()
        )
    );
}

#[test]
fn makes_indexes_and_refuses_a_violated_unique_one() {
    let mut fix = Fixture::new();
    let unique = r#"{"unique":true,"on":[{"field":"priority","desc":false}]}"#;
    let indexed = definition("Todo", PRIORITY, r#""title","priority""#, unique);
    let before = fix.state();
    let (kind, text) = fix
        .migrate(&Ask::new(ADD, vec![indexed.clone()]))
        .unwrap_err();
    assert_eq!(
        (kind, text.as_str()),
        (
            Failure::Conflict,
            "unique index on priority: two rows have the same values"
        )
    );
    fix.assert_unharmed(&before);

    let mut fix = Fixture::new();
    let sql = r#"INSERT INTO new."todo.Todo" (id, title, priority)
        SELECT id, title, row_number() OVER (ORDER BY id) FROM "todo.Todo""#;
    fix.migrate(&Ask::new(sql, vec![indexed.clone()])).unwrap();
    assert_eq!(
        fix.texts("SELECT count(*) || '' FROM sqlite_schema WHERE type = 'index' AND sql NOT NULL"),
        ["1"]
    );
    fix.define(indexed);
}

#[test]
fn a_failed_statement_changes_nothing() {
    for (sql, expected) in [
        (
            r#"INSERT INTO new."todo.Todo" (id, title, priority) SELECT id, title, 1 FROM "todo.Todo";
               INSERT INTO new."todo.Todo" (id, title, priority) SELECT id, nope, 1 FROM "todo.Todo""#,
            "no such column: nope",
        ),
        (
            r#"INSERT INTO new."todo.Todo" (id, title, priority) SELECT id, title, 0 FROM "todo.Todo""#,
            "field \"priority\" of table \"todo.Todo\"",
        ),
        (
            r#"INSERT INTO new."todo.Todo" (id, title) SELECT id, title FROM "todo.Todo""#,
            "NOT NULL constraint failed: todo.Todo.priority",
        ),
        (
            r#"INSERT INTO new."todo.Todo" (id, title, priority) SELECT 'x', title, 1 FROM "todo.Todo""#,
            "statement 1",
        ),
        ("SELECT ?", "1 parameters"),
        ("SELECT '", "statement 1"),
    ] {
        let mut fix = Fixture::new();
        let before = fix.state();
        let (_, text) = fix
            .migrate(&Ask::new(sql, vec![prioritized()]))
            .unwrap_err();
        assert!(text.contains(expected), "{expected}: {text}");
        fix.assert_unharmed(&before);
    }
}

/// A name of a backup which a run did not end.
const PARTIAL: &str = "db-00000000T000000.000000Z.sqlite.partial";

fn full() -> rusqlite::Result<()> {
    let code = ffi::Error::new(ffi::SQLITE_FULL);
    Err(rusqlite::Error::SqliteFailure(code, None))
}

#[test]
fn a_failure_at_each_step_changes_nothing() {
    for step in [
        Step::Backup,
        Step::Attach,
        Step::Create,
        Step::Statement,
        Step::Copy,
        Step::Index,
        Step::Definitions,
    ] {
        let mut fix = Fixture::new();
        let before = fix.state();
        planted::set(&fix.project.state(), step, full);
        let (kind, text) = fix
            .migrate(&Ask::new(ADD, vec![prioritized()]))
            .unwrap_err();
        assert_eq!(kind, Failure::Busy, "{step:?}: {text}");
        let expected = if step == Step::Backup {
            "--no-backup"
        } else {
            "not enough free space for the migration, nothing was changed"
        };
        assert!(text.contains(expected), "{step:?}: {text}");
        fix.assert_unharmed(&before);
    }
}

/// `COMMIT` can write `new` after `main` is durable, so each of its errors is unknown.
#[test]
fn an_error_of_commit_is_an_unknown_outcome_and_keeps_the_backup() {
    use crate::storage::injected::{self, Commit};

    for (commit, committed) in [
        (Commit::FullOpen, false),
        (Commit::FullRolledBack, false),
        (Commit::Io, false),
        (Commit::FullCommitted, true),
    ] {
        let mut fix = Fixture::new();
        let before = fix.state();
        // Set it at the last step, so that no earlier `COMMIT` takes it.
        let state = fix.project.state();
        let path = state.clone();
        planted::set(&state, Step::Definitions, move || {
            injected::set(&path, commit);
            Ok(())
        });
        let op = Ask::new(ADD, vec![prioritized()]).op(&fix.project);
        let peer = Peer::new(ONE);
        let result = job(&mut fix.db, &mut fix.registry, ONE, peer, &fix.actor, op);
        assert!(result.is_err(), "{commit:?}");
        planted::clear(&state);
        assert_eq!(fix.backups().len(), 1, "{commit:?}");
        let Fixture { project, db, .. } = fix;
        drop(db);
        let fix = Fixture::open(project);
        assert_eq!(fix.state() != before, committed, "{commit:?}");
    }
}

#[test]
fn a_check_changes_nothing() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let mut ask = Ask::new(ADD, vec![prioritized()]);
    ask.check = true;
    let outcome = fix.migrate(&ask).unwrap();
    assert_eq!(
        migrated(&outcome),
        [row("todo.Todo", 3, 3, Change::Rebuilt)]
    );
    assert!(matches!(outcome, Outcome::Migrated { backup: None, .. }));
    fix.assert_unharmed(&before);
}

#[test]
fn a_cancel_stops_the_backup_the_statement_and_the_copy() {
    for step in [Step::Backup, Step::Statement, Step::Copy] {
        let mut fix = Fixture::new();
        // More than one step of a backup and than one step of a progress handler.
        fix.run(
            r#"INSERT INTO "todo.Todo" WITH RECURSIVE c(x) AS (SELECT 10 UNION ALL
               SELECT x + 1 FROM c WHERE x < 20000) SELECT printf('todo_%020d', x),
               printf('%0500d', x) FROM c"#,
        );
        let before = fix.state();
        let cancel = fix.db.store.cancel.clone();
        planted::set(&fix.project.state(), step, move || {
            cancel.cancel();
            Ok(())
        });
        let (kind, _) = fix
            .migrate(&Ask::new(ADD, vec![prioritized()]))
            .unwrap_err();
        assert_eq!(kind, Failure::Cancelled, "{step:?}");
        fix.db.store.cancel = crate::storage::cancel::Cancel::new();
        fix.assert_unharmed(&before);
    }
}

#[test]
fn the_documented_restore_opens_the_backup() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let outcome = fix.migrate(&Ask::new(ADD, vec![prioritized()])).unwrap();
    let Outcome::Migrated {
        backup: Some(backup),
        ..
    } = outcome
    else {
        panic!("{outcome:?}")
    };
    assert_eq!(fix.backups().len(), 1);
    assert_eq!(
        fs::metadata(&backup).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let Fixture { project, db, .. } = fix;
    db.close().unwrap();
    let state = project.state();
    for name in ["db", "db-wal", "db-shm"] {
        let _ = fs::remove_file(state.join(name));
    }
    fs::copy(&backup, state.join("db")).unwrap();
    fs::set_permissions(state.join("db"), fs::Permissions::from_mode(0o600)).unwrap();
    let db = project.open();
    let registry = Registry::new(db.id());
    let fix = Fixture {
        actor: Service {
            name: "todo".to_owned().try_into().unwrap(),
            id: db
                .store
                .connection
                .query_row("SELECT id FROM koapp_services", [], |row| {
                    row.get::<_, String>(0)
                })
                .unwrap()
                .try_into()
                .unwrap(),
        },
        project,
        db,
        registry,
    };
    assert_eq!(fix.state(), before);
}

#[test]
fn keeps_the_newest_backups_and_removes_partial_ones() {
    let mut fix = Fixture::new();
    // On Linux the new `backups` inherits the setgid bit.
    fs::set_permissions(fix.project.state(), fs::Permissions::from_mode(0o2755)).unwrap();
    let mut made = Vec::new();
    for n in 0..7 {
        let (tables, sql) = if n % 2 == 0 {
            (prioritized(), ADD)
        } else {
            (
                todo(),
                r#"INSERT INTO new."todo.Todo" SELECT id, title FROM "todo.Todo""#,
            )
        };
        let outcome = fix.migrate(&Ask::new(sql, vec![tables])).unwrap();
        let Outcome::Migrated {
            backup: Some(backup),
            ..
        } = outcome
        else {
            panic!("{outcome:?}")
        };
        made.push(backup.rsplit('/').next().unwrap().to_owned());
        let directory = fix.project.state().join("backups");
        fs::write(directory.join(PARTIAL), "x").unwrap();
    }
    let mut kept = made.split_off(2);
    kept.insert(0, PARTIAL.into());
    assert_eq!(fix.backups(), kept);
    // A failed migration removes the partial file, and pushes out no older backup.
    planted::set(&fix.project.state(), Step::Definitions, full);
    let sql = r#"INSERT INTO new."todo.Todo" SELECT id, title FROM "todo.Todo""#;
    fix.migrate(&Ask::new(sql, vec![todo()])).unwrap_err();
    assert_eq!(fix.backups(), kept[1..]);
    planted::clear(&fix.project.state());

    let directory = fix.project.state().join("backups");
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o777)).unwrap();
    let (kind, text) = fix.migrate(&Ask::new(sql, vec![todo()])).unwrap_err();
    assert_eq!(
        (kind, text.as_str()),
        (
            Failure::Refused,
            "the backup failed: invalid backup directory"
        )
    );
}

#[test]
fn a_statement_writes_only_new_tables() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let write_new = "a migration writes only the new tables: write new.\"todo.Todo\"";
    for (sql, expected) in [
        (
            r#"INSERT INTO "todo.Todo" VALUES ('todo_00000000000000000009', 'x')"#,
            write_new,
        ),
        (r#"DELETE FROM "todo.Todo""#, write_new),
        (r#"DELETE FROM main."todo.Todo" WHERE 1"#, write_new),
        (r#"UPDATE main."todo.Todo" SET title = 'x'"#, write_new),
        (
            r#"REPLACE INTO main."todo.Todo" SELECT * FROM "todo.Todo""#,
            write_new,
        ),
        (
            r#"INSERT INTO main."todo.Todo" SELECT * FROM "todo.Todo" WHERE true
               ON CONFLICT (id) DO UPDATE SET title = 'x'"#,
            write_new,
        ),
        (
            r#"WITH new AS (SELECT 1) DELETE FROM main."todo.Todo""#,
            write_new,
        ),
        (r#"SELECT * FROM koapp_services"#, "not available"),
        (r#"SELECT * FROM main.koapp_services"#, "not available"),
        (
            r#"SELECT * FROM "main".[koapp_definitions]"#,
            "not available",
        ),
        (r#"SELECT count(*) FROM koapp_services"#, "not available"),
        (r#"DELETE FROM main.koapp_services"#, "not available"),
        (r#"SELECT * FROM sqlite_schema"#, "not available"),
        (r#"SELECT * FROM main.sqlite_schema"#, "not available"),
        (r#"SELECT * FROM new.sqlite_schema"#, "not available"),
        (r#"SELECT * FROM "new".sqlite_master"#, "not available"),
        (
            r#"SELECT count(*) FROM temp.sqlite_schema"#,
            "not available",
        ),
        (r#"SELECT * FROM new.koapp_services"#, "no such table"),
        (r#"DELETE FROM new.sqlite_schema"#, ""),
        (r#"SELECT * FROM pragma_table_info('todo.Todo')"#, ""),
        (r#"SELECT * FROM pragma_database_list"#, ""),
        (r#"PRAGMA user_version"#, "PRAGMA is not allowed"),
        (r#"PRAGMA new.journal_mode = OFF"#, "PRAGMA is not allowed"),
        (r#"ATTACH '' AS other"#, ""),
        (r#"DETACH new"#, ""),
        (r#"VACUUM"#, ""),
        (r#"VACUUM new"#, ""),
        (r#"VACUUM INTO '/tmp/koapp-migrate-never'"#, ""),
        (r#"CREATE TABLE new.x (a)"#, "DDL is not allowed"),
        (r#"CREATE TEMP TABLE x (a)"#, ""),
        (r#"CREATE INDEX new.i ON "todo.Todo" (title)"#, ""),
        (r#"DROP TABLE new."todo.Todo""#, "DDL is not allowed"),
        (r#"DROP TABLE main."todo.Todo""#, "DDL is not allowed"),
        (r#"ALTER TABLE new."todo.Todo" ADD x"#, ""),
        (r#"REINDEX"#, ""),
        (r#"ANALYZE"#, ""),
        (r#"BEGIN"#, "transaction control"),
        (r#"COMMIT"#, "transaction control"),
        (r#"ROLLBACK"#, "transaction control"),
        (r#"SAVEPOINT a"#, "transaction control"),
        (r#"EXPLAIN SELECT 1"#, "EXPLAIN is not allowed"),
        (r#"SELECT changes()"#, "changes() works only"),
        (
            r#"SELECT last_insert_rowid()"#,
            "last_insert_rowid() works only",
        ),
        (r#"SELECT load_extension('x')"#, "load_extension"),
        (
            r#"SELECT * FROM "todo.Todo" NATURAL JOIN koapp_services"#,
            "not available",
        ),
        (
            r#"SELECT * FROM "todo.Todo" JOIN sqlite_schema USING (title)"#,
            "",
        ),
    ] {
        for sql in [sql.to_owned(), format!("{ADD} {sql}")] {
            let (_, text) = fix
                .migrate(&Ask::new(&sql, vec![prioritized()]))
                .unwrap_err();
            assert!(text.contains(expected), "{sql}: {text}");
            assert_eq!(fix.state(), before, "{sql}");
        }
    }
    assert!(!std::path::Path::new("/tmp/koapp-migrate-never").exists());
    // These spellings name the new table. An old row stays.
    let sql = r#"
        INSERT INTO "new"."todo.Todo" (id, title, priority) SELECT id, title, 1 FROM "todo.Todo";
        UPDATE [new].[todo.Todo] SET priority = 2 WHERE priority = 1;
        DELETE FROM `new`.`todo.Todo` WHERE title = 'title 2';
        WITH new AS (SELECT 3 AS n) UPDATE new."todo.Todo" SET priority = (SELECT n FROM new);
        SELECT count(*) FROM new."todo.Todo" AS new;
    "#;
    assert_eq!(
        migrated(&fix.migrate(&Ask::new(sql, vec![prioritized()])).unwrap()),
        [row("todo.Todo", 3, 2, Change::Rebuilt)]
    );
    // The database takes no attached one, also after jobs which failed.
    assert!(
        fix.db
            .store
            .connection
            .execute_batch("ATTACH '' AS x")
            .is_err()
    );
    assert_eq!(
        fix.send(statement("ATTACH '' AS x")).kind(),
        Failure::Refused
    );
}

/// The manager's cases: a watch and the capture of writes around a change of columns.
#[test]
fn a_watch_and_each_write_work_after_a_change_of_columns() {
    use crate::storage::watch::WatchPlan;

    let added = definition(
        "Todo",
        r#""title":{"type":"string"},"note":{"type":"string"}"#,
        r#""title""#,
        "",
    );
    let removed = definition("Todo", "", "", "");
    let retyped = definition("Todo", r#""title":{"type":"integer"}"#, r#""title""#, "");
    for (definition, sql, columns) in [
        (
            added,
            r#"INSERT INTO new."todo.Todo" (id, title) SELECT * FROM "todo.Todo""#,
            "id, title, note",
        ),
        (
            removed,
            r#"INSERT INTO new."todo.Todo" SELECT id FROM "todo.Todo""#,
            "id",
        ),
        (
            retyped,
            r#"INSERT INTO new."todo.Todo" SELECT id, length(title) FROM "todo.Todo""#,
            "id, title",
        ),
    ] {
        let mut fix = Fixture::new();
        let watch = |fix: &mut Fixture, columns: &str| {
            let op = Operation::Watch {
                statement: Statement {
                    sql: format!(r#"SELECT {columns} FROM "todo.Todo""#),
                    params: Vec::new(),
                },
            };
            match fix.send(op) {
                Reply::Result {
                    outcome: Outcome::Reset { watch, items, .. },
                    ..
                } => (watch, items.len()),
                reply => panic!("{reply:?}"),
            }
        };
        let (old, _) = watch(&mut fix, "id, title");
        assert_eq!(
            fix.registry.plan(Peer::new(ONE), old).unwrap(),
            WatchPlan::Incremental
        );
        // A write transaction records the columns of the watch before the change.
        let mut pool = Pool::open(&mut fix.db).unwrap();
        let mut slots = pool.slots();
        let key = Key::new(ONE);
        let write = |sql: &str| protocol::tools::data::Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        slots.begin(&mut fix.db, key).unwrap().unwrap();
        slots
            .execute(
                &mut fix.db,
                &fix.registry,
                key,
                &fix.actor,
                write(r#"UPDATE "todo.Todo" SET title = title"#),
            )
            .unwrap()
            .unwrap();
        slots
            .end(&mut fix.db, &mut fix.registry, key, true)
            .unwrap()
            .unwrap();
        slots.release_capture(&mut fix.db).unwrap();
        fix.migrate(&Ask::new(sql, vec![definition])).unwrap();

        let row = |n: u32| format!("todo_{n:020}");
        let update = r#"UPDATE "todo.Todo" SET id = id"#;
        // A transaction first: its capture does not sample the registry.
        for round in 0..2 {
            slots.begin(&mut fix.db, key).unwrap().unwrap();
            slots
                .execute(&mut fix.db, &fix.registry, key, &fix.actor, write(update))
                .unwrap()
                .unwrap();
            slots
                .end(&mut fix.db, &mut fix.registry, key, true)
                .unwrap()
                .unwrap();
            fix.run(update);
            let batch = Operation::ExecuteBatch {
                statements: vec![write(update), write(update)],
            };
            let reply = fix.send(batch);
            assert!(matches!(reply, Reply::Result { .. }), "{round}: {reply:?}");
            let (new, rows) = watch(&mut fix, columns);
            assert_eq!(rows, 3 + round as usize, "{columns}");
            fix.run(&format!(
                r#"DELETE FROM "todo.Todo" WHERE id = '{}'"#,
                row(100)
            ));
            let value = if columns == "id" {
                format!("(id) VALUES ('{}')", row(4))
            } else {
                format!("(id, title) VALUES ('{}', 4)", row(4))
            };
            if round == 0 {
                fix.run(&format!(r#"INSERT INTO "todo.Todo" {value}"#));
                // Neither watch is stale after the write.
                let peer = Peer::new(ONE);
                for watch in [old, new] {
                    let version = fix.registry.plan(peer, watch);
                    assert!(version.is_ok(), "{version:?}");
                    let first = NonZeroU64::MIN.into();
                    assert!(
                        fix.registry
                            .needs_refresh(peer, watch, Some(first))
                            .unwrap(),
                        "{columns}"
                    );
                }
            }
        }
        drop(slots);
        pool.close().unwrap();
    }
}

#[test]
fn a_dropped_table_leaves_the_capture_of_the_write_connection_usable() {
    let mut fix = Fixture::new();
    fix.define(definition("Other", "", "", ""));
    fix.send(Operation::Watch {
        statement: Statement {
            sql: r#"SELECT title FROM "todo.Todo""#.to_owned(),
            params: Vec::new(),
        },
    });
    let mut pool = Pool::open(&mut fix.db).unwrap();
    let mut slots = pool.slots();
    let key = Key::new(ONE);
    let insert = |n: u32| protocol::tools::data::Statement {
        sql: format!(r#"INSERT INTO "todo.Other" VALUES ('other_{n:020}')"#),
        params: Vec::new(),
    };
    for n in 1..=2 {
        slots.begin(&mut fix.db, key).unwrap().unwrap();
        slots
            .execute(&mut fix.db, &fix.registry, key, &fix.actor, insert(n))
            .unwrap()
            .unwrap();
        slots
            .end(&mut fix.db, &mut fix.registry, key, true)
            .unwrap()
            .unwrap();
        if n == 1 {
            // As the storage process does before the migration.
            slots.release_capture(&mut fix.db).unwrap();
            let mut ask = Ask::new("", vec![definition("Other", "", "", "")]);
            ask.drop = vec!["todo.Todo"];
            fix.migrate(&ask).unwrap();
        }
    }
    drop(slots);
    pool.close().unwrap();
}

const HOLD: &str = "KOAPP_MIGRATE_TEST_ROOT";

/// Kills a process of the test program in a migration, at `step`.
fn killed_at(step: Step) {
    use std::io::Read as _;
    use std::os::fd::AsFd;
    use std::os::unix::ffi::OsStrExt;
    use std::time::Instant;

    use ko_sys::pid::Waited;
    use ko_sys::signal::Signal;

    let mut fix = Fixture::new();
    // More than the page cache, so that the WAL has pages of the open transaction.
    fix.run(
        r#"INSERT INTO "todo.Todo" WITH RECURSIVE c(x) AS (SELECT 10 UNION ALL
           SELECT x + 1 FROM c WHERE x < 20000) SELECT printf('todo_%020d', x),
           printf('%0500d', x) FROM c"#,
    );
    let before = fix.state();
    let Fixture {
        project, db, actor, ..
    } = fix;
    db.close().unwrap();

    let module = module_path!().split_once("::").unwrap().1;
    let name = format!("{module}::the_process_of_a_migration_can_be_killed");
    let held = format!("{step:?} {}", project.target().root.display());
    let env: Vec<Vec<u8>> = std::env::vars_os()
        .chain([(HOLD.into(), held.into())])
        .map(|(key, value)| [key.as_bytes(), b"=", value.as_bytes()].concat())
        .collect();
    let (output, input) = std::io::pipe().unwrap();
    let child = ko_sys::spawn::program(
        &std::env::current_exe().unwrap(),
        &[&name, "--exact", "--nocapture"],
        &[(input.as_fd(), 1)],
        ko_sys::spawn::Env::Only(&env),
        None,
    )
    .unwrap();
    drop(input);
    let (done, reached) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut lines = std::io::BufReader::new(output);
        let mut text = String::new();
        while lines.read_line(&mut text).unwrap() != 0 {
            if text.contains("REACHED") {
                done.send(()).unwrap();
                break;
            }
        }
        let _ = lines.read_to_string(&mut text);
    });
    reached.recv_timeout(GUARD).unwrap();
    child.signal(Signal::Kill).unwrap();
    let start = Instant::now();
    while child.try_wait().unwrap() == Waited::Running {
        assert!(start.elapsed() < GUARD);
        std::thread::yield_now();
    }
    reader.join().unwrap();

    let db = project.open();
    let registry = Registry::new(db.id());
    let fix = Fixture {
        project,
        db,
        registry,
        actor,
    };
    assert_eq!(fix.state(), before, "{step:?}");
}

#[test]
fn a_kill_during_the_statement_leaves_the_old_rows() {
    killed_at(Step::Statement);
}

#[test]
fn a_kill_after_the_final_copy_leaves_the_old_rows() {
    killed_at(Step::Definitions);
}

/// The process of [`killed_at`]. Without it, this does nothing.
#[test]
fn the_process_of_a_migration_can_be_killed() {
    use std::io::Write as _;

    let Ok(held) = std::env::var(HOLD) else {
        return;
    };
    let (step, root) = held.split_once(' ').unwrap();
    let step = [Step::Statement, Step::Definitions]
        .into_iter()
        .find(|known| format!("{known:?}") == step)
        .unwrap();
    let metadata = fs::metadata(root).unwrap();
    let target = crate::admission::Target {
        root: root.into(),
        device: std::os::unix::fs::MetadataExt::dev(&metadata).to_string(),
        inode: std::os::unix::fs::MetadataExt::ino(&metadata).to_string(),
    };
    let mut db = Database::open(&target).unwrap();
    let actor = Service {
        name: "todo".to_owned().try_into().unwrap(),
        id: db
            .store
            .connection
            .query_row("SELECT id FROM koapp_services", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap()
            .try_into()
            .unwrap(),
    };
    let state = target.root.join(".koapp");
    let reached = Arc::new(AtomicUsize::new(0));
    planted::set(&state, step, move || {
        // The first statement has run when the second one starts.
        if step != Step::Statement || reached.fetch_add(1, Ordering::SeqCst) == 1 {
            let mut out = std::io::stdout().lock();
            writeln!(out, "REACHED").unwrap();
            out.flush().unwrap();
            loop {
                std::thread::park();
            }
        }
        Ok(())
    });
    let mut registry = Registry::new(db.id());
    let project = Project::adopted(root);
    let op = Ask::new(&format!("{ADD} SELECT 1"), vec![prioritized()]).op(&project);
    std::mem::forget(project);
    let peer = Peer::new(ONE);
    let _ = job(&mut db, &mut registry, ONE, peer, &actor, op);
}

#[test]
#[ignore = "a measurement, run it with --release"]
fn a_million_rows_get_a_column() {
    use std::io::Write as _;
    use std::sync::Mutex;
    use std::time::Instant;

    const FIELDS: &str = r#""a":{"type":"string"},"b":{"type":"string"},"c":{"type":"integer"},"d":{"type":"number"},"e":{"type":"boolean"}"#;
    const INDEXES: &str = r#"{"unique":false,"on":[{"field":"a","desc":false}]},{"unique":false,"on":[{"field":"c","desc":false},{"field":"d","desc":false}]}"#;
    let mut fix = Fixture::open(Project::new());
    fix.define(definition("Big", FIELDS, "", INDEXES));
    fix.run(
        r#"INSERT INTO "todo.Big" (id, a, b, c, d, e) WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL
           SELECT x + 1 FROM n WHERE x < 1000000) SELECT printf('big_%020d', x),
           printf('title %d', x), printf('a longer text of the row %d', x), x, x * 0.5,
           iif(x % 2, true, false) FROM n"#,
    );
    let marks = Arc::new(Mutex::new(Vec::new()));
    for step in [
        Step::Backup,
        Step::Attach,
        Step::Statement,
        Step::Copy,
        Step::Index,
        Step::Definitions,
    ] {
        let marks = Arc::clone(&marks);
        planted::set(&fix.project.state(), step, move || {
            let mut marks: std::sync::MutexGuard<'_, Vec<(Step, Instant)>> = marks.lock().unwrap();
            if !marks.iter().any(|(known, _)| *known == step) {
                marks.push((step, Instant::now()));
            }
            Ok(())
        });
    }
    let wider = definition(
        "Big",
        &format!(r#"{FIELDS},"f":{{"type":"string"}}"#),
        "",
        INDEXES,
    );
    let sql = r#"INSERT INTO new."todo.Big" (id, a, b, c, d, e)
        SELECT id, a, b, c, d, e FROM "todo.Big""#;
    let size = fs::metadata(fix.project.state().join("db")).unwrap().len()
        + fs::metadata(fix.project.state().join("db-wal"))
            .unwrap()
            .len();
    let start = Instant::now();
    fix.migrate(&Ask::new(sql, vec![wider])).unwrap();
    let end = Instant::now();
    let wal = fs::metadata(fix.project.state().join("db-wal"))
        .unwrap()
        .len();
    planted::clear(&fix.project.state());
    let marks = marks.lock().unwrap();
    let at = |step| marks.iter().find(|(known, _)| *known == step).unwrap().1;
    let mut out = std::io::stderr().lock();
    for (name, from, to) in [
        ("backup", at(Step::Backup), at(Step::Attach)),
        ("statement", at(Step::Statement), at(Step::Copy)),
        ("copy", at(Step::Copy), at(Step::Index)),
        ("indexes", at(Step::Index), at(Step::Definitions)),
        ("commit", at(Step::Definitions), end),
        ("total", start, end),
    ] {
        writeln!(out, "MEASURE {name}: {:?}", to - from).unwrap();
    }
    writeln!(
        out,
        "MEASURE db and wal before: {size} bytes, wal after: {wal} bytes"
    )
    .unwrap();
}

#[test]
fn the_program_check_alone_refuses_a_write_of_main() {
    use crate::storage::sql::MIGRATE_GUARD_OFF;

    let mut fix = Fixture::new();
    let before = fix.state();
    MIGRATE_GUARD_OFF.set(true);
    for sql in [
        r#"DELETE FROM main."todo.Todo""#,
        r#"UPDATE main."todo.Todo" SET title = 'x'"#,
        r#"INSERT INTO main."todo.Todo" VALUES ('todo_00000000000000000009', 'x')"#,
    ] {
        let (_, text) = fix
            .migrate(&Ask::new(sql, vec![prioritized()]))
            .unwrap_err();
        assert!(text.contains("not available to apps"), "{sql}: {text}");
        assert_eq!(fix.state(), before, "{sql}");
    }
    MIGRATE_GUARD_OFF.set(false);
}

#[test]
fn a_definition_which_is_not_valid_is_refused() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let other = definition("Todo", r#""a b":{"type":"string"}"#, "", "");
    let (kind, text) = fix.migrate(&Ask::new("", vec![other])).unwrap_err();
    assert_eq!(kind, Failure::Invalid);
    assert!(
        text.starts_with("table \"todo.Todo\": field name \"a b\""),
        "{text}"
    );
    fix.assert_unharmed(&before);
}

#[test]
fn a_failed_rename_of_the_backup_changes_nothing() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let backups = fix.project.state().join("backups");
    let path = backups.clone();
    planted::set(&fix.project.state(), Step::Definitions, move || {
        for entry in fs::read_dir(&path).unwrap() {
            // A directory in the place of the final name.
            let name = entry.unwrap().path().with_extension("");
            fs::create_dir(name).unwrap();
        }
        Ok(())
    });
    let (kind, _) = fix
        .migrate(&Ask::new(ADD, vec![prioritized()]))
        .unwrap_err();
    assert_eq!(kind, Failure::Refused);
    let left = fix.backups();
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(left[0].ends_with(".sqlite"), "{left:?}");
    fs::remove_dir(backups.join(&left[0])).unwrap();
    fix.assert_unharmed(&before);
}

#[test]
fn only_the_backups_of_koapp_are_removed_and_never_the_new_one() {
    let mut fix = Fixture::new();
    let directory = fix.project.state().join("backups");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .unwrap();
    let users = [
        "db-before-the-change.sqlite",
        "db-mine.sqlite.partial",
        "db-99990101T000000.000000Z.sqlite.old",
        "notes",
    ];
    // Of a clock which was ahead.
    let ahead: Vec<_> = (1..=6)
        .map(|day| format!("db-9999010{day}T000000.000000Z.sqlite"))
        .collect();
    for name in users
        .iter()
        .copied()
        .chain(ahead.iter().map(String::as_str))
    {
        fs::write(directory.join(name), "x").unwrap();
    }
    let outcome = fix.migrate(&Ask::new(ADD, vec![prioritized()])).unwrap();
    let Outcome::Migrated {
        backup: Some(backup),
        ..
    } = outcome
    else {
        panic!("{outcome:?}")
    };
    let mut expected: Vec<String> = users.iter().map(|name| (*name).to_owned()).collect();
    expected.extend_from_slice(&ahead[2..]);
    expected.push(backup.rsplit('/').next().unwrap().to_owned());
    expected.sort();
    assert_eq!(fix.backups(), expected);
}

#[test]
fn a_bad_backup_directory_stops_only_a_run_which_makes_a_backup() {
    for check in [true, false] {
        let mut fix = Fixture::new();
        fs::write(fix.project.state().join("backups"), "x").unwrap();
        let mut ask = Ask::new(ADD, vec![prioritized()]);
        ask.check = check;
        ask.backup = check;
        fix.migrate(&ask).unwrap();
    }
}

#[test]
fn rows_which_get_new_ids_are_refused() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let sql = r#"INSERT INTO new."todo.Todo" (title, priority) SELECT title, 2 FROM "todo.Todo""#;
    let (_, text) = fix
        .migrate(&Ask::new(sql, vec![prioritized()]))
        .unwrap_err();
    assert!(text.contains("would keep none of its 3 rows"), "{text}");
    fix.assert_unharmed(&before);

    // Two rows keep their id, one is new and one is left out.
    let sql = r#"INSERT INTO new."todo.Todo" (id, title, priority)
        SELECT id, title, 2 FROM "todo.Todo" ORDER BY id LIMIT 2;
        INSERT INTO new."todo.Todo" (title, priority) VALUES ('new', 1)"#;
    // `assert_unharmed` has migrated the first one.
    let mut fix = Fixture::new();
    let outcome = fix.migrate(&Ask::new(sql, vec![prioritized()])).unwrap();
    let Outcome::Migrated { tables, .. } = outcome else {
        panic!("{outcome:?}")
    };
    assert_eq!(tables[0].old.as_ref(), "3");
    assert_eq!(tables[0].new.as_ref(), "3");
    assert_eq!(tables[0].kept.as_ref(), "2");
}

#[test]
fn a_statement_above_the_limit_is_named() {
    let mut fix = Fixture::new();
    let before = fix.state();
    let sql = format!("{ADD};\nSELECT '{}'", "x".repeat(64 * 1024));
    let (kind, text) = fix
        .migrate(&Ask::new(&sql, vec![prioritized()]))
        .unwrap_err();
    assert_eq!(
        (kind, text.as_str()),
        (
            Failure::Invalid,
            "statement 2 is above the limit of 64 KiB for one"
        )
    );
    fix.assert_unharmed(&before);
}

/// `todo.Task`, as a started service makes it after a rename in its file.
fn task() -> Definition {
    let index = r#"{"unique":true,"on":[{"field":"title","desc":false}]}"#;
    definition("Task", TITLE, r#""title""#, index)
}

const RENAME: &str = r#"INSERT INTO new."todo.Task" (id, title)
    SELECT 'task_' || substr(id, 6), title FROM "todo.Todo""#;

#[test]
fn fills_a_table_which_the_service_has_made() {
    let mut fix = Fixture::new();
    fix.define(task());
    let before = fix.state();
    let lines = [
        row("todo.Task", 0, 3, Change::Created),
        row("todo.Todo", 3, 0, Change::Dropped),
    ];
    let mut ask = Ask::new(RENAME, vec![task()]);
    ask.drop = vec!["todo.Todo"];
    ask.check = true;
    assert_eq!(migrated(&fix.migrate(&ask).unwrap()), lines);
    assert_eq!(fix.state(), before);
    assert_eq!(fix.backups(), Vec::<String>::new());

    ask.check = false;
    assert_eq!(migrated(&fix.migrate(&ask).unwrap()), lines);
    assert_eq!(
        fix.run(r#"SELECT id, title FROM "todo.Task" ORDER BY id LIMIT 1"#),
        [[text("task_00000000000000000001"), text("title 1")]]
    );
    assert_eq!(
        fix.texts("SELECT tbl_name FROM sqlite_schema WHERE type = 'index' AND sql NOT NULL"),
        ["todo.Task"]
    );
    assert_eq!(
        fix.texts("SELECT source FROM koapp_definitions"),
        ["todo.Task"]
    );
    fix.define(task());
    let Fixture { project, db, .. } = fix;
    db.close().unwrap();
    project.open().close().unwrap();
}

#[test]
fn splits_into_two_tables_which_the_service_has_made() {
    let mut fix = Fixture::new();
    let done = definition("Done", TITLE, "", "");
    fix.define(task());
    fix.define(done.clone());
    let sql = format!(
        r#"{RENAME} WHERE title != 'title 3';
        INSERT INTO new."todo.Done" SELECT 'done_' || substr(id, 6), title FROM "todo.Todo"
            WHERE title = 'title 3'"#
    );
    let mut ask = Ask::new(&sql, vec![task(), done]);
    ask.drop = vec!["todo.Todo"];
    assert_eq!(
        migrated(&fix.migrate(&ask).unwrap()),
        [
            row("todo.Done", 0, 1, Change::Created),
            row("todo.Task", 0, 2, Change::Created),
            row("todo.Todo", 3, 0, Change::Dropped),
        ]
    );
    assert_eq!(
        fix.run(r#"SELECT id FROM "todo.Done""#),
        [[text("done_00000000000000000003")]]
    );

    // The old table gets other columns in the same command.
    let mut fix = Fixture::new();
    fix.define(task());
    let sql = format!("{ADD} {RENAME}");
    let ask = Ask::new(&sql, vec![prioritized(), task()]);
    assert_eq!(
        migrated(&fix.migrate(&ask).unwrap()),
        [
            row("todo.Task", 0, 3, Change::Created),
            row("todo.Todo", 3, 3, Change::Rebuilt),
        ]
    );
}

#[test]
fn fills_only_an_empty_table_and_leaves_the_other_ones() {
    let mut fix = Fixture::new();
    fix.define(task());
    fix.run(r#"INSERT INTO "todo.Task" VALUES ('task_00000000000000000009', 'own')"#);
    let before = fix.state();
    let (kind, message) = fix.migrate(&Ask::new(RENAME, vec![task()])).unwrap_err();
    assert_eq!(
        (kind, message.as_str()),
        (
            Failure::Conflict,
            "table \"todo.Task\" already has 1 rows: a migration fills only a table that is \
             empty or has other columns"
        )
    );
    fix.assert_unharmed(&before);

    let mut fix = Fixture::new();
    fix.define(task());
    let before = fix.state();
    let (_, message) = fix
        .migrate(&Ask::new("SELECT 1", vec![todo(), task()]))
        .unwrap_err();
    assert!(
        message.starts_with("there is nothing to migrate"),
        "{message}"
    );
    fix.assert_unharmed(&before);

    let mut fix = Fixture::new();
    fix.define(task());
    fix.run(r#"INSERT INTO "todo.Task" VALUES ('task_00000000000000000009', 'own')"#);
    let outcome = fix
        .migrate(&Ask::new(ADD, vec![prioritized(), task()]))
        .unwrap();
    assert_eq!(
        migrated(&outcome),
        [row("todo.Todo", 3, 3, Change::Rebuilt)]
    );
    assert_eq!(fix.run(r#"SELECT title FROM "todo.Task""#), [[text("own")]]);
}

#[test]
fn a_source_is_added_only_by_a_migration_and_a_source_table_can_stay_empty() {
    let sourced = |mut definition: Definition| {
        definition.source = true;
        definition
    };
    let mut app = Fixture::new();
    let define = Operation::Define {
        definition: sourced(todo()),
    };
    let Reply::Error {
        kind,
        message: Some(message),
        ..
    } = app.send(define)
    else {
        panic!("the define passed")
    };
    assert_eq!(kind, Failure::Conflict);
    assert!(message.as_ref().contains("its source differs"));
    let mut ask = Ask::new("", vec![sourced(todo())]);
    let (kind, _) = app.migrate(&ask).unwrap_err();
    assert_eq!(kind, Failure::Conflict);
    ask.empty = vec!["todo.Todo"];
    app.migrate(&ask).unwrap();
    // A source table fills itself again.
    let put = |n: u32| Operation::Rows {
        rows: Rows {
            table: "Todo".to_owned(),
            columns: vec!["id".to_owned(), "title".to_owned()],
            put: vec![Row(vec![text(&format!("todo_{n:020}")), text("t")])],
            delete: Vec::new(),
        },
    };
    let reply = app.send(put(1));
    assert!(matches!(reply, Reply::Result { .. }), "{reply:?}");
    let changed = definition("Todo", PRIORITY, r#""title""#, "");
    app.migrate(&Ask::new("", vec![sourced(changed)])).unwrap();
}

#[test]
fn counts_the_table_functions_to_the_limit_of_tables() {
    let mut fix = Fixture::new();
    let functions = (1..256)
        .map(|n| {
            let text = format!(
                r#"{{"name":"f{n}","schema":{{"type":"object","additionalProperties":false,"properties":{{"a":{{"type":"string"}}}},"required":["a"]}},"args":[]}}"#
            );
            protocol::decode(text.as_bytes()).unwrap()
        })
        .collect();
    let reply = fix.send(Operation::Functions { functions });
    assert!(matches!(reply, Reply::Result { .. }), "{reply:?}");
    let other = definition("Other", TITLE, "", "");
    let (_, text) = fix.migrate(&Ask::new("", vec![todo(), other])).unwrap_err();
    assert_eq!(
        text,
        "too many tables and table functions, the limit is 256"
    );
}
