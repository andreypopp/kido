//! Watches with a list of a row (`json_each`, `json_tree`) as a source of FROM.

#![allow(clippy::arithmetic_side_effects)]

use super::joins::{follow, same_rows, watch};
use super::lists::{Random, TODOS, commit, define, insert, on_sqlite, planned, row, update};
use super::start::Fixture;
use super::*;

pub(super) const PERSON: &[u8] =
    br#"{"name":"person","schema":{"type":"object","additionalProperties":false,"properties":{
    "id":{"type":"string","pattern":"^person_[0-9a-hjkmnp-tv-z]{20}$"},
    "name":{"type":"string"},
    "age":{"type":"integer"}},
    "required":["id"]}}"#;

const PEOPLE: &str = r#""sales.person""#;

fn person(n: u32, name: &str, age: &str) -> String {
    format!(
        "INSERT OR REPLACE INTO {PEOPLE} (id, name, age) VALUES ('person_{n:020}', '{name}', {age})"
    )
}

fn member(n: u32) -> String {
    format!("\"person_{n:020}\"")
}

/// The forms with a plan: `T` is the table, `P` the persons.
fn forms() -> Vec<(String, Vec<Scalar>)> {
    let tags = "json_each(t.tags) j";
    let nested = "CASE WHEN a.type IN ('array', 'object') THEN a.value END";
    let queries: Vec<String> = vec![
        format!("SELECT t.id, j.value FROM T t, {tags} ORDER BY t.id, j.key"),
        format!("SELECT t.id, j.value, j.type FROM T t JOIN {tags}"),
        format!("SELECT t.id, j.value FROM T t CROSS JOIN {tags}"),
        format!("SELECT t.id, j.value FROM T t JOIN {tags} ON j.type = 'text'"),
        format!("SELECT t.id, j.value FROM T t LEFT JOIN {tags}"),
        format!("SELECT t.id, j.value FROM T t LEFT JOIN {tags} ON true"),
        format!("SELECT t.id, j.value FROM T t LEFT OUTER JOIN {tags} ON 1"),
        format!("SELECT t.id, j.value FROM T t LEFT JOIN {tags} ON j.key < t.n AND j.type = 'text'"),
        format!("SELECT t.id, j.value FROM T t LEFT JOIN {tags} ON j.value = t.title"),
        "SELECT t.id, json_each.value FROM T t, json_each(t.tags)".to_owned(),
        "SELECT t.title, j.* FROM T t, json_each(t.tags) j".to_owned(),
        "SELECT title, j.* FROM T t, json_each(t.address, '$.tags') j".to_owned(),
        "SELECT t.id, j.value FROM T t, json_each(t.address, $1) j".to_owned(),
        "SELECT t.id, j.value FROM T t, json_each($2) j WHERE j.value <> t.title".to_owned(),
        "SELECT t.id, j.value FROM T t, json_each(json_array(t.title, t.n, t.x, t.done, t.note)) j".to_owned(),
        format!("SELECT t.id, a.value AS x, b.value AS y FROM T t, json_each(t.tags) a, json_each({nested}) b"),
        "SELECT t.id, a.key AS x, b.value AS y FROM T t LEFT JOIN json_each(t.tags) a LEFT JOIN json_each(a.value, '$.a') b".replace("a.value, '$.a'", &format!("{nested}, '$.a'")),
        "SELECT t.id, a.key AS x, b.key AS y, b.value FROM T t, json_each(t.tags) a, json_each(t.words) b WHERE a.value = b.value".to_owned(),
        "SELECT t.id, j.key, j.value, j.type, j.atom, j.fullkey, j.path FROM T t, json_tree(t.tags) j".to_owned(),
        "SELECT t.id, j.id AS x, j.parent FROM T t, json_tree(t.address, '$.tags') j".to_owned(),
        format!("SELECT t.id, j.value FROM T t, {tags} WHERE j.value = t.title"),
        format!("SELECT t.id, j.value FROM T t, {tags} WHERE j.value = t.n"),
        format!("SELECT t.id, j.value FROM T t, {tags} WHERE t.id = j.value OR j.value = '1'"),
        format!("SELECT t.id, j.value FROM T t, {tags} WHERE j.value IN ('a', 1) AND t.n IS NOT NULL"),
        format!("SELECT t.id, j.value FROM T t, {tags} WHERE j.value IS NULL"),
        format!("SELECT t.id, upper(j.value) || t.title AS u FROM T t, {tags} ORDER BY u, t.id, j.id"),
        format!("SELECT j.value, count(*) AS c FROM T t, {tags} WHERE j.type = 'text' GROUP BY j.value ORDER BY c DESC, j.value"),
        format!("SELECT t.id, count(*), count(j.value), sum(j.value), total(j.value), avg(j.value) FROM T t LEFT JOIN {tags} ON j.type IN ('integer', 'real', 'null') GROUP BY t.id"),
        format!("SELECT count(*), sum(j.id), min(j.key), max(j.type) FROM T t, {tags}"),
        format!("SELECT t.id, count(DISTINCT j.type) FROM T t, {tags} GROUP BY t.id HAVING count(*) > 1"),
        format!("SELECT j.type, count(*) FROM T t, {tags} GROUP BY j.type HAVING j.type <> 'null'"),
        format!("SELECT DISTINCT j.type FROM T t, {tags} ORDER BY 1"),
        format!("SELECT t.id, j.value FROM T t, {tags} ORDER BY t.id DESC, j.key DESC LIMIT 4 OFFSET 1"),
        format!("SELECT t.id, j.value FROM T t, {tags} LIMIT 3"),
        format!("SELECT t.id, j.key, row_number() OVER (PARTITION BY t.id ORDER BY j.key DESC) AS r FROM T t, {tags} ORDER BY t.id, j.id"),
        format!("SELECT t.id, j.value, count(*) OVER (PARTITION BY j.type) AS c, lag(j.key) OVER (ORDER BY t.id, j.key) AS l FROM T t, {tags} ORDER BY t.id, j.id"),
        format!("SELECT t.id, j.value, row_number() OVER (PARTITION BY t.id) AS r FROM T t, {tags} ORDER BY t.id, j.id"),
        format!("SELECT d.id, d.type FROM (SELECT t.id, j.type, j.key FROM T t, {tags}) d WHERE d.key < 2 ORDER BY d.id"),
        format!("SELECT id, n FROM (SELECT t.id, j.type AS n FROM T t, {tags} ORDER BY t.id, j.key LIMIT 4) ORDER BY id"),
        format!("WITH w AS (SELECT t.id AS i, j.type AS k FROM T t, {tags}) SELECT i, count(*) FROM w GROUP BY i"),
        format!("SELECT j.key FROM T t, {tags} UNION SELECT j.id FROM T t, {tags}"),
        format!("SELECT j.value AS v FROM T t, {tags} UNION ALL SELECT title FROM T"),
        format!("SELECT j.type AS v FROM T t, {tags} EXCEPT SELECT type FROM T t, json_each(t.words)"),
        "SELECT t.id, u.id AS o, j.value FROM T t, json_each(t.tags) j, T u WHERE u.title = j.value".to_owned(),
        "SELECT t.id, u.id AS o, j.value FROM T t JOIN T u ON u.id = t.note, json_each(u.tags) j".to_owned(),
        "SELECT t.id, p.name FROM T t, json_each(t.tags) m JOIN P p ON p.id = m.value".to_owned(),
        "SELECT t.id, p.name FROM T t, json_each(t.tags) m JOIN P p ON m.value = p.id".to_owned(),
        "SELECT t.id, p.name, p.age FROM T t, json_each(t.tags) m LEFT JOIN P p ON m.value = p.id".to_owned(),
        "SELECT t.id, p.name FROM T t LEFT JOIN json_each(t.tags) m LEFT JOIN P p ON p.id = m.value".to_owned(),
        "SELECT p.name, count(*) FROM T t, json_each(t.tags) m JOIN P p ON p.id = m.value GROUP BY p.id ORDER BY p.id".to_owned(),
        "SELECT t.id, p.name, j.value FROM P p JOIN T t ON t.note = p.id, json_each(t.tags) j".to_owned(),
        "SELECT t.id, (SELECT count(*) FROM P p, json_each(json_array(p.id)) j) AS c FROM T t".to_owned(),
        "SELECT t.id, (SELECT count(*) FROM json_each(CASE WHEN j.type = 'array' THEN j.value END)) AS c FROM T t, json_each(t.tags) j".to_owned(),
    ];
    queries
        .into_iter()
        .map(|sql| {
            let sql = sql
                .replace(" T ", &format!(" {TODOS} "))
                .replace(" T,", &format!(" {TODOS},"))
                .replace(" P ", &format!(" {PEOPLE} "));
            let sql = if sql.ends_with(" T") {
                format!("{}{TODOS}", &sql[..sql.len() - 1])
            } else {
                sql
            };
            let params = if sql.contains("$1") {
                vec![Scalar::Text("$.tags".to_owned())]
            } else if sql.contains("$2") {
                vec![
                    Scalar::Text("unused".to_owned()),
                    Scalar::Text(r#"["a",1]"#.to_owned()),
                ]
            } else {
                vec![]
            };
            // The first parameter of `$2` must be used.
            let sql = sql.replace(
                "json_each($2) j WHERE",
                "json_each($2) j WHERE $1 <> t.id AND",
            );
            (sql, params)
        })
        .collect()
}

fn lists() -> [String; 6] {
    [
        r#"["a","b","a",2,1,"1"]"#.to_owned(),
        format!("[{},{},\"x\"]", member(1), member(2)),
        r#"{"a":[1,2],"c":[3],"b":{"a":4}}"#.to_owned(),
        r#"5"#.to_owned(),
        r#"[[1,[2]],{"a":[3,"z"]},null,true,1.0,1.5,"01",""]"#.to_owned(),
        "[]".to_owned(),
    ]
}

fn writes() -> Vec<String> {
    let lists = lists();
    vec![
        insert(1, &row("a", "1", &lists[0])),
        insert(2, &row("1", "1", &lists[1])),
        person(1, "Ann", "30"),
        person(2, "Bo", "NULL"),
        insert(3, &row("x", "2", &lists[2])),
        insert(4, &row("5", "NULL", &lists[3])),
        update(1, &format!("note = 'todo_{:020}'", 2)),
        update(3, &format!("note = 'person_{:020}'", 1)),
        insert(5, &row("z", "0", &lists[4])),
        insert(6, &row("z", "3", &lists[5])),
        // Elements move.
        update(1, r#"tags = '["b",1,"a","a",2,"1"]'"#),
        update(1, &format!("tags = '{}'", lists[4])),
        update(2, "title = 'b'"),
        // A repeated name, which only the text column can hold.
        update(3, r#"tags = '{"a":[1,2],"a":[3],"b":{"a":4,"a":5}}'"#),
        update(5, "tags = NULL"),
        update(
            6,
            &format!("tags = '[{},{}]', title = 'c'", member(2), member(2)),
        ),
        person(2, "Cy", "7"),
        format!("DELETE FROM {PEOPLE} WHERE id = 'person_{:020}'", 1),
        // Two sources in one commit.
        format!("UPDATE {TODOS} SET tags = '[1.0,\"a\"]' WHERE tags IS NOT NULL"),
        format!("DELETE FROM {TODOS} WHERE id = 'todo_{:020}'", 2),
        format!("DELETE FROM {TODOS}"),
        insert(7, &row("a", "1", &lists[0])),
    ]
}

#[test]
fn a_list_in_from_keeps_a_plan_from_empty_tables() {
    planned(&forms(), &[], &writes());
}

#[test]
fn a_list_in_from_keeps_a_plan_from_filled_tables() {
    let writes = writes();
    planned(&forms(), &writes[..10], &writes[10..]);
}

#[test]
fn an_element_of_each_kind_matches_only_a_column_as_in_sqlite() {
    // 1 and '1', NUL, quotes, large and small numbers and text that is JSON.
    let lists = [
        r#"[1,"1",1.0,"1.0",-0.0,"a b","a","it's","q\"q"]"#,
        r#"[9223372036854775807,9223372036854775808,1e300,0.30000000000000004,"[1]",[1],{"a":1},"{\"a\":1}"]"#,
    ];
    let outputs = "j.value, j.value = t.title AS a, j.value = t.n AS b, j.value = t.x AS c, \
                   typeof(j.value) AS d, length(j.value) AS e, j.value || '' AS f";
    let queries = [
        format!("SELECT t.id, {outputs} FROM {TODOS} t, json_each(t.tags) j"),
        format!(
            "SELECT t.id, j.value FROM {TODOS} t, json_each(t.tags) j WHERE j.value = t.title OR j.value = '1'"
        ),
        format!("SELECT t.id, j.type || coalesce(j.atom, '') FROM {TODOS} t, json_each(t.tags) j"),
    ];
    let queries: Vec<_> = queries.into_iter().map(|sql| (sql, vec![])).collect();
    let writes = [
        update(1, "title = '1'"),
        update(1, "title = '[1]', n = 1"),
        update(1, "title = '1.0e+300', x = 1e300"),
    ];
    let first = [
        insert(1, &row("1", "1", lists[0])),
        insert(2, &row("a b", "1", lists[1])),
    ];
    planned(&queries, &first, &writes);
}

#[test]
fn a_guard_of_a_column_of_a_list_ends_the_plan() {
    let queries = [
        "SELECT j.value, count(*) FROM T t, json_each(t.tags) j GROUP BY j.value",
        "SELECT DISTINCT j.value FROM T t, json_each(t.tags) j",
        "SELECT count(DISTINCT j.value) FROM T t, json_each(t.tags) j",
        "SELECT min(j.value) FROM T t, json_each(t.tags) j",
        "SELECT t.id, count(*) OVER (PARTITION BY j.value) FROM T t, json_each(t.tags) j",
        "SELECT v, count(*) FROM (SELECT j.value AS v FROM T t, json_each(t.tags) j) GROUP BY v",
        "SELECT j.value FROM T t, json_each(t.tags) j UNION SELECT u.value FROM T v, json_each(v.tags) u",
    ];
    for (at, sql) in (1..).zip(queries) {
        let sql = sql.replace(" T ", &format!(" {TODOS} "));
        let sql = sql.replace(" T)", &format!(" {TODOS})"));
        let sql = if sql.ends_with(" T") {
            format!("{}{TODOS}", &sql[..sql.len() - 1])
        } else {
            sql
        };
        let mut f = Fixture::planned();
        define(&mut f);
        commit(&mut f, &insert(1, &row("a", "1", "[1]")));
        let mut watched = watch(&mut f, at, statement(&sql, vec![]), false);
        follow(&mut f, &mut watched, false, WatchPlan::Incremental);
        commit(&mut f, &insert(2, &row("b", "1", "[1.0]")));
        follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    }
}

#[test]
fn an_element_that_stays_keeps_its_key() {
    let mut f = Fixture::planned();
    define(&mut f);
    commit(&mut f, &insert(1, &row("a", "1", r#"["a","b","c"]"#)));
    let sql = format!("SELECT j.value FROM {TODOS} t, json_each(t.tags) j ORDER BY j.key");
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    let before: Vec<_> = watched
        .client
        .items
        .iter()
        .map(|item| (item.key, item.row.clone()))
        .collect();
    // Another element, which changes its length, and a column that is not shown.
    commit(
        &mut f,
        &update(1, r#"tags = '["a","a long element","c"]', title = 'b'"#),
    );
    follow(&mut f, &mut watched, false, WatchPlan::Incremental);
    let after: Vec<_> = watched
        .client
        .items
        .iter()
        .map(|item| (item.key, item.row.clone()))
        .collect();
    assert_eq!(after[0], before[0]);
    assert_eq!(after[2], before[2]);
    assert_ne!(after[1].1, before[1].1);
}

#[test]
fn the_ids_of_the_elements_are_in_the_order_of_the_list() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    let documents = [
        r#"[[1,[2,{"b":[]}]],{"a":{"c":[3,4]}},"long text to move the offsets of later elements",5]"#,
        r#"{"a":[1,2],"a":[3],"b":{"a":4,"a":5},"c":null}"#,
        r#"5"#,
        r#"[]"#,
        r#"{"a":{"a":{"a":[1,[2,[3,[4]]]]}}}"#,
    ];
    let big = format!("[{}1]", "[1,2,3],".repeat(2000));
    for document in documents.into_iter().chain([big.as_str()]) {
        for function in ["json_each", "json_tree"] {
            for path in ["$", "$[0]", "$.a", "$[1]", "$.b"] {
                let ids: Vec<i64> = db
                    .prepare(&format!("SELECT id FROM {function}(?1, ?2)"))
                    .unwrap()
                    .query_map((document, path), |row| row.get(0))
                    .unwrap()
                    .collect::<Result<_, _>>()
                    .unwrap();
                assert!(
                    ids.windows(2).all(|pair| pair[0] < pair[1]),
                    "{function} {path} {document}: {ids:?}"
                );
            }
        }
    }
}

#[test]
fn other_tables_of_from_use_sqlite() {
    let first = [insert(1, &row("a", "1", r#"["a"]"#))];
    let writes = [update(1, r#"tags = '["b","a"]'"#)];
    on_sqlite(
        &[
            "SELECT j.value FROM json_each('[1]') j",
            "SELECT j.value FROM json_each('[1]') j, T t",
            "SELECT t.id, j.value FROM T t RIGHT JOIN json_each(t.tags) j ON true",
            "SELECT t.id, j.value FROM T t FULL JOIN json_each(t.tags) j ON true",
            "SELECT t.id, j.value FROM T t LEFT JOIN T u ON u.id = t.id RIGHT JOIN T v ON v.id = t.id, json_each(t.tags) j",
            "SELECT t.id, j.value FROM T t JOIN json_each(t.tags) j USING (id)",
            "SELECT t.id, j.key FROM T t, jsonb_each(t.tags) j",
            "SELECT t.id, j.key, j.path FROM T t, jsonb_tree(t.tags) j",
            "SELECT t.id, j.json FROM T t, json_each(t.tags) j",
            "SELECT t.id, j.rowid FROM T t, json_each(t.tags) j",
            "SELECT t.id, (SELECT count(*) FROM T u, json_each(t.tags) j) AS c FROM T t",
            "SELECT t.id, (SELECT count(*) FROM T u, json_each(u.tags) j WHERE u.id = t.id) AS c FROM T t",
        ],
        &first,
        &writes,
    );
}

/// A TEXT column and a column of a list, in a query of each side of the other.
#[test]
fn a_column_of_a_list_compares_with_a_text_column_of_another_query() {
    let list = "FROM T t, json_each(t.tags) m";
    let padded = "FROM T t LEFT JOIN json_each(t.tags) m";
    let mut queries = vec![
        format!("SELECT p.id FROM P p WHERE p.id IN (SELECT m.value {list})"),
        format!("SELECT p.id FROM P p WHERE p.id NOT IN (SELECT m.value {list})"),
        format!("SELECT p.name FROM P p WHERE p.name NOT IN (SELECT m.value {padded})"),
        format!("SELECT p.id, p.id IN (SELECT m.value {padded}) AS a FROM P p"),
    ];
    for from in [list, padded] {
        queries.extend(
            [
                "SELECT t.id, m.key, m.value IN (SELECT id FROM P) AS a",
                "SELECT t.id, m.key, m.value NOT IN (SELECT name FROM P) AS a",
                "SELECT t.id, m.key, (SELECT p.name FROM P p WHERE p.id = m.value) AS a",
                "SELECT t.id, m.key, (SELECT count(*) FROM P g WHERE g.name = m.value) AS a",
                "SELECT t.id, m.key, EXISTS (SELECT 1 FROM P p WHERE m.value = p.id) AS a",
            ]
            .map(|select| format!("{select} {from}")),
        );
        queries.push(format!(
            "SELECT t.id, m.key {from} WHERE m.value IN (SELECT id FROM P)"
        ));
        queries.push(format!(
            "SELECT t.id, m.key {from} WHERE NOT EXISTS (SELECT 1 FROM P p WHERE p.name = m.value)"
        ));
    }
    let queries: Vec<_> = queries
        .into_iter()
        .map(|sql| {
            let sql = sql
                .replace(" T ", &format!(" {TODOS} "))
                .replace(" P ", &format!(" {PEOPLE} "))
                .replace(" P)", &format!(" {PEOPLE})"));
            let order = if sql.starts_with("SELECT p.") {
                "p.id"
            } else {
                "t.id, m.key"
            };
            (format!("{sql} ORDER BY {order}"), vec![])
        })
        .collect();
    for seed in 1..=3 {
        let mut random = Random(seed);
        let mut writes = Vec::new();
        for _ in 0..30 {
            let id = u32::try_from(random.below(4)).unwrap();
            let elements: Vec<String> = (0..random.below(4))
                .map(|_| match random.below(3) {
                    0 => member(u32::try_from(random.below(4)).unwrap()),
                    _ => random
                        .pick(&[
                            "null",
                            "true",
                            "1",
                            "1.5",
                            "\"1\"",
                            "\"Ann\"",
                            "\"Bo\"",
                            "[\"Ann\"]",
                        ])
                        .to_owned(),
                })
                .collect();
            let tags = format!("[{}]", elements.join(","));
            let name = random.pick(&["Ann", "Bo", "1", ""]);
            writes.push(match random.below(8) {
                0..3 => insert(id, &row("a", "1", &tags)).replace("INSERT", "INSERT OR REPLACE"),
                3 => update(id, &format!("tags = '{tags}'")),
                4 => format!("DELETE FROM {TODOS} WHERE id = 'todo_{id:020}'"),
                5 => format!("DELETE FROM {PEOPLE} WHERE id = 'person_{id:020}'"),
                _ => person(id, name, "1"),
            });
        }
        planned(&queries, &[], &writes);
    }
}

/// `'1'` of a list is 1 for an INTEGER column, and two elements have no kind.
/// The list is empty at the open: a key that is no number would end a plan.
#[test]
fn a_column_of_a_list_compares_only_with_a_text_column() {
    on_sqlite(
        &[
            "SELECT t.id FROM T t WHERE t.n IN (SELECT m.value FROM T u, json_each(u.tags) m)",
            "SELECT t.id, j.key FROM T t, json_each(t.tags) j WHERE j.value IN (SELECT n FROM T )",
            "SELECT t.id, (SELECT count(*) FROM T u WHERE u.n = j.value) AS c FROM T t, json_each(t.tags) j",
            "SELECT t.id, j.value IN (SELECT m.value FROM T u, json_each(u.words) m) AS c FROM T t, json_each(t.tags) j",
        ],
        &[insert(1, &row("a", "1", "[]"))],
        &[update(1, r#"tags = '["1"]'"#)],
    );
}

#[test]
fn a_list_that_is_no_json_ends_the_plan() {
    let mut f = Fixture::planned();
    define(&mut f);
    commit(&mut f, &insert(1, &row("a", "1", "[1]")));
    let sql = format!("SELECT j.value FROM {TODOS} t, json_each(t.tags) j");
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    commit(&mut f, &update(1, "tags = '['"));
    let next = f.db.store.transaction(WAIT, |tx| {
        Ok(f.registry.next(
            tx,
            &sql::compiled(tx),
            peer(1),
            watched.client.watch,
            Some(watched.client.version),
        ))
    });
    assert!(next.unwrap().is_err());
    commit(&mut f, &update(1, "tags = '[2]'"));
    watched = watch(&mut f, 2, statement(&sql, vec![]), false);
    same_rows(&mut f, &watched);
}

#[test]
#[ignore = "a benchmark, run in release with --nocapture"]
fn measure_tags_of_10000_todos() {
    let sql = format!(
        "SELECT j.value AS tag, count(*) AS n FROM {TODOS} t, json_each(t.tags) j \
         GROUP BY j.value ORDER BY n DESC, tag"
    );
    let mut f = Fixture::planned();
    define(&mut f);
    commit(
        &mut f,
        &format!(
            "WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 10000)
             INSERT INTO {TODOS} (id, tags) SELECT printf('todo_%020d', i),
             json_array('tag' || (i % 200), 'tag' || ((i * 7) % 200), 'tag' || ((i * 13) % 200)) FROM r"
        ),
    );
    let mut watched = watch(&mut f, 1, statement(&sql, vec![]), false);
    let (mut step, mut query) = (Vec::new(), Vec::new());
    let mut random = Random(1);
    for n in 1..=100 {
        let tags = format!(r#"["tag{n}","tag{}","tag7"]"#, random.below(200));
        commit(&mut f, &update(n * 97 + 1, &format!("tags = '{tags}'")));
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
        "plan median {:?} p95 {:?}, SQLite median {:?} p95 {:?}",
        step[50], step[95], query[50], query[95]
    );
}

/// Lists without two values that SQL takes for one and the engine for two.
fn random_list(random: &mut Random) -> String {
    let person = [member(0), member(1), member(2)];
    let mut elements = Vec::new();
    for _ in 0..random.below(5) {
        elements.push(match random.below(3) {
            0 => person[random.below(3)].clone(),
            _ => random
                .pick(&[
                    "null",
                    "true",
                    "0",
                    "1",
                    "2",
                    "1.5",
                    "\"1\"",
                    "\"a\"",
                    "\"A\"",
                    "\"\"",
                    "[1,\"a\"]",
                    "{\"a\":[1,2]}",
                    "[]",
                ])
                .to_owned(),
        });
    }
    format!("[{}]", elements.join(","))
}

#[test]
fn random_lists_in_from_match_sqlite() {
    let queries = forms();
    for seed in 1..=2 {
        let mut random = Random(seed);
        let mut writes = Vec::new();
        // New ids only go up, so that SQLite reads the rows in their order.
        let mut rows: u32 = 0;
        for _ in 0..30 {
            let id = 11 + u32::try_from(random.below(rows.max(1) as usize)).unwrap();
            let tags = random_list(&mut random);
            let title = random.pick(&["a", "1", "A", ""]);
            let n = random.pick(&["NULL", "0", "1", "2"]);
            writes.push(match random.below(8) {
                0..3 => {
                    rows += 1;
                    insert(10 + rows, &row(title, n, &tags))
                }
                3 => update(id, &format!("tags = '{tags}'")),
                4 => update(id, &format!("title = '{title}', n = {n}")),
                5 => update(id, "tags = NULL"),
                6 => format!("DELETE FROM {TODOS} WHERE id = 'todo_{id:020}'"),
                _ => person(id, random.pick(&["Ann", "Bo"]), n),
            });
        }
        planned(&queries, &[], &writes);
    }
}
