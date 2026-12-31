//! Rows that are tied in the order of a statement.

use std::ops::ControlFlow;

use super::*;
use crate::storage::sql::QueryContext;

/// A statement, its text without the window, and the columns of its `ORDER BY`.
struct Case {
    sql: &'static str,
    full: &'static str,
    keys: &'static [usize],
    window: (usize, usize),
}

const CASES: &[Case] = &[
    // Ties at both edges, and inside the window.
    Case {
        sql: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag LIMIT 4 OFFSET 2"#,
        full: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag"#,
        keys: &[0],
        window: (2, 4),
    },
    Case {
        sql: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag"#,
        full: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag"#,
        keys: &[0],
        window: (0, usize::MAX),
    },
    // The first edge only, and the last edge only.
    Case {
        sql: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag LIMIT 100 OFFSET 1"#,
        full: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag"#,
        keys: &[0],
        window: (1, 100),
    },
    Case {
        sql: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag LIMIT 2"#,
        full: r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag"#,
        keys: &[0],
        window: (0, 2),
    },
    Case {
        sql: r#"SELECT id, tag, n FROM "sales.reading" LIMIT 3"#,
        full: r#"SELECT id, tag, n FROM "sales.reading""#,
        keys: &[],
        window: (0, 3),
    },
    Case {
        sql: r#"SELECT tag, count(*) AS c FROM "sales.reading" GROUP BY tag ORDER BY c DESC LIMIT 2"#,
        full: r#"SELECT tag, count(*) AS c FROM "sales.reading" GROUP BY tag ORDER BY c DESC"#,
        keys: &[1],
        window: (0, 2),
    },
    Case {
        sql: r#"SELECT DISTINCT n, tag FROM "sales.reading" ORDER BY n LIMIT 3"#,
        full: r#"SELECT DISTINCT n, tag FROM "sales.reading" ORDER BY n"#,
        keys: &[0],
        window: (0, 3),
    },
    // A self-join, with padded rows for the NULL keys.
    Case {
        sql: r#"SELECT a.n, a.id, b.id AS other FROM "sales.reading" AS a LEFT JOIN "sales.reading" AS b ON a.n = b.n ORDER BY a.n LIMIT 5 OFFSET 1"#,
        full: r#"SELECT a.n, a.id, b.id AS other FROM "sales.reading" AS a LEFT JOIN "sales.reading" AS b ON a.n = b.n ORDER BY a.n"#,
        keys: &[0],
        window: (1, 5),
    },
    Case {
        sql: r#"SELECT x, id FROM "sales.reading" ORDER BY x LIMIT 4 OFFSET 1"#,
        full: r#"SELECT x, id FROM "sales.reading" ORDER BY x"#,
        keys: &[0],
        window: (1, 4),
    },
    Case {
        sql: r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag ORDER BY s LIMIT 2"#,
        full: r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag ORDER BY s"#,
        keys: &[1],
        window: (0, 2),
    },
];

fn cells(row: &[Scalar]) -> Vec<Cell> {
    row.iter()
        .map(|value| Cell::try_from(value).unwrap())
        .collect()
}

/// The client's rows are a result of the statement: the same keys of the order
/// at each place, and each row once in the full result.
fn modulo_ties(tx: &Transaction<'_>, case: &Case, client: &Client) -> rusqlite::Result<()> {
    let full = sql::execute(tx, &statement(case.full, vec![]), sql::Mode::Watch)?;
    let mut rows = full.rows.iter().map(|row| cells(row)).collect::<Vec<_>>();
    let (offset, limit) = case.window;
    let window = rows
        .iter()
        .skip(offset)
        .take(limit)
        .cloned()
        .collect::<Vec<_>>();
    assert_eq!(client.items.len(), window.len(), "{}", case.sql);
    for (item, expected) in client.items.iter().zip(&window) {
        for &key in case.keys {
            assert_eq!(item.row.0[key], expected[key], "{}", case.sql);
        }
    }
    for item in &client.items {
        let found = rows.iter().position(|row| *row == item.row.0);
        let found = found.unwrap_or_else(|| panic!("{}: no row {:?}", case.sql, item.row));
        rows.swap_remove(found);
    }
    Ok(())
}

fn write(db: &mut Database, service: &Service, registry: &mut Registry, sql: &str) {
    let (_, changes) = db
        .capture_write_projected(service, registry, &[statement(sql, vec![])])
        .unwrap();
    registry.commit(changes);
}

/// Against the order of the ids, so SQLite's scan has other tied rows first.
const ROWS: [(u32, &str, &str, &str); 9] = [
    (9, "a", "1", "1.5"),
    (8, "b", "NULL", "NULL"),
    (7, "a", "2", "1.5"),
    (6, "b", "1", "0.5"),
    (5, "c", "NULL", "1.5"),
    (4, "a", "2", "NULL"),
    (3, "b", "1", "1.5"),
    (2, "c", "3", "0.5"),
    (1, "a", "1", "1.5"),
];

fn filled(
    rows: impl Iterator<Item = (u32, &'static str, &'static str, &'static str)>,
) -> (Project, Database, Service, Registry) {
    let (project, mut db, service, mut registry) = readings();
    for (id, tag, n, x) in rows {
        publish(
            &mut db,
            &mut registry,
            &[statement(&reading(id, tag, n, x), vec![])],
            true,
        );
    }
    (project, db, service, registry)
}

#[test]
fn tied_rows_stay_incremental_at_every_edge() {
    let (_project, mut db, service, mut registry) = filled(ROWS.into_iter());
    let mut clients = CASES
        .iter()
        .zip(1..)
        .map(|(case, who)| {
            let query = statement(case.sql, vec![]);
            let outcome = open_watch(&mut db, &mut registry, peer(who), &service, query);
            (peer(who), Client::new(outcome))
        })
        .collect::<Vec<_>>();
    let commits = [
        None,
        Some(r#"UPDATE "sales.reading" SET tag='a' WHERE id LIKE '%2'"#.to_owned()),
        Some(r#"DELETE FROM "sales.reading" WHERE id LIKE '%1' OR id LIKE '%4'"#.to_owned()),
        Some(reading(10, "a", "1", "1.5")),
        Some(reading(0, "b", "2", "NULL")),
        Some(r#"UPDATE "sales.reading" SET n=NULL, x=0.5 WHERE n=1"#.to_owned()),
        Some(r#"DELETE FROM "sales.reading" WHERE tag='a'"#.to_owned()),
    ];
    for commit in commits {
        if let Some(commit) = &commit {
            write(&mut db, &service, &mut registry, commit);
        }
        db.store
            .transaction(WAIT, |tx| {
                for (case, (owner, client)) in CASES.iter().zip(&mut clients) {
                    let after = Some(client.version);
                    let next = registry.next(tx, &sql::compiled(tx), *owner, client.watch, after);
                    client.apply(next.unwrap());
                    let plan = registry.plan(*owner, client.watch).unwrap();
                    assert_eq!(plan, WatchPlan::Incremental, "{} {commit:?}", case.sql);
                    modulo_ties(tx, case, client)?;
                }
                Ok(())
            })
            .unwrap();
    }
    assert_eq!(registry.stats().reseeds, 0);
}

#[test]
fn a_tied_row_outside_the_window_gives_no_version_and_one_inside_gets_a_new_key() {
    let (_project, mut db, service, mut registry) = filled(ROWS.into_iter());
    let query = statement(
        r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag LIMIT 2"#,
        vec![],
    );
    let mut client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    let keys = |client: &Client| client.items.iter().map(|item| item.key).collect::<Vec<_>>();
    let first = keys(&client);
    let version = client.version;
    write(
        &mut db,
        &service,
        &mut registry,
        r#"UPDATE "sales.reading" SET n=7 WHERE id='reading_00000000000000000009'"#,
    );
    let next = pull(&mut db, &mut registry, peer(1), client.watch, Some(version));
    assert!(matches!(next, Next::Current(_)), "{next:?}");
    write(
        &mut db,
        &service,
        &mut registry,
        r#"DELETE FROM "sales.reading" WHERE id='reading_00000000000000000001'"#,
    );
    client.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(version),
    ));
    assert_eq!(keys(&client)[0], first[1]);
    assert!(!first.contains(&keys(&client)[1]));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
}

#[test]
fn a_seed_in_another_row_order_shows_the_same_tied_rows() {
    let shown = |rows: Vec<(u32, &'static str, &'static str, &'static str)>| {
        let (_project, mut db, service, mut registry) = filled(rows.into_iter());
        CASES
            .iter()
            .zip(1..)
            .map(|(case, who)| {
                let query = statement(case.sql, vec![]);
                let outcome = open_watch(&mut db, &mut registry, peer(who), &service, query);
                let client = Client::new(outcome);
                let plan = registry.plan(peer(who), client.watch).unwrap();
                assert_eq!(plan, WatchPlan::Incremental, "{}", case.sql);
                client
                    .items
                    .into_iter()
                    .map(|item| item.row)
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>()
    };
    let mut reversed = ROWS.to_vec();
    reversed.reverse();
    assert_eq!(shown(ROWS.to_vec()), shown(reversed));
}

#[test]
fn a_new_plan_gives_no_key_that_the_view_had() {
    let (_project, mut db, service, mut registry) = readings();
    registry.cost(Duration::from_millis(10));
    let query = statement(
        r#"SELECT tag, sum(n) AS s, count(*) AS c FROM "sales.reading" GROUP BY tag ORDER BY c"#,
        vec![],
    );
    write(
        &mut db,
        &service,
        &mut registry,
        &reading(5001, "u", "1", "NULL"),
    );
    let mut client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    let mut highest = client.items.iter().map(|item| item.key).max().unwrap();
    let next = |db: &mut Database, registry: &mut Registry, client: &mut Client| {
        client.apply(pull(
            db,
            registry,
            peer(1),
            client.watch,
            Some(client.version),
        ));
    };
    // Over SQLite and back.
    write(
        &mut db,
        &service,
        &mut registry,
        &overflow_inserts(513, 513).sql,
    );
    next(&mut db, &mut registry, &mut client);
    assert_eq!(registry.stats().value_errors, 1);
    highest = highest.max(client.items.iter().map(|item| item.key).max().unwrap());
    write(
        &mut db,
        &service,
        &mut registry,
        r#"DELETE FROM "sales.reading""#,
    );
    for n in 0..8 {
        write(
            &mut db,
            &service,
            &mut registry,
            &reading(6000 + n, "t", "1", "NULL"),
        );
        next(&mut db, &mut registry, &mut client);
        if registry.plan(peer(1), client.watch).unwrap() == WatchPlan::Incremental {
            break;
        }
    }
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    assert!(client.items.iter().all(|item| item.key > highest));
    // A new seed without a time on SQLite.
    highest = client.items.iter().map(|item| item.key).max().unwrap();
    registry.invalidate();
    next(&mut db, &mut registry, &mut client);
    assert!(client.items.iter().all(|item| item.key > highest));
    // A new schema keeps the keys.
    highest = client.items.iter().map(|item| item.key).max().unwrap();
    define_extra(&mut db, &service);
    next(&mut db, &mut registry, &mut client);
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    assert!(client.items.iter().all(|item| item.key > highest));
}

#[test]
fn a_cut_tie_group_over_the_result_limits_stays_incremental() {
    let (_project, mut db, service, mut registry) = readings();
    publish(
        &mut db,
        &mut registry,
        &[statement(
            r#"WITH RECURSIVE c(i) AS (VALUES(12000) UNION ALL SELECT i-1 FROM c WHERE i>1)
            INSERT INTO "sales.reading" (id,tag,n) SELECT 'reading_00000000' || substr('000000000000' || i,-12), 'same', i FROM c"#,
            vec![],
        )],
        true,
    );
    let query = statement(
        r#"SELECT tag, id, n FROM "sales.reading" ORDER BY tag LIMIT 5"#,
        vec![],
    );
    let client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    // Our rows are the last ones of SQLite's scan.
    let lowest = Cell::try_from(&Scalar::Integer(1)).unwrap();
    assert_eq!(client.items[0].row.0[2], lowest);
}

#[test]
fn a_natural_join_uses_sqlite() {
    let (_project, mut db, service, mut registry) = filled(ROWS.into_iter());
    for (sql, who) in
        [r#"SELECT a.id FROM "sales.reading" AS a NATURAL JOIN "sales.reading" AS b ORDER BY a.id"#]
            .into_iter()
            .zip(1..)
    {
        let query = statement(sql, vec![]);
        let mut client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(who),
            &service,
            query.clone(),
        ));
        write(
            &mut db,
            &service,
            &mut registry,
            &reading(20 + who as u32, "z", "1", "1.5"),
        );
        client.apply(pull(
            &mut db,
            &mut registry,
            peer(who),
            client.watch,
            Some(client.version),
        ));
        assert_eq!(
            registry.plan(peer(who), client.watch).unwrap(),
            WatchPlan::Sqlite
        );
        db.store
            .transaction(WAIT, |tx| oracle(tx, &query, &client))
            .unwrap();
    }
}

#[test]
fn the_rows_of_a_watch_query_stop_with_the_sink() {
    let (_project, mut db, _, _) = filled(ROWS.into_iter());
    db.store
        .transaction(WAIT, |tx| {
            let context = QueryContext::reading(tx, &sql::compiled(tx))?;
            let all = statement(r#"SELECT id FROM "sales.reading""#, vec![]);
            let mut seen = 0;
            let result = context
                .watch_rows(&all, &mut |_| {
                    seen += 1;
                    ControlFlow::Break(())
                })
                .unwrap();
            assert_eq!((seen, result.row_count), (1, 1));
            assert_eq!(result.sources, context.watch(&all).unwrap().sources);
            for sql in [
                "SELECT name FROM koapp_services",
                r#"SELECT load_extension('x') FROM "sales.reading""#,
                r#"SELECT hex(digest) FROM (SELECT 'n' AS digest) FULL JOIN koapp_services USING (digest)"#,
            ] {
                let query = statement(sql, vec![]);
                let expected = context.watch(&query).unwrap_err().into_sql().to_string();
                let refused = context
                    .watch_rows(&query, &mut |_| ControlFlow::Break(()))
                    .unwrap_err();
                assert_eq!(refused.into_sql().to_string(), expected, "{sql}");
            }
            Ok(())
        })
        .unwrap();
}
