//! Fields of stored tables which hold lists and objects.

use ko_wire::protocol::tools::data::{Cell, Query};

use super::*;

fn fields() -> String {
    let event = row_id_field("event");
    format!(
        r#","tags":{{"anyOf":[{{"type":"array","items":{{"type":"string","minLength":2,"title":"Tag"}},
            "minItems":1,"maxItems":3}},{{"type":"null"}}]}},
        "links":{{"type":"array","items":{event}}},
        "address":{{"type":"object","properties":{{"city":{{"type":"string"}},"zip":{{"type":"string"}},
            "a b":{{"type":"integer"}}}},"required":["city","zip"],"additionalProperties":false}},
        "scores":{{"type":"object","properties":{{}},"required":[],"additionalProperties":{{"type":"number"}}}},
        "any":{{"type":"object","properties":{{}},"required":[],"additionalProperties":true}},
        "n":{{"type":"integer"}}"#
    )
}

fn nested(db: &mut Database) -> (Service, Definition) {
    let service = owner(db, "sales");
    let definition = rows_of("todo", &row_id_field("todo"), &fields());
    try_define(db, &service, &definition).unwrap();
    (service, definition)
}

fn put(db: &mut Database, column: &str, value: &str) -> Result<usize, String> {
    let sql = format!(r#"INSERT INTO "sales.todo" (title, {column}) VALUES ('t', $1)"#);
    let mut outcome = None;
    let _ = db.store.transaction(GUARD, |tx| {
        let ran = execute(
            tx,
            &statement(&sql, vec![Scalar::Text(value.to_owned())]),
            Mode::Execute,
        );
        outcome = Some(
            ran.as_ref()
                .map(|r| r.row_count)
                .map_err(ToString::to_string),
        );
        ran
    });
    outcome.unwrap()
}

#[test]
fn a_refused_list_or_object_says_the_path_and_no_value() {
    let project = Project::new();
    let mut db = project.open();
    nested(&mut db);
    for (column, value, text) in [
        (
            "address",
            r#"{"city":1,"zip":""}"#,
            ".city: expected a string, got a number",
        ),
        ("address", r#"{"city":"a"}"#, ".zip: is required"),
        (
            "address",
            r#"{"city":"a","zip":"b","x":1}"#,
            r#": unknown property "x""#,
        ),
        (
            "address",
            r#"{"city":"a","zip":"b","se cret":1}"#,
            ": unknown property",
        ),
        (
            "address",
            r#"{"city":"a","zip":"b","a b":0.5}"#,
            r#"["a b"]: expected an integer, got a number"#,
        ),
        (
            "address",
            r#"{"city":"a","zip":"b","a b":9007199254740992}"#,
            r#"["a b"]: is outside the safe integer range"#,
        ),
        (
            "address",
            r#"{"city":"a","zip":"b","a b":-1e20}"#,
            r#"["a b"]: is outside the safe integer range"#,
        ),
        (
            "address",
            r#"{"city":"a","city":"b","zip":"c"}"#,
            ".city: is twice in the object",
        ),
        (
            "any",
            r#"{"a":[{"b":1,"b":2}]}"#,
            ".a[0].b: is twice in the object",
        ),
        (
            "scores",
            r#"{"se cret":"x"}"#,
            "[an unknown property]: expected a number, got a string",
        ),
        ("tags", r#"["ab","c"]"#, r#"[1]: does not meet "minLength""#),
        ("tags", r#"["ab",null]"#, "[1]: expected a string, got null"),
        ("tags", "[]", r#": has fewer items than "minItems""#),
        (
            "tags",
            r#"["ab","ab","ab","ab"]"#,
            r#": has more items than "maxItems""#,
        ),
        ("tags", "null", ": expected a list as JSON text"),
        ("tags", "5", ": expected a list as JSON text"),
        ("tags", r#""ab""#, ": expected a list as JSON text"),
        ("tags", "{}", ": expected a list as JSON text"),
        ("tags", "['ab']", ": expected a list as JSON text"),
        ("tags", r#"["ab",]"#, ": expected a list as JSON text"),
        ("tags", r#"["ab"] []"#, ": expected a list as JSON text"),
        (
            "address",
            r#"{city:"a"}"#,
            ": expected an object as JSON text",
        ),
        (
            "address",
            r#"{"city":NaN}"#,
            ": expected an object as JSON text",
        ),
        (
            "any",
            r#"{"a":"\ud800"}"#,
            ": expected an object as JSON text",
        ),
        (
            "links",
            r#"["todo_00000000000000000001"]"#,
            r#"[0]: expected an id of "event" (event_ and 20 characters), got one with the prefix "todo""#,
        ),
    ] {
        assert_eq!(
            put(&mut db, column, value),
            Err(format!("sales.todo.{column}{text}")),
            "{value}"
        );
    }
    // Only an int() part has the safe range.
    assert_eq!(put(&mut db, "scores", r#"{"a":1e20}"#), Ok(1));
    let deep = |levels: usize| format!(r#"{{"a":{}{}}}"#, "[".repeat(levels), "]".repeat(levels));
    assert_eq!(put(&mut db, "any", &deep(126)), Ok(1));
    assert_eq!(
        put(&mut db, "any", &deep(127)),
        Err("sales.todo.any: is nested deeper than 127 levels".into())
    );
    let long = (0..20).fold(r#"{"b":1,"b":2}"#.to_owned(), |inner, _| {
        format!(r#"{{"{}":{inner}}}"#, "a".repeat(63))
    });
    let text = put(&mut db, "any", &long).unwrap_err();
    assert!(
        text.len() < 1010 && text.ends_with("...: is twice in the object"),
        "{text}"
    );
    run(
        &mut db,
        r#"INSERT OR IGNORE INTO "sales.todo" (title, tags) VALUES ('skipped', '[]')"#,
    );
    // The text stays as written.
    let written = " { \"zip\" : \"b\", \"city\":\"a\" } ";
    assert_eq!(put(&mut db, "address", written), Ok(1));
    db.store
        .transaction(GUARD, |tx| {
            let found = exec(
                tx,
                r#"SELECT address FROM "sales.todo" WHERE address IS NOT NULL"#,
            )?;
            assert_eq!(found.rows, [[Scalar::Text(written.to_owned())]]);
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn a_nested_type_is_part_of_the_definition() {
    let project = Project::new();
    let mut db = project.open();
    let (service, definition) = nested(&mut db);
    db.close().unwrap();
    let mut db = project.open();
    let unchanged = |db: &mut Database, definition: &Definition| {
        db.store
            .transaction(GUARD, |tx| {
                let schema = SchemaStore::default().transaction();
                super::super::schema::defined(&schema, tx, &service, definition)
            })
            .unwrap()
    };
    assert!(unchanged(&mut db, &definition));
    let other =
        |from: &str, to: &str| rows_of("todo", &row_id_field("todo"), &fields().replace(from, to));
    let titled = other(r#""title":"Tag""#, r#""title":"Label""#);
    assert!(!unchanged(&mut db, &titled));
    try_define(&mut db, &service, &titled).unwrap();
    assert!(unchanged(&mut db, &titled));
    assert_eq!(
        try_define(&mut db, &service, &other(r#""zip":{"type":"string"}"#, r#""zip":{"type":"integer"}"#)),
        Err(r#"SQL request conflicts with stored data: table "sales.todo" exists: field "address" has another type or constraint; a change of columns is not supported yet"#.into())
    );
    // More than 32 KiB, with quotes, which the SQL doubles.
    let values = vec![format!("\"{}\"", "'".repeat(100)); 4000].join(",");
    let large = rows_of(
        "large",
        &row_id_field("large"),
        &format!(r#","a":{{"type":"array","items":{{"type":"string","enum":[{values}]}}}}"#),
    );
    try_define(&mut db, &service, &large).unwrap();
    db.close().unwrap();
    let mut db = project.open();
    run(&mut db, r#"SELECT id FROM "sales.large""#);
    db.close().unwrap();
}

#[test]
fn a_column_of_a_list_or_an_object_is_json_in_a_result() {
    let project = Project::new();
    let mut db = project.open();
    nested(&mut db);
    assert_eq!(put(&mut db, "tags", r#"["ab"]"#), Ok(1));
    let todo = r#""sales.todo""#;
    for (sql, json) in [
        (
            format!("SELECT tags, address, title, n FROM {todo}"),
            vec![true, true, false, false],
        ),
        (format!("SELECT tags AS t FROM {todo}"), vec![true]),
        (
            format!("SELECT a.tags, b.id FROM {todo} a JOIN {todo} b ON a.id = b.id"),
            vec![true, false],
        ),
        (
            format!("SELECT x FROM (SELECT tags AS x FROM {todo})"),
            vec![true],
        ),
        (
            format!("WITH c AS (SELECT tags FROM {todo}) SELECT tags FROM c"),
            vec![true],
        ),
        (
            format!("SELECT tags FROM {todo} UNION ALL SELECT title FROM {todo}"),
            vec![true],
        ),
        (
            format!("SELECT title AS tags FROM {todo} UNION ALL SELECT tags FROM {todo}"),
            vec![false],
        ),
        (format!("SELECT (SELECT tags FROM {todo}) AS s"), vec![true]),
        // In a nested compound query the last arm decides.
        (
            format!(
                "SELECT x FROM (SELECT tags AS x FROM {todo} UNION ALL SELECT title FROM {todo})"
            ),
            vec![false],
        ),
        (
            format!(
                "SELECT x FROM (SELECT title AS x FROM {todo} UNION ALL SELECT tags FROM {todo})"
            ),
            vec![true],
        ),
        (
            format!(
                "SELECT (SELECT tags FROM {todo} UNION ALL SELECT title FROM {todo} LIMIT 1) AS s"
            ),
            vec![false],
        ),
        (
            format!(
                "SELECT (SELECT title FROM {todo} UNION ALL SELECT tags FROM {todo} LIMIT 1) AS s"
            ),
            vec![true],
        ),
        (
            format!(
                "WITH c AS (SELECT tags AS x FROM {todo} UNION ALL SELECT title FROM {todo}) SELECT x FROM c"
            ),
            vec![false],
        ),
        (
            format!(
                "WITH c AS (SELECT title AS x FROM {todo} UNION ALL SELECT tags FROM {todo}) SELECT x FROM c"
            ),
            vec![true],
        ),
        (
            format!(
                "WITH RECURSIVE c(x, k) AS (SELECT tags, 0 FROM {todo} UNION ALL SELECT title, k + 1 FROM c, {todo} WHERE k < 1) SELECT x FROM c"
            ),
            vec![false],
        ),
        (
            format!(
                "WITH RECURSIVE c(x, k) AS (SELECT title, 0 FROM {todo} UNION ALL SELECT tags, k + 1 FROM c, {todo} WHERE k < 1) SELECT x FROM c"
            ),
            vec![true],
        ),
        (
            format!("UPDATE {todo} SET n = 1 RETURNING tags, n"),
            vec![true, false],
        ),
        (
            format!(
                "SELECT json(tags) a, tags -> 0 b, max(tags) c, coalesce(tags, '[]') d FROM {todo}"
            ),
            vec![false; 4],
        ),
        (
            format!("SELECT json_object('a', address) a, +tags b FROM {todo}"),
            vec![false, false],
        ),
    ] {
        db.store
            .transaction(GUARD, |tx| {
                let result = exec(tx, &sql)?;
                let found: Vec<_> = result.columns.iter().map(|c| c.json).collect();
                assert_eq!(found, json, "{sql}");
                let batch = execute_batch_checked(tx, &[statement(&sql, vec![])])
                    .map_err(QueryError::into_sql)?;
                assert_eq!(batch[0].columns, result.columns, "{sql}");
                Ok(())
            })
            .unwrap();
    }
    db.store
        .transaction(GUARD, |tx| {
            let sql = format!("SELECT tags, address FROM {todo} UNION ALL SELECT 1, 'x'");
            let query = Query::try_from(exec(tx, &sql)?).unwrap();
            let cells: Vec<_> = query.rows.into_iter().map(|row| row.0).collect();
            let json = |value: &str| Cell::Json {
                value: value.to_owned(),
            };
            assert_eq!(cells[0], [json(r#"["ab"]"#), Cell::Null {}]);
            assert!(matches!(&cells[1][0], Cell::Integer { .. }), "{cells:?}");
            assert_eq!(cells[1][1], json("x"));
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}
