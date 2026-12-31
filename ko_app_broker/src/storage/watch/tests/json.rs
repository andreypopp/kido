use super::joins::{follow, watch};
use super::start::Fixture;
use super::*;

const TODO: &[u8] = br#"{"name":"todo","schema":{"type":"object","additionalProperties":false,"properties":{
    "id":{"type":"string","pattern":"^todo_[0-9a-hjkmnp-tv-z]{20}$"},
    "tags":{"type":"array","items":{"type":"string"}},
    "address":{"anyOf":[{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],
        "additionalProperties":false},{"type":"null"}]}},
    "required":["id","tags"]}}"#;

fn commit(f: &mut Fixture, text: &str) {
    let statements = [statement(text, vec![])];
    let (_, changes) =
        f.db.capture_write_projected(&f.service, &mut f.registry, &statements)
            .unwrap();
    f.registry.commit(changes);
}

fn insert(n: u32, tags: &str, address: &str) -> String {
    format!(
        r#"INSERT INTO "sales.todo" (id, tags, address) VALUES ('todo_{n:020}', '{tags}', {address})"#
    )
}

fn update(n: u32, set: &str) -> String {
    format!(r#"UPDATE "sales.todo" SET {set} WHERE id = 'todo_{n:020}'"#)
}

#[test]
fn a_plan_keeps_queries_on_lists_and_objects() {
    let bern = || vec![Scalar::Text(r#"{"city":"Bern"}"#.to_owned())];
    let city = || vec![Scalar::Text("Bern".to_owned())];
    let mut queries = vec![
        (
            r#"SELECT * FROM "sales.todo" ORDER BY id"#.to_owned(),
            vec![],
        ),
        (
            r#"SELECT id, tags FROM "sales.todo" WHERE address = $1 ORDER BY id"#.to_owned(),
            bern(),
        ),
        (
            r#"SELECT id, v FROM (SELECT id, address AS v FROM "sales.todo") ORDER BY id"#
                .to_owned(),
            vec![],
        ),
        (
            r#"SELECT id, address FROM "sales.todo" UNION ALL SELECT id, tags FROM "sales.todo"
               ORDER BY id, address"#
                .to_owned(),
            vec![],
        ),
    ];
    for field in ["address ->> 'city'", "json_extract(address, '$.city')"] {
        queries.extend([
            (
                format!(r#"SELECT * FROM "sales.todo" WHERE {field} = $1 ORDER BY id"#),
                city(),
            ),
            (
                format!(r#"SELECT id, address FROM "sales.todo" ORDER BY {field}, id"#),
                vec![],
            ),
            (
                format!(
                    r#"SELECT {field} AS city, count(*) AS n FROM "sales.todo" GROUP BY {field}
                       ORDER BY city"#
                ),
                vec![],
            ),
        ]);
    }
    let writes = [
        insert(3, r#"["c"]"#, r#"'{"city":"Bern"}'"#),
        update(1, r#"address = '{"city":"Chur"}'"#),
        update(2, r#"address = '{"city":"Bern"}', tags = '["b","a"]'"#),
        // Only the text changes.
        update(2, r#"address = '{ "city": "Bern" }'"#),
        update(2, "address = NULL"),
        r#"DELETE FROM "sales.todo" WHERE id = 'todo_00000000000000000003'"#.to_owned(),
    ];
    for readers in [false, true] {
        let mut f = Fixture::planned();
        let service = &f.service;
        f.db.store
            .transaction(WAIT, |tx| sql::define(tx, service, &decode(TODO).unwrap()))
            .unwrap();
        commit(&mut f, &insert(1, r#"["a"]"#, r#"'{"city":"Bern"}'"#));
        commit(&mut f, &insert(2, "[]", "NULL"));
        let mut watched: Vec<_> = (100..)
            .zip(&queries)
            .map(|(who, (text, params))| {
                watch(&mut f, who, statement(text, params.clone()), readers)
            })
            .collect();
        for write in std::iter::once(None).chain(writes.iter().map(Some)) {
            if let Some(write) = write {
                commit(&mut f, write);
            }
            for watched in &mut watched {
                follow(&mut f, watched, readers, WatchPlan::Incremental);
            }
        }
        // The column of the table is JSON, also after patches.
        let cells = &watched[0].client.items[0].row.0;
        assert!(matches!(cells[0], Cell::Json { .. }), "{cells:?}");
        assert!(matches!(
            f.registry.outcome(peer(100), watched[0].client.watch, None),
            Ok(Next::Ready(_))
        ));
    }
}
