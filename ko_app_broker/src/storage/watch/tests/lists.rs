//! Watches of conditions on the elements of a list of a row (`json_each`).

#![allow(clippy::arithmetic_side_effects)]

use super::joins::{follow, same_rows, watch};
use super::start::Fixture;
use super::*;

const TODO: &[u8] = br#"{"name":"todo","schema":{"type":"object","additionalProperties":false,"properties":{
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

fn commit(f: &mut Fixture, text: &str) {
    let statements = [statement(text, vec![])];
    let (_, changes) =
        f.db.capture_write_projected(&f.service, &mut f.registry, &statements)
            .unwrap();
    f.registry.commit(changes);
}

fn define(f: &mut Fixture) {
    let service = &f.service;
    f.db.store
        .transaction(WAIT, |tx| sql::define(tx, service, &decode(TODO).unwrap()))
        .unwrap();
}

fn literal(text: Option<&str>) -> String {
    text.map_or("NULL".to_owned(), |text| {
        format!("'{}'", text.replace('\'', "''"))
    })
}

#[derive(Debug, Clone)]
struct Row {
    title: Option<&'static str>,
    n: &'static str,
    x: &'static str,
    done: &'static str,
    tags: Option<String>,
}

fn insert(id: u32, row: &Row) -> String {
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

fn update(id: u32, set: &str) -> String {
    format!(r#"UPDATE "sales.todo" SET {set} WHERE id = 'todo_{id:020}'"#)
}

fn row(title: &'static str, n: &'static str, tags: &str) -> Row {
    Row {
        title: Some(title),
        n,
        x: "1.0",
        done: "1",
        tags: Some(tags.to_owned()),
    }
}

/// Watches each statement and compares it after each write. Each must keep a plan.
fn planned(queries: &[(String, Vec<Scalar>)], first: &[String], writes: &[String]) {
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

const TODOS: &str = r#""sales.todo""#;

fn text(value: &str) -> Scalar {
    Scalar::Text(value.to_owned())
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
    ] {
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
        .filter(|query| !query.0.contains("UNION"))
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
        format!("(SELECT count(*) {inner}) > 0"),
        format!("(SELECT value {inner} LIMIT 1) = 'a'"),
        "EXISTS (SELECT 1 FROM json_tree(t.tags) WHERE value = 'a')".to_owned(),
        "EXISTS (SELECT 1 FROM jsonb_each(t.tags) WHERE value = 'a')".to_owned(),
        format!("EXISTS (SELECT count(*) {inner})"),
        format!("EXISTS (SELECT max(value) {inner})"),
        format!("EXISTS (SELECT 1 {inner} GROUP BY value)"),
        format!("EXISTS (SELECT 1 {inner} LIMIT 1)"),
        format!("EXISTS (SELECT 1 {inner} ORDER BY value)"),
        format!("EXISTS (SELECT DISTINCT value {inner})"),
        format!("EXISTS (SELECT 1 {inner} UNION SELECT 2)"),
        format!("EXISTS (SELECT 1 {inner} AS a, json_each(t.tags) AS b)"),
        format!("EXISTS (SELECT 1 {inner} WHERE EXISTS (SELECT 1))"),
        format!("'a' IN (SELECT value {inner} LIMIT 1)"),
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
        format!("SELECT title, EXISTS (SELECT 1 {inner}) AS a FROM {TODOS} t GROUP BY title"),
        format!(
            "SELECT title, count(*) AS n FROM {TODOS} t GROUP BY title
             HAVING count(*) IN (SELECT value FROM json_each('[1]'))"
        ),
        format!("SELECT count(*) IN (SELECT value FROM json_each('[1]')) AS a FROM {TODOS}"),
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
        format!("SELECT j.value FROM {TODOS} t, json_each(t.tags) j"),
        format!(
            "SELECT id FROM {TODOS} WHERE id IN (SELECT t.id FROM {TODOS} t, json_each(t.tags))"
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

struct Random(u64);

impl Random {
    fn below(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from(self.0 % bound as u64).unwrap()
    }

    fn pick(&mut self, from: &[&'static str]) -> &'static str {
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

    fn write(&mut self) -> String {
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
