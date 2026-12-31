//! Watches of `group_concat` and the JSON aggregates over the rows of a query.

#![allow(clippy::arithmetic_side_effects)]

use super::joins::watch;
use super::lists::{Random, TODOS, commit, define, on_sqlite, update};
use super::start::Fixture;
use super::*;
use ko_wire::protocol::tools::data::{Index, IndexColumn};

/// A statement and, if the order of its members is not total, the one with the
/// full order, which SQLite runs as the oracle.
struct Case {
    sql: String,
    oracle: String,
}

/// `«…»` in a statement is in the oracle only.
fn case(text: &str) -> Case {
    let text = text
        .replace(" T ", &format!(" {TODOS} "))
        .replace(" T)", &format!(" {TODOS})"));
    let text = match text.strip_suffix(" T") {
        Some(start) => format!("{start} {TODOS}"),
        None => text,
    };
    let mut sql = String::new();
    let mut rest = text.as_str();
    while let Some((before, after)) = rest.split_once('«') {
        sql.push_str(before);
        rest = after.split_once('»').unwrap().1;
    }
    sql.push_str(rest);
    Case {
        sql,
        oracle: text.replace('«', " ").replace('»', ""),
    }
}

/// The statements over all rows. `title` is often tied and `n` too.
fn flat() -> Vec<Case> {
    let mut cases: Vec<String> = Vec::new();
    for value in ["title", "n", "x", "done", "note"] {
        cases.push(format!(
            "SELECT group_concat({value}«ORDER BY id») AS a, json_group_array({value}«ORDER BY id») AS b FROM T"
        ));
        cases.push(format!(
            "SELECT done, group_concat({value}, '; ' ORDER BY n«, id») AS a, json_group_object(id, {value}«ORDER BY id») AS b FROM T GROUP BY done ORDER BY done"
        ));
    }
    for sql in [
        "SELECT string_agg(title, note ORDER BY x DESC, n«, id») AS a, count(*) AS c, sum(n) AS s FROM T",
        "SELECT group_concat(title, '' «ORDER BY id») AS a, group_concat(title, NULL «ORDER BY id») AS b, group_concat(n, 7 «ORDER BY id») AS c FROM T",
        "SELECT n, group_concat(title, note ORDER BY title DESC NULLS LAST«, id») AS a FROM T GROUP BY n ORDER BY a, n",
        "SELECT json_group_array(note ORDER BY note COLLATE NOCASE DESC«, id») AS a, json_group_array(n ORDER BY note NULLS LAST, x«, id») AS b FROM T",
        "SELECT json_group_array(json_object('t', title, 'n', n, 'x', x, 'd', done) ORDER BY n«, id») AS a FROM T",
        "SELECT json_group_array(DISTINCT title«ORDER BY title») AS a, group_concat(DISTINCT n«ORDER BY n») AS b, group_concat(DISTINCT title ORDER BY title DESC) AS c, json_group_array(DISTINCT x ORDER BY x) AS d FROM T",
        "SELECT done, json_group_array(DISTINCT note«ORDER BY note») AS a, count(DISTINCT n) AS c FROM T GROUP BY done ORDER BY done",
        "SELECT group_concat(title ORDER BY n«, id») FILTER (WHERE n > 0) AS a, json_group_array(title«ORDER BY id») FILTER (WHERE done) AS b, json_group_object(id, n) FILTER (WHERE title <> '') AS c FROM T",
        "SELECT n, group_concat(title«ORDER BY id») AS a FROM T GROUP BY n HAVING group_concat(title«ORDER BY id») <> '' ORDER BY n",
        "SELECT json_object('items', json_group_array(title«ORDER BY id»), 'o', json_group_object(id, x)) AS a FROM T",
        "SELECT length(group_concat(title«ORDER BY id»)) AS l, upper(group_concat(note«ORDER BY id»)) AS u FROM T",
        "SELECT title, json_array_length(json_group_array(n«ORDER BY id»)) AS l, json_group_array(n«ORDER BY id») = '[1]' AS one FROM T GROUP BY title ORDER BY title",
        "SELECT json_group_object(note, n«ORDER BY id») AS a, json_group_array(x * -1.0«ORDER BY id») AS b FROM T",
        "SELECT json_object('a', json_group_array(x * -1.0«ORDER BY id»), 'b', json_group_array(title«ORDER BY id»), 'c', json_group_array(json(tags)«ORDER BY id»), 'd', json_group_object(note, x«ORDER BY id»)) AS a FROM T",
        "SELECT group_concat(title«ORDER BY id») AS a, group_concat(title«ORDER BY id») AS b, group_concat(n«ORDER BY id») AS c FROM T",
        "SELECT a.id, group_concat(b.title«ORDER BY a.id, b.id») AS g FROM T a JOIN T b ON b.note = a.id GROUP BY a.id ORDER BY a.id",
        "SELECT a.id, group_concat(b.title ORDER BY b.n«, a.id, b.id») AS g, json_group_array(b.n«ORDER BY a.id, b.id») AS j FROM T a LEFT JOIN T b ON b.note = a.id GROUP BY a.id ORDER BY a.id",
        "SELECT t.id, group_concat(j.value«ORDER BY t.id, j.id») AS g FROM T t, json_each(t.tags) j GROUP BY t.id ORDER BY t.id",
        "SELECT group_concat(j.value, '|' ORDER BY j.value«, t.id, j.id») AS g FROM T t, json_each(t.tags) j",
        "SELECT done, a, a = upper(a) AS u FROM (SELECT done, group_concat(note ORDER BY note COLLATE NOCASE«, id») AS a FROM T GROUP BY done) ORDER BY done",
        "SELECT done, a FROM (SELECT done, json_group_array(title«ORDER BY id») AS a FROM T GROUP BY done) ORDER BY a, done",
        "WITH w AS (SELECT group_concat(title«ORDER BY id») AS a FROM T) SELECT a, length(a) AS l FROM w",
        "SELECT json_object('x', json_group_array(title«ORDER BY id»), 'n', count(*), 'g', group_concat(n«ORDER BY id»)) AS a, (SELECT count(*) FROM T) AS u FROM T",
        "SELECT json_group_array(title«ORDER BY id») AS a, json_object('x', json_group_object(id, n«ORDER BY id»)) AS b, (SELECT group_concat(title«ORDER BY id») FROM T) AS u FROM T",
        "SELECT json_group_array(n«ORDER BY id») AS a FROM T UNION ALL SELECT group_concat(title«ORDER BY id») FROM T",
    ] {
        cases.push(sql.to_owned());
    }
    cases.iter().map(|sql| case(sql)).collect()
}

/// The queries in an expression, where the rows of `i` are those of `t`.
fn correlated() -> Vec<Case> {
    let rows = "FROM T i WHERE i.note = t.id";
    let mut cases: Vec<String> = vec![
        format!("(SELECT json_group_array(json_object('id', i.id, 'title', i.title) ORDER BY i.n«, i.id») {rows})"),
        format!("(SELECT group_concat(i.title«ORDER BY i.id») {rows})"),
        format!("(SELECT json_group_array(i.note ORDER BY i.note COLLATE NOCASE DESC«, i.id») {rows})"),
        format!("(SELECT json_group_object(i.id, i.x «ORDER BY i.id») {rows})"),
        format!("(SELECT json_group_array(i.x«ORDER BY i.id») {rows} AND i.done = t.done)"),
        format!("(SELECT json_group_array(DISTINCT i.title«ORDER BY i.title») {rows})"),
        format!("(SELECT json_object('items', json_group_array(i.n«ORDER BY i.id»), 'all', group_concat(i.title«ORDER BY i.id»)) {rows})"),
        format!("(SELECT json_group_array(i.title«ORDER BY i.id») FILTER (WHERE i.n > 0) {rows})"),
        "(SELECT json_group_array(n«ORDER BY id») FROM T)".to_owned(),
    ]
    .into_iter()
    .map(|value| format!("SELECT t.id, {value} AS v FROM T t ORDER BY t.id"))
    .collect();
    // A list in a larger expression, where `t` has no rows, one or several.
    let items = format!("(SELECT json_group_array(i.n«ORDER BY i.id») {rows})");
    let object = format!("(SELECT json_group_object(i.id, i.n«ORDER BY i.id») {rows})");
    let text = format!("(SELECT group_concat(i.n«ORDER BY i.id») {rows})");
    let item = format!("json_object('id', t.id, 'items', {items}, 'o', {object}, 'g', {text})");
    cases.push(format!("SELECT t.id, {item} AS v FROM T t ORDER BY t.id"));
    // SQLite drops the subtype of JSON at the query, and `json` gives it back.
    let nested = format!("json_object('id', t.id, 'items', json({items}), 'o', json({object}))");
    cases.push(format!("SELECT t.id, {nested} AS v FROM T t ORDER BY t.id"));
    cases.push(format!(
        "SELECT json_group_array({nested}«ORDER BY t.id») AS v FROM T t"
    ));
    cases.push(format!(
        "SELECT json_group_array({item}«ORDER BY t.id») AS v FROM T t"
    ));
    cases.push(format!(
        "SELECT json_group_object(t.id, {items}«ORDER BY t.id») AS v FROM T t"
    ));
    cases.push(
        "SELECT json_object('all', (SELECT json_group_array(n«ORDER BY id») FROM T), \
         'o', (SELECT json_group_object(id, n«ORDER BY id») FROM T)) AS v \
         FROM T t ORDER BY t.id"
            .to_owned(),
    );
    cases.push(format!(
        "SELECT t.id FROM T t WHERE (SELECT group_concat(i.title«ORDER BY i.id») {rows}) = t.title ORDER BY t.id"
    ));
    cases.push(format!(
        "SELECT t.id, length((SELECT json_group_array(i.n«ORDER BY i.id») {rows})) AS v FROM T t ORDER BY v, t.id"
    ));
    cases.iter().map(|sql| case(sql)).collect()
}

/// Texts that a renderer of JSON treats in another way than others.
const TITLES: [&str; 10] = [
    "'a'",
    "'A'",
    "'b'",
    "''",
    "NULL",
    "'say \"x\" \\ '''",
    "'é€𝄞'",
    "'x' || char(10, 9, 1, 31, 127)",
    "'x' || char(0) || 'y'",
    "'{\"a\":1}'",
];

fn values(random: &mut Random) -> [(&'static str, &'static str); 7] {
    [
        ("title", random.pick(&TITLES)),
        (
            "n",
            random.pick(&["NULL", "0", "1", "2", "9007199254740991", "-5"]),
        ),
        (
            "x",
            random.pick(&["NULL", "1.0", "0.1 + 0.2", "1e300", "0.0", "-2.5", "-1e300"]),
        ),
        ("done", random.pick(&["NULL", "0", "1"])),
        (
            "note",
            random.pick(&[
                "NULL",
                "''",
                "','",
                "'[1]'",
                "'todo_00000000000000000001'",
                "'todo_00000000000000000002'",
            ]),
        ),
        (
            "tags",
            random.pick(&["'[]'", "'[\"a\",2]'", "'[null,\"b\",1.5]'"]),
        ),
        ("words", "'[]'"),
    ]
}

fn insert(id: u32, random: &mut Random) -> String {
    let (names, values): (Vec<_>, Vec<_>) = values(random).into_iter().unzip();
    format!(
        "INSERT INTO {TODOS} (id, {}) VALUES ('todo_{id:020}', {})",
        names.join(", "),
        values.join(", ")
    )
}

/// Inserts, changes of one value, removals and writes that change nothing.
fn writes(seed: u64, steps: usize) -> Vec<String> {
    let mut random = Random(seed);
    let mut rows: u32 = 0;
    let mut writes = Vec::new();
    for _ in 0..steps {
        let id = 1 + u32::try_from(random.below(rows.max(1) as usize)).unwrap();
        writes.push(match random.below(10) {
            0..4 => {
                rows += 1;
                insert(rows, &mut random)
            }
            4..7 => {
                let (name, value) = values(&mut random)[random.below(5)];
                update(id, &format!("{name} = {value}"))
            }
            7 => update(id, "n = n"),
            8 => format!("DELETE FROM {TODOS} WHERE done = 1"),
            _ => format!("DELETE FROM {TODOS} WHERE id = 'todo_{id:020}'"),
        });
    }
    writes
}

fn same(f: &mut Fixture, oracle: &str, client: &Client) {
    let query = statement(oracle, vec![]);
    let result =
        f.db.store
            .transaction(WAIT, |tx| sql::execute(tx, &query, sql::Mode::Watch))
            .unwrap_or_else(|error| panic!("{oracle}: {error:?}"));
    let received: Vec<_> = client
        .items
        .iter()
        .map(|item| js::row(&item.row.0))
        .collect();
    let expected = ko_wire::protocol::tools::data::Query::try_from(result)
        .unwrap()
        .rows;
    assert_eq!(received, js::cells(&expected), "{oracle}");
}

fn matches_sqlite(cases: &[Case]) {
    for (readers, filled) in [(false, false), (false, true), (true, false), (true, true)] {
        let mut f = Fixture::planned();
        define(&mut f);
        let writes = writes(u64::from(filled) + 1, 60);
        let (first, later) = writes.split_at(if filled { 30 } else { 0 });
        for write in first {
            commit(&mut f, write);
        }
        let mut watched: Vec<_> = (100..)
            .zip(cases)
            .map(|(who, case)| watch(&mut f, who, statement(&case.sql, vec![]), readers))
            .collect();
        for write in std::iter::once(None).chain(later.iter().map(Some)) {
            if let Some(write) = write {
                commit(&mut f, write);
            }
            for (watched, case) in watched.iter_mut().zip(cases) {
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
                    WatchPlan::Incremental,
                    "{} after {write:?}",
                    case.sql
                );
                same(&mut f, &case.oracle, &watched.client);
            }
        }
    }
}

#[test]
fn joined_values_of_all_rows_match_sqlite() {
    matches_sqlite(&flat());
}

#[test]
fn joined_values_of_a_query_in_an_expression_match_sqlite() {
    matches_sqlite(&correlated());
}

#[test]
fn a_change_that_keeps_the_text_gives_no_new_version() {
    let mut f = Fixture::planned();
    define(&mut f);
    for n in 1..=3 {
        commit(
            &mut f,
            &format!("INSERT INTO {TODOS} (id, title, n) VALUES ('todo_{n:020}', 'a', {n})"),
        );
    }
    let sql = format!(
        "SELECT group_concat(title ORDER BY n) AS g, json_group_array(DISTINCT title) AS d FROM {TODOS}"
    );
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    let version = watched.client.version;
    for write in [update(1, "n = 9"), update(2, "done = 1")] {
        commit(&mut f, &write);
        let next = pull(
            &mut f.db,
            &mut f.registry,
            peer(1),
            watched.client.watch,
            Some(version),
        );
        watched.client.apply(next);
        assert_eq!(watched.client.version, version, "{write}");
    }
}

#[test]
fn a_name_with_a_nul_in_an_object_is_answered_by_sqlite() {
    let mut f = Fixture::planned();
    define(&mut f);
    commit(
        &mut f,
        &format!(
            "INSERT INTO {TODOS} (id, title, n) VALUES ('todo_{:020}', 'a', 1)",
            1
        ),
    );
    let sql = format!("SELECT json_group_object(title, n) AS o FROM {TODOS}");
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    commit(&mut f, &update(1, "title = 'x' || char(0) || 'y'"));
    super::joins::follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
}

/// 1 and 1.0 are one value with two texts, of which SQLite keeps one.
#[test]
fn distinct_values_with_two_texts_are_answered_by_sqlite() {
    let mut f = Fixture::planned();
    define(&mut f);
    let sql = format!(
        "SELECT group_concat(DISTINCT CASE WHEN done THEN n * 1.0 ELSE n END) AS a FROM {TODOS}"
    );
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    commit(
        &mut f,
        &format!(
            "INSERT INTO {TODOS} (id, title, n, done) VALUES ('todo_{:020}', 'a', 1, 0),
             ('todo_{:020}', 'a', 1, 1)",
            1, 2
        ),
    );
    super::joins::follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
}

#[test]
fn forms_that_stay_on_sqlite() {
    let queries = [
        "SELECT jsonb_group_array(title) IS NULL AS a FROM T ".to_owned(),
        "SELECT json_group_array(j.value) AS a FROM T t, json_each(t.tags) j".to_owned(),
        "SELECT json_group_array(DISTINCT title ORDER BY n) AS a FROM T ".to_owned(),
        "SELECT group_concat(x) AS a FROM (SELECT sum(x) AS x FROM T ) ".to_owned(),
        "SELECT json_group_array(a) AS b FROM (SELECT json_object('n', n) AS a FROM T ) "
            .to_owned(),
        "SELECT json_object('a', a) AS b FROM (SELECT json_group_array(n) AS a FROM T ) "
            .to_owned(),
        "SELECT group_concat(title) OVER () AS a FROM T ".to_owned(),
    ];
    let queries: Vec<&str> = queries.iter().map(String::as_str).collect();
    on_sqlite(&queries, &[], &writes(3, 6));
}

/// An aggregate has no affinity: a text and a number are not equal. From empty
/// tables, where no comparison at the open would refuse the plan.
#[test]
fn a_joined_text_is_compared_with_a_number_as_in_sqlite() {
    let rows = "FROM T i WHERE i.note = t.id";
    let list = format!("(SELECT group_concat(i.n«ORDER BY i.id») {rows})");
    let cases: Vec<Case> = [
        "SELECT done, count(*) AS c FROM T GROUP BY done HAVING group_concat(n«ORDER BY id») = 1 ORDER BY done".to_owned(),
        "SELECT done, count(*) AS c FROM T GROUP BY done HAVING group_concat(n«ORDER BY id») = '1' ORDER BY done".to_owned(),
        "SELECT done, group_concat(n«ORDER BY id») = 1 AS a, group_concat(n«ORDER BY id») IN (1, 2) AS b, group_concat(n«ORDER BY id») < 2 AS c FROM T GROUP BY done ORDER BY done".to_owned(),
        "SELECT n, group_concat(n«ORDER BY id») = n AS a FROM T GROUP BY n ORDER BY n".to_owned(),
        "SELECT n, count(*) AS c FROM T GROUP BY n HAVING group_concat(n«ORDER BY id») = n ORDER BY n".to_owned(),
        "SELECT done, group_concat(n«ORDER BY id») AS a FROM T GROUP BY done ORDER BY a, done".to_owned(),
        format!("SELECT t.id FROM T t WHERE {list} = 1 ORDER BY t.id"),
        format!("SELECT t.id FROM T t WHERE {list} = '1' ORDER BY t.id"),
        format!("SELECT t.id FROM T t WHERE {list} IN (1) ORDER BY t.id"),
        format!("SELECT t.id FROM T t WHERE {list} = t.n ORDER BY t.id"),
        format!("SELECT t.id, {list} = 1 AS a, {list} < t.n AS b FROM T t ORDER BY t.id"),
        format!("SELECT t.id, {list} AS a FROM T t ORDER BY a, t.id"),
        "SELECT d.done, d.a = 1 AS b, d.a = '1' AS c FROM (SELECT done, group_concat(n«ORDER BY id») AS a FROM T GROUP BY done) d ORDER BY d.done".to_owned(),
    ]
    .iter()
    .map(|sql| case(sql))
    .collect();
    for case in &cases {
        let mut f = Fixture::planned();
        define(&mut f);
        let mut watched = watch(&mut f, 1, statement(&case.sql, vec![]), false);
        let plan = f.registry.plan(peer(1), watched.client.watch).unwrap();
        println!("{plan:?} {}", case.sql);
        // Few values, so that a list is often one number.
        for write in [1, 2, 3, 4].iter().flat_map(|&id: &u32| {
            [
                format!(
                    "INSERT INTO {TODOS} (id, title, n, done, note) VALUES ('todo_{id:020}', 'a', 1, {}, 'todo_{:020}')",
                    id % 2,
                    id.div_ceil(2)
                ),
                update(id, "n = 2"),
                update(id, "n = 1"),
            ]
        }) {
            commit(&mut f, &write);
            let next = pull(
                &mut f.db,
                &mut f.registry,
                peer(1),
                watched.client.watch,
                Some(watched.client.version),
            );
            watched.client.apply(next);
            assert_eq!(
                f.registry.plan(peer(1), watched.client.watch).unwrap(),
                plan,
                "{} after {write}",
                case.sql
            );
            same(&mut f, &case.oracle, &watched.client);
        }
    }
}

/// From empty tables, where no comparison at the open would refuse the plan:
/// after each commit the rows are those of SQLite, with a plan or without.
fn follows_sqlite(queries: &[String], writes: &[&str]) -> Vec<WatchPlan> {
    let mut plans = Vec::new();
    let mut wrong = Vec::new();
    for sql in queries {
        let case = case(sql);
        let mut f = Fixture::planned();
        define(&mut f);
        let mut watched = watch(&mut f, 1, statement(&case.sql, vec![]), false);
        for write in writes {
            commit(&mut f, &write.replace(" T ", &format!(" {TODOS} ")));
            let next = pull(
                &mut f.db,
                &mut f.registry,
                peer(1),
                watched.client.watch,
                Some(watched.client.version),
            );
            watched.client.apply(next);
        }
        let plan = f.registry.plan(peer(1), watched.client.watch).unwrap();
        println!("{plan:?} {}", case.sql);
        plans.push(plan);
        let run = std::panic::AssertUnwindSafe(|| same(&mut f, &case.oracle, &watched.client));
        if std::panic::catch_unwind(run).is_err() {
            wrong.push(case.sql);
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    plans
}

#[test]
fn a_value_of_a_query_keeps_its_boundary() {
    let rows = "FROM T i WHERE i.note = t.id";
    let values = [
        "json_object('x', json_group_array(i.n«ORDER BY i.id»))",
        "json(json_group_array(i.n«ORDER BY i.id»))",
        "json_array(group_concat(i.n«ORDER BY i.id»))",
        "coalesce(json_group_array(i.n«ORDER BY i.id»), 'x')",
        "json_group_array(i.n«ORDER BY i.id») -> 0",
        "json_object('x', count(*))",
        "CAST(count(*) AS TEXT)",
        "upper(group_concat(i.n«ORDER BY i.id»))",
        "CAST(group_concat(i.n«ORDER BY i.id») AS INTEGER)",
        "upper(group_concat(i.title«ORDER BY i.id»)) COLLATE NOCASE",
    ];
    let mut queries = Vec::new();
    for value in values {
        let query = format!("(SELECT {value} {rows})");
        for outer in [
            "json_object('y', #)",
            "json_array(#)",
            "json_quote(#)",
            "#",
            "# = '1'",
            "# = 1",
            "# = 'a'",
        ] {
            let value = outer.replace('#', &query);
            queries.push(format!("SELECT t.id, {value} AS v FROM T t ORDER BY t.id"));
        }
        queries.push(format!(
            "SELECT json_group_array({query}«ORDER BY t.id») AS v FROM T t"
        ));
    }
    follows_sqlite(
        &queries,
        &[
            "INSERT INTO T (id, title, n) VALUES ('todo_00000000000000000001', 'a', 1)",
            "INSERT INTO T (id, title, n, note) VALUES ('todo_00000000000000000002', 'a', 1, 'todo_00000000000000000001')",
        ],
    );
}

#[test]
fn a_list_beside_a_window_has_the_subtype_that_sqlite_gives() {
    let windows = ["row_number() OVER (ORDER BY done)", "sum(count(*)) OVER ()"];
    let values = [
        "json_array(json_group_array(n«ORDER BY id»))",
        "json_object('o', json_group_object(id, n«ORDER BY id»))",
        "json_group_array(n«ORDER BY id»)",
        "json_object('n', n)",
        "json_array(group_concat(n«ORDER BY id»))",
        "json(json_group_array(n«ORDER BY id»))",
    ];
    let mut queries = Vec::new();
    for window in windows {
        for value in values {
            queries.push(format!(
                "SELECT done, {value} AS a, {window} AS r FROM T GROUP BY done, n ORDER BY done, n"
            ));
            queries.push(format!(
                "SELECT done, json_array(a) AS b, r FROM (SELECT done, {value} AS a, {window} AS r \
                 FROM T GROUP BY done, n) ORDER BY done, b"
            ));
        }
    }
    // SQLite computes these below the window, where the subtype stays.
    for having in [
        "json_array(json_group_array(n«ORDER BY id»)) = '[[-5]]'",
        "json_array(json_group_array(n«ORDER BY id»)) = '[\"[-5]\"]'",
    ] {
        queries.push(format!(
            "SELECT done, row_number() OVER (ORDER BY done) AS r FROM T GROUP BY done HAVING {having} ORDER BY done"
        ));
    }
    for term in [
        "json_array(json_group_array(n«ORDER BY id»))",
        "json_array(json_group_array(n«ORDER BY id»)) = '[[-5]]'",
    ] {
        queries.push(format!(
            "SELECT done, row_number() OVER (ORDER BY {term}, done) AS r FROM T GROUP BY done ORDER BY done"
        ));
        queries.push(format!(
            "SELECT done, count(*) OVER (PARTITION BY {term}) AS r FROM T GROUP BY done ORDER BY done"
        ));
    }
    queries.push(
        "SELECT done, row_number() OVER (ORDER BY done) AS r FROM T GROUP BY done \
         ORDER BY json_array(json_group_array(n«ORDER BY id»)), done"
            .to_owned(),
    );
    follows_sqlite(
        &queries,
        &["INSERT INTO T (id, title, n, done) VALUES ('todo_00000000000000000001', 'a', -5, 0)"],
    );
}

/// With two different windows, SQLite drops the subtype in all but the last.
#[test]
fn a_list_in_a_window_call_has_no_certain_subtype() {
    let grouped =
        |columns: &str| format!("SELECT done, {columns} FROM T GROUP BY done ORDER BY done");
    let list = "json_array(json_group_array(n«ORDER BY id»))";
    let object = "json_array(json_group_object(id, n«ORDER BY id»))";
    let mut queries = Vec::new();
    for value in [list, object] {
        let first = format!("max({value}) OVER (PARTITION BY done) AS r");
        let second = "count(*) OVER (ORDER BY done) AS z";
        queries.push(grouped(&format!("{first}, {second}")));
        queries.push(grouped(&format!("{second}, {first}")));
        queries.push(grouped(&first));
        queries.push(grouped(&format!(
            "row_number() OVER (ORDER BY {value}, done) AS r, {second}"
        )));
        queries.push(grouped(&format!(
            "count(*) OVER (PARTITION BY {value}) AS r, {second}"
        )));
    }
    queries.push(format!(
        "SELECT done, sum(length({list})) OVER a AS r, count(*) OVER b AS z FROM T GROUP BY done \
         WINDOW a AS (PARTITION BY done), b AS (ORDER BY done) ORDER BY done"
    ));
    queries.push(grouped(
        "max(json_group_array(n«ORDER BY id»)) OVER () AS r, count(*) OVER (ORDER BY done) AS z",
    ));
    let plans = follows_sqlite(
        &queries,
        &["INSERT INTO T (id, title, n, done) VALUES ('todo_00000000000000000001', 'a', 1, 1)"],
    );
    // A list that no function of JSON reads has a plan.
    assert_eq!(plans.last(), Some(&WatchPlan::Incremental));
}

#[test]
fn distinct_json_and_text_of_one_value_are_answered_by_sqlite() {
    let queries = ["SELECT json_group_array(DISTINCT CASE WHEN done THEN json(note) ELSE note END) AS a FROM T".to_owned()];
    for (first, second) in [("1", "0"), ("0", "1")] {
        let insert = format!(
            "INSERT INTO T (id, title, n, note, done) VALUES
             ('todo_00000000000000000001', 'a', 1, '[1]', {first}),
             ('todo_00000000000000000002', 'a', 1, '[1]', {second})"
        );
        for gone in ["1", "2"] {
            follows_sqlite(
                &queries,
                &[
                    &insert,
                    &format!("DELETE FROM T WHERE id = 'todo_0000000000000000000{gone}'"),
                ],
            );
        }
    }
}

// From empty tables: the comparison at the open would hide a wrong order.
#[test]
fn each_query_keeps_the_order_of_its_own_aggregates() {
    let rows = |n: u32, title: &str, order: u32| {
        format!(
            "INSERT INTO {TODOS} (id, title, n, x) VALUES ('todo_{n:020}', '{title}', {order}, -{order}.0)"
        )
    };
    let writes = [rows(1, "a", 3), rows(2, "b", 1), rows(3, "c", 2)];
    let inner = format!("(SELECT group_concat(b.title ORDER BY b.n DESC) FROM {TODOS} b)");
    let outer = |order: &str, inner: &str| {
        format!(
            "SELECT group_concat(a.title ORDER BY a.n) AS p, {inner} AS q, \
             group_concat(a.title ORDER BY {order}) AS r FROM {TODOS} a"
        )
    };
    let plain = format!("(SELECT group_concat(b.title) FROM {TODOS} b)");
    for sql in [
        outer("a.x DESC, a.id", &plain),
        format!(
            "{} UNION ALL {}",
            outer("a.x", &inner),
            outer("a.id DESC", &plain)
        ),
        format!(
            "SELECT group_concat(a.title ORDER BY a.n) AS p, d.q, \
             group_concat(a.title ORDER BY a.id DESC) AS r FROM {TODOS} a, \
             (SELECT group_concat(b.title ORDER BY b.n DESC) AS q FROM {TODOS} b) d GROUP BY d.q"
        ),
    ] {
        let mut f = Fixture::planned();
        define(&mut f);
        let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
        for write in &writes {
            commit(&mut f, write);
            super::joins::follow(&mut f, &mut watched, false, WatchPlan::Incremental);
        }
    }
}

/// Times `steps` refreshes of the plan and of SQLite after the writes.
fn measure(f: &mut Fixture, sql: &str, steps: u32, write: impl Fn(u32) -> String) {
    let mut watched = watch(f, 1, statement(sql, vec![]), false);
    let (mut step, mut query) = (Vec::new(), Vec::new());
    for n in 1..=steps {
        commit(f, &write(n));
        let start = std::time::Instant::now();
        let next = pull(
            &mut f.db,
            &mut f.registry,
            peer(1),
            watched.client.watch,
            Some(watched.client.version),
        );
        step.push(start.elapsed());
        watched.client.apply(next);
        let statement = watched.query.clone();
        let start = std::time::Instant::now();
        f.db.store
            .transaction(WAIT, |tx| sql::execute(tx, &statement, sql::Mode::Watch))
            .unwrap();
        query.push(start.elapsed());
    }
    assert_eq!(
        f.registry.plan(peer(1), watched.client.watch).unwrap(),
        WatchPlan::Incremental
    );
    super::joins::same_rows(f, &watched);
    step.sort();
    query.sort();
    let at = |all: &[std::time::Duration], percent: usize| all[all.len() * percent / 100];
    println!(
        "plan median {:?} p95 {:?}, SQLite median {:?} p95 {:?}",
        at(&step, 50),
        at(&step, 95),
        at(&query, 50),
        at(&query, 95)
    );
}

#[test]
#[ignore = "a benchmark, run in release with --nocapture"]
fn measure_items_of_5000_todos() {
    let mut f = Fixture::planned();
    let mut todo: sql::Definition = decode(super::lists::TODO).unwrap();
    todo.indexes = vec![Index {
        unique: false,
        on: vec![IndexColumn {
            field: "note".to_owned(),
            desc: false,
        }],
        condition: None,
    }];
    let service = f.service.clone();
    f.db.store
        .transaction(WAIT, |tx| sql::define(tx, &service, &todo))
        .unwrap();
    // 10,000 todos would give a result past 8 MiB.
    // A todo has no note; an item has the id of its todo there. Each commit is
    // within the limit of a capture.
    for from in (0..2).map(|batch| batch * 10000) {
        commit(
            &mut f,
            &format!(
                "WITH RECURSIVE r(i) AS (SELECT {from} + 1 UNION ALL SELECT i + 1 FROM r
                 WHERE i < {from} + 10000) INSERT INTO {TODOS} (id, title, n, note)
                 SELECT printf('todo_%020d', i), 'title ' || i, i,
                 CASE WHEN i > 5000 THEN printf('todo_%020d', i % 5000 + 1) END FROM r"
            ),
        );
    }
    let sql = format!(
        "SELECT t.id, (SELECT json_group_array(json_object('id', i.id, 'title', i.title) \
         ORDER BY i.n) FROM {TODOS} i WHERE i.note = t.id) AS items FROM {TODOS} t \
         WHERE t.note IS NULL"
    );
    measure(&mut f, &sql, 100, |n| {
        update(5000 + n * 97, &format!("title = 'changed {n}'"))
    });
}

#[test]
#[ignore = "a benchmark, run in release with --nocapture"]
fn measure_one_group_of_5000_members() {
    let mut f = Fixture::planned();
    define(&mut f);
    commit(
        &mut f,
        &format!(
            "WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 5000)
             INSERT INTO {TODOS} (id, title, n) SELECT printf('todo_%020d', i), 'title ' || i, i FROM r"
        ),
    );
    let sql = format!("SELECT json_group_array(title ORDER BY n) AS a FROM {TODOS}");
    measure(&mut f, &sql, 100, |n| {
        update(n * 37, &format!("title = 'changed {n}'"))
    });
}
