use std::collections::BTreeSet;

use rusqlite::{Connection, params_from_iter, types};

use super::execute::{Change, Executable, Limits, Live, Value};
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

fn col(source: usize, index: usize) -> Column {
    Column { source, index }
}

fn sales() -> [SourceSpec; 2] {
    use Kind::*;
    [
        source(
            "sales.order",
            &[
                ("id", Text, false),
                ("customerId", Text, false),
                ("amountCents", NonNegativeInteger, false),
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
    let sql = "SELECT o.id, o.customerId, o.amountCents, o.status, o.dueAt FROM \"sales.order\" AS o ORDER BY o.status, o.dueAt NULLS LAST, o.id";
    assert_eq!(
        compile(sql, &[], &sources),
        Some(Plan {
            sources: vec![Source {
                schema: 0,
                required: vec![0, 1, 2, 3, 4]
            }],
            joins: vec![],
            filters: vec![],
            outputs: ["id", "customerId", "amountCents", "status", "dueAt"]
                .into_iter()
                .enumerate()
                .map(|(index, name)| Output {
                    name: name.into(),
                    expr: Expr::Column(col(0, index))
                })
                .collect(),
            group_by: vec![],
            having: vec![],
            distinct: false,
            window: None,
            order_by: [(3, true), (4, false), (0, true)]
                .into_iter()
                .map(|(index, nulls_first)| Order {
                    expr: Expr::Column(col(0, index)),
                    descending: false,
                    nulls_first
                })
                .collect(),
        })
    );

    let sql = "SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM \"sales.order\" AS o GROUP BY o.status ORDER BY o.status";
    let plan = compile(sql, &[], &sources).unwrap();
    assert_eq!(plan.group_by, vec![col(0, 3)]);
    assert_eq!(
        plan.sources,
        vec![Source {
            schema: 0,
            required: vec![0, 2, 3]
        }]
    );
    assert_eq!(
        plan.outputs,
        vec![
            Output {
                name: "status".into(),
                expr: Expr::Column(col(0, 3))
            },
            Output {
                name: "n".into(),
                expr: Expr::Count(None)
            },
            Output {
                name: "cents".into(),
                expr: Expr::Sum(col(0, 2))
            }
        ]
    );

    let sql = "SELECT o.id, c.region, o.status, o.amountCents FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.customerId = c.id ORDER BY o.id";
    let plan = compile(sql, &[], &sources).unwrap();
    assert_eq!(
        plan.joins,
        [JoinSpec {
            kind: JoinKind::Inner,
            prior: col(0, 1),
            new: col(1, 0)
        }]
    );
    assert_eq!(
        plan.sources,
        vec![
            Source {
                schema: 0,
                required: vec![0, 1, 2, 3]
            },
            Source {
                schema: 1,
                required: vec![0, 1]
            }
        ]
    );

    let sql = "SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.customerId = c.id GROUP BY c.region ORDER BY c.region";
    let plan = compile(sql, &[], &sources).unwrap();
    assert_eq!(plan.group_by, vec![col(1, 1)]);
    assert_eq!(
        plan.order_by,
        vec![Order {
            expr: Expr::Column(col(1, 1)),
            descending: false,
            nulls_first: true
        }]
    );
    assert_eq!(
        plan.outputs.iter().map(|out| out.expr).collect::<Vec<_>>(),
        vec![
            Expr::Column(col(1, 1)),
            Expr::Count(None),
            Expr::Sum(col(0, 2))
        ]
    );
}

#[test]
fn count_and_ordered_todo() {
    let sources = [todo()];
    let count = compile("select CoUnT ( * ) from todo", &[], &sources).unwrap();
    assert_eq!(
        count.sources,
        vec![Source {
            schema: 0,
            required: vec![0]
        }]
    );
    assert_eq!(
        count.outputs,
        vec![Output {
            name: "CoUnT ( * )".into(),
            expr: Expr::Count(None)
        }]
    );
    let plan = compile("SELECT TITLE AS label FROM todo WHERE done = FALSE ORDER BY createdat DESC NULLS FIRST, ID", &[], &sources).unwrap();
    assert_eq!(
        plan.sources,
        vec![Source {
            schema: 0,
            required: vec![0, 1, 2, 3]
        }]
    );
    assert_eq!(
        plan.filters,
        vec![Predicate::Atom(Atom {
            column: col(0, 3),
            test: Test::Compare(Comparison::Equal, Operand::Bool(false))
        })]
    );
    assert_eq!(
        plan.order_by,
        vec![
            Order {
                expr: Expr::Column(col(0, 2)),
                descending: true,
                nulls_first: true
            },
            Order {
                expr: Expr::Column(col(0, 0)),
                descending: false,
                nulls_first: true
            }
        ]
    );
    let distinct = compile(
        "SELECT DISTINCT CREATEDAT FROM todo ORDER BY createdAt DESC",
        &[],
        &sources,
    )
    .unwrap();
    assert!(distinct.distinct);
    assert_eq!(
        distinct.outputs,
        vec![Output {
            name: "createdAt".into(),
            expr: Expr::Column(col(0, 2))
        }]
    );
    assert_eq!(
        distinct.order_by,
        vec![Order {
            expr: Expr::Column(col(0, 2)),
            descending: true,
            nulls_first: false
        }]
    );
}

#[test]
fn grouped_count_keeps_hidden_keys() {
    let mut measurements = source(
        "measurements",
        &[
            ("amount", Kind::NonNegativeInteger, false),
            ("region", Kind::Text, true),
            ("id", Kind::Text, false),
            ("label", Kind::Text, true),
        ],
    );
    measurements.primary_key = 2;
    let sql = "SELECT region, COUNT(*) AS n FROM measurements WHERE amount >= ? GROUP BY region ORDER BY region DESC NULLS FIRST";
    let plan = compile(sql, &[ParameterKind::Integer], &[measurements]).unwrap();
    assert_eq!(plan.group_by, vec![col(0, 1)]);
    assert_eq!(
        plan.order_by,
        vec![Order {
            expr: Expr::Column(col(0, 1)),
            descending: true,
            nulls_first: true
        }]
    );
    assert_eq!(
        plan.outputs,
        vec![
            Output {
                name: "region".into(),
                expr: Expr::Column(col(0, 1))
            },
            Output {
                name: "n".into(),
                expr: Expr::Count(None)
            }
        ]
    );
    assert_eq!(
        plan.sources,
        vec![Source {
            schema: 0,
            required: vec![0, 1, 2]
        }]
    );
    assert_eq!(
        plan.filters,
        vec![Predicate::Atom(Atom {
            column: col(0, 0),
            test: Test::Compare(Comparison::GreaterOrEqual, Operand::Parameter(0))
        })]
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
        plan.joins,
        [JoinSpec {
            kind: JoinKind::Inner,
            prior: col(0, 1),
            new: col(1, 0)
        }]
    );
    assert_eq!(
        plan.filters,
        vec![
            Predicate::Atom(Atom {
                column: col(0, 2),
                test: Test::Compare(Comparison::GreaterOrEqual, Operand::Parameter(1))
            }),
            Predicate::Atom(Atom {
                column: col(0, 3),
                test: Test::Compare(Comparison::Equal, Operand::Parameter(0))
            }),
            Predicate::Atom(Atom {
                column: col(1, 1),
                test: Test::Compare(Comparison::Equal, Operand::Parameter(0))
            }),
        ]
    );
    assert_eq!(
        compile(sql, &[ParameterKind::Text, ParameterKind::Real], &sources),
        None
    );
    let sql = "SELECT id FROM todo WHERE title=? AND done=? ORDER BY id";
    let plan = compile(sql, &[ParameterKind::Text, ParameterKind::Bool], &[todo()]).unwrap();
    assert_eq!(
        plan.filters
            .iter()
            .map(|filter| match filter {
                Predicate::Atom(Atom {
                    test: Test::Compare(_, operand),
                    ..
                }) => operand.clone(),
                _ => panic!("expected a comparison"),
            })
            .collect::<Vec<_>>(),
        vec![Operand::Parameter(0), Operand::Parameter(1)]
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
        plan.outputs
            .iter()
            .map(|out| &out.name)
            .eq(source.columns.iter().map(|col| &col.name))
    );
    assert_eq!(
        plan.window,
        Some(Window {
            limit: WindowValue::Parameter(1),
            offset: WindowValue::Parameter(2)
        })
    );
    assert!(
        matches!(plan.filters.first(), Some(Predicate::Atom(Atom { test: Test::Compare(_, Operand::Text(text)), .. })) if text == "it's -- /* text */")
    );
    let comma = "SELECT * FROM todo WHERE done=$2 ORDER BY id LIMIT $3,$1";
    let kinds = [
        ParameterKind::Integer,
        ParameterKind::Bool,
        ParameterKind::Integer,
    ];
    assert_eq!(
        compile(comma, &kinds, sources).unwrap().window,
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
        "SELECT id FROM todo ORDER BY title",
        "SELECT id FROM todo LIMIT 1",
        "SELECT id FROM todo ORDER BY id LIMIT 1 OFFSET -1",
        "SELECT id FROM todo ORDER BY id LIMIT -1",
        "SELECT id FROM todo ORDER BY id LIMIT ?",
        "SELECT id FROM todo ORDER BY title LIMIT 1",
        "SELECT id FROM todo ORDER BY id ASC DESC",
        "SELECT id FROM todo ORDER BY 1",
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
        "SELECT id FROM todo t ORDER BY id",
        "SELECT title AS id FROM todo ORDER BY id",
        "SELECT title AS x, id AS X FROM todo ORDER BY todo.id",
        "SELECT id, COUNT(*) FROM todo",
        "SELECT COUNT(DISTINCT id) FROM todo",
        "SELECT SUM(done) FROM todo",
        "SELECT MIN(done) FROM todo",
        "SELECT MAX(done) FROM todo",
        "SELECT COUNT(*) OVER () FROM todo",
        "SELECT title, COUNT(*) FROM todo GROUP BY done ORDER BY done",
        "SELECT COUNT(*) FROM todo GROUP BY done ORDER BY id",
        "SELECT title AS id, id AS k FROM todo GROUP BY id, title ORDER BY todo.id, todo.title",
        "SELECT DISTINCT title, done FROM todo ORDER BY title",
        "SELECT DISTINCT title FROM todo ORDER BY id",
        "SELECT \"missing\" FROM todo ORDER BY id",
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
        ("title>=?", vec![ParameterKind::Integer]),
        ("done=?", vec![ParameterKind::Integer]),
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
    assert_eq!(
        compile(
            &format!("SELECT id FROM todo ORDER BY id{}", " ".repeat(8192)),
            &[],
            &sources
        ),
        None
    );
}

#[test]
fn left_deep_join_admission_requires_prior_new_keys_and_total_order() {
    let sources = [source(
        "item",
        &[
            ("id", Kind::Text, false),
            ("ref", Kind::Text, true),
            ("n", Kind::NonNegativeInteger, false),
        ],
    )];
    let sql = "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.ref=b.id ORDER BY a.id";
    assert!(compile(sql, &[], &sources).is_some());
    for query in [
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.id=b.ref ORDER BY a.id",
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.id=b.id ORDER BY b.id",
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.n=b.id ORDER BY a.id,b.id",
        "SELECT a.id FROM item AS a JOIN item AS b ON a.id=c.id JOIN item AS c ON b.id=c.id ORDER BY a.id,b.id,c.id",
        "SELECT a.id FROM item AS a JOIN item AS b ON b.ref=b.id JOIN item AS c ON b.id=c.id ORDER BY a.id,b.id,c.id",
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.id=b.id LEFT JOIN item AS c ON b.id=c.id ORDER BY a.id,b.id,c.id",
        "SELECT a.id FROM item AS a JOIN item AS b ON a.id=b.id JOIN item AS c ON b.id=c.id ORDER BY a.id",
    ] {
        assert_eq!(compile(query, &[], &sources), None, "{query}");
    }
    let filtered =
        "SELECT a.id FROM item AS a LEFT JOIN item AS b ON a.id=b.id WHERE b.n >= $1 ORDER BY a.id";
    assert!(compile(filtered, &[ParameterKind::Integer], &sources).is_some());
    let query = "SELECT a.id FROM item AS a JOIN item AS b ON b.id=a.ref JOIN item AS c ON c.id=a.ref JOIN item AS d ON d.id=b.ref ORDER BY a.id,b.id,c.id,d.id";
    assert_eq!(compile(query, &[], &sources).unwrap().joins.len(), 3);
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
    assert_eq!(
        compile(&format!("SELECT o.id {base} ORDER BY o.id"), &[], &sources),
        None
    );
    let both_keys = compile(
        &format!("SELECT o.id {base} ORDER BY o.id, c.id"),
        &[],
        &sources,
    )
    .unwrap();
    assert_eq!(
        both_keys.joins,
        [JoinSpec {
            kind: JoinKind::Inner,
            prior: col(0, 3),
            new: col(1, 1)
        }]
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
    assert_eq!(
        compile(
            "SELECT o.id FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.amountCents=c.id ORDER BY o.id",
            &[],
            &sources
        ),
        None
    );
}

fn shop() -> [SourceSpec; 2] {
    use Kind::*;
    [
        source(
            "sales.order",
            &[
                ("id", Text, false),
                ("customerId", Text, false),
                ("amountCents", NonNegativeInteger, true),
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
        INSERT INTO "sales.order" VALUES ('o1','c1',5,'a',1,'d1'), ('o2','c1',NULL,'a',0,NULL),
            ('o3','c2',7,'b',0,'d2'), ('o4','c9',1,'c',1,'d0'), ('o5','c3',9,'b',1,NULL),
            ('c1','c2',2,'c',0,'d3');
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

fn assert_matches(db: &Connection, sql: &str, params: &[Value], live: &Live) {
    let sqlite = |value: &Value| match value {
        Value::Null => types::Value::Null,
        Value::Bool(value) => types::Value::Integer(i64::from(*value)),
        Value::Integer(n) => types::Value::Integer(*n),
        Value::Real(value) => types::Value::Real(value.get()),
        Value::Text(text) => types::Value::Text(text.to_string()),
    };
    let mut statement = db.prepare_cached(sql).unwrap();
    let width = statement.column_count();
    let expected: Vec<Vec<types::Value>> = statement
        .query_map(params_from_iter(params.iter().map(sqlite)), |row| {
            (0..width).map(|at| row.get(at)).collect()
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let actual: Vec<Vec<_>> = live
        .rows()
        .map(|(_, row)| row.iter().map(sqlite).collect())
        .collect();
    assert_eq!(actual, expected, "{sql} {params:?}");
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
            UPDATE "sales.order" SET status='a', amountCents=8 WHERE id='o3';
            UPDATE "sales.customer" SET region='west' WHERE id='c1';
            DELETE FROM "sales.order" WHERE id='o1';
            DELETE FROM "sales.customer" WHERE id='c3';
            INSERT INTO "sales.order" VALUES ('o0','c2',3,'b',0,'d4');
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
        assert_matches(&before, sql, &params, &live);
        let (live, _) = live
            .step(changes(&after, &specs, &inputs, Some(&changed)))
            .unwrap();
        assert_matches(&after, sql, &params, &live);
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
