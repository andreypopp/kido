use std::cell::Cell;
use std::collections::BTreeSet;
use std::rc::Rc;
use std::time::Instant;

use crate::storage::tests::js;
use rusqlite::{Connection, types};

use super::execute::{Change, Executable, Limits, Live, Value};
use super::logical::Node;
use super::resolve::resolve as compile;
use super::resolve::tests::render;
use super::scalar::{ScalarError, Scalars};
use super::*;

fn source(name: &str, columns: &[(&str, Kind, bool)]) -> SourceSpec {
    SourceSpec {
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
    }
}

fn sales() -> [SourceSpec; 2] {
    use Kind::*;
    [
        source(
            "sales.order",
            &[
                ("id", Text, false),
                ("customerId", Text, false),
                ("amountCents", Integer, false),
                ("status", Text, false),
                ("dueAt", Text, true),
            ],
        ),
        source(
            "sales.customer",
            &[("id", Text, false), ("region", Text, false)],
        ),
    ]
}

fn todo() -> SourceSpec {
    use Kind::*;
    source(
        "todo",
        &[
            ("id", Text, false),
            ("title", Text, false),
            ("createdAt", Text, true),
            ("done", Bool, false),
        ],
    )
}

#[test]
fn sales_fixtures() {
    let sources = sales();
    let rendered = |sql| render(&compile(sql, &[], &sources).unwrap());
    let sql = "SELECT o.id, o.customerId, o.amountCents, o.status, o.dueAt FROM \"sales.order\" AS o ORDER BY o.status, o.dueAt NULLS LAST, o.id";
    assert_eq!(
        rendered(sql),
        "scan t0 [0, 1, 2, 3, 4]; map n0 [0, 1, 2, 3, 4]; sink id,customerId,amountCents,status,dueAt by c3 asc first,c4 asc last,c0 asc first"
    );

    let sql = "SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM \"sales.order\" AS o GROUP BY o.status ORDER BY o.status";
    assert_eq!(
        rendered(sql),
        "scan t0 [0, 2, 3]; aggregate n0 [2] [Sum(1)]; map n1 [0, 1, 2]; sink status,n,cents by c0 asc first"
    );

    let sql = "SELECT o.id, c.region, o.status, o.amountCents FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.customerId = c.id ORDER BY o.id";
    assert_eq!(
        rendered(sql),
        "scan t0 [0, 1, 2, 3]; scan t1 [0, 1]; Inner join n0 n1 c1=c0; map n2 [0, 5, 3, 2]; sink id,region,status,amountCents by c0 asc first"
    );

    let sql = "SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.customerId = c.id GROUP BY c.region ORDER BY c.region";
    assert_eq!(
        rendered(sql),
        "scan t0 [0, 1, 2]; scan t1 [0, 1]; Inner join n0 n1 c1=c0; aggregate n2 [4] [Sum(2)]; map n3 [0, 1, 2]; sink region,n,cents by c0 asc first"
    );
}

#[test]
fn count_and_ordered_todo() {
    let sources = [todo()];
    let rendered = |sql, kinds: &[ParameterKind], sources: &[SourceSpec]| {
        render(&compile(sql, kinds, sources).unwrap())
    };
    assert_eq!(
        rendered("select CoUnT ( * ) from todo", &[], &sources),
        "scan t0 [0]; aggregate n0 [] []; map n1 [0]; sink CoUnT ( * ) by "
    );
    assert_eq!(
        rendered(
            "SELECT TITLE AS label FROM todo WHERE done = FALSE ORDER BY createdat DESC NULLS FIRST, ID",
            &[],
            &sources
        ),
        "scan t0 [0, 1, 2, 3]; filter n0 c3 = false; map n1 [1, 2, 0]; sink label by c1 desc first,c2 asc first"
    );
    assert_eq!(
        rendered(
            "SELECT DISTINCT CREATEDAT FROM todo ORDER BY createdAt DESC",
            &[],
            &sources
        ),
        "scan t0 [0, 2]; map n0 [1]; distinct n1; sink createdAt by c0 desc last"
    );
}

#[test]
fn grouped_count_keeps_hidden_keys() {
    let mut measurements = source(
        "measurements",
        &[
            ("amount", Kind::Integer, false),
            ("region", Kind::Text, true),
            ("id", Kind::Text, false),
            ("label", Kind::Text, true),
        ],
    );
    measurements.primary_key = 2;
    let sql = "SELECT region, COUNT(*) AS n FROM measurements WHERE amount >= ? GROUP BY region ORDER BY region DESC NULLS FIRST";
    let plan = compile(sql, &[ParameterKind::Integer], &[measurements]).unwrap();
    assert_eq!(
        render(&plan),
        "scan t0 [0, 1, 2]; filter n0 c0 >= $0; aggregate n1 [1] []; map n2 [0, 1]; sink region,n by c0 desc first"
    );
}

#[test]
fn typed_parameters_and_reversed_join() {
    let sources = sales();
    let sql = "SELECT o.id FROM \"sales.order\" AS o INNER JOIN \"sales.customer\" AS c ON c.id=o.customerId WHERE o.amountCents >= $2 AND c.region=$1 AND o.status=$1 ORDER BY o.id";
    let plan = compile(
        sql,
        &[ParameterKind::Text, ParameterKind::Integer],
        &sources,
    )
    .unwrap();
    assert_eq!(
        render(&plan),
        "scan t0 [0, 1, 2, 3]; filter n0 c2 >= $1; filter n1 c3 = $0; scan t1 [0, 1]; filter n3 c1 = $0; Inner join n2 n4 c1=c0; map n5 [0]; sink id by c0 asc first"
    );
    let sql = "SELECT id FROM todo WHERE title=? AND done=? ORDER BY id";
    let plan = compile(sql, &[ParameterKind::Text, ParameterKind::Bool], &[todo()]).unwrap();
    assert_eq!(
        render(&plan),
        "scan t0 [0, 1, 3]; filter n0 c1 = $0; filter n1 c2 = $1; map n2 [0]; sink id by c0 asc first"
    );
}

#[test]
fn wildcard_bound_windows_and_comment_boundaries() {
    let source = todo();
    let sources = std::slice::from_ref(&source);
    let sql = "--head\nSELECT t./*star*/* FROM todo AS t WHERE title='it''s -- /* text */' AND done=? ORDER BY t.id LIMIT /*limit*/ ? OFFSET ?; --tail";
    let kinds = [
        ParameterKind::Bool,
        ParameterKind::Integer,
        ParameterKind::Integer,
    ];
    let plan = compile(sql, &kinds, sources).unwrap();
    assert!(
        plan.sink
            .names
            .iter()
            .eq(source.columns.iter().map(|col| &col.name))
    );
    assert_eq!(
        plan.sink.window,
        Some(Window {
            limit: WindowValue::Parameter(1),
            offset: WindowValue::Parameter(2)
        })
    );
    assert!(render(&plan).contains("'it's -- /* text */'"));
    let comma = "SELECT * FROM todo WHERE done=$2 ORDER BY id LIMIT $3,$1";
    let kinds = [
        ParameterKind::Integer,
        ParameterKind::Bool,
        ParameterKind::Integer,
    ];
    assert_eq!(
        compile(comma, &kinds, sources).unwrap().sink.window,
        Some(Window {
            limit: WindowValue::Parameter(0),
            offset: WindowValue::Parameter(2)
        })
    );
    assert_eq!(
        compile(
            "SELECT * FROM todo WHERE done=? ORDER BY id LIMIT $2",
            &[ParameterKind::Bool, ParameterKind::Integer],
            sources
        ),
        None
    );
    assert_eq!(
        compile(
            "SELECT * FROM todo ORDER BY id LIMIT $1",
            &[ParameterKind::Text],
            sources
        ),
        None
    );
    assert_eq!(
        compile(
            "SELECT * FROM todo AS a JOIN todo AS b ON a.id=b.id ORDER BY a.id,b.id",
            &[],
            sources
        ),
        None
    );
}

#[test]
fn rejects_unmodeled_semantics() {
    let mut todo = todo();
    todo.columns.extend(
        ["false", "true", "current_timestamp", "rowid", "amount$1"].map(|name| ColumnSpec {
            name: name.into(),
            kind: Kind::Text,
            nullable: true,
        }),
    );
    let sources = [todo];
    for sql in [
        "SELECT current_timestamp FROM todo ORDER BY id",
        "SELECT todo.rowid FROM todo ORDER BY id",
        "SELECT id FROM todo WHERE done=false ORDER BY id",
        "SELECT amount$1 FROM todo ORDER BY id",
        "SELECT id FROM todo ORDER BY id LIMIT 1 OFFSET -1",
        "SELECT id FROM todo ORDER BY id LIMIT -1",
        "SELECT id FROM todo ORDER BY id LIMIT ?",
        "SELECT id FROM todo ORDER BY id ASC DESC",
        "SELECT id FROM todo ORDER BY id COLLATE BINARY",
        "SELECT id FROM todo ORDER BY id; SELECT id FROM todo",
        "SELECT id FROM todo ORDER BY id /* unterminated",
        "SELECT i/**/d FROM todo ORDER BY id",
        "SELECT id FROM todo WHERE title='a''b ORDER BY id",
        "SELECT * AS bad FROM todo ORDER BY id",
        "SELECT *, id FROM todo ORDER BY id",
        "SELECT missing.* FROM todo ORDER BY id",
        "SELECT id AS true FROM todo WHERE done=true ORDER BY todo.id",
        "SELECT id FROM todo WHERE done=true ORDER BY id",
        "SELECT x.id FROM todo ORDER BY id",
        "SELECT todo.id FROM todo AS t ORDER BY t.id",
        "SELECT id FROM main.todo ORDER BY id",
        "SELECT title AS x, id AS X FROM todo ORDER BY todo.id",
        "SELECT id, COUNT(*) FROM todo",
        "SELECT SUM(done) FROM todo",
        "SELECT COUNT(*) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) FROM todo",
        "SELECT title, COUNT(*) FROM todo GROUP BY done ORDER BY done",
        "SELECT COUNT(*) FROM todo GROUP BY done ORDER BY id",
        "SELECT DISTINCT title FROM todo ORDER BY id",
        "SELECT \"missing\" FROM todo ORDER BY id",
        "SELECT a.id FROM todo AS a NATURAL JOIN todo AS b ORDER BY a.id,b.id",
        "SELECT id FROM todo ORDER BY id\u{a0}",
        "SELECT id FROM todo ORDER BY id\0",
    ] {
        assert_eq!(compile(sql, &[], &sources), None, "{sql}");
    }
    for (where_, kinds) in [
        ("title=$01", vec![ParameterKind::Text]),
        ("title=$0", vec![ParameterKind::Text]),
        ("title=$2", vec![ParameterKind::Text, ParameterKind::Text]),
        ("title=?1", vec![ParameterKind::Text]),
        (
            "title=$1 AND title=?",
            vec![ParameterKind::Text, ParameterKind::Text],
        ),
        (
            "title=? AND title=$1",
            vec![ParameterKind::Text, ParameterKind::Text],
        ),
    ] {
        assert_eq!(
            compile(
                &format!("SELECT id FROM todo WHERE {where_} ORDER BY id"),
                &kinds,
                &sources
            ),
            None,
            "{where_}"
        );
    }
}

#[test]
fn joins_of_any_condition_have_a_plan() {
    let sources = [source(
        "item",
        &[
            ("id", Kind::Text, false),
            ("ref", Kind::Text, true),
            ("n", Kind::Integer, false),
        ],
    )];
    let sql = "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.ref=b.id ORDER BY a.id";
    assert!(compile(sql, &[], &sources).is_some());
    for query in [
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.n=b.id ORDER BY a.id,b.id",
        "SELECT a.id FROM item AS a JOIN item AS b ON a.id=c.id JOIN item AS c ON b.id=c.id ORDER BY a.id,b.id,c.id",
        "SELECT a.id FROM item AS a JOIN item AS b ON b.ref=b.id JOIN item AS c ON b.id=c.id ORDER BY a.id,b.id,c.id",
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.id=b.id LEFT JOIN item AS c ON b.id=c.id ORDER BY a.id,b.id,c.id",
    ] {
        assert!(compile(query, &[], &sources).is_some(), "{query}");
    }
    let filtered =
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.id=b.id WHERE b.n >= $1 ORDER BY a.id";
    assert!(compile(filtered, &[ParameterKind::Integer], &sources).is_some());
    let query = "SELECT a.id FROM item AS a JOIN item AS b ON b.id=a.ref JOIN item AS c ON c.id=a.ref JOIN item AS d ON d.id=b.ref ORDER BY a.id,b.id,c.id,d.id";
    let joined = compile(query, &[], &sources).unwrap();
    let joins = |node: &&Node| matches!(node, Node::Join { .. });
    assert_eq!(joined.nodes.iter().filter(joins).count(), 3);
}

#[test]
fn join_order_and_group_scope() {
    let mut sources = sales();
    sources
        .get_mut(1)
        .unwrap()
        .columns
        .get_mut(1)
        .unwrap()
        .nullable = true;
    let base = "FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.status = c.region";
    let both_keys = compile(
        &format!("SELECT o.id {base} ORDER BY o.id, c.id"),
        &[],
        &sources,
    )
    .unwrap();
    assert_eq!(
        render(&both_keys),
        "scan t0 [0, 3]; scan t1 [0, 1]; Inner join n0 n1 c1=c1; map n2 [0, 2]; sink id by c0 asc first,c1 asc first"
    );
    assert_eq!(
        compile(
            &format!("SELECT id {base} ORDER BY o.id, c.id"),
            &[],
            &sources
        ),
        None
    );
    assert_eq!(
        compile(
            &format!(
                "SELECT c.region AS status, COUNT(*) {base} GROUP BY status ORDER BY o.status"
            ),
            &[],
            &sources
        ),
        None
    );
}

#[test]
fn hidden_terms_give_every_row_one_place() {
    let sources = sales();
    let join = "FROM \"sales.order\" AS o LEFT JOIN \"sales.customer\" AS c ON o.status = c.region";
    for (sql, plan) in [
        // The primary keys of all inputs, without the ones that the order has.
        (
            format!("SELECT o.id {join}"),
            "scan t0 [0, 3]; scan t1 [0, 1]; Left join n0 n1 c1=c1; map n2 [0, 2]; sink id by c0 asc first,c1 asc first",
        ),
        (
            format!("SELECT o.id {join} ORDER BY c.id DESC LIMIT 2"),
            "scan t0 [0, 3]; scan t1 [0, 1]; Left join n0 n1 c1=c1; map n2 [0, 2]; sink id by c1 desc last,c0 asc first limit 2 offset 0",
        ),
        // The group columns.
        (
            "SELECT count(*) FROM \"sales.order\" GROUP BY status".to_owned(),
            "scan t0 [0, 3]; aggregate n0 [1] []; map n1 [1, 0]; sink count(*) by c1 asc first",
        ),
        // The selected columns of a DISTINCT.
        (
            "SELECT DISTINCT status, id FROM \"sales.order\" ORDER BY status".to_owned(),
            "scan t0 [0, 3]; map n0 [1, 0]; distinct n1; sink status,id by c0 asc first,c1 asc first",
        ),
    ] {
        let compiled = compile(&sql, &[], &sources).expect(&sql);
        assert_eq!(render(&compiled), plan, "{sql}");
    }
}

fn shop() -> [SourceSpec; 2] {
    use Kind::*;
    [
        source(
            "sales.order",
            &[
                ("id", Text, false),
                ("customerId", Text, false),
                ("amountCents", Integer, true),
                ("status", Text, false),
                ("done", Bool, false),
                ("dueAt", Text, true),
            ],
        ),
        source(
            "sales.customer",
            &[
                ("id", Text, false),
                ("region", Text, false),
                ("name", Text, false),
            ],
        ),
    ]
}

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        r#"
        CREATE TABLE "sales.order" (id TEXT PRIMARY KEY, customerId TEXT, amountCents INTEGER,
            status TEXT, done INTEGER, dueAt TEXT) STRICT;
        CREATE TABLE "sales.customer" (id TEXT PRIMARY KEY, region TEXT, name TEXT) STRICT;
        INSERT INTO "sales.customer" VALUES
            ('c1','north','n1'), ('c2','south','n2'), ('c3','north','n3');
        INSERT INTO "sales.order" VALUES ('o1','c1',-5,'a',1,'d1'), ('o2','c1',NULL,'a',0,NULL),
            ('o3','c2',7,'b',0,'d2'), ('o6','c2',-7,'b',1,'d5'), ('o4','c9',1,'c',1,'d0'), ('o5','c3',9,'b',1,NULL),
            ('c1','c2',-2,'c',0,'d3');
        "#,
    )
    .unwrap();
    db
}

/// The rows of the changed ids, or of every id, for each input of the plan.
fn changes(
    db: &Connection,
    specs: &[SourceSpec],
    inputs: &[Source],
    ids: Option<&[&str]>,
) -> Vec<Result<Change, crate::ivm::Error>> {
    let mut changes = Vec::new();
    for (slot, input) in inputs.iter().enumerate() {
        let spec = specs.get(input.schema).unwrap();
        let columns: Vec<_> = input
            .required
            .iter()
            .map(|&index| spec.columns.get(index).unwrap())
            .collect();
        let names: Vec<_> = columns.iter().map(|column| column.name.as_str()).collect();
        let sql = format!("SELECT id, {} FROM \"{}\"", names.join(","), spec.name);
        let mut statement = db.prepare(&sql).unwrap();
        let mut rows = statement.query([]).unwrap();
        let mut present = BTreeSet::new();
        while let Some(row) = rows.next().unwrap() {
            let id: String = row.get(0).unwrap();
            if ids.is_some_and(|ids| !ids.contains(&id.as_str())) {
                continue;
            }
            let values: Vec<_> = columns
                .iter()
                .zip(1..)
                .map(|(column, at)| match row.get(at).unwrap() {
                    types::Value::Null => Value::Null,
                    types::Value::Integer(n) if column.kind == Kind::Bool => Value::Bool(n != 0),
                    types::Value::Integer(n) => Value::Integer(n),
                    types::Value::Text(text) => Value::Text(text.into()),
                    other => panic!("{other:?}"),
                })
                .collect();
            present.insert(id.clone());
            changes.push(Ok(Change {
                source: slot,
                id: id.into(),
                current: Some(values.into()),
            }));
        }
        for &id in ids.into_iter().flatten() {
            if !present.contains(id) {
                changes.push(Ok(Change {
                    source: slot,
                    id: id.into(),
                    current: None,
                }));
            }
        }
    }
    changes
}

/// Compares a plan with SQLite's rows without the window: the same rows in each
/// group of rows that the statement does not order, and our window of them.
pub(super) fn assert_modulo_ties(db: &Connection, sql: &str, params: &[Value], live: &Live) {
    let sqlite = |value: &Value| match value {
        Value::Null => types::Value::Null,
        Value::Bool(value) => types::Value::Integer(i64::from(*value)),
        Value::Integer(n) => types::Value::Integer(*n),
        Value::Real(value) => types::Value::Real(value.get()),
        Value::Text(text) => types::Value::Text(text.to_string()),
    };
    let full = live.unwindowed().unwrap_or(sql);
    let mut statement = db.prepare_cached(full).unwrap();
    let width = statement.column_count();
    // SQLite numbers `$n` by appearance, the planner by `n`.
    for at in 1..=statement.parameter_count() {
        let named = statement
            .parameter_name(at)
            .and_then(|name| name.strip_prefix('$'))
            .map(|number| number.parse().unwrap());
        let value = params.get(named.unwrap_or(at).wrapping_sub(1)).unwrap();
        statement.raw_bind_parameter(at, sqlite(value)).unwrap();
    }
    let mut result = statement.raw_query();
    let mut expected = Vec::new();
    while let Some(row) = result.next().unwrap() {
        let row: Vec<types::Value> = (0..width).map(|at| row.get(at).unwrap()).collect();
        expected.push(format!("{:?}", js::row(&row)));
    }
    let shown = |row: &[Value]| {
        let row: Vec<_> = row.iter().map(sqlite).collect();
        format!("{:?}", js::row(&row))
    };
    let mut ours = Vec::new();
    let mut groups = Vec::new();
    for (tied, row) in live.tied_rows() {
        if !tied {
            groups.push(ours.len());
        }
        ours.push(shown(row));
    }
    assert_eq!(ours.len(), expected.len(), "{sql} {params:?}");
    groups.push(ours.len());
    for bounds in groups.windows(2) {
        let [mut ours, mut expected] =
            [&ours, &expected].map(|rows| rows.get(bounds[0]..bounds[1]).unwrap().to_vec());
        ours.sort();
        expected.sort();
        assert_eq!(ours, expected, "{sql} {params:?}");
    }
    let (offset, limit) = live.window();
    let visible: Vec<_> = live.rows().map(|(_, row)| shown(row)).collect();
    let window: Vec<_> = ours.into_iter().skip(offset).take(limit).collect();
    assert_eq!(visible, window, "{sql} {params:?}");
}

#[test]
fn every_accepted_combination_of_clauses_matches_sqlite_after_seed_and_step() {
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
    let text = || Value::Text("a".into());
    let wheres = [
        ("", vec![]),
        (" WHERE o.status=?", vec![text()]),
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
    let specs = shop();
    let before = database();
    let after = database();
    after
        .execute_batch(
            r#"
            UPDATE "sales.order" SET status='a', amountCents=-8 WHERE id='o3';
            UPDATE "sales.customer" SET region='west' WHERE id='c1';
            DELETE FROM "sales.order" WHERE id='o1';
            DELETE FROM "sales.customer" WHERE id='c3';
            INSERT INTO "sales.order" VALUES ('o0','c2',-3,'b',0,'d4');
            "#,
        )
        .unwrap();
    let changed = ["o0", "o1", "o3", "c1", "c3"];
    let mut compared = 0usize;
    let mut check = |sql: &str, params: Vec<Value>| {
        let kinds: Vec<_> = params
            .iter()
            .map(|value| match value {
                Value::Integer(_) => ParameterKind::Integer,
                _ => ParameterKind::Text,
            })
            .collect();
        if compile(sql, &kinds, &specs).is_none() {
            return;
        }
        let Some(exec) = Executable::compile(sql, &params, &specs, Limits::default()) else {
            // The engine has no operator for both.
            assert!(
                sql.contains("DISTINCT") && sql.contains("GROUP BY"),
                "{sql}"
            );
            return;
        };
        let inputs = exec.inputs().to_vec();
        let live = exec.seed(changes(&before, &specs, &inputs, None)).unwrap();
        assert_modulo_ties(&before, sql, &params, &live);
        let (live, _) = live
            .step(changes(&after, &specs, &inputs, Some(&changed)))
            .unwrap();
        assert_modulo_ties(&after, sql, &params, &live);
        compared += 1;
    };
    for select in selects {
        for from in sources {
            for (filter, first) in &wheres {
                for group in groups {
                    for (having, second) in &havings {
                        for order in orders {
                            for (limit, third) in &limits {
                                check(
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
    assert!(compared > 1000, "{compared}");
}

/// An evaluator whose deadline the test can move into the past.
#[derive(Debug)]
struct Timed(Rc<Cell<Instant>>);

impl Scalars for Timed {
    fn set_deadline(&mut self, deadline: Instant) {
        self.0.set(deadline);
    }

    fn retained_bytes(&self) -> usize {
        0
    }

    fn eval(
        &mut self,
        _: usize,
        args: &[&Value],
        _: &mut usize,
        out: &mut Vec<Value>,
    ) -> Result<bool, ScalarError> {
        if Instant::now() >= self.0.get() {
            return Err(ScalarError::Deadline);
        }
        out.extend(args.first().map(|&value| value.clone()));
        Ok(true)
    }

    fn rows(
        &mut self,
        _: usize,
        _: &[&Value],
        _: &mut usize,
    ) -> Result<Vec<Vec<Value>>, ScalarError> {
        unreachable!("the plan has no table function")
    }
}

#[test]
fn the_limits_of_a_step_give_the_evaluator_its_deadline() {
    let sql = "SELECT id, upper(title) FROM todo ORDER BY id";
    let mut plan = Executable::compile(sql, &[], &[todo()], Limits::default()).unwrap();
    let deadline = Rc::new(Cell::new(Instant::now()));
    plan.set_scalars(Box::new(Timed(deadline.clone())));
    plan.set_deadline(None);
    let mut live = plan.seed([]).unwrap();
    // The seed had a time limit that is over now.
    deadline.set(Instant::now());
    live.set_limits(usize::MAX, usize::MAX, None);
    let row = |value: &str| Value::Text(value.into());
    let change = Change {
        source: 0,
        id: "a".into(),
        current: Some(["a", "t"].map(row).into_iter().collect()),
    };
    assert!(live.step([Ok(change)]).is_ok());
}

/// Twelve levels and 64 blocks after each CTE stands for its name, on the stack
/// of the storage thread. One more of either has no plan.
#[test]
fn nested_queries_are_bounded() {
    let pair = |name: &str, of: &str| {
        format!("{name} AS (SELECT x.id FROM {of} x JOIN {of} y ON x.id = y.id)")
    };
    let one = |name: &str, of: &str| format!("{name} AS (SELECT id FROM {of})");
    let mut list = vec![one("c1", r#""sales.order""#)];
    list.extend((2..=6).map(|n| one(&format!("c{n}"), &format!("c{}", n - 1))));
    list.extend([
        pair("d1", "c6"),
        pair("d2", "d1"),
        pair("d3", "d2"),
        one("e1", "d3"),
        one("e2", "e1"),
        one("e3", "e2"),
    ]);
    let statement = move |last: &str, tables: usize| {
        let tables: String = (0..tables)
            .map(|n| format!(r#" JOIN (SELECT id FROM "sales.order") t{n} ON t{n}.id = a.id"#))
            .collect();
        format!("WITH {} SELECT a.id FROM {last} a{tables}", list.join(", "))
    };
    std::thread::Builder::new()
        .stack_size(2 * 1024 * 1024)
        .spawn(move || {
            let plans =
                |sql: String| Executable::compile(&sql, &[], &sales(), Limits::default()).is_some();
            assert!(plans(statement("e2", 6)));
            // A 65th block, then a 13th level.
            assert!(!plans(statement("e2", 7)));
            assert!(!plans(statement("e3", 0)));
            // Each arm of a compound query is a block.
            let arms = |count| vec![r#"SELECT id FROM "sales.order""#; count].join(" UNION ");
            assert!(plans(arms(64)));
            assert!(!plans(arms(65)));
        })
        .unwrap()
        .join()
        .unwrap();
}
