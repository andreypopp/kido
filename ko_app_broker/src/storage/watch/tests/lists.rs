//! Watches of conditions on the elements of a list of a row (`json_each`).

#![allow(clippy::arithmetic_side_effects)]

use super::joins::{follow, same_rows, watch};
use super::start::Fixture;
use super::*;

pub(super) const TODO: &[u8] = br#"{"name":"todo","schema":{"type":"object","additionalProperties":false,"properties":{
    "id":{"type":"string","pattern":"^todo_[0-9a-hjkmnp-tv-z]{20}$"},
    "title":{"type":"string"},
    "n":{"type":"integer"},
    "x":{"type":"number"},
    "done":{"type":"boolean"},
    "note":{"type":"string"},
    "tags":{"type":"string"},
    "words":{"type":"array","items":{"type":"string"}},
    "address":{"anyOf":[{"type":"object","properties":{},"required":[],"additionalProperties":true},{"type":"null"}]}},
    "required":["id"]}}"#;

pub(super) fn commit(f: &mut Fixture, text: &str) {
    let statements = [statement(text, vec![])];
    let (_, changes) =
        f.db.capture_write_projected(&f.service, &mut f.registry, &statements)
            .unwrap();
    f.registry.commit(changes);
}

pub(super) fn define(f: &mut Fixture) {
    let service = &f.service;
    f.db.store
        .transaction(WAIT, |tx| {
            sql::define(tx, service, &decode(TODO).unwrap())?;
            sql::define(tx, service, &decode(super::unnest::PERSON).unwrap())
        })
        .unwrap();
}

fn literal(text: Option<&str>) -> String {
    text.map_or("NULL".to_owned(), |text| {
        format!("'{}'", text.replace('\'', "''"))
    })
}

#[derive(Debug, Clone)]
pub(super) struct Row {
    title: Option<&'static str>,
    n: &'static str,
    x: &'static str,
    done: &'static str,
    tags: Option<String>,
}

pub(super) fn insert(id: u32, row: &Row) -> String {
    let address = row
        .tags
        .as_ref()
        .map(|tags| format!(r#"{{"tags":{tags}}}"#));
    format!(
        r#"INSERT INTO "sales.todo" (id, title, n, x, done, tags, address, words)
           VALUES ('todo_{id:020}', {}, {}, {}, {}, {}, {}, {})"#,
        literal(row.title),
        row.n,
        row.x,
        row.done,
        literal(row.tags.as_deref()),
        literal(address.as_deref()),
        literal(
            row.title
                .map(|title| {
                    let words =
                        [title, "a"].map(|word| word.replace('\\', "\\\\").replace('"', "\\\""));
                    format!(r#"["{}","{}"]"#, words[0], words[1])
                })
                .as_deref()
        )
    )
}

pub(super) fn update(id: u32, set: &str) -> String {
    format!(r#"UPDATE "sales.todo" SET {set} WHERE id = 'todo_{id:020}'"#)
}

pub(super) fn row(title: &'static str, n: &'static str, tags: &str) -> Row {
    Row {
        title: Some(title),
        n,
        x: "1.0",
        done: "1",
        tags: Some(tags.to_owned()),
    }
}

/// Watches each statement and compares it after each write. Each must keep a plan.
pub(super) fn planned(queries: &[(String, Vec<Scalar>)], first: &[String], writes: &[String]) {
    for readers in [false, true] {
        let mut f = Fixture::planned();
        define(&mut f);
        for write in first {
            commit(&mut f, write);
        }
        let mut watched: Vec<_> = (100..)
            .zip(queries)
            .map(|(who, (text, params))| {
                watch(&mut f, who, statement(text, params.clone()), readers)
            })
            .collect();
        for watched in &mut watched {
            same_rows(&mut f, watched);
        }
        for write in std::iter::once(None).chain(writes.iter().map(Some)) {
            if let Some(write) = write {
                commit(&mut f, write);
            }
            for watched in &mut watched {
                follow(&mut f, watched, readers, WatchPlan::Incremental);
            }
        }
    }
}

pub(super) const TODOS: &str = r#""sales.todo""#;

fn text(value: &str) -> Scalar {
    Scalar::Text(value.to_owned())
}

/// The queries that are values of a row.
fn value_forms() -> Vec<(String, Vec<Scalar>)> {
    let each = "FROM json_each(t.tags)";
    let pairs = "FROM json_each(t.tags) a, json_each(t.tags) b";
    let scalars = [
        format!("(SELECT count(*) {each})"),
        format!("(SELECT count(value) {each} WHERE type <> 'text')"),
        format!("(SELECT count(DISTINCT value) {each})"),
        format!("(SELECT sum(value) {each})"),
        format!("(SELECT total(value) {each})"),
        format!("(SELECT avg(value) {each})"),
        format!("(SELECT min(value) {each})"),
        format!("(SELECT max(value) FILTER (WHERE type = 'integer') {each})"),
        format!("(SELECT group_concat(value) {each})"),
        format!("(SELECT group_concat(value, '+' ORDER BY value DESC) {each})"),
        format!("(SELECT string_agg(value, n ORDER BY value, key) {each})"),
        format!("(SELECT json_group_array(value) {each})"),
        format!("(SELECT json_group_array(DISTINCT value ORDER BY value) {each})"),
        format!("json_array((SELECT json_group_array(value) {each}))"),
        format!("(SELECT json_group_object(key, value) {each})"),
        format!("1 + (SELECT count(*) {each}) * n"),
        format!("coalesce((SELECT max(value) {each} WHERE value <> t.title), 'none')"),
        format!("(SELECT sum(1) + count(t.n + key) {each})"),
        format!("(SELECT count(*) {each} WHERE value = t.n GROUP BY t.n)"),
        format!("(SELECT value {each})"),
        format!("(SELECT value {each} WHERE type <> 'null' ORDER BY value LIMIT 1 OFFSET 1)"),
        format!("(SELECT value {each} ORDER BY type, key DESC LIMIT 1)"),
        format!("(SELECT value {each} LIMIT $1 OFFSET $2)"),
        format!("(SELECT key || ':' || value {each} WHERE key >= n)"),
        format!("(SELECT value AS v {each} ORDER BY 1 DESC)"),
        format!("(SELECT type {each} GROUP BY type HAVING count(*) > 1 ORDER BY count(*), type)"),
        format!("(SELECT count(*) {each} GROUP BY value ORDER BY 1 DESC, value)"),
        format!("(SELECT value {each} GROUP BY value HAVING value = t.title)"),
        format!("(SELECT DISTINCT type {each} ORDER BY type DESC LIMIT 1)"),
        format!("(SELECT count(*) {pairs} WHERE a.value = b.value)"),
        format!("(SELECT group_concat(a.key || b.value) {pairs})"),
        format!("(SELECT count(*) {each} a CROSS JOIN json_each(t.words) b)"),
        format!("(SELECT group_concat(coalesce(b.value, '-')) {each} a LEFT JOIN json_each(t.words) b ON b.value = a.value AND b.key >= t.n)"),
        format!("(SELECT count(*) {each} a JOIN json_each(t.tags, a.fullkey) b ON b.type <> 'null' WHERE a.type IN ('array', 'object'))"),
        "(SELECT count(*) FROM json_tree(t.tags) WHERE atom IS NOT NULL)".to_owned(),
        "(SELECT max(fullkey) FROM json_tree(t.address, '$.tags'))".to_owned(),
        "(SELECT b.value FROM json_each(json_array(t.tags)) a, json_each(a.value) b ORDER BY b.key LIMIT 1)".to_owned(),
    ];
    let params = |sql: &str| {
        if sql.contains("$2") {
            vec![Scalar::Integer(1), Scalar::Integer(1)]
        } else {
            vec![]
        }
    };
    let mut queries: Vec<(String, Vec<Scalar>)> = Vec::new();
    for scalar in &scalars {
        queries.push((
            format!("SELECT id, {scalar} AS v FROM t ORDER BY id"),
            params(scalar),
        ));
    }
    for sql in [
        "SELECT id FROM t WHERE (SELECT count(*) FROM json_each(t.tags)) > n ORDER BY id",
        "SELECT id FROM t WHERE (SELECT value FROM json_each(t.tags) LIMIT 1) = title ORDER BY id",
        "SELECT id FROM t WHERE title = (SELECT value FROM json_each(t.tags) ORDER BY value LIMIT 1) ORDER BY id",
        "SELECT id FROM t ORDER BY (SELECT sum(value) FROM json_each(t.tags)), id",
        "SELECT (SELECT count(*) FROM json_each(t.tags)) AS c, count(*) AS n, sum(n) AS s FROM t GROUP BY c ORDER BY c",
        "SELECT title, count(*) FILTER (WHERE (SELECT count(*) FROM json_each(t.tags)) > 1) AS n, max((SELECT max(value) FROM json_each(t.tags))) AS m FROM t GROUP BY title ORDER BY title",
        "SELECT a.id, b.id AS other FROM t a JOIN t b ON b.title = a.title AND (SELECT count(*) FROM json_each(b.tags)) = a.n ORDER BY a.id, b.id",
        "SELECT a.id, b.id AS other, (SELECT count(*) FROM json_each(b.tags)) AS c FROM t a LEFT JOIN t b ON b.id = a.note ORDER BY a.id, b.id",
        "SELECT id, c FROM (SELECT id, (SELECT count(*) FROM json_each(t.tags)) AS c FROM t) WHERE c > 1 ORDER BY c, id",
        "SELECT id, j FROM (SELECT id, (SELECT group_concat(value) FROM json_each(t.tags)) AS j FROM t) ORDER BY j, id",
        "WITH w AS (SELECT * FROM t WHERE (SELECT total(value) FROM json_each(t.tags)) > 0) SELECT id FROM w ORDER BY id",
        "SELECT id FROM (SELECT id, tags AS l FROM t) d WHERE (SELECT count(*) FROM json_each(d.l)) > 0 ORDER BY id",
        "SELECT id, EXISTS (SELECT count(*) FROM json_each(t.tags)) AS a, EXISTS (SELECT 1 FROM json_each(t.tags) GROUP BY value HAVING count(*) > 1) AS b, EXISTS (SELECT 1 FROM json_each(t.tags) ORDER BY value LIMIT 1 OFFSET 2) AS c, EXISTS (SELECT DISTINCT a.value FROM json_each(t.tags) a, json_each(t.tags) b WHERE a.key < b.key) AS d FROM t ORDER BY id",
        "SELECT id, title IN (SELECT value FROM json_each(t.tags) ORDER BY value LIMIT 2) AS a, n IN (SELECT count(*) FROM json_each(t.tags) GROUP BY value) AS b, n IN (SELECT a.value FROM json_each(t.tags) a LEFT JOIN json_each(t.words) w ON w.value = a.value) AS c FROM t ORDER BY id",
    ] {
        queries.push((sql.to_owned(), vec![]));
    }
    queries
}

/// The forms of the conditions, with `t` for the table.
fn forms() -> Vec<(String, Vec<Scalar>)> {
    let has = "EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = $1)";
    let mut queries: Vec<(String, Vec<Scalar>)> = Vec::new();
    for (sql, params) in [
        (
            format!("SELECT id, tags FROM t WHERE {has} ORDER BY id"),
            vec![text("a")],
        ),
        (
            format!("SELECT id FROM t WHERE NOT {has} ORDER BY id"),
            vec![text("a")],
        ),
        (
            "SELECT id FROM t WHERE EXISTS (SELECT * FROM json_each(t.tags) AS j WHERE j.value = ?)
             ORDER BY id"
                .to_owned(),
            vec![Scalar::Integer(1)],
        ),
        (
            "SELECT id, ? IN (SELECT value FROM json_each(t.tags) e) AS a,
                    ? NOT IN (SELECT e.value FROM json_each(tags) e WHERE e.type <> 'null') AS b
             FROM t ORDER BY id"
                .to_owned(),
            vec![Scalar::Integer(1), text("a")],
        ),
        (
            "SELECT id, title IN (SELECT value FROM json_each(t.tags)) AS a,
                    n NOT IN (SELECT value FROM json_each(t.tags)) AS b,
                    x IN (SELECT value FROM json_each(t.tags)) AS c,
                    done IN (SELECT value FROM json_each(t.tags)) AS d,
                    upper(title) || n IN (SELECT value FROM json_each(t.tags)) AS e
             FROM t ORDER BY id"
                .to_owned(),
            vec![],
        ),
        (
            "SELECT id, EXISTS (SELECT value v, key FROM json_each(t.tags)
                        WHERE type = 'text' AND key > 0 AND fullkey <> '$[9]' AND rowid >= 0) AS a,
                    EXISTS (SELECT 1 FROM json_each(t.address, '$.tags') WHERE atom IS NOT NULL) AS b,
                    $1 IN (SELECT value FROM json_each(t.address, $2)) AS c
             FROM t ORDER BY id"
                .to_owned(),
            vec![text("a"), text("$.tags")],
        ),
        (
            "SELECT id, EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = id) AS inner_id,
                    EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = t.id) AS outer_id,
                    EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = t.title) AS a,
                    EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = n) AS b,
                    EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = x) AS c,
                    EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = done) AS d,
                    EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = TRUE OR value IS NULL) AS e,
                    EXISTS (SELECT 1 FROM json_each(t.tags) WHERE \"value\" = '1') AS f
             FROM t ORDER BY id"
                .to_owned(),
            vec![],
        ),
        (
            format!("SELECT id FROM t ORDER BY {has} DESC, id"),
            vec![text("a")],
        ),
        (
            format!(
                "SELECT id, CASE WHEN {has} AND n > 0 THEN 'x' WHEN {has} OR done THEN 'y' END AS c
                 FROM t ORDER BY id"
            ),
            vec![text("a")],
        ),
        (
            "SELECT a.id, b.id AS other, EXISTS (SELECT 1 FROM json_each(b.tags) WHERE value = a.title) AS s
             FROM t a LEFT JOIN t b ON b.title = a.id OR b.title = a.note
             ORDER BY a.id, b.id"
                .to_owned(),
            vec![],
        ),
        (
            "SELECT a.id, b.id AS other FROM t a JOIN t b ON b.title = a.title
             AND EXISTS (SELECT 1 FROM json_each(b.tags) WHERE value = a.n)
             ORDER BY a.id, b.id"
                .to_owned(),
            vec![],
        ),
        (
            "SELECT a.id, b.id AS other FROM t a LEFT JOIN t b ON b.id = a.note
             WHERE a.title NOT IN (SELECT value FROM json_each(b.tags)) ORDER BY a.id, b.id"
                .to_owned(),
            vec![],
        ),
        (
            format!("SELECT id, has FROM (SELECT id, {has} AS has FROM t) ORDER BY has, id"),
            vec![text("a")],
        ),
        (
            format!("WITH w AS (SELECT * FROM t WHERE {has}) SELECT id FROM w ORDER BY id"),
            vec![text("a")],
        ),
        (
            "SELECT id FROM (SELECT id, tags AS l FROM t) d
             WHERE EXISTS (SELECT 1 FROM json_each(d.l) WHERE value = 'a') ORDER BY id"
                .to_owned(),
            vec![],
        ),
        (
            format!(
                "SELECT id FROM t WHERE {has} UNION ALL SELECT id FROM t WHERE NOT {has} ORDER BY id"
            ),
            vec![text("a")],
        ),
        (format!("SELECT count(*) AS n FROM t WHERE {has}"), vec![text("a")]),
        (
            format!("SELECT id FROM t WHERE title <> $1 AND {has} ORDER BY id"),
            vec![text("a")],
        ),
        (
            "SELECT a.id, b.id AS other FROM t a LEFT JOIN t b ON b.title = a.title
             AND EXISTS (SELECT 1 FROM json_each(b.tags) WHERE value = a.n)
             ORDER BY a.id, b.id"
                .to_owned(),
            vec![],
        ),
        (
            "SELECT id, words FROM t WHERE $1 IN (SELECT value FROM json_each(t.words)) ORDER BY id"
                .to_owned(),
            vec![text("b")],
        ),
        (
            format!("SELECT {has} AS has, count(*) AS n FROM t GROUP BY has ORDER BY has"),
            vec![text("a")],
        ),
        (
            "SELECT id, EXISTS (SELECT 1 FROM json_each(t.tags)) AS a, count(*) AS n
             FROM t GROUP BY id ORDER BY id"
                .to_owned(),
            vec![],
        ),
        (
            format!("SELECT count(*) FILTER (WHERE {has}) AS n, sum(n) FILTER (WHERE {has}) AS s FROM t"),
            vec![text("a")],
        ),
    ]
    .into_iter()
    .chain(value_forms())
    {
        let sql = sql
            .replace(" t a ", &format!(" {TODOS} a "))
            .replace(" t b ", &format!(" {TODOS} b "))
            .replace(" FROM t ", &format!(" FROM {TODOS} AS t "))
            .replace(" FROM t)", &format!(" FROM {TODOS} AS t)"))
            .replace("\n", " ");
        let sql = if sql.ends_with(" FROM t") {
            format!("{}{TODOS} t", &sql[..sql.len() - 1])
        } else {
            sql
        };
        queries.push((sql, params));
    }
    queries
}

#[test]
fn a_plan_keeps_conditions_on_the_elements_of_a_list() {
    let first = [
        insert(1, &row("a", "1", r#"["a","b"]"#)),
        insert(
            2,
            &row("1", "1", r#"[1,1.0,"1",true,null,[1,"a"],{"a":1}]"#),
        ),
        insert(3, &row("b", "NULL", "[]")),
        insert(
            4,
            &Row {
                tags: None,
                done: "0",
                ..row("a", "0", "[]")
            },
        ),
    ];
    let writes = [
        insert(5, &row("é", "2", r#"["é","q\"q","it's",1e20,0,false]"#)),
        update(1, r#"tags = '["b","a"]'"#),
        // Only the text changes.
        update(1, r#"tags = '[ "b", "a" ]'"#),
        update(3, r#"tags = '["todo_00000000000000000003","b"]'"#),
        update(2, "tags = '[true]'"),
        update(2, "tags = '[null]'"),
        update(
            4,
            r#"tags = '["a","a",0]', note = 'todo_00000000000000000001'"#,
        ),
        update(
            5,
            "note = 'todo_00000000000000000004', title = 'todo_00000000000000000001'",
        ),
        update(1, "tags = NULL, address = NULL"),
        r#"DELETE FROM "sales.todo" WHERE id = 'todo_00000000000000000002'"#.to_owned(),
    ];
    planned(&forms(), &first, &writes);
}

#[test]
fn a_list_of_100000_elements_keeps_a_plan() {
    // Each pair of hex digits is one element.
    let large = r#"tags = '[' || replace(hex(zeroblob(100000)), '00', '0,') || '"a"]'"#;
    let queries: Vec<_> = forms()
        .into_iter()
        // Two calls of one long list have too many pairs.
        .filter(|query| !query.0.contains("UNION") && query.0.matches("json_each").count() < 2)
        .collect();
    planned(
        &queries,
        &[insert(1, &row("a", "0", "[]"))],
        &[
            insert(2, &row("a", "0", "[]")),
            update(2, large),
            update(2, "done = 0"),
            update(1, "title = 'b'"),
        ],
    );
}

#[test]
fn other_queries_on_lists_use_sqlite() {
    let inner = "FROM json_each(t.tags)";
    let conditions = [
        "EXISTS (SELECT 1 FROM jsonb_each(t.tags) WHERE value = 'a')".to_owned(),
        format!("EXISTS (SELECT 1 {inner} UNION SELECT 2)"),
        format!("EXISTS (SELECT 1 {inner}, json_each(t.tags))"),
        format!("EXISTS (SELECT 1 {inner} a JOIN json_each(t.tags) b USING (value))"),
        format!("EXISTS (SELECT 1 {inner} a NATURAL JOIN json_each(t.tags) b)"),
        format!("EXISTS (SELECT 1 {inner}, {TODOS})"),
        format!("EXISTS (SELECT 1 {inner} WHERE value IN (SELECT title FROM {TODOS}))"),
        format!("EXISTS (WITH w AS (SELECT 1) SELECT 1 {inner})"),
        format!("(SELECT sum(value) OVER () {inner} LIMIT 1) = 1"),
        format!("(SELECT jsonb_group_array(value) {inner}) IS NULL"),
        // The column of the row would give its type to the value.
        format!("(SELECT t.done {inner}) = 1"),
        format!("(SELECT (t.title) {inner} LIMIT 1) = 'a'"),
        format!("(SELECT t.n COLLATE NOCASE {inner}) = 1"),
        // An alias of the output takes the name.
        format!("(SELECT value AS title {inner} ORDER BY title || '' LIMIT 1) = 'a'"),
        format!("(SELECT value AS title {inner} GROUP BY title LIMIT 1) = 'a'"),
        format!("EXISTS (SELECT 1 {inner} WHERE EXISTS (SELECT 1))"),
        // `value` in the arguments is the column of the function.
        "EXISTS (SELECT 1 FROM json_each(value))".to_owned(),
        "EXISTS (SELECT 1 FROM json_each(t.tags, key))".to_owned(),
        // The source of the subquery hides the source around it.
        format!("EXISTS (SELECT 1 {inner} AS t WHERE t.title = 'a')"),
        format!("EXISTS (SELECT 1 {inner} AS t)"),
        // An alias of the subquery or of the output takes the name.
        format!("EXISTS (SELECT value AS title {inner} WHERE title = 'a')"),
        format!("EXISTS (SELECT 1 AS true {inner} WHERE value = true)"),
        "EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = shown)".to_owned(),
    ];
    // In a query with groups.
    let grouped = [
        // The aggregate is one of the query around.
        format!("SELECT (SELECT max(t.n) {inner}) AS a FROM {TODOS} t"),
        format!("SELECT (SELECT count(t.title) {inner} WHERE value = 'a') AS a FROM {TODOS} t"),
        format!("SELECT (SELECT sum(n) FILTER (WHERE t.done) {inner}) AS a FROM {TODOS} t"),
        format!("SELECT title, EXISTS (SELECT 1 {inner}) AS a FROM {TODOS} t GROUP BY title"),
    ];
    let mut f = Fixture::planned();
    define(&mut f);
    commit(&mut f, &insert(1, &row("a", "1", r#"["a","value",1]"#)));
    let mut watched: Vec<_> = (100..)
        .zip(&conditions)
        .map(|(who, condition)| {
            let sql = format!("SELECT id, title AS shown FROM {TODOS} t WHERE {condition}");
            watch(&mut f, who, statement(&sql, vec![]), false)
        })
        .collect();
    let sources = [
        format!("SELECT j.value FROM {TODOS} t RIGHT JOIN json_each(t.tags) j ON true"),
        format!(
            "SELECT id FROM {TODOS} u WHERE EXISTS (SELECT 1 FROM {TODOS} t, json_each(u.tags) WHERE t.id = u.id)"
        ),
    ];
    for (who, sql) in (200..).zip(sources.iter().chain(&grouped)) {
        watched.push(watch(&mut f, who, statement(sql, vec![]), false));
    }
    commit(&mut f, &insert(2, &row("b", "1", r#"["a"]"#)));
    for watched in &mut watched {
        follow(&mut f, watched, false, WatchPlan::Sqlite);
    }
}

/// What a client gets for a watch before and after a write, as text.
fn answers(mut f: Fixture, plan: WatchPlan, sql: &str, first: &str, write: &str) -> String {
    define(&mut f);
    commit(&mut f, first);
    let service = f.service.clone();
    let opened = f.db.store.transaction(WAIT, |tx| {
        Ok(f.registry.watch(
            tx,
            &sql::compiled(tx),
            peer(1),
            &service,
            statement(sql, vec![]),
        ))
    });
    let watch = match opened.unwrap() {
        Ok(Outcome::Reset { watch, .. }) => watch,
        other => return format!("{other:?}"),
    };
    assert_eq!(f.registry.plan(peer(1), watch).unwrap(), plan);
    commit(&mut f, write);
    let next = f.db.store.transaction(WAIT, |tx| {
        Ok(f.registry
            .next(tx, &sql::compiled(tx), peer(1), watch, None))
    });
    match next.unwrap() {
        Ok(Next::Ready(Outcome::Reset { items, .. })) => format!("{} rows", items.len()),
        other => format!("{other:?}"),
    }
}

#[test]
fn a_column_of_json_each_keeps_its_affinity() {
    let first = "(SELECT value FROM json_each(t.tags) LIMIT 1)";
    let count = "(SELECT count(*) FROM json_each(t.tags))";
    let mut queries: Vec<(String, Vec<Scalar>)> = [
        format!("SELECT id, {first} = title AS a, title = {first} AS b, title IN ({first}) AS c, {count} = title AS d FROM t ORDER BY id"),
        format!("SELECT id FROM t WHERE {first} = title ORDER BY id"),
        format!("SELECT id FROM t WHERE title = {first} ORDER BY id"),
        format!("SELECT id FROM t WHERE title = {count} ORDER BY id"),
        String::from("SELECT a.id, b.id AS o FROM t a JOIN t b ON b.title = (SELECT value FROM json_each(a.tags) LIMIT 1) ORDER BY a.id, b.id"),
        String::from("SELECT a.id, b.id AS o FROM t a JOIN t b ON b.title = (SELECT count(*) FROM json_each(a.tags)) ORDER BY a.id, b.id"),
    ]
    .into_iter()
    .map(|sql| (sql, vec![]))
    .collect();
    for (sql, _) in &mut queries {
        *sql = sql
            .replace(" t a ", &format!(" {TODOS} a "))
            .replace(" t b ", &format!(" {TODOS} b "))
            .replace(" FROM t ", &format!(" FROM {TODOS} AS t "));
    }
    let writes = [
        update(1, "title = '2'"),
        update(1, "tags = '[\"1\",1]'"),
        update(2, "tags = '[1.0]', title = '1.0'"),
    ];
    let first = [
        insert(1, &row("1", "1", "[1]")),
        insert(2, &row("1", "1", "[\"1\"]")),
    ];
    planned(&queries, &first, &writes);
    // A derived column keeps the affinity, which the plan cannot say.
    let mut f = Fixture::planned();
    define(&mut f);
    // At the open both read the same row, so only the rule refuses the plan.
    commit(&mut f, &insert(1, &row("z", "1", "[1]")));
    let sql = format!(
        "SELECT v = title AS a FROM (SELECT {first} AS v, title FROM {TODOS} AS t) d",
        first = "(SELECT value FROM json_each(t.tags) LIMIT 1)"
    );
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    commit(&mut f, &update(1, "title = '1'"));
    follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
}

#[test]
fn the_order_of_the_elements_is_the_same_on_both_connections() {
    let scalars = [
        "(SELECT value FROM json_each(t.tags))",
        "(SELECT group_concat(value) FROM json_each(t.tags))",
        "(SELECT json_group_array(value) FROM json_each(t.tags))",
        "(SELECT value FROM json_each(t.tags) LIMIT 1)",
        "(SELECT value || '/' || max(key) FROM json_each(t.tags))",
        "(SELECT group_concat(value) FROM json_each(t.tags) GROUP BY type)",
        "(SELECT group_concat(DISTINCT value) FROM json_each(t.tags))",
        "(SELECT DISTINCT value FROM json_each(t.tags) LIMIT 1 OFFSET 1)",
        "(SELECT group_concat(a.key || ':' || b.value) FROM json_each(t.tags) a, json_each(t.words) b)",
        "(SELECT group_concat(a.value || b.key) FROM json_each(t.tags) a, json_each(t.tags) b WHERE a.value = b.value)",
        "(SELECT group_concat(b.value) FROM json_each(json_array(t.tags, '[[1],2]')) a LEFT JOIN json_each(a.value) b)",
        "(SELECT group_concat(a.value) FROM json_each(t.words) w JOIN json_each(t.tags) a ON a.value <> w.value)",
    ];
    let mut queries = Vec::new();
    for (at, scalar) in scalars.iter().enumerate() {
        for sql in [
            // A scan, the key and a join.
            format!("SELECT id, {scalar} AS v{at} FROM {TODOS} AS t ORDER BY id"),
            format!(
                "SELECT id, {scalar} AS v FROM {TODOS} AS t WHERE id = 'todo_{:020}'",
                1
            ),
            format!(
                "SELECT t.id, u.id AS o, {scalar} AS v FROM {TODOS} u JOIN {TODOS} t ON t.id = u.note ORDER BY u.id"
            ),
        ] {
            queries.push((sql, vec![]));
        }
    }
    let lists = [
        r#"["b","a","b",2,1.0,1,"1"]"#,
        r#"[1,1,1]"#,
        r#"[[2,1],[1,2],{"b":1,"a":2},null,true]"#,
        r#"["z","y","x","w"]"#,
    ];
    let first: Vec<_> = (1..)
        .zip(lists)
        .map(|(id, tags)| insert(id, &row("a", "1", tags)))
        .chain((1..5).map(|id| update(id, &format!("note = 'todo_{:020}'", 5 - id))))
        .collect();
    let writes = [
        update(1, &format!("tags = '{}'", lists[2])),
        update(2, &format!("tags = '{}'", lists[0])),
        insert(5, &row("b", "2", lists[3])),
        update(3, "title = 'c'"),
    ];
    planned(&queries, &first, &writes);
}

/// Watches each statement, in which `T` is the table, and compares it after each
/// write. None of them has a plan.
pub(super) fn on_sqlite(queries: &[&str], first: &[String], writes: &[String]) {
    let mut f = Fixture::planned();
    define(&mut f);
    for write in first {
        commit(&mut f, write);
    }
    let mut watched: Vec<_> = (100..)
        .zip(queries)
        .map(|(who, sql)| {
            let sql = sql.replace(" T ", &format!(" {TODOS} "));
            watch(&mut f, who, statement(&sql, vec![]), false)
        })
        .collect();
    for write in std::iter::once(None).chain(writes.iter().map(Some)) {
        if let Some(write) = write {
            commit(&mut f, write);
        }
        for watched in &mut watched {
            follow(&mut f, watched, false, WatchPlan::Sqlite);
        }
    }
}

#[test]
fn a_merged_name_of_a_full_join_keeps_the_affinity_of_its_cast() {
    let using = "FROM T a FULL JOIN T b USING";
    on_sqlite(
        &[
            &format!(
                "SELECT i, j FROM (SELECT n, a.id AS i, b.id AS j {using} (n) ) WHERE n = '1' ORDER BY i, j"
            ),
            &format!(
                "SELECT i, j FROM (SELECT title, a.id AS i, b.id AS j {using} (title) ) WHERE title = 1 ORDER BY i, j"
            ),
            &format!(
                "WITH m AS (SELECT n, a.id AS i {using} (n) ) SELECT m.i, u.id FROM m JOIN T u ON u.title = m.n ORDER BY m.i, u.id"
            ),
        ],
        &[],
        &[
            insert(1, &row("1", "1", "[]")),
            insert(2, &row("b", "2", "[]")),
            update(1, "title = '2'"),
        ],
    );
}

#[test]
fn a_cast_in_a_correlated_aggregate_keeps_its_affinity() {
    let count =
        |cast: &str| format!("(SELECT CAST(count(*) AS {cast}) FROM T b WHERE b.title = a.title)");
    let (text, integer) = (count("TEXT"), count("INTEGER"));
    on_sqlite(
        &[
            &format!("SELECT id, v FROM (SELECT id, {text} AS v FROM T a) WHERE v = 2 ORDER BY id"),
            &format!(
                "SELECT id, v FROM (SELECT id, {integer} AS v FROM T a) WHERE v = '2' ORDER BY id"
            ),
        ],
        &[
            insert(1, &row("a", "1", "[]")),
            insert(2, &row("b", "1", "[]")),
        ],
        &[
            update(2, "title = 'a'"),
            insert(3, &row("b", "2", "[]")),
            update(2, "title = 'b'"),
        ],
    );
}

#[test]
fn a_name_of_an_output_as_a_term_of_order_by_is_that_output() {
    // The row has columns `title`, `n` and `id`, and json_each has `value`.
    let queries: Vec<_> = [
        "SELECT value AS v FROM json_each(t.tags) ORDER BY v LIMIT 1",
        "SELECT value AS title FROM json_each(t.tags) ORDER BY title LIMIT 1",
        "SELECT value AS n FROM json_each(t.tags) ORDER BY n COLLATE NOCASE DESC LIMIT 1",
        "SELECT key AS id FROM json_each(t.tags) ORDER BY ((id)) DESC LIMIT 1",
        "SELECT atom AS value FROM json_each(t.tags) ORDER BY value LIMIT 1",
        "SELECT -key AS \"key\" FROM json_each(t.tags) ORDER BY \"key\" LIMIT 1",
        "SELECT a.value AS value FROM json_each(t.tags) a, json_each(t.words) b ORDER BY value, b.key LIMIT 1",
        "SELECT value || '' AS v FROM json_each(t.tags) GROUP BY value ORDER BY v LIMIT 1",
        "SELECT group_concat(value) AS title FROM json_each(t.tags) GROUP BY type ORDER BY title",
    ]
    .iter()
    .map(|query| {
        (
            format!("SELECT id, ({query}) AS v FROM {TODOS} AS t ORDER BY id"),
            vec![],
        )
    })
    .collect();
    planned(
        &queries,
        &[insert(1, &row("m", "1", r#"["z","a","b"]"#))],
        &[
            insert(2, &row("a", "2", r#"["B","a",2]"#)),
            update(1, "title = 'A', n = 0"),
            update(1, r#"tags = '["y","x"]'"#),
        ],
    );
}

#[test]
fn an_aggregate_around_a_list_keeps_a_plan() {
    let each = "(SELECT count(*) FROM json_each(t.tags))";
    let queries: Vec<_> = [
        format!("SELECT id, count(*) > {each} AS v FROM {TODOS} t GROUP BY id ORDER BY id"),
        format!("SELECT id, sum(n) + {each} AS v FROM {TODOS} t GROUP BY id ORDER BY id"),
        format!("SELECT id FROM {TODOS} t GROUP BY id HAVING count(*) < {each} ORDER BY id"),
        format!(
            "SELECT title, count(*) AS n FROM {TODOS} t GROUP BY title
             HAVING count(*) IN (SELECT value FROM json_each('[1]')) ORDER BY title"
        ),
        format!("SELECT count(*) IN (SELECT value FROM json_each('[1]')) AS a FROM {TODOS}"),
    ]
    .into_iter()
    .map(|sql| (sql, vec![]))
    .collect();
    planned(
        &queries,
        &[insert(1, &row("a", "1", r#"["a","b"]"#))],
        &[
            insert(2, &row("a", "2", "[]")),
            update(1, "tags = '[]'"),
            update(2, "tags = '[1,2,3]'"),
        ],
    );
}

#[test]
fn a_text_that_is_no_json_fails_as_in_sqlite() {
    let sql = format!(
        "SELECT id FROM {TODOS} t WHERE EXISTS (SELECT 1 FROM json_each(t.note) WHERE value = 'a')"
    );
    let good = format!(
        r#"INSERT INTO {TODOS} (id, note) VALUES ('todo_{:020}', '["a"]')"#,
        1
    );
    let bad = update(1, "note = 'a b'");
    let expected = answers(Fixture::new(), WatchPlan::Sqlite, &sql, &good, &bad);
    let planned = answers(
        Fixture::planned(),
        WatchPlan::Incremental,
        &sql,
        &good,
        &bad,
    );
    assert_eq!(planned, expected);
    // The text is bad before the watch.
    let broken = good.replace(r#"'["a"]'"#, "'a b'");
    let expected = answers(Fixture::new(), WatchPlan::Sqlite, &sql, &broken, &bad);
    assert!(expected.contains("Rejected"), "{expected}");
    let planned = answers(Fixture::planned(), WatchPlan::Sqlite, &sql, &broken, &bad);
    assert_eq!(planned, expected);
}

#[test]
fn a_negative_zero_of_a_real_column_ends_the_plan() {
    let sql = format!(
        "SELECT id FROM {TODOS} t WHERE x IN (SELECT value FROM json_each(t.tags)) ORDER BY id"
    );
    let mut f = Fixture::planned();
    define(&mut f);
    commit(&mut f, &insert(1, &row("a", "1", "[0]")));
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    follow(&mut f, &mut watched, false, WatchPlan::Incremental);
    commit(&mut f, &update(1, "x = -0.0"));
    follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
}

#[test]
#[ignore = "a measurement"]
fn measure_one_write_among_10000_todos() {
    let sql = format!(
        "SELECT id, tags FROM {TODOS} t
         WHERE EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = 'tag7') ORDER BY id"
    );
    let mut f = Fixture::planned();
    define(&mut f);
    commit(
        &mut f,
        &format!(
            "WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 10000)
             INSERT INTO {TODOS} (id, tags) SELECT printf('todo_%020d', i),
             json_array('tag' || (i % 100), 'tag' || (i % 7), 'a', 'b', 'c') FROM r"
        ),
    );
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    let (mut step, mut query) = (Vec::new(), Vec::new());
    for n in 1..=20 {
        commit(
            &mut f,
            &update(n * 100 + 1, r#"tags = '["tag7","x","a","b","c"]'"#),
        );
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
    same_rows(&mut f, &watched);
    step.sort();
    query.sort();
    println!(
        "median step {:?}, median SQLite query {:?}",
        step[10], query[10]
    );
}

pub(super) struct Random(pub(super) u64);

impl Random {
    pub(super) fn below(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from(self.0 % bound as u64).unwrap()
    }

    pub(super) fn pick(&mut self, from: &[&'static str]) -> &'static str {
        from[self.below(from.len())]
    }

    fn row(&mut self) -> Row {
        const ELEMENTS: [&str; 19] = [
            "null",
            "true",
            "false",
            "0",
            "1",
            "1.0",
            "\"1\"",
            "1.5",
            "-0.0",
            "1e20",
            "\"a\"",
            "\"A\"",
            "\"é ü\"",
            "\"q\\\"q\"",
            "\"it's\"",
            "\"\"",
            "[1,\"a\"]",
            "{\"a\":1}",
            "[]",
        ];
        let title = self.pick(&[
            "a",
            "A",
            "1",
            "1.0",
            "é ü",
            "q\"q",
            "[1,\"a\"]",
            "{\"a\":1}",
            "",
        ]);
        let tags = (self.below(10) > 0).then(|| {
            let elements: Vec<_> = (0..self.below(5)).map(|_| self.pick(&ELEMENTS)).collect();
            format!("[{}]", elements.join(","))
        });
        Row {
            title: (self.below(5) > 0).then_some(title),
            n: self.pick(&["NULL", "0", "1", "2"]),
            // A -0.0 of a REAL column is left to SQLite, so no row has one.
            x: self.pick(&["NULL", "0.0", "1.0", "1.5", "1e20"]),
            done: self.pick(&["NULL", "0", "1"]),
            tags,
        }
    }

    pub(super) fn write(&mut self) -> String {
        let id = u32::try_from(self.below(5)).unwrap();
        match self.below(8) {
            0..3 => insert(id, &self.row()).replace("INSERT", "INSERT OR REPLACE"),
            3 | 4 => {
                let row = self.row();
                update(
                    id,
                    &format!(
                        "title = {}, n = {}, x = {}, done = {}, tags = {}",
                        literal(row.title),
                        row.n,
                        row.x,
                        row.done,
                        literal(row.tags.as_deref())
                    ),
                )
            }
            // Only the white space of the list.
            5 => update(id, "tags = replace(tags, ',', ' , ')"),
            // The order of the elements.
            6 => update(
                id,
                "tags = (SELECT json_group_array(CASE WHEN type IN ('array', 'object')
                    THEN json(value) WHEN type IN ('true', 'false') THEN json(type) ELSE value END
                    ORDER BY key DESC) FROM json_each(tags))",
            ),
            _ => format!("DELETE FROM {TODOS} WHERE id = 'todo_{id:020}'"),
        }
    }

    /// A condition on `value`, `type` and `key`, also against columns of the row.
    fn condition(&mut self) -> String {
        const ATOMS: [&str; 21] = [
            "value = 'a'",
            "value = 1",
            "value = '1'",
            "value <> 1.0",
            "value > 0",
            "value < 'b'",
            "value IS NULL",
            "value = title",
            "value = t.n",
            "value <> x",
            "value = done",
            "value = t.id",
            "value COLLATE NOCASE = title",
            "type = 'text'",
            "type IN ('true', 'integer')",
            "key > 0",
            "key = n",
            "typeof(value) = 'real'",
            "length(value) > 2",
            "value LIKE 'a%'",
            "atom IS NULL",
        ];
        let term = |random: &mut Self| {
            let atom = random.pick(&ATOMS);
            if random.below(3) == 0 {
                format!("NOT ({atom})")
            } else {
                atom.to_owned()
            }
        };
        let (left, right) = (term(self), term(self));
        format!("{left} {} {right}", self.pick(&["AND", "OR"]))
    }
}

impl Random {
    /// A value of one or two lists of the row.
    fn value(&mut self) -> String {
        const OUTPUTS: [&str; 12] = [
            "count(*)",
            "count(DISTINCT value)",
            "sum(value)",
            "total(value)",
            "avg(value)",
            "min(value)",
            "max(value)",
            "group_concat(value)",
            "json_group_array(value)",
            "value",
            "key",
            "type || value",
        ];
        let output = self.pick(&OUTPUTS);
        let condition = self.condition();
        let mut sql = format!("SELECT {output} FROM json_each(t.tags) WHERE {condition}");
        if self.below(4) == 0 {
            sql += self.pick(&[" GROUP BY type", " GROUP BY value", " GROUP BY key > 1"]);
        }
        if self.below(3) == 0 {
            sql += self.pick(&[" ORDER BY value", " ORDER BY type DESC, key", " ORDER BY 1"]);
        }
        if self.below(3) == 0 {
            sql += self.pick(&[" LIMIT 1", " LIMIT 1 OFFSET 1", " LIMIT 2 OFFSET 2"]);
        }
        if self.below(5) == 0 {
            sql = format!(
                "SELECT {} FROM json_each(t.tags) a {} json_each({}) b {}",
                self.pick(&[
                    "count(*)",
                    "group_concat(a.value || b.value)",
                    "max(b.key)",
                    "b.value",
                ]),
                self.pick(&["JOIN", "LEFT JOIN", "CROSS JOIN"]),
                self.pick(&["t.tags", "t.words", "a.value"]),
                self.pick(&[
                    "",
                    "ON a.value = b.value",
                    "ON a.key < b.key AND b.value <> t.title",
                ]),
            );
            // A value of `a` is no JSON for the second function.
            sql = sql.replace("json_each(a.value) b", "json_each(t.tags, a.fullkey) b");
        }
        format!("({sql})")
    }
}

#[test]
fn random_values_of_lists_match_sqlite() {
    for seed in 1..=60_u64 {
        let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let mut queries = Vec::new();
        for _ in 0..3 {
            let value = random.value();
            queries.push(format!(
                "SELECT id, {value} AS a, {value} = title AS b, n < {value} AS c FROM {TODOS} t ORDER BY id"
            ));
            queries.push(format!(
                "SELECT id FROM {TODOS} t WHERE {value} IS NOT done ORDER BY {value}, id"
            ));
        }
        let mut f = Fixture::planned();
        define(&mut f);
        for id in 10..10 + random.below(4) {
            let row = random.row();
            commit(&mut f, &insert(u32::try_from(id).unwrap(), &row));
        }
        let mut watched: Vec<_> = (100..)
            .zip(&queries)
            .map(|(who, sql)| watch(&mut f, who, statement(sql, vec![]), seed % 2 == 0))
            .collect();
        for step in 0..14 {
            if step > 0 {
                commit(&mut f, &random.write());
            }
            for watched in &mut watched {
                follow(&mut f, watched, seed % 2 == 0, WatchPlan::Incremental);
            }
        }
    }
}

#[test]
fn random_lists_match_sqlite() {
    for seed in 1..=24_u64 {
        let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let mut queries = Vec::new();
        for _ in 0..4 {
            let inner = format!("FROM json_each(t.tags) WHERE {}", random.condition());
            queries.push(format!(
                "SELECT id, EXISTS (SELECT 1 {inner}) AS a, title IN (SELECT value {inner}) AS b,
                        n NOT IN (SELECT value {inner}) AS c, x IN (SELECT value {inner}) AS d,
                        done IN (SELECT value {inner}) AS e FROM {TODOS} t ORDER BY id"
            ));
            queries.push(format!(
                "SELECT id FROM {TODOS} t WHERE NOT EXISTS (SELECT 1 {inner}) ORDER BY id"
            ));
        }
        let mut f = Fixture::planned();
        define(&mut f);
        for id in 10..10 + random.below(4) {
            let row = random.row();
            commit(&mut f, &insert(u32::try_from(id).unwrap(), &row));
        }
        let mut watched: Vec<_> = (100..)
            .zip(&queries)
            .map(|(who, sql)| watch(&mut f, who, statement(sql, vec![]), false))
            .collect();
        for step in 0..14 {
            if step > 0 {
                commit(&mut f, &random.write());
            }
            for watched in &mut watched {
                follow(&mut f, watched, false, WatchPlan::Incremental);
            }
        }
    }
}
