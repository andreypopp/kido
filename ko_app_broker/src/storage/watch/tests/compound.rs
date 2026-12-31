//! Watches of compound queries: UNION ALL, UNION, INTERSECT and EXCEPT.

use super::joins::{
    check, commit, first_rows, fixture, follow, id, item, order, sql, update, watch,
};
use super::start::Fixture;
use super::*;

/// `a` has equal rows and NULL, `b` has some of them, `c` is the customers.
const ARMS: &str = "WITH a AS (SELECT parent k, qty n FROM item),
    b AS (SELECT parent k, qty n FROM item WHERE done OR qty IS NULL),
    c AS (SELECT id k, 1 n FROM customer)";

fn with(texts: &[&str]) -> Vec<String> {
    texts.iter().map(|text| format!("{ARMS} {text}")).collect()
}

fn checked(texts: Vec<String>, plan: WatchPlan) {
    check(&texts.iter().map(String::as_str).collect::<Vec<_>>(), plan);
}

#[test]
fn two_and_three_arms() {
    checked(
        [
            with(&[
                "SELECT parent p FROM item UNION ALL SELECT customerId FROM orders ORDER BY p",
                "SELECT parent p FROM item UNION SELECT customerId FROM orders ORDER BY p",
                "SELECT parent p FROM item INTERSECT SELECT customerId FROM orders ORDER BY 1",
                "SELECT parent p FROM item EXCEPT SELECT customerId FROM orders ORDER BY 1 DESC",
                "SELECT id FROM item UNION ALL SELECT id FROM orders",
                "SELECT parent p FROM item UNION SELECT customerId FROM orders
                 EXCEPT SELECT id FROM customer ORDER BY p",
                "SELECT parent p FROM item EXCEPT SELECT customerId FROM orders
                 UNION ALL SELECT id FROM customer UNION ALL SELECT parent FROM item ORDER BY p",
                "SELECT parent p FROM item UNION ALL SELECT customerId FROM orders
                 INTERSECT SELECT id FROM customer ORDER BY p",
                "SELECT done, qty FROM item UNION SELECT done, qty FROM item WHERE done ORDER BY 1, 2",
                "SELECT done FROM item UNION ALL SELECT done FROM item WHERE qty > 2",
                "SELECT done FROM item UNION ALL SELECT NULL FROM orders",
                "SELECT done d FROM item UNION SELECT done FROM item ORDER BY d",
                "SELECT parent FROM item UNION SELECT customerId FROM orders ORDER BY parent",
                "SELECT name, id FROM customer UNION ALL SELECT status, customerId FROM orders
                 ORDER BY 1, 2 LIMIT 3",
                "SELECT qty n FROM item UNION ALL SELECT amountCents FROM orders
                 ORDER BY n DESC LIMIT 2 OFFSET 1",
                // A joined, a grouped, a distinct and an aggregate arm.
                "SELECT c.name, o.amountCents v FROM customer c JOIN orders o ON o.customerId = c.id
                 UNION ALL SELECT parent, qty FROM item ORDER BY 1, v",
                "SELECT parent p, count(*) n FROM item GROUP BY parent UNION ALL
                 SELECT customerId, count(*) FROM orders GROUP BY customerId ORDER BY p, n",
                "SELECT count(*) n FROM item UNION SELECT count(*) FROM orders ORDER BY n",
                "SELECT DISTINCT qty FROM item UNION SELECT DISTINCT amountCents FROM orders",
                "SELECT avg(price) a FROM item UNION ALL SELECT total(price) FROM item",
                // Computed values in both arms, without a kind.
                "SELECT qty + 1 n FROM item UNION SELECT amountCents / 10 FROM orders ORDER BY n",
                "SELECT upper(name) FROM customer INTERSECT SELECT upper(name) FROM customer
                 WHERE name > 'B'",
                // As a source.
                "SELECT u.p, count(*) n FROM (SELECT parent p FROM item UNION ALL
                 SELECT customerId FROM orders) u GROUP BY u.p ORDER BY u.p",
                "SELECT c.name, u.p FROM customer c JOIN (SELECT parent p FROM item UNION
                 SELECT customerId FROM orders) u ON u.p = c.id ORDER BY c.name",
                "SELECT count(*), sum(t.v) FROM (SELECT qty v FROM item UNION ALL
                 SELECT amountCents FROM orders) t",
                "SELECT c.id, (SELECT count(*) FROM item i WHERE i.parent = c.id) n FROM customer c
                 UNION ALL SELECT id, amountCents + 0 FROM orders ORDER BY 1, n",
            ]),
            with(&[
                "SELECT k, n FROM a UNION ALL SELECT k, n FROM b ORDER BY k, n",
                "SELECT k, n FROM a UNION SELECT k, n FROM b ORDER BY k, n",
                "SELECT k, n FROM a INTERSECT SELECT k, n FROM b",
                "SELECT k, n FROM a EXCEPT SELECT k, n FROM b",
                "SELECT k FROM a EXCEPT SELECT k FROM b UNION SELECT k FROM c ORDER BY 1",
                ", u AS (SELECT k FROM a UNION SELECT k FROM b)
                 SELECT c.k, count(u.k) m FROM c LEFT JOIN u ON u.k = c.k GROUP BY c.k ORDER BY c.k",
                ", u(x) AS (SELECT k FROM a UNION ALL SELECT k FROM b)
                 SELECT x, count(*) FROM u GROUP BY x ORDER BY x",
            ]),
        ]
        .concat(),
        WatchPlan::Incremental,
    );
}

#[test]
fn parameters_in_each_arm() {
    let mut f = fixture();
    let query = statement(
        &sql(
            "SELECT id FROM item WHERE qty > ? UNION ALL SELECT id FROM orders
             WHERE amountCents > ? ORDER BY 1 LIMIT ?",
        ),
        [1, 15, 4].map(Scalar::Integer).to_vec(),
    );
    let mut watched = watch(&mut f, 100, query, false);
    for commands in std::iter::once(first_rows()).chain(super::joins::commits()) {
        commit(&mut f, &commands);
        follow(&mut f, &mut watched, false, WatchPlan::Incremental);
    }
}

#[test]
fn compound_queries_that_sqlite_keeps() {
    checked(
        with(&[
            // Different kinds.
            "SELECT name FROM customer UNION SELECT qty FROM item ORDER BY 1",
            // A sum of reals goes to the output only.
            "SELECT avg(price) a FROM item UNION ALL SELECT total(price) FROM item ORDER BY a",
            "SELECT qty FROM item UNION SELECT qty + 0 FROM item ORDER BY 1",
            "SELECT done FROM item UNION SELECT NULL FROM item ORDER BY 1",
            // Different kinds, but not in a whole UNION ALL.
            "SELECT t.v FROM (SELECT qty v FROM item UNION ALL SELECT price FROM item) t ORDER BY 1",
            ", t AS (SELECT id v FROM item UNION ALL SELECT qty FROM item) SELECT v FROM t",
            "SELECT qty FROM item UNION ALL SELECT done FROM item ORDER BY 1",
            // A sum of a sum of reals.
            "SELECT sum(t.a) FROM (SELECT avg(price) a FROM item UNION ALL
             SELECT total(price) FROM item) t",
            // A name of another arm and an equal expression.
            "SELECT parent p FROM item UNION SELECT customerId FROM orders ORDER BY customerId",
            // The first arm gives the type, here not BOOLEAN.
            "SELECT NULL n FROM orders UNION ALL SELECT done FROM item",
            "SELECT parent p FROM item UNION SELECT customerId FROM orders ORDER BY p COLLATE NOCASE",
            "SELECT name COLLATE NOCASE x FROM customer UNION SELECT status FROM orders ORDER BY 1",
            "SELECT avg(price) a FROM item UNION SELECT price FROM item ORDER BY a",
            "SELECT parent FROM item WHERE parent IN (SELECT id FROM customer UNION
             SELECT customerId FROM orders) ORDER BY 1",
        ]),
        WatchPlan::Sqlite,
    );
}

#[test]
fn arms_of_different_kinds_in_union_all() {
    check(
        &[
            "SELECT id, qty, 'item' kind FROM item UNION ALL SELECT id, 0, 'order' FROM orders
             ORDER BY 2, 1",
            "SELECT id, qty FROM item UNION ALL SELECT id, count(*) FROM orders GROUP BY id",
            "SELECT qty v FROM item UNION ALL SELECT price FROM item UNION ALL
             SELECT '1' FROM item",
            "SELECT qty v FROM item UNION ALL SELECT price FROM item UNION ALL
             SELECT '1' FROM item ORDER BY v",
            "SELECT '1' v FROM item UNION ALL SELECT price FROM item UNION ALL
             SELECT qty FROM item ORDER BY v DESC LIMIT 4",
            "SELECT name v FROM customer UNION ALL SELECT qty + 0 FROM item UNION ALL
             SELECT price FROM item ORDER BY v",
        ],
        WatchPlan::Incremental,
    );
}

/// SQLite keeps the class of each value of each arm.
#[test]
fn sqlite_converts_no_value_of_an_arm() {
    let mut f = fixture();
    commit(&mut f, &[super::joins::item(1, None, 0, "1", "1.0")]);
    for order in ["", " ORDER BY 1"] {
        let text = format!(
            "SELECT qty v FROM item UNION ALL SELECT price FROM item UNION ALL
             SELECT '1' FROM item{order}"
        );
        let query = statement(&sql(&text), vec![]);
        let result =
            f.db.store
                .transaction(WAIT, |tx| sql::execute(tx, &query, sql::Mode::Watch))
                .unwrap();
        let one = |value| vec![value];
        assert_eq!(
            result.rows,
            [
                one(Scalar::Integer(1)),
                one(Scalar::Real(1.0)),
                one(Scalar::Text("1".into())),
            ],
            "{order}"
        );
    }
}

/// `a.x` and `b.x` are booleans that can be NULL.
#[test]
fn booleans_of_empty_tables_and_of_nulls() {
    let texts = [
        "SELECT x FROM a UNION ALL SELECT x FROM b",
        "SELECT x FROM b UNION ALL SELECT x FROM a",
        "SELECT x FROM a UNION ALL SELECT x FROM b ORDER BY x",
        "SELECT x FROM a UNION SELECT x FROM b",
        "SELECT x FROM b UNION SELECT x FROM a ORDER BY x",
        "SELECT x FROM a UNION ALL SELECT NULL FROM b",
        "SELECT x FROM a UNION ALL SELECT NULL FROM b ORDER BY x",
    ]
    .map(|text| {
        text.replace(" a", " \"sales.a\"")
            .replace(" b", " \"sales.b\"")
    });
    let row = |table: &str, n: u32, x: &str| {
        format!("INSERT INTO \"sales.{table}\" (id,x) VALUES ('{table}_{n:020}',{x})")
    };
    for readers in [false, true] {
        let mut f = fixture();
        for table in ["a", "b"] {
            let definition = format!(
                r#"{{"name":"{table}","schema":{{"type":"object","additionalProperties":false,
                "properties":{{"id":{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}},
                "x":{{"type":"boolean"}}}},"required":["id"]}}}}"#
            );
            let service = &f.service;
            f.db.store
                .transaction(WAIT, |tx| {
                    sql::define(tx, service, &decode(definition.as_bytes()).unwrap())
                })
                .unwrap();
        }
        let mut watched: Vec<_> = (100..)
            .zip(&texts)
            .map(|(who, text)| watch(&mut f, who, statement(text, vec![]), readers))
            .collect();
        for commands in [
            None,
            Some(vec![row("a", 1, "NULL"), row("b", 1, "NULL")]),
            Some(vec![row("a", 2, "1")]),
            Some(vec![row("b", 2, "0")]),
            Some(vec!["DELETE FROM \"sales.a\"".to_owned()]),
        ] {
            if let Some(commands) = commands {
                commit(&mut f, &commands);
            }
            for watched in &mut watched {
                follow(&mut f, watched, readers, WatchPlan::Incremental);
            }
        }
    }
}

/// 2 in one arm and 2.0 in another are one row in SQLite and two here.
#[test]
fn an_integer_and_a_whole_real_in_two_arms_use_sqlite() {
    let item = super::joins::item;
    for text in [
        "SELECT qty + 0 v FROM item UNION SELECT price + 0 FROM item ORDER BY v",
        "SELECT qty + 0 v FROM item INTERSECT SELECT price + 0 FROM item ORDER BY v",
        "SELECT qty + 0 v FROM item EXCEPT SELECT price + 0 FROM item ORDER BY v",
        "SELECT t.v, count(*) FROM (SELECT qty + 0 v FROM item UNION ALL
         SELECT price + 0 FROM item) t GROUP BY t.v ORDER BY t.v",
        "SELECT max(t.v) FROM (SELECT qty + 0 v FROM item UNION ALL SELECT price + 0 FROM item) t",
        // At the top, the sink also refuses the two rows of a UNION.
        "SELECT count(*) FROM (SELECT qty + 0 v FROM item UNION SELECT price + 0 FROM item) t",
    ] {
        let mut f = fixture();
        let mut watched = watch(&mut f, 100, statement(&sql(text), vec![]), false);
        commit(&mut f, &[item(1, None, 0, "2", "NULL")]);
        follow(&mut f, &mut watched, false, WatchPlan::Incremental);
        commit(&mut f, &[item(2, None, 0, "NULL", "2.0")]);
        follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    }
    // UNION ALL alone keeps both.
    let mut f = fixture();
    let text = "SELECT qty + 0 v FROM item UNION ALL SELECT price + 0 FROM item ORDER BY v";
    let mut watched = watch(&mut f, 100, statement(&sql(text), vec![]), false);
    commit(&mut f, &first_rows());
    follow(&mut f, &mut watched, false, WatchPlan::Incremental);
}

/// A row that a commit moves from one arm to the other keeps its key, but
/// after UNION ALL, where its arm is a part of it.
#[test]
fn a_row_that_moves_between_arms() {
    for (operator, kept) in [("UNION", true), ("UNION ALL", false)] {
        let mut f = fixture();
        commit(&mut f, &first_rows());
        let text = format!(
            "SELECT id FROM item WHERE done {operator} SELECT id FROM item WHERE NOT done
             ORDER BY 1"
        );
        let mut watched = watch(&mut f, 100, statement(&sql(&text), vec![]), false);
        let keys = |watched: &super::joins::Watched| {
            let items = watched.client.items.iter();
            items.map(|item| item.key).collect::<Vec<_>>()
        };
        let before = keys(&watched);
        commit(&mut f, &[update("item", "done = 1", 1)]);
        follow(&mut f, &mut watched, false, WatchPlan::Incremental);
        assert_eq!(keys(&watched) == before, kept, "{operator}");
    }
}

/// A feed of two tables, after one row of one of them changed.
#[test]
#[ignore = "release benchmark"]
fn release_feed() {
    super::joins::release_one_row(
        "SELECT status created, id FROM orders UNION ALL SELECT name, id FROM customer
         ORDER BY created DESC LIMIT 50",
        |i| {
            let status = if i % 2 == 0 { "done" } else { "open" };
            update("order", &format!("status = '{status}'"), 0)
        },
    );
}

/// SQLite takes the type of a column of a derived table from its last arm.
#[test]
fn a_boolean_beside_null_in_a_derived_table_uses_sqlite() {
    let arms = "SELECT done v FROM item UNION ALL SELECT NULL FROM orders";
    let derived = |text: &str| text.replace('@', arms);
    for text in [
        derived("SELECT t.v FROM (@) t"),
        derived("SELECT t.v FROM (@) t GROUP BY t.v"),
        derived("SELECT DISTINCT t.v FROM (@) t"),
        derived("WITH t AS (@) SELECT v FROM t"),
        derived("SELECT t.v FROM customer c JOIN (@) t ON c.id <> ''"),
    ] {
        let mut f = fixture();
        let mut watched = watch(&mut f, 100, statement(&sql(&text), vec![]), false);
        commit(
            &mut f,
            &[
                super::joins::customer(1, "Ann"),
                super::joins::item(1, Some(1), 1, "1", "1.0"),
                super::joins::order(1, 1, 5),
            ],
        );
        follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    }
}

/// SQLite looks for `id` in the second arm if two sources of the first have it.
#[test]
fn an_order_by_a_name_of_two_sources_uses_sqlite() {
    let text = |all: &str, on: &str| {
        format!(
            "SELECT o.id, c.id x FROM customer c JOIN orders o {on}
             UNION {all} SELECT parent, id FROM item ORDER BY id"
        )
    };
    for text in [
        text("", "ON o.customerId = c.id"),
        text("ALL", "ON o.customerId = c.id"),
        text("", "USING (id)"),
    ] {
        let mut f = fixture();
        let mut watched = watch(&mut f, 100, statement(&sql(&text), vec![]), false);
        commit(&mut f, &first_rows());
        follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    }
}

/// Only the first arm names the columns.
#[test]
fn equal_names_in_a_later_arm() {
    checked(
        [
            "SELECT id, qty, price FROM item UNION ALL SELECT id, id, id FROM customer",
            "SELECT id, qty, price FROM item UNION ALL SELECT id, 0, 0 FROM customer",
            "SELECT id a, id b FROM item UNION SELECT id, id FROM customer",
            "SELECT t.a, t.b FROM (SELECT qty a, qty b FROM item UNION ALL SELECT amountCents, amountCents FROM orders) t",
        ]
        .map(str::to_owned)
        .to_vec(),
        WatchPlan::Incremental,
    );
    checked(
        ["SELECT t.id FROM (SELECT id, id FROM item UNION ALL SELECT id, id FROM customer) t"]
            .map(str::to_owned)
            .to_vec(),
        WatchPlan::Sqlite,
    );
}

/// The statement of the app, without a watch.
fn read(f: &mut Fixture, text: &str) -> Vec<Vec<Scalar>> {
    let query = statement(&sql(text), vec![]);
    f.db.store
        .transaction(WAIT, |tx| sql::execute(tx, &query, sql::Mode::Execute))
        .unwrap()
        .rows
}

/// SQLite 3.53.2 lost this `WHERE`.
#[test]
fn a_where_around_a_union_all_with_a_full_join_arm_holds() {
    const ARMS: &str = "SELECT x.u0, x.u1 FROM (
        SELECT x.qty u0, i.parent u1 FROM item x LEFT JOIN item i ON x.qty = i.qty
        UNION ALL
        SELECT qty, i.id FROM item b FULL JOIN orders i ON i.amountCents = b.qty
      ) x WHERE x.u0 > 1 OR x.u0 IS NULL";
    let mut f = fixture();
    commit(
        &mut f,
        &[
            item(1, Some(1), 0, "1", "1.0"),
            item(2, Some(2), 0, "2", "1.0"),
            item(3, Some(3), 0, "NULL", "1.0"),
            order(1, 1, 1),
            order(2, 1, 9),
        ],
    );
    let rows = read(&mut f, ARMS);
    assert_eq!(rows.len(), 5, "{rows:?}");
    assert!(
        rows.iter().all(|row| row[0] != Scalar::Integer(1)),
        "{rows:?}"
    );
    check(
        &[&format!("{ARMS} ORDER BY x.u0, x.u1")],
        WatchPlan::Incremental,
    );
}

/// SQLite 3.53.2 gave the whole `REAL` key as an integer.
#[test]
fn a_whole_real_group_key_stays_a_real() {
    const KEYS: &str = r#"SELECT p, p || '' s, p IN (0, '1.0', 1) x FROM "sales.t"
        GROUP BY p ORDER BY x, p"#;
    const TABLE: &[u8] = br#"{"name":"t","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","pattern":"^t_[0-9a-hjkmnp-tv-z]{20}$"},
        "p":{"type":"number"}},"required":["id","p"]}}"#;
    for readers in [false, true] {
        let mut f = fixture();
        let service = &f.service;
        f.db.store
            .transaction(WAIT, |tx| sql::define(tx, service, &decode(TABLE).unwrap()))
            .unwrap();
        let insert = |n, p: &str| {
            format!(
                r#"INSERT INTO "sales.t" (id, p) VALUES ({}, {p})"#,
                id("t", n)
            )
        };
        commit(&mut f, &[insert(1, "2.0")]);
        let mut watched = watch(&mut f, 1, statement(KEYS, vec![]), readers);
        for (commands, texts) in [
            (vec![], &["2.0"][..]),
            (vec![insert(2, "2.0"), insert(3, "3.0")], &["2.0", "3.0"]),
            (
                vec![format!(
                    r#"UPDATE "sales.t" SET p = 4.0 WHERE id = {}"#,
                    id("t", 3)
                )],
                &["2.0", "4.0"],
            ),
        ] {
            if !commands.is_empty() {
                commit(&mut f, &commands);
            }
            follow(&mut f, &mut watched, readers, WatchPlan::Incremental);
            let read: Vec<_> = read(&mut f, KEYS)
                .into_iter()
                .map(|row| row[1].clone())
                .collect();
            let texts: Vec<_> = texts
                .iter()
                .map(|&text| Scalar::Text(text.into()))
                .collect();
            assert_eq!(read, texts);
        }
    }
}
