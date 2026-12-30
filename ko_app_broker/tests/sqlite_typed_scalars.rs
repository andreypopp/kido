#![allow(clippy::unwrap_used)]

use std::{
    hint::black_box,
    sync::{Arc, Mutex},
    time::Instant,
};

use ko_sys::clock::thread_cpu_time;
use rusqlite::functions::FunctionFlags;
use rusqlite::{Connection, Statement, params_from_iter, types::Value, types::ValueRef};

/// Name, type and collation. The broker does not allow `folded` (NOCASE).
const COLUMNS: [(&str, &str, &str); 7] = [
    ("label", "TEXT", "BINARY"),
    ("note", "TEXT", "BINARY"),
    ("amount", "INTEGER", "BINARY"),
    ("qty", "INTEGER", "BINARY"),
    ("flag", "INT", "BINARY"),
    ("score", "REAL", "BINARY"),
    ("folded", "TEXT", "NOCASE"),
];
const SCORE: usize = 5;
const FOLDED: usize = 6;

#[derive(Clone, Debug, PartialEq)]
enum Cell {
    Null,
    Integer(i64),
    Real(u64),
    Text(Vec<u8>),
    Blob(Vec<u8>),
}

impl From<ValueRef<'_>> for Cell {
    fn from(value: ValueRef<'_>) -> Self {
        match value {
            ValueRef::Null => Self::Null,
            ValueRef::Integer(n) => Self::Integer(n),
            ValueRef::Real(n) => Self::Real(n.to_bits()),
            ValueRef::Text(bytes) => Self::Text(bytes.to_vec()),
            ValueRef::Blob(bytes) => Self::Blob(bytes.to_vec()),
        }
    }
}

/// `None` is no row.
type Outcome = Result<Option<Vec<Cell>>, i32>;

#[derive(Clone, Copy, Debug)]
enum Form {
    Table,
    TypedRow,
    BareCast,
}

fn code(error: rusqlite::Error) -> i32 {
    match error {
        rusqlite::Error::SqliteFailure(error, _) => error.extended_code,
        rusqlite::Error::SqlInputError { error, .. } => error.extended_code,
        error => panic_with(error),
    }
}

#[allow(clippy::panic)]
fn panic_with(error: rusqlite::Error) -> ! {
    panic!("not an SQLite error: {error}")
}

/// Replaces each column name outside a string literal.
fn substitute(expr: &str, replace: impl Fn(usize) -> String) -> String {
    let mut out = String::new();
    for (part, text) in expr.split('\'').enumerate() {
        if part > 0 {
            out.push('\'');
        }
        if part % 2 == 1 {
            out.push_str(text);
            continue;
        }
        for token in
            text.split_inclusive(|c: char| !(c.is_ascii_alphanumeric() || "_?$".contains(c)))
        {
            let word = token.trim_end_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '_'));
            match COLUMNS.iter().position(|column| column.0 == word) {
                Some(i) => {
                    out.push_str(&replace(i));
                    out.push_str(&token[word.len()..]);
                }
                None => out.push_str(token),
            }
        }
    }
    out
}

fn typed_row(used: &[usize], source: impl Fn(usize) -> String) -> String {
    let columns = used
        .iter()
        .enumerate()
        .map(|(position, &i)| {
            let (name, ty, collation) = COLUMNS[i];
            format!(
                "CAST({} AS {ty}) COLLATE {collation} AS {name}",
                source(position)
            )
        })
        .collect::<Vec<_>>();
    columns.join(", ")
}

fn sql(form: Form, exprs: &str) -> String {
    let all: [usize; 7] = std::array::from_fn(|i| i);
    match form {
        Form::Table => format!("SELECT {exprs} FROM t WHERE rowkey = ?9"),
        Form::TypedRow => format!(
            "SELECT {exprs} FROM (SELECT {}) AS t",
            typed_row(&all, |i| format!("?{}", i + 1))
        ),
        Form::BareCast => format!(
            "SELECT {}",
            substitute(exprs, |i| format!("CAST(?{} AS {})", i + 1, COLUMNS[i].1))
        ),
    }
}

/// `values` is the seven columns, `?8`, the row key `?9`, then a joined row.
fn evaluate(statement: &mut Result<Statement<'_>, i32>, values: &[Value]) -> Outcome {
    let statement = statement.as_mut().map_err(|error| *error)?;
    let columns = statement.column_count();
    for i in 1..=statement.parameter_count() {
        statement.raw_bind_parameter(i, &values[i - 1]).unwrap();
    }
    let mut rows = statement.raw_query();
    let row = rows.next().map_err(code)?;
    Ok(row.map(|row| {
        (0..columns)
            .map(|i| Cell::from(row.get_ref(i).unwrap()))
            .collect()
    }))
}

fn text(value: &str) -> Value {
    Value::Text(value.into())
}

fn nullable<T>(values: impl IntoIterator<Item = T>, make: impl Fn(T) -> Value) -> Vec<Value> {
    std::iter::once(Value::Null)
        .chain(values.into_iter().map(make))
        .collect()
}

fn rows() -> Vec<Vec<Value>> {
    let texts = nullable(
        [
            "",
            "a",
            "A",
            "a ",
            "alpha",
            "5",
            "5.0",
            " 5",
            "05",
            "1e0",
            "Ü",
            "ü",
            "a\0b",
            r#"{"x":1}"#,
            r#"{"x":[1,"a"]}"#,
            "{bad",
        ],
        text,
    );
    let max_safe = 9_007_199_254_740_991;
    let integers = nullable([0, 1, 5, -3, max_safe, i64::MIN, i64::MAX], Value::Integer);
    let flags = nullable([0, 1], Value::Integer);
    let reals = nullable([5.0, 0.5, -0.0, 1e300, f64::INFINITY], Value::Real);
    let mut extras = texts.clone();
    extras.extend([
        Value::Integer(5),
        Value::Integer(i64::MIN),
        Value::Real(5.0),
    ]);
    let at = |values: &[Value], n: usize| values[n % values.len()].clone();
    let cycled = (0..3 * texts.len()).map(|i| {
        vec![
            at(&texts, i),
            at(&texts, 5 * i + i / texts.len() + 1),
            at(&integers, i + i / texts.len()),
            at(&integers, 3 * i + 2),
            at(&flags, i / 2),
            at(&reals, i + i / 8),
            at(&texts, 7 * i + 3),
        ]
    });
    // Pairs that are equal only under an affinity or a collation.
    let close = [
        ("a", "A", 5),
        ("A", "a", 5),
        ("a ", "a", 0),
        ("5", "5", 5),
        ("5.0", "5", 5),
        (" 5", "05", 5),
        ("1e0", "1", 1),
    ]
    .map(|(label, note, number)| {
        vec![
            text(label),
            text(note),
            Value::Integer(number),
            Value::Integer(number),
            Value::Integer(1),
            Value::Real(number as f64),
            text(note),
        ]
    });
    cycled
        .chain(close)
        .enumerate()
        .map(|(i, mut row)| {
            row.push(at(&extras, 3 * i));
            row.push(Value::Integer(i64::try_from(i).unwrap()));
            row
        })
        .collect()
}

/// The typed row binds a REAL input as the STRICT table stores it: -0.0 as 0.0.
fn stored(row: &[Value]) -> Vec<Value> {
    let mut row = row.to_vec();
    if matches!(row[SCORE], Value::Real(n) if n == 0.0) {
        row[SCORE] = Value::Real(0.0);
    }
    row
}

const PER_COLUMN: &str = "\
    @;@ IS NULL;@ IS NOT NULL;@ IS 5;@ IS NOT 'a';@ IS ?8;@ IS DISTINCT FROM ?8;@ = ?8;\
    ?8 = @;@ < ?8;?8 < @;+@;-@;+@ = '5';'5' = +@;+@ = 5;-@ = -5;-@ = '-5';\
    CAST(@ AS TEXT) = 5;5 = CAST(@ AS TEXT);CAST(@ AS INTEGER) = '5';\
    CAST(@ AS NUMERIC) = '5';CAST(@ AS REAL) = '5';CAST(@ AS BLOB) = @;+@ = folded;\
    folded = +@;+@ = amount;CAST(@ AS TEXT) = folded;@ IN ('5');@ IN (5);@ IN ('a', NULL);\
    @ IN (5, '5.0', 'alpha');@ NOT IN (?8, 1);+@ IN ('5', 'A');'5' IN (@);5 IN (@, 'a');\
    'A' IN (@);'a' NOT IN (@, NULL);?8 IN (@);@ BETWEEN '0' AND '9';@ NOT BETWEEN 0 AND 5;\
    5 BETWEEN @ AND 'z';'5' NOT BETWEEN 0 AND @;\
    CASE @ WHEN '5' THEN 1 WHEN 5 THEN 2 WHEN 'A' THEN 3 ELSE 4 END;\
    CASE '5' WHEN @ THEN 1 ELSE 0 END;CASE WHEN @ THEN 1 ELSE 0 END;iif(@, @, 'no');\
    coalesce(@, ?8, 'z');ifnull(@, 0);nullif(@, '5');nullif(5, @);nullif('A', @);\
    @ LIKE 'a%';@ NOT LIKE '%!%5' ESCAPE '!';@ GLOB 'a*';'alpha' LIKE @;@ LIKE ?8;\
    min(@, '5');max(5, @);typeof(@);length(@);hex(@);lower(@);upper(@);trim(@);\
    substr(@, 1, 2);substr(@, -2);instr(@, 'a');replace(@, 'a', 'b');round(@);round(@, 1);\
    abs(@);char(@);@ || 'x';@ + 1;@ - 1;@ * 3;@ * 9223372036854775807;@ / 0;@ % 0;@ / 2;\
    @ % 3;@ & 3;@ | 1;@ << 2;@ >> 1;~@;NOT @;@ AND NULL;@ OR NULL;@ AND ?8;json(@);\
    json_extract(@, '$.x');@ -> '$.x';@ ->> '$.x';@ -> '$';json_array(@);\
    json_object('k', @);json_array(json(@));json_object('k', json_extract(@, '$.x'));\
    json_array(@ -> '$');json_array(@ ->> '$.x');json_array(coalesce(json(@), 1));\
    json_array(CASE WHEN 1 THEN json(@) END)";

const PER_PAIR: &str = "\
    @ = #;@ < #;@ IS #;min(@, #);max(@, #);+@ = #;@ IN (#);@ IN (#, 'x');\
    @ BETWEEN # AND 'b';'a' BETWEEN @ AND #;@ NOT BETWEEN 5 AND #;\
    CASE @ WHEN # THEN 1 ELSE 0 END;coalesce(@, #) = 'a';nullif(@, #);@ || #";

const PER_TEXT_PAIR: &str = "\
    @ COLLATE ~ = #;@ = # COLLATE ~;@ < # COLLATE ~;(@ COLLATE ~ || '') = #;\
    @ = (# COLLATE ~ || '');@ || (# COLLATE ~) = 'A';@ = 'A' COLLATE ~;'A' COLLATE ~ = @;\
    +(@ COLLATE ~) = #;CAST(@ COLLATE ~ AS TEXT) = #;@ COLLATE ~ COLLATE BINARY = #;\
    @ COLLATE ~ IN (#);@ IN (# COLLATE ~);@ COLLATE ~ BETWEEN # AND 'b';min(@ COLLATE ~, #);\
    max(@, # COLLATE ~);nullif(@, # COLLATE ~)";

const OTHER: &str = "\
    (label, amount) = ('a', 5);(label, amount) < ('a', 5);('a', 5) = (label, amount);\
    (folded, qty) = (label, amount);(label, amount) = (folded, qty);\
    (label, amount) IS (note, qty);(amount, label) > ('5', 5);flag AND amount;flag OR label;\
    NOT (flag AND NULL);amount > 0 AND label = 'a' OR flag;\
    CASE WHEN label = '{bad' THEN 0 ELSE json_extract(label, '$.x') END;\
    CASE WHEN amount = -9223372036854775808 THEN 0 ELSE abs(amount) END;\
    iif(amount IS NULL, abs(-9223372036854775808), 1);\
    iif(0, abs(-9223372036854775808), amount);coalesce(amount, abs(-9223372036854775808));\
    flag AND abs(-9223372036854775808);0 AND abs(-9223372036854775808);\
    1 OR abs(-9223372036854775808);iif(flag, abs(?8), 0);\
    CASE WHEN flag THEN json(?8) ELSE 2 END;coalesce(label, json('{bad'));\
    coalesce(?8, json_extract('{bad', '$'));iif(?8 IS NULL, json('{bad'), 1);\
    CASE WHEN label IS NULL THEN 1 WHEN json('{bad') THEN 2 END";

fn expressions() -> Vec<String> {
    let mut exprs = Vec::new();
    for column in COLUMNS {
        exprs.extend(PER_COLUMN.split(';').map(|e| e.replace('@', column.0)));
        for literal in [
            "NULL", "'5'", "'5.0'", "' 5'", "'a'", "'A'", "1", "5", "5.0",
        ] {
            for op in ["=", "<"] {
                exprs.push(format!("{} {op} {literal}", column.0));
                exprs.push(format!("{literal} {op} {}", column.0));
            }
        }
    }
    for (a, _, _) in COLUMNS {
        for (b, _, _) in COLUMNS.iter().filter(|b| b.0 != a) {
            exprs.extend(
                PER_PAIR
                    .split(';')
                    .map(|e| e.replace('@', a).replace('#', b)),
            );
        }
    }
    for a in ["label", "note", "folded", "amount"] {
        for b in ["label", "folded"] {
            for collation in ["NOCASE", "BINARY", "RTRIM"] {
                exprs.extend(
                    PER_TEXT_PAIR
                        .split(';')
                        .map(|e| e.replace('~', collation).replace('@', a).replace('#', b)),
                );
            }
        }
    }
    exprs.extend(OTHER.split(';').map(str::to_owned));
    exprs
}

/// `t` holds all rows. `o` and `c` hold one row each.
fn database(rows: &[Vec<Value>]) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    let columns = COLUMNS
        .map(|(name, ty, collation)| format!("{name} {ty} COLLATE {collation}"))
        .join(", ");
    for table in ["t", "o", "c"] {
        db.execute_batch(&format!(
            "CREATE TABLE {table} (rowkey INTEGER PRIMARY KEY, {columns}) STRICT"
        ))
        .unwrap();
    }
    for row in rows {
        insert(&db, "t", row);
    }
    db
}

fn insert(db: &Connection, table: &str, row: &[Value]) {
    db.prepare_cached(&format!(
        "INSERT INTO {table} VALUES (?1,?2,?3,?4,?5,?6,?7,?8)"
    ))
    .unwrap()
    .execute(params_from_iter(
        std::iter::once(&row[8]).chain(&row[..COLUMNS.len()]),
    ))
    .unwrap();
}

fn replace_row(db: &Connection, table: &str, row: &[Value]) {
    db.execute_batch(&format!("DELETE FROM {table}")).unwrap();
    insert(db, table, row);
}

const PAIR: &str = "\
    o.label = c.label;o.label = c.folded;c.folded = o.label;o.amount = c.label;\
    c.label = o.amount;o.amount < c.qty;o.folded IN (c.note);o.note = c.note COLLATE NOCASE;\
    o.label IS c.label;o.flag AND c.flag;min(o.folded, c.label);coalesce(o.label, c.note);\
    coalesce(o.amount, c.label);coalesce(c.folded, o.label) = 'a';c.amount IS NULL;\
    typeof(c.label)";

const FILTERS: &str = "\
    NULL;0;0.5;'0';'1x';TRUE;flag;amount;note;score;?8;label = 'a';label IS NOT '{bad';\
    amount IS NOT -9223372036854775808;json_extract(label, '$.x');abs(amount);\
    abs(-9223372036854775808);json('{bad')";

const PROJECTIONS: &str = "\
    label, amount;json_extract(label, '$.x');abs(amount);abs(-9223372036854775808);\
    json('{bad')";

/// Joined typed rows and a filtered typed row against one-row STRICT tables.
fn join_and_filter(db: &Connection, rows: &[Vec<Value>]) {
    let all: [usize; 7] = std::array::from_fn(|i| i);
    let typed = |first: usize| {
        format!(
            "(SELECT {})",
            typed_row(&all, |i| format!("?{}", i + first))
        )
    };
    let prepare = |sql: String| db.prepare(&sql).map_err(code);
    let mut pair_mismatches = Vec::new();
    let mut filter_mismatches = Vec::new();
    let mut excluded = 0;
    let mut filter_errors = 0;
    for (i, row) in rows.iter().enumerate() {
        let other = &rows[(i * 7 + 3) % rows.len()];
        replace_row(db, "o", row);
        replace_row(db, "c", other);
        let row = &stored(row);
        let other = &stored(other);
        let mut values = row.clone();
        values.extend_from_slice(&other[..COLUMNS.len()]);
        let mut unmatched = row.clone();
        unmatched.resize(values.len(), Value::Null);
        for expr in PAIR.split(';') {
            for (from, values) in [("o, c", &values), ("o LEFT JOIN c ON 0", &unmatched)] {
                let control = evaluate(&mut prepare(format!("SELECT {expr} FROM {from}")), values);
                let sql = format!("SELECT {expr} FROM {} AS o, {} AS c", typed(1), typed(10));
                if evaluate(&mut prepare(sql), values) != control {
                    pair_mismatches.push((expr, from));
                }
            }
        }
        for filter in FILTERS.split(';') {
            for projection in PROJECTIONS.split(';') {
                let sql = format!("SELECT {projection} FROM o AS t WHERE ({filter})");
                let control = evaluate(&mut prepare(sql), row);
                excluded += usize::from(control == Ok(None));
                filter_errors += usize::from(control.is_err());
                let sql = format!(
                    "SELECT {projection} FROM {} AS t WHERE ({filter})",
                    typed(1)
                );
                if evaluate(&mut prepare(sql), row) != control {
                    filter_mismatches.push((filter, projection));
                }
            }
        }
    }
    assert!(excluded > 0 && filter_errors > 0);
    assert_eq!(pair_mismatches, []);
    assert_eq!(filter_mismatches, []);
}

/// Without a collation on the column, an explicit collation on the other operand wins.
const EXPECTED_BARE_CAST: &[&str] = &[
    "note IN (label COLLATE NOCASE)",
    "max(note, label COLLATE NOCASE)",
    "nullif(note, label COLLATE NOCASE)",
    "note IN (label COLLATE RTRIM)",
    "max(note, label COLLATE RTRIM)",
    "nullif(note, label COLLATE RTRIM)",
];

#[test]
fn typed_row_matches_strict_table() {
    assert_eq!(rusqlite::version(), "3.53.2");
    let rows = rows();
    let typed = rows.iter().map(|row| stored(row)).collect::<Vec<_>>();
    let db = database(&rows);
    let mut exprs = expressions();
    exprs.extend(["(flag)", "((flag))", "flag COLLATE BINARY"].map(str::to_owned));
    let prepare = |form, exprs: &str| db.prepare(&sql(form, exprs)).map_err(code);
    let differs = |form, expr: &str, control: &[Outcome]| {
        let mut statement = prepare(form, expr);
        typed
            .iter()
            .zip(control)
            .position(|(row, expected)| evaluate(&mut statement, row) != *expected)
    };

    let mut mismatches = Vec::new();
    let mut bare_cast = Vec::new();
    let mut booleans = Vec::new();
    let mut clean = Vec::new();
    for expr in &exprs {
        let mut table = prepare(Form::Table, expr);
        if table.as_ref().unwrap().columns()[0].decl_type() == Some("INT") {
            booleans.push(expr.as_str());
        }
        let control = rows
            .iter()
            .map(|row| evaluate(&mut table, row))
            .collect::<Vec<_>>();
        if let Some(i) = differs(Form::TypedRow, expr, &control) {
            let actual = evaluate(&mut prepare(Form::TypedRow, expr), &typed[i]);
            mismatches.push((expr, rows[i].clone(), control[i].clone(), actual));
        }
        let broker =
            substitute(expr, |i| if i < FOLDED { COLUMNS[i].0 } else { "" }.into()) == *expr;
        if broker && differs(Form::BareCast, expr, &control).is_some() {
            bare_cast.push(expr.as_str());
        }
        if control.iter().all(Result::is_ok) {
            clean.push((expr.as_str(), control));
        }
    }
    assert_eq!(mismatches, []);
    assert_eq!(bare_cast, EXPECTED_BARE_CAST);
    assert_eq!(booleans, ["flag", "(flag)", "((flag))"]);

    for chunk in clean.chunks(200) {
        let list = chunk.iter().map(|c| c.0).collect::<Vec<_>>().join(", ");
        for form in [Form::Table, Form::TypedRow] {
            let mut statement = prepare(form, &list);
            for (i, row) in typed.iter().enumerate() {
                let together = evaluate(&mut statement, row).unwrap().unwrap();
                for ((expr, alone), cell) in chunk.iter().zip(&together) {
                    assert_eq!(
                        alone[i].as_ref().unwrap().as_ref().unwrap().first(),
                        Some(cell),
                        "{form:?} {expr} in one statement, row {row:?}"
                    );
                }
            }
        }
    }

    // Without the normalization the sign of -0.0 stays.
    let raw = rows
        .iter()
        .find(|row| matches!(row[SCORE], Value::Real(n) if n.to_bits() == (-0.0_f64).to_bits()))
        .unwrap();
    let score = |form, row| evaluate(&mut prepare(form, "score"), row);
    let real = |n: f64| Ok(Some(vec![Cell::Real(n.to_bits())]));
    assert_eq!(score(Form::Table, raw), real(0.0));
    assert_eq!(score(Form::TypedRow, raw), real(-0.0));

    for (name, ty, _) in COLUMNS {
        let decl = |form| {
            prepare(form, name).unwrap().columns()[0]
                .decl_type()
                .map(str::to_owned)
        };
        assert_eq!(decl(Form::Table).as_deref(), Some(ty));
        assert_eq!(decl(Form::TypedRow), None);
    }
    let rowid = |form| prepare(form, "rowid").map(|_| ());
    assert_eq!(rowid(Form::Table), Ok(()));
    assert_eq!(rowid(Form::TypedRow), Err(rusqlite::ffi::SQLITE_ERROR));
    join_and_filter(&db, &rows);
}

/// The bits of a REAL that a trigger gets and that a SELECT reads.
#[test]
fn real_bits_in_triggers_and_reads() {
    let db = Connection::open_in_memory().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    db.create_scalar_function("seen", 1, FunctionFlags::SQLITE_UTF8, move |ctx| {
        sink.lock().unwrap().push(Cell::from(ctx.get_raw(0)));
        Ok(0)
    })
    .unwrap();
    db.execute_batch(
        "CREATE TABLE r (id INTEGER PRIMARY KEY, score REAL) STRICT;
         CREATE TRIGGER i AFTER INSERT ON r BEGIN SELECT seen(NEW.score); END;
         CREATE TRIGGER u AFTER UPDATE ON r BEGIN SELECT seen(OLD.score), seen(NEW.score); END",
    )
    .unwrap();
    let real = |n: f64| Cell::Real(n.to_bits());
    let mut actual = Vec::new();
    for value in [
        Value::Real(-0.0),
        Value::Integer(5),
        Value::Real(0.0),
        Value::Real(5.0),
    ] {
        for sql in [
            "INSERT OR REPLACE INTO r VALUES (1, ?1)",
            "UPDATE r SET score = ?1",
        ] {
            db.execute(sql, [&value]).unwrap();
            let read = db
                .query_row("SELECT score FROM r", [], |row| {
                    Ok(Cell::from(row.get_ref(0)?))
                })
                .unwrap();
            actual.push((std::mem::take(&mut *seen.lock().unwrap()), read));
        }
    }
    // The trigger and the read both get 0.0 for a bound -0.0.
    let expected = [0.0, 5.0, 0.0, 5.0]
        .iter()
        .flat_map(|&n| [(vec![real(n)], real(n)), (vec![real(n), real(n)], real(n))])
        .collect::<Vec<_>>();
    assert_eq!(actual, expected);
    // No write of a zero with a sign keeps the sign.
    for zero in ["-0.0", "round(-0.1)", "0.0 * -1"] {
        for sql in [
            format!("INSERT OR REPLACE INTO r VALUES (1, {zero})"),
            format!("UPDATE r SET score = {zero}"),
        ] {
            db.execute_batch(&sql).unwrap();
            let read = db
                .query_row("SELECT score FROM r", [], |row| {
                    Ok(Cell::from(row.get_ref(0)?))
                })
                .unwrap();
            let seen = std::mem::take(&mut *seen.lock().unwrap());
            assert_eq!(read, Cell::Real(0), "{sql}");
            assert!(seen.iter().all(|cell| *cell == read), "{sql}: {seen:?}");
        }
    }
}

/// The construct, its source, and the type that carries its affinity into the typed row.
const CONSTRUCTS: &[(&str, &str, Option<&str>)] = &[
    ("(SELECT amount FROM o)", "o", Some("INTEGER")),
    ("(SELECT label FROM o)", "o", Some("TEXT")),
    (
        "(SELECT x FROM (SELECT amount AS x FROM o))",
        "o",
        Some("INTEGER"),
    ),
    ("(SELECT amount FROM o WHERE 0)", "o", Some("INTEGER")),
    ("(SELECT max(amount) FROM o)", "o", None),
    ("(SELECT amount + 0 FROM o)", "o", None),
    ("max(amount)", "o", None),
    ("count(*)", "o", None),
    ("sum(amount)", "o", None),
    ("min(label)", "o", None),
    ("EXISTS (SELECT 1 FROM o WHERE amount > 0)", "o", None),
    ("5 IN (SELECT amount FROM o)", "o", None),
    ("x", "(SELECT amount AS x FROM o)", Some("INTEGER")),
    ("x", "(SELECT label AS x FROM o)", Some("TEXT")),
    ("x", "(SELECT amount + 0 AS x FROM o)", None),
    ("x", "(SELECT max(amount) AS x FROM o)", None),
];

const AROUND: &[&str] = &[
    "@",
    "@ = '5'",
    "'5' = @",
    "@ = 5",
    "@ < '10'",
    "@ IN ('5')",
    "@ BETWEEN '1' AND '9'",
    "CASE @ WHEN '5' THEN 1 ELSE 0 END",
    "typeof(@)",
    "@ || ''",
];

#[test]
fn input_column_replaces_construct() {
    let rows = rows();
    let db = database(&[]);
    let query = |sql: &str, values: &[Value]| evaluate(&mut db.prepare(sql).map_err(code), values);
    let mut mismatches = Vec::new();
    for row in &rows {
        replace_row(&db, "o", row);
        for &(construct, from, affinity) in CONSTRUCTS {
            let value = query(&format!("SELECT {construct} FROM {from}"), &[])
                .unwrap()
                .unwrap();
            let value = match &value[0] {
                Cell::Null => Value::Null,
                Cell::Integer(n) => Value::Integer(*n),
                Cell::Real(bits) => Value::Real(f64::from_bits(*bits)),
                Cell::Text(bytes) => text(std::str::from_utf8(bytes).unwrap()),
                Cell::Blob(bytes) => Value::Blob(bytes.clone()),
            };
            let input = affinity.map_or("?1".to_owned(), |ty| format!("CAST(?1 AS {ty})"));
            for around in AROUND {
                let original = around.replace('@', &format!("({construct})"));
                let replaced = around.replace('@', "(x)");
                let control = query(&format!("SELECT {original} FROM {from}"), &[]);
                let candidate = query(
                    &format!("SELECT {replaced} FROM (SELECT {input} AS x) AS t"),
                    std::slice::from_ref(&value),
                );
                if control != candidate {
                    mismatches.push((construct, from, *around));
                }
            }
        }
    }
    assert_eq!(mismatches, []);
}

const SAMPLES: usize = 7;
const ROWS_PER_SAMPLE: usize = 16_384;
const BATCH: usize = 512;

fn median(mut run: impl FnMut()) -> (f64, f64) {
    run();
    let samples = std::array::from_fn::<_, SAMPLES, _>(|_| {
        let wall = Instant::now();
        let cpu = thread_cpu_time();
        run();
        let cpu = thread_cpu_time().saturating_sub(cpu);
        (cpu.as_secs_f64(), wall.elapsed().as_secs_f64())
    });
    let mut cpu = samples.map(|s| s.0);
    let mut wall = samples.map(|s| s.1);
    cpu.sort_unstable_by(f64::total_cmp);
    wall.sort_unstable_by(f64::total_cmp);
    (cpu[SAMPLES / 2], wall[SAMPLES / 2])
}

#[allow(clippy::print_stdout, reason = "the benchmark prints its tables")]
fn report(case: &str, mode: &str, batch: usize, (cpu, wall): (f64, f64)) {
    let ns = 1e9 / ROWS_PER_SAMPLE as f64;
    println!(
        "{case},{mode},{batch},CPU {:.1} ns/row,wall {:.1} ns/row",
        cpu * ns,
        wall * ns
    );
}

fn drain(statement: &mut Statement<'_>, values: impl IntoIterator<Item = impl rusqlite::ToSql>) {
    for (i, value) in values.into_iter().enumerate() {
        statement.raw_bind_parameter(i + 1, value).unwrap();
    }
    let columns = statement.column_count();
    let mut rows = statement.raw_query();
    while let Some(row) = rows.next().unwrap() {
        for i in 0..columns {
            black_box(row.get::<_, Value>(i).unwrap());
        }
    }
}

#[test]
#[ignore = "standalone release benchmark; run with --release -- --ignored --nocapture"]
#[allow(clippy::print_stdout, reason = "the benchmark prints its tables")]
fn typed_row_benchmark() {
    let rows = (0..BATCH)
        .map(|i| {
            let n = i64::try_from(i).unwrap();
            vec![
                text(["a", "A", "alpha", ""][i % 4]),
                text(&format!("{{\"x\":{n}}}")),
                Value::Integer(n % 17),
                Value::Integer(n % 5),
                Value::Integer(n % 2),
                Value::Real(0.5),
                text("Beta"),
                Value::Null,
                Value::Integer(n),
            ]
        })
        .collect::<Vec<_>>();
    let db = database(&rows);
    let cases: [(&str, &[usize], &str); 3] = [
        ("cheap", &[2], "amount + 1"),
        (
            "mixed",
            &[0, 1, 2, 3, 4],
            "label = 'a', amount * 2 + qty, coalesce(note, label), iif(flag, amount, 0), amount > qty",
        ),
        ("json", &[1], "json_extract(note, '$.x')"),
    ];
    println!("case,mode,batch_rows,CPU,wall");
    for (case, used, exprs) in cases {
        let values = format!(
            "({})",
            (0..used.len()).map(|_| "?").collect::<Vec<_>>().join(",")
        );
        let many = format!(
            "SELECT {exprs} FROM (SELECT {} FROM (VALUES {})) AS t",
            typed_row(used, |i| format!("column{}", i + 1)),
            vec![values; BATCH].join(",")
        );
        let typed = typed_row(used, |i| format!("?{}", i + 1));
        let bare = substitute(exprs, |i| {
            let position = used.iter().position(|&u| u == i).unwrap() + 1;
            format!("CAST(?{position} AS {})", COLUMNS[i].1)
        });
        let modes = [
            ("bare CAST", format!("SELECT {bare}")),
            (
                "typed row",
                format!("SELECT {exprs} FROM (SELECT {typed}) AS t"),
            ),
            (
                "keyed table",
                format!("SELECT {exprs} FROM t WHERE rowkey = ?1"),
            ),
            ("VALUES typed rows", many),
        ];
        let parameters = rows
            .iter()
            .map(|row| {
                let columns = used.iter().map(|&i| row[i].clone()).collect::<Vec<_>>();
                [columns, vec![row[8].clone()]]
            })
            .collect::<Vec<_>>();
        let all = |sql: &str, parameters: Vec<&Value>| {
            db.prepare(sql)
                .unwrap()
                .query_map(params_from_iter(parameters), |row| {
                    (0..row.as_ref().column_count())
                        .map(|i| row.get::<_, Value>(i))
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        let expected = parameters
            .iter()
            .flat_map(|p| all(&modes[2].1, p[1].iter().collect()))
            .collect::<Vec<_>>();
        assert_eq!(
            all(&modes[3].1, parameters.iter().flat_map(|p| &p[0]).collect()),
            expected,
            "{case} VALUES"
        );
        for (mode, sql) in &modes {
            db.flush_prepared_statement_cache();
            let prepare = median(|| {
                for _ in 0..64 {
                    black_box(db.prepare(sql).unwrap());
                }
            });
            println!(
                "{case},{mode},prepare,CPU {:.1} us,wall {:.1} us",
                prepare.0 * 1e6 / 64.0,
                prepare.1 * 1e6 / 64.0
            );
            let mut statement = db.prepare(sql).unwrap();
            if *mode == "VALUES typed rows" {
                let timing = median(|| {
                    for _ in 0..ROWS_PER_SAMPLE / BATCH {
                        drain(&mut statement, parameters.iter().flat_map(|p| &p[0]));
                    }
                });
                report(case, mode, BATCH, timing);
                continue;
            }
            for batch in [1, BATCH] {
                let timing = median(|| {
                    for chunk in parameters
                        .chunks_exact(batch)
                        .cycle()
                        .take(ROWS_PER_SAMPLE / batch)
                    {
                        for p in chunk {
                            drain(
                                &mut statement,
                                black_box(&p[usize::from(*mode == "keyed table")]),
                            );
                        }
                    }
                });
                report(case, mode, batch, timing);
            }
        }
    }
}

/// The affinity of a compound subquery: a derived column takes that of each arm's row.
#[test]
fn affinity_of_a_compound_subquery() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE c (i INTEGER, s TEXT) STRICT;
         INSERT INTO c VALUES (5, '5')",
    )
    .unwrap();
    let rows = |sql: String| {
        let mut statement = db.prepare(&sql).unwrap();
        let columns = statement.column_count();
        let mut rows = statement.query([]).unwrap();
        let mut all = Vec::new();
        while let Some(row) = rows.next().unwrap() {
            all.push(
                (0..columns)
                    .map(|column| Cell::from(row.get_ref(column).unwrap()))
                    .collect::<Vec<_>>(),
            );
        }
        all
    };
    let text = |text: &str| Cell::Text(text.into());
    let integer = [text("integer"), Cell::Integer(1), Cell::Integer(0)];
    let string = [text("text"), Cell::Integer(0), Cell::Integer(1)];
    for (first, second, derived) in [
        ("i", "s", [integer.clone(), string.clone()]),
        ("s", "i", [string.clone(), integer.clone()]),
    ] {
        let arms = format!("SELECT {first} AS x FROM c UNION ALL SELECT {second} FROM c");
        assert_eq!(
            rows(format!("SELECT typeof(x), x = 5, x = '5' FROM ({arms})")),
            derived,
            "{arms}"
        );
        assert_eq!(
            rows(format!("SELECT ({arms}) = 5, ({arms}) = '5'")),
            [[Cell::Integer(1), Cell::Integer(1)]],
            "{arms}"
        );
    }
}
