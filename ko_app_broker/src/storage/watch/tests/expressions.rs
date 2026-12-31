//! Watches whose statements SQLite computes parts of.

use super::start::{Fixture, Opened, Progress};
use super::*;

const ITEM: &[u8] = br#"{"name":"item","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"},"title":{"type":"string"},
    "done":{"type":"boolean"},"qty":{"type":"integer"},"price":{"type":"number"},"note":{"type":"string"},
    "parent":{"type":"string"}},"required":["id","title","done"]}}"#;

const ITEMS: &str = r#""sales.item""#;

/// Statements that run on a plan. `item` stands for the table of items.
const INCREMENTAL: &[&str] = &[
    "SELECT count(*) n FROM item i",
    "SELECT i.id, upper(title) || '!' shout, qty * price, CASE WHEN done THEN 'y' ELSE 'n' END,
        CAST(qty AS TEXT), qty IS NOT DISTINCT FROM 2, note ISNULL, note NOTNULL, note NOT NULL,
        -qty, qty & 3 | 4, ~qty, qty << 1, -qty + 2 * qty % 3 FROM item i ORDER BY i.id",
    "SELECT id FROM item WHERE title LIKE '%a%' ESCAPE '!' OR title GLOB 'b*' ORDER BY id",
    "SELECT id FROM item WHERE qty NOT BETWEEN 2 AND 4 AND NOT done AND qty NOT IN (1, qty + 1)
        ORDER BY id",
    "SELECT id FROM item WHERE NOT qty = 1 OR done AND qty BETWEEN 1 AND 2 AND title || 'a' = 'aa'
        ORDER BY id",
    "SELECT id FROM item WHERE '{\"a\":1}' ->> 'a' = qty OR '[2]' -> 0 = '2' AND qty = 2 ORDER BY id",
    "SELECT id, max(qty, 3), coalesce(note, title) FROM item ORDER BY 2, id",
    "SELECT substr(title, 1, 1) AS head, count(*) FILTER (WHERE done) d, count(1), count('x') FILTER
        (WHERE qty > 1), sum(qty) FILTER (WHERE qty > 1), min(done), max(price * 2),
        count(DISTINCT qty), count(DISTINCT lower(title)), avg(qty + 1), total(price * qty)
        FROM item GROUP BY 1 ORDER BY head",
    "SELECT round(sum(qty) * 1.0 / count(*), 2), coalesce(sum(price), 0), coalesce(sum(qty), 0)
        FROM item",
    "SELECT done, count(*) FROM item GROUP BY done HAVING sum(qty) > sum(price) OR count(*) > 2
        ORDER BY done",
    "SELECT c.id, c.name, count(i.id) FROM \"sales.customer\" c LEFT JOIN item i
        ON i.parent = c.id GROUP BY c.id ORDER BY c.id",
    "SELECT c.id, coalesce(i.qty, 0), i.title IS NULL FROM \"sales.customer\" c LEFT JOIN item i
        ON i.parent = c.id ORDER BY c.id, i.id",
    "SELECT i.id, i.title || c.name FROM item i JOIN \"sales.customer\" c ON i.parent = c.id
        WHERE i.qty < length(c.name) + 3 ORDER BY i.id",
    "SELECT i.id, c.name FROM item i JOIN \"sales.customer\" c ON (i.parent = c.id) ORDER BY i.id",
    "SELECT i.id, c.name FROM item i LEFT JOIN \"sales.customer\" c ON (i.parent) = (c.id)
        ORDER BY i.id",
    "SELECT i.parent, c.name, count(*) FROM item i JOIN \"sales.customer\" c ON i.parent = c.id
        GROUP BY i.parent ORDER BY i.parent",
    "SELECT i.parent, c.name, count(*) FROM item i LEFT JOIN \"sales.customer\" c ON i.parent = c.id
        GROUP BY i.parent ORDER BY i.parent",
    "SELECT id, title FROM item ORDER BY title COLLATE NOCASE, id",
    "SELECT lower(title) AS title FROM item ORDER BY title, id",
    "SELECT lower(title) AS title, count(*) FROM item GROUP BY title ORDER BY 1",
    "SELECT lower(title) AS title FROM item WHERE title = 'a' ORDER BY id",
    "SELECT lower(title) t, lower(title) || 'x' FROM item GROUP BY lower(title) ORDER BY t",
    "SELECT DISTINCT lower(title) t FROM item ORDER BY t",
    "SELECT 'a' || 'b', count(*) FROM item",
    "SELECT id, CASE WHEN done THEN qty ELSE price END v FROM item ORDER BY v, id",
    "SELECT id, price * -1 v FROM item ORDER BY v DESC, id",
    "SELECT sum(CASE WHEN done THEN qty ELSE price END), avg(coalesce(price, qty)) FROM item",
    "SELECT title, count(*) FROM item GROUP BY +1 ORDER BY title COLLATE NOCASE, title",
    "SELECT id, NOT qty = 2 OR done AND NOT qty < 2, qty + 2 * 3 - 1 / 1 % 2, 1 << qty | 2 & 3,
        qty = 1 = 0, qty < 2 = done, - qty || title || qty + 1, title || 'a' LIKE 'a%' = 1,
        NOT qty IS NULL AND qty IS NOT 2, qty BETWEEN 1 AND 2 + 1 = done, NOT note IS NULL OR done
        FROM item ORDER BY id",
    "SELECT id, qty * -0.0 z, CASE WHEN done THEN 1 ELSE 1.0 END one FROM item ORDER BY z, one, id",
    "SELECT upper(title) t FROM item WHERE qty = 1 OR done = TRUE ORDER BY id",
    "SELECT upper(title) u, count(*) FROM item WHERE qty = 1 OR qty > 2 GROUP BY u ORDER BY u",
    "SELECT sum(qty * 2), count(*) FROM item WHERE qty = 1 OR title = 'b'",
    "SELECT id, qty + 0x10, qty + 0x20 FROM item ORDER BY id",
    "SELECT id, title || x'41', title || x'42' FROM item ORDER BY id",
    "SELECT id, typeof(qty * 0 + -9223372036854775808), typeof(qty * 0 + -9223372036854775808.0)
        FROM item ORDER BY id",
    "SELECT id, (title) FROM item ORDER BY (title), id",
    "SELECT id, title FROM item ORDER BY 2 COLLATE NOCASE, id",
    "SELECT id, title FROM item ORDER BY (2), id",
    "SELECT id, title FROM item ORDER BY +2, id",
];

/// Statements that stay on SQLite, by the reason.
const SQLITE: &[(&str, &[&str])] = &[
    (
        "subqueries and windows",
        &[
            "SELECT id FROM item WHERE qty IN (SELECT 1) ORDER BY id",
            "SELECT id, count(*) FILTER (WHERE done) OVER () FROM item ORDER BY id",
        ],
    ),
    (
        "other aggregates",
        &[
            "SELECT group_concat(title) FROM item",
            "SELECT sum(DISTINCT qty) FROM item",
        ],
    ),
    (
        "the clock and chance",
        &[
            "SELECT id, random() * 0 FROM item ORDER BY id",
            "SELECT id, datetime('now') > title FROM item ORDER BY id",
        ],
    ),
    (
        "other collations",
        &[
            "SELECT id FROM item ORDER BY title COLLATE RTRIM, id",
            "SELECT id FROM item ORDER BY lower(title COLLATE NOCASE), id",
            "SELECT DISTINCT title COLLATE NOCASE FROM item",
        ],
    ),
    (
        "columns that no group key decides",
        &[
            "SELECT title, qty, count(*) FROM item GROUP BY title ORDER BY title",
            "SELECT o.parent, c.name, count(*) FROM \"sales.customer\" c LEFT JOIN item o
                ON o.parent = c.id GROUP BY o.parent ORDER BY o.parent, c.name",
        ],
    ),
    (
        "numbers that only SQLite reads",
        &[
            "SELECT id, title FROM item ORDER BY +(2), id",
            "SELECT id, title FROM item ORDER BY 0x2, id",
        ],
    ),
];

fn sql(text: &str) -> String {
    text.replace(" item", &format!(" {ITEMS}"))
}

fn fixture() -> Fixture {
    let mut f = Fixture::planned();
    let service = &f.service;
    f.db.store
        .transaction(WAIT, |tx| sql::define(tx, service, &decode(ITEM).unwrap()))
        .unwrap();
    f
}

fn commit(f: &mut Fixture, statements: &[String]) {
    let statements: Vec<_> = statements
        .iter()
        .map(|sql| statement(sql, vec![]))
        .collect();
    let (_, changes) =
        f.db.capture_write_projected(&f.service, &mut f.registry, &statements)
            .unwrap();
    f.registry.commit(changes);
}

fn insert(
    n: u32,
    title: &str,
    done: u8,
    qty: &str,
    price: &str,
    note: &str,
    parent: u32,
) -> String {
    format!(
        "INSERT INTO {ITEMS} (id,title,done,qty,price,note,parent) VALUES
         ('item_{n:020}','{title}',{done},{qty},{price},{note},'customer_{parent:020}')"
    )
}

fn customer(n: u32, name: &str) -> String {
    format!(
        "INSERT INTO \"sales.customer\" (id,name,region) VALUES ('customer_{n:020}','{name}','r')"
    )
}

fn first_rows() -> Vec<String> {
    vec![
        customer(1, "Ann"),
        customer(2, "Bo"),
        insert(1, "a", 1, "1", "1.5", "NULL", 1),
        insert(2, "B", 0, "2", "2.0", "'n'", 1),
        insert(3, "b", 1, "3", "NULL", "'m'", 2),
        insert(4, "aa", 0, "NULL", "0.0", "NULL", 9),
    ]
}

/// Insert, change, move between groups, NULL, the word of the clock, delete.
fn commits() -> Vec<Vec<String>> {
    let update = |set: &str, n: u32| format!("UPDATE {ITEMS} SET {set} WHERE id = 'item_{n:020}'");
    vec![
        vec![
            insert(5, "A", 1, "2", "3.25", "'x'", 2),
            customer(3, "Cy"),
            customer(4, "Di"),
        ],
        vec![update("qty = 5, price = 0.5", 1), update("done = 1", 2)],
        vec![update(
            "title = 'a', parent = 'customer_00000000000000000002'",
            3,
        )],
        vec![update("qty = NULL, price = NULL, note = NULL", 2)],
        vec![update("title = 'now', note = 'now'", 1)],
        vec![
            format!("DELETE FROM {ITEMS} WHERE qty = 2"),
            update("qty = 2", 4),
        ],
        vec![format!("DELETE FROM {ITEMS}")],
        vec![insert(6, "ab", 0, "4", "4.0", "NULL", 3)],
    ]
}

struct Watched {
    who: u64,
    query: Statement,
    client: Client,
}

/// Opens a watch, as one step or through the calls of the readers.
fn watch(f: &mut Fixture, who: u64, query: Statement, readers: bool) -> Watched {
    let (registry, service) = (&mut f.registry, &f.service);
    let client = if readers {
        let (watch, opened) =
            f.db.store
                .transaction(WAIT, |tx| {
                    let compiled = sql::compiled(tx);
                    Ok(registry.open(tx, &compiled, peer(who), service, query.clone()))
                })
                .unwrap()
                .unwrap_or_else(|error| panic!("{}: {error:?}", query.sql));
        let Opened::Read(read) = opened else {
            panic!("no read: {opened:?}")
        };
        let snapshot = f.snapshot(&read);
        assert_eq!(
            f.deliver(snapshot, 2, &mut |_| {}),
            Progress::Live,
            "{}",
            query.sql
        );
        match f.registry.outcome(peer(who), watch, None).unwrap() {
            Next::Ready(outcome) => Client::new(outcome),
            other => panic!("no rows: {other:?}"),
        }
    } else {
        let outcome =
            f.db.store
                .transaction(WAIT, |tx| {
                    Ok(registry.watch(tx, &sql::compiled(tx), peer(who), service, query.clone()))
                })
                .unwrap()
                .unwrap_or_else(|error| panic!("{}: {error:?}", query.sql));
        Client::new(outcome)
    };
    Watched { who, query, client }
}

fn follow(f: &mut Fixture, watched: &mut Watched, readers: bool, plan: WatchPlan) {
    let (who, id) = (peer(watched.who), watched.client.watch);
    let next = if readers {
        let opened = f.refresh(watched.who, id);
        assert!(matches!(opened, Opened::Ready), "{opened:?}");
        f.registry
            .outcome(who, id, Some(watched.client.version))
            .unwrap()
    } else {
        pull(
            &mut f.db,
            &mut f.registry,
            who,
            id,
            Some(watched.client.version),
        )
    };
    watched.client.apply(next);
    assert_eq!(
        f.registry.plan(who, id).unwrap(),
        plan,
        "{}",
        watched.query.sql
    );
    let Watched { query, client, .. } = watched;
    f.db.store
        .transaction(WAIT, |tx| oracle(tx, query, client))
        .unwrap();
}

fn run(statements: &[Statement], plan: WatchPlan, readers: bool, full: bool) {
    let mut f = fixture();
    if full {
        commit(&mut f, &first_rows());
    }
    let mut watched: Vec<_> = (100..)
        .zip(statements)
        .map(|(who, query)| watch(&mut f, who, query.clone(), readers))
        .collect();
    let first = (!full).then(first_rows);
    for commands in std::iter::once(None).chain(first.into_iter().chain(commits()).map(Some)) {
        if let Some(commands) = commands {
            commit(&mut f, &commands);
        }
        for watched in &mut watched {
            follow(&mut f, watched, readers, plan);
        }
    }
}

fn plain(statements: &[&str]) -> Vec<Statement> {
    statements
        .iter()
        .map(|text| statement(&sql(text), vec![]))
        .collect()
}

#[test]
fn expressions_run_on_a_plan() {
    for (readers, full) in [(false, false), (false, true), (true, true), (true, false)] {
        run(&plain(INCREMENTAL), WatchPlan::Incremental, readers, full);
    }
}

#[test]
fn what_no_plan_computes_stays_on_sqlite() {
    for &(reason, statements) in SQLITE {
        println!("{reason}");
        run(&plain(statements), WatchPlan::Sqlite, false, true);
    }
}

#[test]
fn parameters_follow_the_texts_that_use_them() {
    let text = Scalar::Text("a".to_owned());
    let queries = [
        statement(
            &sql("SELECT id, qty + ? AS n FROM item WHERE n > ? ORDER BY n, id"),
            vec![Scalar::Integer(2), Scalar::Integer(3)],
        ),
        statement(
            &sql(
                "SELECT id, $1 || title FROM item WHERE qty >= $2 AND title <> $1 || '' ORDER BY id",
            ),
            vec![text, Scalar::Integer(2)],
        ),
    ];
    for readers in [false, true] {
        run(&queries, WatchPlan::Incremental, readers, true);
    }
}

/// SQLite takes 1 and 1.0 for one group, and the engine does not.
#[test]
fn values_that_the_engine_cannot_group_go_to_sqlite() {
    for text in [
        "SELECT CASE WHEN done THEN qty ELSE price END k, count(*) FROM item GROUP BY k ORDER BY k",
        "SELECT min(CASE WHEN done THEN qty ELSE price END) FROM item",
        "SELECT count(DISTINCT CASE WHEN done THEN qty ELSE price END) FROM item",
    ] {
        let mut f = fixture();
        commit(&mut f, &[insert(1, "a", 1, "1", "NULL", "NULL", 1)]);
        let mut watched = watch(&mut f, 1, statement(&sql(text), vec![]), false);
        follow(&mut f, &mut watched, false, WatchPlan::Incremental);
        commit(&mut f, &[insert(2, "a", 0, "NULL", "1.0", "NULL", 1)]);
        follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    }
}

#[test]
fn a_change_that_shows_nowhere_gives_no_new_version() {
    for text in [
        "SELECT title, count(*) FROM item GROUP BY title HAVING max(qty) > 0 ORDER BY title",
        "SELECT title FROM item WHERE qty > length(note) - 100 ORDER BY id",
        "SELECT c.id, count(*) FROM \"sales.customer\" c JOIN item i ON i.parent = c.id
            GROUP BY c.id HAVING length(c.name) > 0 ORDER BY c.id",
    ] {
        let mut f = fixture();
        commit(&mut f, &first_rows());
        let mut watched = watch(&mut f, 1, statement(&sql(text), vec![]), false);
        let version = watched.client.version;
        commit(
            &mut f,
            &[
                format!("UPDATE {ITEMS} SET qty = qty + 1"),
                "UPDATE \"sales.customer\" SET name = name || '!'".to_owned(),
            ],
        );
        follow(&mut f, &mut watched, false, WatchPlan::Incremental);
        assert_eq!(watched.client.version, version, "{text}");
    }
}

#[test]
fn a_month_report_leaves_its_plan_while_a_note_names_the_clock() {
    let text = "SELECT strftime('%Y-%m', note) AS month, count(*) FROM item
        GROUP BY month ORDER BY month";
    let mut f = fixture();
    commit(&mut f, &first_rows());
    f.registry.cost(Duration::from_millis(10));
    let mut watched = watch(&mut f, 1, statement(&sql(text), vec![]), false);
    let note = |note: &str| {
        format!(
            "UPDATE {ITEMS} SET note = '{note}' WHERE id = 'item_{:020}'",
            3
        )
    };
    commit(&mut f, &[note("now")]);
    follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    assert_eq!(f.registry.stats().value_errors, 1);
    // The plan returns after requeries that cost twice its seed.
    for (value, plan) in [
        ("2026-01-02", WatchPlan::Sqlite),
        ("2026-02-02", WatchPlan::Sqlite),
        ("2026-03-02", WatchPlan::Incremental),
    ] {
        commit(&mut f, &[note(value)]);
        follow(&mut f, &mut watched, false, plan);
    }
}

/// Watches `text` on empty tables, commits `rows` and compares.
fn from_empty(text: &str, rows: &[String], plan: WatchPlan) {
    let mut f = fixture();
    let mut watched = watch(&mut f, 1, statement(&sql(text), vec![]), false);
    commit(&mut f, rows);
    follow(&mut f, &mut watched, false, plan);
}

#[test]
fn a_literal_stays_a_literal_beside_an_equal_group_key() {
    let rows = [insert(1, "a", 1, "6", "1.0", "NULL", 1)];
    for text in [
        "SELECT TRUE AS t, sum(qty) IS TRUE x FROM item GROUP BY t",
        "SELECT TRUE AS t, sum(qty) FROM item GROUP BY t HAVING sum(qty) IS TRUE",
    ] {
        from_empty(text, &rows, WatchPlan::Incremental);
    }
}

#[test]
fn a_nul_in_a_text_that_nocase_orders_goes_to_sqlite() {
    let text = "SELECT id, title FROM item ORDER BY title COLLATE NOCASE, id";
    let row = |n, title: &str| {
        format!("INSERT INTO {ITEMS} (id,title,done) VALUES ('item_{n:020}', {title}, 0)")
    };
    let rows = [row(1, "'a'||char(0)||'c'"), row(2, "'A'||char(0)||'b'")];
    from_empty(text, &rows, WatchPlan::Sqlite);
}

/// From empty tables, where no first result shows the wrong order.
#[test]
fn a_constant_that_sqlite_reads_as_a_column_goes_to_sqlite() {
    let rows = first_rows();
    for text in [
        "SELECT id, title FROM item ORDER BY 'x' IS NOT NULL DESC, id",
        "SELECT title, id FROM item ORDER BY likely(2), id",
        "SELECT title, id FROM item ORDER BY unlikely(2) COLLATE NOCASE, id",
        "SELECT title, id FROM item ORDER BY likelihood(2, 0.5), id",
        "SELECT title AS t, id FROM item ORDER BY likely(t) DESC, id",
        "SELECT title, count(*) FROM item GROUP BY likely(1) ORDER BY title",
        "SELECT title, count(*) FROM item GROUP BY 'x' IS NOT NULL ORDER BY title",
    ] {
        from_empty(text, &rows, WatchPlan::Sqlite);
    }
}

/// COLLATE and the JSON subtype count for each expression apart.
#[test]
fn collate_and_json_beside_a_replaced_span_run_on_a_plan() {
    let rows = [
        insert(1, "a", 1, "6", "1.0", "'{\"a\":1}'", 1),
        insert(2, "B", 0, "2", "2.0", "'[2]'", 1),
    ];
    for text in [
        "SELECT json_extract(note, '$.a') a, count(*) + 1 FROM item GROUP BY a ORDER BY a",
        "SELECT json_valid(title) v, count(*) + 1 FROM item GROUP BY v ORDER BY v",
        "SELECT json_valid(title) v, min(qty) + 1 m FROM item GROUP BY v ORDER BY min(qty) + 1, v",
        "SELECT title, count(*) + 1 FROM item GROUP BY title
         HAVING title = 'b' COLLATE NOCASE ORDER BY title",
    ] {
        from_empty(text, &rows, WatchPlan::Incremental);
    }
    from_empty(
        "SELECT json_array(count(*) + 1) FROM item",
        &rows,
        WatchPlan::Sqlite,
    );
}
