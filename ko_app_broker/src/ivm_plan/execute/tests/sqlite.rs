// Test data is computed with constants, which cannot overflow.
#![allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use crate::ivm_plan::tests::assert_modulo_ties;
use crate::storage::tests::js;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use rusqlite::{Connection, params_from_iter, types};

use super::super::Executable;
use crate::ivm::BatchMode;
use crate::ivm_plan::execute::{Change, Edits, Key, Limits, Real, Row, Value};
use crate::ivm_plan::logical::Node;
use crate::ivm_plan::resolve::resolve;
use crate::ivm_plan::{ColumnSpec, Kind, ParameterKind, Source, SourceSpec};

pub(super) const TABLES: [&str; 3] = ["sales.order", "sales.customer", "sales.reading"];

pub(super) fn specs() -> [SourceSpec; 3] {
    use Kind::*;
    let spec = |name: &str, columns: &[(&str, Kind, bool)]| SourceSpec {
        name: name.into(),
        primary_key: 0,
        columns: columns
            .iter()
            .map(|&(name, kind, nullable)| ColumnSpec {
                name: name.into(),
                kind,
                nullable,
            })
            .collect(),
    };
    [
        spec(
            TABLES[0],
            &[
                ("id", Text, false),
                ("customerId", Text, true),
                ("amountCents", Integer, true),
                ("status", Text, false),
                ("done", Bool, false),
                ("dueAt", Text, true),
            ],
        ),
        spec(
            TABLES[1],
            &[
                ("id", Text, false),
                ("region", Text, false),
                ("name", Text, false),
                ("score", Real, true),
            ],
        ),
        spec(
            TABLES[2],
            &[("id", Text, false), ("tag", Text, false), ("x", Real, true)],
        ),
    ]
}

fn real(value: f64) -> Value {
    Value::Real(Real::new(value).unwrap())
}

pub(super) fn text(value: impl AsRef<str>) -> Value {
    Value::Text(value.as_ref().into())
}

/// The rows of both tables by id.
pub(super) type Data = [BTreeMap<Rc<str>, Row>; 3];
/// The table and id of each changed row.
pub(super) type Dirty = BTreeSet<(usize, Rc<str>)>;

pub(super) fn put(data: &mut Data, dirty: &mut Dirty, table: usize, row: Vec<Value>) {
    let Some(Value::Text(id)) = row.first().cloned() else {
        panic!("a row starts with its id");
    };
    dirty.insert((table, id.clone()));
    data[table].insert(id, row.into());
}

pub(super) fn remove(data: &mut Data, dirty: &mut Dirty, table: usize, id: &str) {
    dirty.insert((table, id.into()));
    data[table].remove(id);
}

/// The changes of the dirty rows, or all rows, for each input of a plan.
pub(super) fn changes(inputs: &[Source], data: &Data, dirty: Option<&Dirty>) -> Vec<Change> {
    let mut changes = Vec::new();
    for (slot, input) in inputs.iter().enumerate() {
        let project = |row: &Row| -> Row {
            input
                .required
                .iter()
                .map(|&column| row[column].clone())
                .collect()
        };
        let change = |id: &Rc<str>, current: Option<&Row>| Change {
            source: slot,
            id: id.clone(),
            current: current.map(project),
        };
        match dirty {
            None => changes.extend(
                data[input.schema]
                    .iter()
                    .map(|(id, row)| change(id, Some(row))),
            ),
            Some(dirty) => changes.extend(
                dirty
                    .iter()
                    .filter(|(table, _)| *table == input.schema)
                    .map(|(_, id)| change(id, data[input.schema].get(id))),
            ),
        }
    }
    changes
}

struct Random(u64);

impl Random {
    fn below(&mut self, bound: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % bound
    }

    fn order(&mut self, id: String, customers: u64) -> Vec<Value> {
        let nullable = |value: Value, draw: u64| if draw == 0 { Value::Null } else { value };
        let customer = text(format!("c{}", self.below(customers + 1)));
        let amount = Value::Integer(self.below(14) as i64 - 4);
        let due = text(format!("d{}", self.below(4)));
        vec![
            text(id),
            nullable(customer, self.below(6)),
            nullable(amount, self.below(6)),
            text(["a", "b", "c"][self.below(3) as usize]),
            Value::Bool(self.below(2) == 0),
            nullable(due, self.below(4)),
        ]
    }

    fn customer(&mut self, id: String) -> Vec<Value> {
        vec![
            text(id),
            text(["north", "south", "west"][self.below(3) as usize]),
            text(format!("n{}", self.below(4))),
            self.half(),
        ]
    }

    /// NULL or a multiple of one half, so that every sum is exact.
    fn half(&mut self) -> Value {
        match self.below(9) {
            0 | 1 => Value::Null,
            n => real((n as f64 - 4.0) / 2.0),
        }
    }

    fn reading(&mut self, id: String) -> Vec<Value> {
        vec![
            text(id),
            text(["p", "q"][self.below(2) as usize]),
            self.half(),
        ]
    }
}

/// The data after each step, with the rows that the step changed. The first
/// entry is the seed.
fn trace(seed: u64, orders: u64, customers: u64, steps: usize, edits: u64) -> Vec<(Data, Dirty)> {
    let mut random = Random(seed);
    let mut data = Data::default();
    let mut dirty = Dirty::new();
    for n in 0..orders * 2 / 3 {
        let row = random.order(format!("o{n:04}"), customers);
        put(&mut data, &mut dirty, 0, row);
    }
    for n in 0..customers {
        let row = random.customer(format!("c{n}"));
        put(&mut data, &mut dirty, 1, row);
    }
    for n in 0..customers {
        let row = random.reading(format!("r{n}"));
        put(&mut data, &mut dirty, 2, row);
    }
    let mut states = vec![(data.clone(), dirty.clone())];
    for step in 0..steps {
        dirty.clear();
        if step % 11 == 10 {
            // Every group leaves; the next steps bring some back.
            for id in data[0].keys().cloned().collect::<Vec<_>>() {
                remove(&mut data, &mut dirty, 0, &id);
            }
        } else {
            for _ in 0..=random.below(edits) {
                let id = format!("o{:04}", random.below(orders));
                match random.below(8) {
                    0 => remove(&mut data, &mut dirty, 0, &id),
                    1 => {
                        // A key move.
                        let to = format!("o{:04}", random.below(orders));
                        if let Some(row) = data[0].get(id.as_str()).cloned() {
                            let mut row = row.to_vec();
                            row[0] = text(&to);
                            remove(&mut data, &mut dirty, 0, &id);
                            put(&mut data, &mut dirty, 0, row);
                        }
                    }
                    2 => {
                        let id = format!("c{}", random.below(customers));
                        if random.below(4) == 0 {
                            remove(&mut data, &mut dirty, 1, &id);
                        } else {
                            let row = random.customer(id);
                            put(&mut data, &mut dirty, 1, row);
                        }
                    }
                    _ => {
                        let row = random.order(id, customers);
                        put(&mut data, &mut dirty, 0, row);
                    }
                }
            }
        }
        for _ in 0..random.below(3) {
            let id = format!("r{}", random.below(customers + 2));
            if random.below(4) == 0 {
                remove(&mut data, &mut dirty, 2, &id);
            } else {
                let row = random.reading(id);
                put(&mut data, &mut dirty, 2, row);
            }
        }
        states.push((data.clone(), dirty.clone()));
    }
    states
}

fn sqlite(value: &Value) -> types::Value {
    match value {
        Value::Null => types::Value::Null,
        Value::Bool(value) => types::Value::Integer(i64::from(*value)),
        Value::Integer(n) => types::Value::Integer(*n),
        Value::Real(value) => types::Value::Real(value.get()),
        Value::Text(text) => types::Value::Text(text.to_string()),
    }
}

pub(super) fn database(data: &Data) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        r#"
        CREATE TABLE "sales.order" (id TEXT PRIMARY KEY, customerId TEXT, amountCents INTEGER,
            status TEXT, done INTEGER, dueAt TEXT) STRICT;
        CREATE TABLE "sales.customer" (id TEXT PRIMARY KEY, region TEXT, name TEXT,
            score REAL) STRICT;
        CREATE TABLE "sales.reading" (id TEXT PRIMARY KEY, tag TEXT, x REAL) STRICT;
        "#,
    )
    .unwrap();
    for (table, rows) in TABLES.iter().zip(data) {
        for row in rows.values() {
            let marks = vec!["?"; row.len()].join(",");
            db.prepare_cached(&format!("INSERT INTO \"{table}\" VALUES ({marks})"))
                .unwrap()
                .execute(params_from_iter(row.iter().map(sqlite)))
                .unwrap();
        }
    }
    db
}

pub(super) fn assert_sqlite(db: &Connection, sql: &str, params: &[Value], rows: &[(Key, Row)]) {
    let mut statement = db.prepare_cached(sql).unwrap();
    let width = statement.column_count();
    // SQLite numbers `$n` by appearance, the planner by `n`.
    for at in 1..=statement.parameter_count() {
        let named = statement
            .parameter_name(at)
            .and_then(|name| name.strip_prefix('$'))
            .map(|number| number.parse().unwrap());
        let value = &params[named.unwrap_or(at) - 1];
        statement.raw_bind_parameter(at, sqlite(value)).unwrap();
    }
    let mut result = statement.raw_query();
    let mut expected: Vec<Vec<types::Value>> = Vec::new();
    while let Some(row) = result.next().unwrap() {
        expected.push((0..width).map(|at| row.get(at).unwrap()).collect());
    }
    let actual: Vec<Vec<_>> = rows
        .iter()
        .map(|(_, row)| row.iter().map(sqlite).collect())
        .collect();
    assert_eq!(js::table(&actual), js::table(&expected), "{sql} {params:?}");
}

#[derive(Default)]
struct Seen {
    queries: usize,
    steps: usize,
    /// The steps whose edits were searched for a row with a new key.
    kept: usize,
    errors: BTreeSet<&'static str>,
}

fn name(error: crate::ivm::Error) -> &'static str {
    use crate::ivm::Error::*;
    match error {
        Overflow => "overflow",
        Underflow => "underflow",
        InvalidValue => "value",
        InvalidOrderKey => "order",
        InvalidGroupKey => "group",
        WorkLimit => "work",
    }
}

/// Applies the keyed edits of one step as a client does.
pub(super) fn apply(client: &mut Vec<(Key, Row)>, edits: Edits) {
    client.retain(|(key, _)| !edits.remove.contains(key));
    for put in edits.put {
        client.retain(|(key, _)| *key != put.key);
        let at = put.after.map_or(0, |after| {
            client.iter().position(|(key, _)| *key == after).unwrap() + 1
        });
        client.insert(at, (put.key, put.row));
    }
}

/// Whether each sort column is an output. Then a row which did not change
/// cannot move, so its key must stay.
fn order_is_visible(sql: &str, params: &[Value]) -> bool {
    let sink = resolve(sql, &kinds(params), &specs()).unwrap().sink;
    sink.order.iter().all(|term| term.column < sink.names.len())
}

fn kinds(params: &[Value]) -> Vec<ParameterKind> {
    params
        .iter()
        .map(|value| match value {
            Value::Null => ParameterKind::Null,
            Value::Bool(_) => ParameterKind::Bool,
            Value::Integer(_) => ParameterKind::Integer,
            Value::Real(_) => ParameterKind::Real,
            Value::Text(_) => ParameterKind::Text,
        })
        .collect()
}

/// Runs the statement over the trace. The keyed edits must rebuild the rows of
/// every step, and at the end the charge must be that of a seed of the last
/// data. With databases, the rows must also be those of SQLite.
fn compare(
    sql: &str,
    params: &[Value],
    limits: Limits,
    states: &[(Data, Dirty)],
    oracle: Option<&[Connection]>,
    mode: BatchMode,
    seen: &mut Seen,
) {
    let context = || format!("{sql} {params:?} {mode:?}");
    let compile = || Executable::compile(sql, params, &specs(), limits);
    let Some(exec) = compile() else {
        // The only statements which resolve and have no executor are those
        // with both a DISTINCT and groups.
        if let Some(plan) = resolve(sql, &kinds(params), &specs()) {
            let has = |wanted: fn(&Node) -> bool| plan.nodes.iter().any(wanted);
            assert!(
                has(|node| matches!(node, Node::Distinct { .. }))
                    && has(|node| matches!(node, Node::Aggregate { .. })),
                "no executor: {}",
                context()
            );
        }
        return;
    };
    let inputs = exec.inputs().to_vec();
    let Some((first, rest)) = states.split_first() else {
        return;
    };
    seen.queries += 1;
    let seed = |data| changes(&inputs, data, None).into_iter().map(Ok);
    let mut live = match exec.seed(seed(&first.0)) {
        Ok(live) => live,
        Err(error) => {
            seen.errors.insert(name(error));
            return;
        }
    };
    let rows = |rows: &mut dyn Iterator<Item = (Key, &Row)>| -> Vec<(Key, Row)> {
        rows.map(|(key, row)| (key, row.clone())).collect()
    };
    let mut client = rows(&mut live.rows());
    let visible = order_is_visible(sql, params);
    for (at, state) in std::iter::once(first).chain(rest).enumerate() {
        if at > 0 {
            let step = changes(&inputs, &state.0, Some(&state.1))
                .into_iter()
                .map(Ok);
            match live.step_with_mode(step, mode) {
                Ok((next, edits)) => {
                    if visible {
                        for (_, row) in client.iter().filter(|(key, _)| edits.remove.contains(key))
                        {
                            assert!(
                                edits.put.iter().all(|put| put.row != *row),
                                "a new key for an unchanged row {row:?}: {} step {at}",
                                context()
                            );
                        }
                        seen.kept += 1;
                    }
                    apply(&mut client, edits);
                    live = next;
                }
                Err(error) => {
                    seen.errors.insert(name(error));
                    return;
                }
            }
            seen.steps += 1;
        }
        let actual = rows(&mut live.rows());
        assert_eq!(client, actual, "{} step {at}", context());
        if let Some(databases) = oracle {
            assert_modulo_ties(&databases[at], sql, params, &live);
        }
    }
    let last = &rest.last().unwrap_or(first).0;
    let fresh = compile().unwrap().seed(seed(last)).unwrap();
    assert_eq!(
        live.retained_bytes(),
        fresh.retained_bytes(),
        "{}",
        context()
    );
}

/// The accepted statements of the resolver's table, with a value for each
/// parameter.
fn listed() -> Vec<(&'static str, Vec<Value>)> {
    let int = Value::Integer;
    let mut statements = vec![
        // One row can change both sides of the join, and a group can lose
        // and get back the same rows in one step.
        (
            r#"SELECT a.status, count(*), sum(b.amountCents) FROM "sales.order" AS a JOIN "sales.order" AS b ON a.id=b.id GROUP BY a.status ORDER BY a.status"#,
            vec![],
        ),
        (r#"SELECT id FROM "sales.order" ORDER BY id"#, vec![]),
        (r#"select * from "sales.customer" order by ID desc"#, vec![]),
        (
            r#"SELECT o.* FROM "sales.order" AS o WHERE o.status='a' AND amountCents>=2 ORDER BY dueAt NULLS LAST, id"#,
            vec![],
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE done=true OR status IN ('a',NULL) ORDER BY id"#,
            vec![],
        ),
        (
            r#"SELECT o.id, c.name FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id WHERE c.region IS NOT NULL AND o.status!='c' ORDER BY o.id"#,
            vec![],
        ),
        (
            r#"SELECT o.id FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON c.id=o.customerId WHERE c.region IS NULL AND o.status<'c' ORDER BY o.id"#,
            vec![],
        ),
        (
            r#"SELECT o.id FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id LEFT OUTER JOIN "sales.order" AS p ON p.id=o.id ORDER BY o.id, c.id, p.id"#,
            vec![],
        ),
        (
            r#"SELECT status, count(*), count(amountCents) AS n, sum(amountCents) AS total, min(dueAt), max(dueAt) AS last_due FROM "sales.order" GROUP BY status HAVING sum(amountCents)>1 AND min(amountCents)<=9 ORDER BY count(amountCents) DESC, status"#,
            vec![],
        ),
        (
            r#"SELECT count(*) AS n FROM "sales.order" HAVING n>0"#,
            vec![],
        ),
        (
            r#"SELECT c.region, sum(o.amountCents) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
            vec![],
        ),
        (
            r#"SELECT DISTINCT status FROM "sales.order" ORDER BY status"#,
            vec![],
        ),
        (
            r#"SELECT DISTINCT status FROM "sales.order" GROUP BY status ORDER BY status"#,
            vec![],
        ),
        (
            r#"SELECT status FROM "sales.order" ORDER BY dueAt, id LIMIT 3"#,
            vec![],
        ),
        (
            r#"SELECT id FROM "sales.order" ORDER BY id LIMIT ? OFFSET ?"#,
            vec![int(3), int(2)],
        ),
        (
            r#"SELECT id FROM "sales.order" ORDER BY id LIMIT ?, ?"#,
            vec![int(2), int(3)],
        ),
        (
            r#"SELECT status, count(*) FROM "sales.order" WHERE done=? AND amountCents>? GROUP BY status HAVING count(*)>? OR status=? ORDER BY status LIMIT ?"#,
            vec![Value::Bool(true), int(1), int(1), text("a"), int(2)],
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE status=$2 AND amountCents>$1 AND dueAt<$2 ORDER BY id LIMIT $3 OFFSET $1"#,
            vec![int(1), text("c"), int(4)],
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE status=? ORDER BY id"#,
            vec![Value::Null],
        ),
        (
            r#"SELECT count(*), sum(amountCents) FROM "sales.order""#,
            vec![],
        ),
        (r#"SELECT max(amountCents) FROM "sales.order""#, vec![]),
        (
            r#"SELECT c.region, o.status, count(*) AS n FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region, o.status ORDER BY n DESC, c.region, o.status LIMIT 4"#,
            vec![],
        ),
    ];
    statements.extend(reals());
    statements.extend(averages());
    statements
}

/// Statements over the columns of real numbers, with the new ones of the
/// resolver's table.
fn reals() -> Vec<(&'static str, Vec<Value>)> {
    let int = Value::Integer;
    vec![
        (
            r#"SELECT id FROM "sales.reading" WHERE x>1.5 AND x<=? ORDER BY x, id"#,
            vec![real(2.0)],
        ),
        (
            r#"SELECT id FROM "sales.reading" WHERE x IS NULL OR x IN (-2e0,?,NULL) ORDER BY id"#,
            vec![Value::Null],
        ),
        (
            r#"SELECT x, count(*) FROM "sales.reading" GROUP BY x ORDER BY x"#,
            vec![],
        ),
        (
            r#"SELECT DISTINCT x FROM "sales.reading" ORDER BY x"#,
            vec![],
        ),
        (
            r#"SELECT tag, min(x), max(x) AS high FROM "sales.reading" GROUP BY tag HAVING max(x)>-2.5 ORDER BY tag"#,
            vec![],
        ),
        (
            r#"SELECT a.id FROM "sales.reading" AS a JOIN "sales.reading" AS b ON a.x=b.x ORDER BY a.id,b.id"#,
            vec![],
        ),
        (
            r#"SELECT id, score FROM "sales.customer" WHERE score>0 ORDER BY score DESC, id"#,
            vec![],
        ),
        (
            r#"SELECT id FROM "sales.customer" WHERE score<0.5 OR score=? ORDER BY id"#,
            vec![int(1)],
        ),
        (
            r#"SELECT id FROM "sales.customer" WHERE score=? ORDER BY id"#,
            vec![real(1.0)],
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE amountCents>=? AND amountCents<4.5 ORDER BY id"#,
            vec![real(1.0)],
        ),
        (
            r#"SELECT score, count(*) AS n FROM "sales.customer" GROUP BY score ORDER BY score NULLS LAST"#,
            vec![],
        ),
        (r#"SELECT sum(score) FROM "sales.customer""#, vec![]),
        (
            r#"SELECT region, sum(score) FROM "sales.customer" GROUP BY region ORDER BY region"#,
            vec![],
        ),
        (
            r#"SELECT region, sum(score) AS s, count(score), count(*) FROM "sales.customer" GROUP BY region HAVING sum(score)>0 ORDER BY s, region"#,
            vec![],
        ),
        (
            r#"SELECT region, sum(score) FROM "sales.customer" GROUP BY region HAVING sum(score)<=? ORDER BY sum(score) DESC, region LIMIT 2"#,
            vec![real(0.5)],
        ),
        (
            r#"SELECT c.region, sum(c.score) AS s, sum(o.amountCents) AS t, count(*) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region ORDER BY s DESC, c.region"#,
            vec![],
        ),
        (
            r#"SELECT o.status, sum(c.score) FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY o.status ORDER BY o.status"#,
            vec![],
        ),
    ]
}

/// `avg` and `total` of integer and real columns.
fn averages() -> Vec<(&'static str, Vec<Value>)> {
    vec![
        (r#"SELECT avg(amountCents) FROM "sales.order""#, vec![]),
        (r#"SELECT total(amountCents) FROM "sales.order""#, vec![]),
        (r#"SELECT avg(score) FROM "sales.customer""#, vec![]),
        (r#"SELECT total(score) FROM "sales.customer""#, vec![]),
        (
            r#"SELECT status, avg(amountCents) FROM "sales.order" GROUP BY status ORDER BY status"#,
            vec![],
        ),
        (
            r#"SELECT status, total(amountCents) FROM "sales.order" GROUP BY status ORDER BY status"#,
            vec![],
        ),
        (
            r#"SELECT region, avg(score) FROM "sales.customer" GROUP BY region ORDER BY region"#,
            vec![],
        ),
        (
            r#"SELECT tag, total(x) FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
            vec![],
        ),
        (
            r#"SELECT status, avg(amountCents), total(amountCents), count(amountCents), sum(amountCents), min(amountCents) FROM "sales.order" GROUP BY status ORDER BY status"#,
            vec![],
        ),
        (
            r#"SELECT avg(score), total(score), count(score), sum(score), min(score) FROM "sales.customer""#,
            vec![],
        ),
        (
            r#"SELECT status FROM "sales.order" GROUP BY status HAVING avg(amountCents)>0.5 AND total(amountCents)<>3 ORDER BY total(amountCents), avg(amountCents) DESC, status"#,
            vec![],
        ),
        (
            r#"SELECT tag, count(*) FROM "sales.reading" GROUP BY tag HAVING avg(x)>=?  ORDER BY avg(x), total(x), tag"#,
            vec![real(-0.25)],
        ),
        (
            r#"SELECT c.region, avg(o.amountCents), total(o.amountCents), avg(c.score), total(c.score) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
            vec![],
        ),
        (
            r#"SELECT o.status, avg(c.score), total(c.score) FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY o.status ORDER BY o.status"#,
            vec![],
        ),
        (
            r#"SELECT region, avg(score) AS a FROM "sales.customer" GROUP BY region ORDER BY a, region LIMIT 2"#,
            vec![],
        ),
        (
            r#"SELECT status, total(amountCents) AS t FROM "sales.order" GROUP BY status ORDER BY t DESC, status LIMIT 1, 1"#,
            vec![],
        ),
        (
            r#"SELECT tag, avg(x) AS a, total(x) AS t FROM "sales.reading" GROUP BY tag HAVING AVG(x)>0 AND Total(x)<>1.5 ORDER BY total(x), a, tag"#,
            vec![],
        ),
        (
            r#"SELECT avg(amountCents), total(amountCents) FROM "sales.order""#,
            vec![],
        ),
    ]
}

/// The clauses over the real column.
fn generated_reals(mut run: impl FnMut(&str, Vec<Value>)) {
    let selects = [
        "c.score",
        "c.id, c.score",
        "DISTINCT c.score",
        "c.score, count(*) AS n",
        "c.region, sum(c.score) AS s",
        "c.region, sum(c.score) AS s, count(c.score), sum(o.amountCents) AS t",
        "c.region, min(c.score), max(c.score) AS s",
        "sum(c.score) AS s",
        "c.region, avg(c.score) AS s",
        "c.region, total(o.amountCents) AS s, avg(c.score)",
    ];
    let sources = [
        r#""sales.customer" AS c"#,
        r#""sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id"#,
        r#""sales.order" AS o LEFT JOIN "sales.customer" AS c ON c.id=o.customerId"#,
    ];
    let wheres = [
        ("", vec![]),
        (" WHERE c.score>0", vec![]),
        (" WHERE c.score>=-0.5 OR c.score IS NULL", vec![]),
        (" WHERE c.score IN (1.0,?)", vec![Value::Integer(0)]),
        (" WHERE c.score=?", vec![real(0.5)]),
    ];
    let groups = ["", " GROUP BY c.region", " GROUP BY c.score"];
    let havings = [
        ("", vec![]),
        (" HAVING sum(c.score)>0", vec![]),
        (" HAVING sum(c.score)>?", vec![real(-0.5)]),
        (" HAVING avg(c.score)>0", vec![]),
    ];
    let orders = [
        "",
        " ORDER BY c.score",
        " ORDER BY c.id",
        " ORDER BY c.score, c.id",
        " ORDER BY c.score, o.id, c.id",
        " ORDER BY o.id, c.id",
        " ORDER BY c.region",
        " ORDER BY s DESC, c.region",
        " ORDER BY sum(c.score), c.region",
    ];
    let limits = [("", vec![]), (" LIMIT 1, 2", vec![])];
    for select in selects {
        for from in sources {
            for (filter, first) in &wheres {
                for group in groups {
                    for (having, second) in &havings {
                        for order in orders {
                            for (limit, third) in &limits {
                                let third: &Vec<Value> = third;
                                run(
                                    &format!(
                                        "SELECT {select} FROM {from}{filter}{group}{having}{order}{limit}"
                                    ),
                                    [&first[..], second, third].concat(),
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

/// The clauses of the planner's generated test.
fn generated(mut run: impl FnMut(&str, Vec<Value>)) {
    let selects = [
        "*",
        "o.*",
        "o.id",
        "o.status, count(*) AS n",
        "o.status, sum(o.amountCents) AS t, min(o.id)",
        "count(*)",
        "DISTINCT o.status",
        "o.status AS id",
        "o.id AS x, o.status AS X",
        "max(o.id), count(o.amountCents)",
        "c.region, count(*) AS n",
        "c.*, o.id AS k",
    ];
    let sources = [
        r#""sales.order" AS o"#,
        r#""sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id"#,
        r#""sales.order" AS o LEFT JOIN "sales.customer" AS c ON c.id=o.customerId"#,
        r#""sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id LEFT OUTER JOIN "sales.order" AS p ON p.id=o.id"#,
    ];
    let wheres = [
        ("", vec![]),
        (" WHERE o.status=?", vec![text("a")]),
        (
            " WHERE o.amountCents>1 AND o.status IN ('a','b',NULL)",
            vec![],
        ),
        (
            " WHERE (o.status='a' OR c.region IS NULL) AND o.amountCents<9",
            vec![],
        ),
        (" WHERE status<'c' AND o.id IS NOT NULL", vec![]),
    ];
    let groups = [
        "",
        " GROUP BY o.status",
        " GROUP BY c.region, o.status",
        " GROUP BY status",
    ];
    let havings = [
        ("", vec![]),
        (" HAVING count(*)>?", vec![Value::Integer(1)]),
        (" HAVING n>1 AND status='a'", vec![]),
        (" HAVING sum(o.amountCents)>6 OR max(o.id) IS NULL", vec![]),
    ];
    let orders = [
        "",
        " ORDER BY o.id",
        " ORDER BY o.id, c.id, p.id",
        " ORDER BY o.status, c.region",
        " ORDER BY n DESC NULLS LAST, o.status",
        " ORDER BY sum(o.amountCents), c.region, o.status",
        " ORDER BY id",
    ];
    let limits = [
        ("", vec![]),
        (" LIMIT ?, ?", vec![Value::Integer(1), Value::Integer(2)]),
    ];
    for select in selects {
        for from in sources {
            for (filter, first) in &wheres {
                for group in groups {
                    for (having, second) in &havings {
                        for order in orders {
                            for (limit, third) in &limits {
                                run(
                                    &format!(
                                        "SELECT {select} FROM {from}{filter}{group}{having}{order}{limit}"
                                    ),
                                    [&first[..], second, third].concat(),
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

const MODES: [BatchMode; 2] = [BatchMode::Tree, BatchMode::Sorted];

#[test]
fn listed_statements_match_sqlite() {
    let mut seen = Seen::default();
    let refused: Vec<_> = listed()
        .into_iter()
        .filter(|(sql, params)| {
            Executable::compile(sql, params, &specs(), Limits::default()).is_none()
        })
        .map(|(sql, _)| sql)
        .collect();
    // It has both a DISTINCT and groups.
    assert_eq!(
        refused,
        [r#"SELECT DISTINCT status FROM "sales.order" GROUP BY status ORDER BY status"#]
    );
    for (seed, orders, customers, steps, edits) in
        [(1, 12, 4, 60, 6), (2, 6, 2, 60, 3), (3, 300, 20, 12, 250)]
    {
        let states = trace(seed, orders, customers, steps, edits);
        let databases: Vec<_> = states.iter().map(|(data, _)| database(data)).collect();
        for (sql, params) in listed() {
            for mode in MODES {
                compare(
                    sql,
                    &params,
                    Limits::default(),
                    &states,
                    Some(&databases),
                    mode,
                    &mut seen,
                );
            }
        }
    }
    assert!(
        seen.queries > 100 && seen.errors.is_empty(),
        "{:?}",
        seen.errors
    );
    assert!(seen.kept > 10_000, "{}", seen.kept);
}

#[test]
fn generated_statements_match_sqlite() {
    let states = trace(4, 10, 3, 14, 5);
    let databases: Vec<_> = states.iter().map(|(data, _)| database(data)).collect();
    let mut seen = Seen::default();
    let mut at = 0;
    generated(|sql, params| {
        compare(
            sql,
            &params,
            Limits::default(),
            &states,
            Some(&databases),
            MODES[at % 2],
            &mut seen,
        );
        at += 1;
    });
    assert!(
        seen.queries > 1000 && seen.errors.is_empty(),
        "{}",
        seen.queries
    );
    assert!(seen.kept > 5_000, "{}", seen.kept);
}

#[test]
fn a_streamed_join_matches_when_both_sides_of_a_key_change() {
    let order = |id: &str, customer: &str, amount| {
        vec![
            text(id),
            text(customer),
            Value::Integer(amount),
            text("a"),
            Value::Bool(false),
            Value::Null,
        ]
    };
    let customer = |id: &str, region: &str| vec![text(id), text(region), text("n"), Value::Null];
    let mut data = Data::default();
    let mut states = Vec::new();
    let mut step = |edit: &dyn Fn(&mut Data, &mut Dirty)| {
        let mut dirty = Dirty::new();
        edit(&mut data, &mut dirty);
        states.push((data.clone(), dirty));
    };
    step(&|data, dirty| {
        put(data, dirty, 0, order("o1", "c1", 1));
        put(data, dirty, 0, order("o2", "c1", 2));
        put(data, dirty, 1, customer("c1", "north"));
    });
    // Both sides of one key change.
    step(&|data, dirty| {
        put(data, dirty, 0, order("o1", "c1", 5));
        put(data, dirty, 1, customer("c1", "south"));
    });
    // Both sides lose a row of the key.
    step(&|data, dirty| {
        remove(data, dirty, 0, "o1");
        remove(data, dirty, 1, "c1");
    });
    // Both sides get one back.
    step(&|data, dirty| {
        put(data, dirty, 0, order("o1", "c1", 3));
        put(data, dirty, 1, customer("c1", "west"));
    });
    // One side moves to the key of a new row of the other side.
    step(&|data, dirty| {
        put(data, dirty, 0, order("o2", "c2", 2));
        put(data, dirty, 1, customer("c2", "north"));
        remove(data, dirty, 0, "o1");
    });
    let databases: Vec<_> = states.iter().map(|(data, _)| database(data)).collect();
    for sql in [
        r#"SELECT c.region, count(*) AS n, sum(o.amountCents) AS cents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
        r#"SELECT count(*), sum(b.amountCents) FROM "sales.order" AS a JOIN "sales.order" AS b ON a.id=b.id"#,
    ] {
        for mode in MODES {
            let mut seen = Seen::default();
            compare(
                sql,
                &[],
                Limits::default(),
                &states,
                Some(&databases),
                mode,
                &mut seen,
            );
            assert_eq!(seen.steps, states.len() - 1, "{sql} {mode:?}");
        }
    }
}

/// One changed key gives the nodes after the join more than 64 entries, so
/// they are sorted in a step which starts with trees.
#[test]
fn one_changed_key_with_many_pairs_matches_in_both_modes() {
    let order = |n: u32, amount| {
        vec![
            text(format!("o{n:04}")),
            text("c0"),
            Value::Integer(amount),
            text(["a", "b"][n as usize % 2]),
            Value::Bool(false),
            Value::Null,
        ]
    };
    let customer = |region: &str| vec![text("c0"), text(region), text("n"), Value::Null];
    let mut data = Data::default();
    let mut states = Vec::new();
    let mut step = |edit: &dyn Fn(&mut Data, &mut Dirty)| {
        let mut dirty = Dirty::new();
        edit(&mut data, &mut dirty);
        states.push((data.clone(), dirty));
    };
    step(&|data, dirty| {
        for n in 0..150 {
            put(data, dirty, 0, order(n, i64::from(n)));
        }
        put(data, dirty, 1, customer("north"));
    });
    step(&|data, dirty| put(data, dirty, 1, customer("south")));
    step(&|data, dirty| put(data, dirty, 0, order(7, 1000)));
    step(&|data, dirty| remove(data, dirty, 1, "c0"));
    step(&|data, dirty| put(data, dirty, 1, customer("west")));
    let databases: Vec<_> = states.iter().map(|(data, _)| database(data)).collect();
    let join = r#"FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id"#;
    let left = r#"FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id"#;
    for sql in [
        format!("SELECT o.id, c.region {join} ORDER BY c.region, o.id"),
        format!("SELECT o.id, c.region {join} ORDER BY o.id LIMIT 20 OFFSET 5"),
        format!("SELECT DISTINCT o.status, c.region {join} ORDER BY o.status, c.region"),
        format!(
            "SELECT c.region, o.id, max(o.amountCents) {left} GROUP BY c.region, o.id ORDER BY c.region, o.id"
        ),
        format!("SELECT o.id, sum(o.amountCents) {join} GROUP BY o.id ORDER BY o.id"),
    ] {
        for mode in MODES {
            let mut seen = Seen::default();
            compare(
                &sql,
                &[],
                Limits::default(),
                &states,
                Some(&databases),
                mode,
                &mut seen,
            );
            assert_eq!(seen.steps, states.len() - 1, "{sql} {mode:?}");
        }
    }
}

#[test]
fn a_plan_with_an_order_that_the_parts_would_change_is_refused() {
    use crate::ivm_plan::logical::{Metric, Plan, Sink};
    use crate::ivm_plan::{JoinKind, Predicate};

    use crate::ivm_plan::logical::Relation;
    let plan = |nodes: Vec<Node>| Plan {
        inserts: Vec::new(),
        sources: (0..4)
            .map(|_| {
                Relation::Table(Source {
                    schema: 0,
                    required: vec![0, 1],
                })
            })
            .collect(),
        nodes,
        programs: Vec::new(),
        sink: Sink {
            names: vec!["id".into()],
            order: Vec::new(),
            ties: 0,
            window: None,
        },
    };
    let scan = |source| Node::Scan { source };
    let filter = |input| Node::Filter {
        input,
        predicate: Predicate::Atom(crate::ivm_plan::Atom {
            column: 0,
            test: crate::ivm_plan::Test::Null { negated: false },
        }),
    };
    let either = |input| Node::Filter {
        input,
        predicate: Predicate::Or(Vec::new()),
    };
    let equal = |input| Node::Equal {
        input,
        equal: vec![(0, 1)],
    };
    let join = |kind, left, right| Node::Join {
        kind,
        left,
        right,
        key: Some((0, 0)),
        equal: Vec::new(),
        terms: Vec::new(),
        program: None,
    };
    let aggregate = |input| Node::Aggregate {
        lists: Vec::new(),
        input,
        keys: vec![0],
        metrics: vec![Metric::Count(0)],
    };
    let map = |input| Node::Map {
        input,
        columns: vec![0],
    };
    let distinct = |input| Node::Distinct { input };
    use JoinKind::{Inner, Left};
    let accepted = [
        vec![scan(0), filter(0), map(1)],
        vec![scan(0), filter(0), scan(1), join(Inner, 1, 2), map(3)],
        vec![scan(0), scan(1), join(Left, 0, 1), filter(2), map(3)],
        vec![scan(0), filter(0), scan(1), join(Left, 1, 2), map(3)],
        vec![scan(0), aggregate(0), filter(1), map(2)],
        vec![scan(0), map(0), distinct(1)],
        // With no join, any filter.
        vec![scan(0), either(0), map(1)],
        vec![scan(0), equal(0), map(1)],
    ];
    for nodes in accepted {
        let plan = plan(nodes);
        assert!(super::compile::runs(&plan), "{:?}", plan.nodes);
    }
    let refused = [
        // A filter of another form than one atom, or of equal columns, below a
        // join.
        vec![scan(0), scan(1), either(1), join(Left, 0, 2), map(3)],
        vec![scan(0), equal(0), scan(1), join(Left, 1, 2), map(3)],
        vec![scan(0), scan(1), equal(1), join(Inner, 0, 2), map(3)],
        // A filter between two joins.
        vec![
            scan(0),
            scan(1),
            join(Inner, 0, 1),
            filter(2),
            scan(2),
            join(Inner, 3, 4),
            map(5),
        ],
        // A map before a join.
        vec![scan(0), map(0), scan(1), join(Inner, 1, 2), map(3)],
        // A second aggregate, and a second DISTINCT.
        vec![scan(0), aggregate(0), aggregate(1), map(2)],
        vec![scan(0), map(0), distinct(1), distinct(2)],
        // An aggregate after a DISTINCT.
        vec![scan(0), distinct(0), aggregate(1), map(2)],
        // A filter after the final map or after DISTINCT.
        vec![scan(0), map(0), filter(1)],
        vec![scan(0), distinct(0), filter(1)],
        // A result that is not used, and one that is used twice.
        vec![scan(0), filter(0), map(0)],
        vec![scan(0), join(Inner, 0, 0), map(1)],
        // Scans which are not in the order of the sources.
        vec![scan(1), scan(1), join(Inner, 0, 1), map(2)],
        // (S0 join S1) join (S3 join S2): the last key is not of a source
        // before the joined one.
        vec![
            scan(0),
            scan(1),
            join(Inner, 0, 1),
            scan(2),
            scan(3),
            join(Inner, 4, 3),
            join(Inner, 2, 5),
            map(6),
        ],
    ];
    for nodes in refused {
        let plan = plan(nodes);
        assert!(!super::compile::runs(&plan), "{:?}", plan.nodes);
    }
    // A filter may run on a source that a join pads, an expression may not.
    for (expressions, filtered, kind, pads_left) in [
        (Vec::new(), true, Left, false),
        (vec!["1".to_owned()], false, Left, false),
        (vec!["1".to_owned()], false, JoinKind::Right, true),
        (vec!["1".to_owned()], false, JoinKind::Full, false),
    ] {
        let compute = |input| Node::Compute { input, program: 0 };
        let mut plan = plan(if pads_left {
            vec![scan(0), compute(0), scan(1), join(kind, 1, 2), map(3)]
        } else {
            vec![scan(0), scan(1), compute(1), join(kind, 0, 2), map(3)]
        });
        plan.programs.push(crate::ivm_plan::logical::Program {
            expressions,
            ..Default::default()
        });
        assert_eq!(super::compile::runs(&plan), filtered, "{:?}", plan.nodes);
    }
}

#[test]
fn generated_real_statements_match_sqlite() {
    let states = trace(6, 10, 4, 14, 5);
    let databases: Vec<_> = states.iter().map(|(data, _)| database(data)).collect();
    let mut seen = Seen::default();
    let mut at = 0;
    generated_reals(|sql, params| {
        compare(
            sql,
            &params,
            Limits::default(),
            &states,
            Some(&databases),
            MODES[at % 2],
            &mut seen,
        );
        at += 1;
    });
    assert!(
        seen.queries > 500 && seen.errors.is_empty(),
        "{} {:?}",
        seen.queries,
        seen.errors
    );
    assert!(seen.kept > 20_000, "{}", seen.kept);
}

/// One customer per score, then the steps that change the scores.
fn scores(steps: &[&[(&str, Value)]]) -> Vec<(Data, Dirty)> {
    let mut data = Data::default();
    steps
        .iter()
        .map(|step| {
            let mut dirty = Dirty::new();
            for (id, score) in *step {
                let row = vec![text(id), text("north"), text("n"), score.clone()];
                put(&mut data, &mut dirty, 1, row);
            }
            (data.clone(), dirty)
        })
        .collect()
}

#[test]
fn a_real_sum_that_loses_all_values_and_gets_one_again_matches() {
    let states = scores(&[
        &[("a", Value::Null), ("b", Value::Null)],
        &[("a", real(1.5))],
        &[("b", real(2.0))],
        &[("a", Value::Null), ("b", Value::Null)],
        &[("b", real(-0.5))],
    ]);
    let databases: Vec<_> = states.iter().map(|(data, _)| database(data)).collect();
    let mut seen = Seen::default();
    let statements = reals();
    let sums: Vec<_> = statements
        .iter()
        .filter(|(sql, _)| sql.contains("sum(score)"))
        .collect();
    assert!(sums.len() >= 4);
    for (sql, params) in &sums {
        for mode in MODES {
            let limits = Limits::default();
            compare(
                sql,
                params,
                limits,
                &states,
                Some(&databases),
                mode,
                &mut seen,
            );
        }
    }
    assert_eq!(seen.steps, sums.len() * 8);
}

#[test]
fn the_executor_refuses_a_huge_real_sum_and_a_negative_zero() {
    let sql = r#"SELECT region, sum(score) FROM "sales.customer" GROUP BY region ORDER BY region"#;
    for (score, error) in [
        (real(2f64.powi(960)), "overflow"),
        (real(-(2f64.powi(960))), "overflow"),
        (real(-0.0), "value"),
    ] {
        // In the seed and in a step.
        for states in [
            scores(&[&[("a", score.clone())]]),
            scores(&[&[("a", real(1.0))], &[("b", score.clone())]]),
        ] {
            for mode in MODES {
                let mut seen = Seen::default();
                compare(sql, &[], Limits::default(), &states, None, mode, &mut seen);
                assert_eq!(seen.errors, BTreeSet::from([error]), "{score:?}");
            }
        }
    }
}

#[test]
fn an_average_follows_the_count_of_values_under_the_same_sum() {
    let states = scores(&[
        &[("a", real(1.0))],
        &[("b", real(0.0))],
        &[("c", real(0.0))],
        &[("a", Value::Null), ("b", Value::Null), ("c", Value::Null)],
        &[("b", real(0.5))],
    ]);
    let databases: Vec<_> = states.iter().map(|(data, _)| database(data)).collect();
    let amounts = |amounts: &[&[(&str, Value)]]| -> Vec<(Data, Dirty)> {
        let mut data = Data::default();
        amounts
            .iter()
            .map(|step| {
                let mut dirty = Dirty::new();
                for (id, amount) in *step {
                    let row = vec![
                        text(id),
                        Value::Null,
                        amount.clone(),
                        text("a"),
                        Value::Bool(false),
                        Value::Null,
                    ];
                    put(&mut data, &mut dirty, 0, row);
                }
                (data.clone(), dirty)
            })
            .collect()
    };
    let int = Value::Integer;
    let orders = amounts(&[
        &[("a", int(1))],
        &[("b", int(0))],
        &[("c", int(0))],
        &[("a", Value::Null), ("b", Value::Null), ("c", Value::Null)],
        &[("b", int(2))],
    ]);
    let order_databases: Vec<_> = orders.iter().map(|(data, _)| database(data)).collect();
    let mut seen = Seen::default();
    for mode in MODES {
        for (sql, states, databases) in [
            (
                r#"SELECT avg(score), total(score) FROM "sales.customer""#,
                &states,
                &databases,
            ),
            (
                r#"SELECT region, avg(score), total(score) FROM "sales.customer" GROUP BY region ORDER BY region"#,
                &states,
                &databases,
            ),
            (
                r#"SELECT avg(amountCents), total(amountCents) FROM "sales.order""#,
                &orders,
                &order_databases,
            ),
            (
                r#"SELECT status, avg(amountCents), total(amountCents) FROM "sales.order" GROUP BY status ORDER BY status"#,
                &orders,
                &order_databases,
            ),
        ] {
            let limits = Limits::default();
            compare(sql, &[], limits, states, Some(databases), mode, &mut seen);
        }
    }
    assert!(seen.errors.is_empty(), "{:?}", seen.errors);
    assert_eq!(seen.steps, 32);
}

/// For each statement and limit, the least value with which the trace runs
/// through, and the step which fails with one less. Step 0 is the seed. The
/// numbers are the same in both batch modes.
#[test]
fn each_limit_stops_the_trace_at_its_exact_value() {
    let states = trace(5, 16, 4, 12, 8);
    type Set = fn(&mut Limits, usize);
    let fields: [Set; 5] = [
        |limits, n| limits.retained_bytes = n,
        |limits, n| limits.scratch_bytes = n,
        |limits, n| limits.result_rows = n,
        |limits, n| limits.result_cells = n,
        |limits, n| limits.result_bytes = n,
    ];
    // In the order of the fields. Zero means that no value stops the statement.
    let cases: [(&str, [(usize, usize); 5]); 13] = [
        (
            r#"SELECT id FROM "sales.order" WHERE status='a' ORDER BY id"#,
            [(9435, 8), (27844, 11), (6, 8), (6, 8), (706, 8)],
        ),
        (
            r#"SELECT id, dueAt FROM "sales.order" WHERE done=true OR status='b' ORDER BY dueAt, id"#,
            [(13849, 7), (52784, 11), (8, 0), (16, 0), (1284, 1)],
        ),
        (
            r#"SELECT o.id, c.name FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id ORDER BY o.id"#,
            [(16178, 9), (40650, 11), (10, 9), (20, 9), (1694, 9)],
        ),
        (
            r#"SELECT o.id FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id LEFT JOIN "sales.order" AS p ON p.id=o.id ORDER BY o.id, c.id, p.id"#,
            [(34094, 9), (99044, 11), (10, 9), (10, 9), (1198, 9)],
        ),
        (
            r#"SELECT status, sum(amountCents) FROM "sales.order" GROUP BY status ORDER BY status"#,
            [(13831, 7), (26151, 11), (3, 0), (6, 0), (600, 0)],
        ),
        (
            r#"SELECT status, min(dueAt), max(dueAt), count(amountCents) FROM "sales.order" GROUP BY status HAVING count(*)>1 ORDER BY status"#,
            [(20469, 7), (33115, 11), (3, 0), (12, 0), (1060, 0)],
        ),
        (
            r#"SELECT count(*), sum(amountCents) FROM "sales.order""#,
            [(10974, 7), (14146, 11), (1, 0), (2, 0), (402, 0)],
        ),
        (
            r#"SELECT DISTINCT status FROM "sales.order" ORDER BY status"#,
            [(12069, 7), (65871, 11), (3, 0), (3, 0), (376, 0)],
        ),
        (
            r#"SELECT id FROM "sales.order" ORDER BY dueAt, id LIMIT 3 OFFSET 2"#,
            [(13774, 7), (69590, 11), (3, 0), (3, 0), (142, 0)],
        ),
        (
            r#"SELECT region, avg(score), sum(score) FROM "sales.customer" GROUP BY region ORDER BY region"#,
            [(11664, 0), (14176, 0), (2, 0), (6, 0), (684, 10)],
        ),
        (
            r#"SELECT c.region, count(*) AS n, sum(o.amountCents) AS cents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
            [(17978, 1), (13774, 2), (2, 0), (6, 0), (692, 0)],
        ),
        (
            r#"SELECT a.status, count(*), sum(b.amountCents) FROM "sales.order" AS a JOIN "sales.order" AS b ON a.id=b.id GROUP BY a.status ORDER BY a.status"#,
            [(29851, 7), (27049, 11), (3, 0), (9, 0), (788, 0)],
        ),
        (
            r#"SELECT a.id, b.status FROM "sales.order" AS a JOIN "sales.order" AS b ON a.id=b.id ORDER BY a.id, b.id"#,
            [(29648, 7), (79313, 11), (14, 7), (28, 7), (2058, 7)],
        ),
    ];
    for (sql, thresholds) in cases {
        for (field, (set, (least, fails_at))) in fields.iter().zip(thresholds).enumerate() {
            if least == 0 {
                continue;
            }
            for mode in MODES {
                let run = |value| {
                    let mut limits = Limits::default();
                    set(&mut limits, value);
                    stops(sql, limits, &states, mode)
                };
                let context = format!("{sql} field {field} {mode:?}");
                assert_eq!(run(least), None, "{context}");
                assert_eq!(run(least - 1), Some(fails_at), "{context}");
            }
        }
    }
}

#[test]
fn approximate_is_true_only_for_a_sum_of_reals() {
    for (sql, expected) in [
        (
            r#"SELECT region, sum(score), avg(score), total(score), count(score), min(score), max(score) FROM "sales.customer" GROUP BY region ORDER BY region"#,
            vec![false, true, true, true, false, false, false],
        ),
        (
            r#"SELECT sum(amountCents), avg(amountCents), total(amountCents), count(*) FROM "sales.order""#,
            vec![false; 4],
        ),
        (
            r#"SELECT id, score FROM "sales.customer" ORDER BY id"#,
            vec![false; 2],
        ),
    ] {
        let exec = Executable::compile(sql, &[], &specs(), Limits::default()).unwrap();
        assert_eq!(exec.approximate(), expected, "{sql}");
    }
}

fn stops(sql: &str, limits: Limits, states: &[(Data, Dirty)], mode: BatchMode) -> Option<usize> {
    let exec = Executable::compile(sql, &[], &specs(), limits).unwrap();
    let inputs = exec.inputs().to_vec();
    let batch = |data, dirty| changes(&inputs, data, dirty).into_iter().map(Ok);
    let Ok(mut live) = exec.seed(batch(&states[0].0, None)) else {
        return Some(0);
    };
    for (at, (data, dirty)) in states.iter().enumerate().skip(1) {
        match live.step_with_mode(batch(data, Some(dirty)), mode) {
            Ok((next, _)) => live = next,
            Err(error) => {
                assert_eq!(error, crate::ivm::Error::WorkLimit);
                return Some(at);
            }
        }
    }
    None
}
