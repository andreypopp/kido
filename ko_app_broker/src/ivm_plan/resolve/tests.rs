use super::*;
use crate::ivm_plan::ColumnSpec;
use crate::ivm_plan::{Comparison, Test};

fn specs() -> [SourceSpec; 3] {
    let spec = |name: &str, columns: &[(&str, Kind, bool)]| SourceSpec {
        name: name.into(),
        primary_key: 0,
        columns: columns
            .iter()
            .map(|&(name, kind, nullable)| ColumnSpec {
                name: name.into(),
                kind,
                nullable,
            })
            .collect(),
    };
    [
        spec(
            "sales.order",
            &[
                ("id", Kind::Text, false),
                ("customerId", Kind::Text, false),
                ("amountCents", INTEGER, true),
                ("status", Kind::Text, false),
                ("done", Kind::Bool, false),
                ("dueAt", Kind::Text, true),
            ],
        ),
        spec(
            "sales.customer",
            &[
                ("id", Kind::Text, false),
                ("region", Kind::Text, false),
                ("name", Kind::Text, false),
            ],
        ),
        spec(
            "sales.reading",
            &[
                ("id", Kind::Text, false),
                ("tag", Kind::Text, false),
                ("x", Kind::Real, true),
            ],
        ),
    ]
}

fn operand(value: &Operand) -> String {
    match value {
        Operand::Parameter(index) => format!("${index}"),
        Operand::Null => "null".into(),
        Operand::Bool(value) => value.to_string(),
        Operand::Integer(value) => value.to_string(),
        Operand::Real(value) => format!("{:?}", value.get()),
        Operand::Text(value) => format!("'{value}'"),
    }
}

fn predicate(term: &Predicate<Atom<usize, Operand>>) -> String {
    let list = |terms: &[_], between| {
        let terms: Vec<_> = terms.iter().map(predicate).collect();
        format!("({})", terms.join(between))
    };
    match term {
        Predicate::And(terms) => list(terms, " and "),
        Predicate::Or(terms) => list(terms, " or "),
        Predicate::Atom(Atom { column, test }) => match test {
            Test::Null { negated: false } => format!("c{column} is null"),
            Test::Null { negated: true } => format!("c{column} is not null"),
            Test::In(values) => {
                let values: Vec<_> = values.iter().map(operand).collect();
                format!("c{column} in {}", values.join(","))
            }
            Test::Compare(comparison, value) => {
                let comparison = match comparison {
                    Comparison::Equal => "=",
                    Comparison::NotEqual => "!=",
                    Comparison::Less => "<",
                    Comparison::LessOrEqual => "<=",
                    Comparison::Greater => ">",
                    Comparison::GreaterOrEqual => ">=",
                };
                format!("c{column} {comparison} {}", operand(value))
            }
        },
    }
}

/// One node per part, `;` between them, then the sink.
pub(in crate::ivm_plan) fn render(plan: &Plan) -> String {
    let mut parts: Vec<String> = plan
        .nodes
        .iter()
        .map(|node| match node {
            &Node::Scan { source } => match plan.sources.get(source) {
                Some(crate::ivm_plan::logical::Relation::Each { .. }) => unreachable!(),
                Some(crate::ivm_plan::logical::Relation::Table(source)) => {
                    format!("scan t{} {:?}", source.schema, source.required)
                }
                Some(crate::ivm_plan::logical::Relation::Query(nested)) => {
                    format!("({})", render(&nested.plan))
                }
                None => panic!("no source: {source}"),
            },
            Node::Filter {
                input,
                predicate: term,
            } => {
                format!("filter n{input} {}", predicate(term))
            }
            Node::Join {
                kind,
                left,
                right,
                key,
                equal,
                terms,
                program,
            } => {
                let mut text = format!("{kind:?} join n{left} n{right}");
                if let Some((left, right)) = key {
                    text += &format!(" c{left}=c{right}");
                }
                for (left, right) in equal {
                    text += &format!(" and c{left}=c{right}");
                }
                for term in terms {
                    text += &format!(" and {}", predicate(term));
                }
                if let Some(program) = program {
                    let program = plan.programs.get(*program).unwrap();
                    text += &format!(" and {:?}", program.filter);
                }
                text
            }
            Node::Equal { input, equal } => format!("equal n{input} {equal:?}"),
            Node::Set { kind, inputs, .. } => format!("set {kind:?} {inputs:?}"),
            Node::Aggregate {
                input,
                keys,
                metrics,
                lists,
            } => {
                let lists = if lists.is_empty() {
                    String::new()
                } else {
                    format!(" {lists:?}")
                };
                format!("aggregate n{input} {keys:?} {metrics:?}{lists}")
            }
            Node::Map { input, columns } => format!("map n{input} {columns:?}"),
            Node::Distinct { input } => format!("distinct n{input}"),
            Node::Limit {
                input,
                keys,
                window,
            } => format!("limit n{input} {keys:?} {window:?}"),
            Node::Window { input, window } => format!("window n{input} {window:?}"),
            Node::Compute { input, program } => {
                let program = plan.programs.get(*program).unwrap();
                format!(
                    "compute n{input} {:?} {:?} {:?}",
                    program.expressions, program.filter, program.args
                )
            }
        })
        .collect();
    let order: Vec<_> = plan
        .sink
        .order
        .iter()
        .map(|term| {
            let direction = if term.descending { "desc" } else { "asc" };
            let nulls = if term.nulls_first { "first" } else { "last" };
            format!("c{} {direction} {nulls}", term.column)
        })
        .collect();
    let value = |value| match value {
        WindowValue::Constant(value) => value.to_string(),
        WindowValue::Parameter(index) => format!("${index}"),
    };
    let window = plan.sink.window.map_or(String::new(), |window| {
        format!(
            " limit {} offset {}",
            value(window.limit),
            value(window.offset)
        )
    });
    parts.push(format!(
        "sink {} by {}{window}",
        plan.sink.names.join(","),
        order.join(",")
    ));
    parts.join("; ")
}

fn accepted() -> Vec<(&'static str, Vec<ParameterKind>, &'static str)> {
    use ParameterKind::{Bool, Integer, Null, Real, Text};
    vec![
        (
            r#"SELECT id FROM "sales.order" ORDER BY id"#,
            vec![],
            r#"scan t0 [0]; map n0 [0]; sink id by c0 asc first"#,
        ),
        (
            r#"select * from "sales.customer" order by ID desc"#,
            vec![],
            r#"scan t1 [0, 1, 2]; map n0 [0, 1, 2]; sink id,region,name by c0 desc last"#,
        ),
        (
            r#"SELECT o.* FROM "sales.order" AS o WHERE o.status='it''s' AND amountCents>=2 ORDER BY dueAt NULLS LAST, id"#,
            vec![],
            r#"scan t0 [0, 1, 2, 3, 4, 5]; filter n0 c3 = 'it's'; filter n1 c2 >= 2; map n2 [0, 1, 2, 3, 4, 5]; sink id,customerId,amountCents,status,done,dueAt by c5 asc last,c0 asc first"#,
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE done=true OR status IN ('a',NULL) ORDER BY id"#,
            vec![],
            r#"scan t0 [0, 3, 4]; filter n0 (c2 = true or c1 in 'a',null); map n1 [0]; sink id by c0 asc first"#,
        ),
        (
            r#"SELECT o.id, c.name FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id WHERE c.region IS NOT NULL AND o.status!='x' ORDER BY o.id"#,
            vec![],
            r#"scan t0 [0, 1, 3]; filter n0 c2 != 'x'; scan t1 [0, 1, 2]; filter n2 c1 is not null; Inner join n1 n3 c1=c0; map n4 [0, 5]; sink id,name by c0 asc first"#,
        ),
        (
            r#"SELECT o.id FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON c.id=o.customerId WHERE c.region IS NULL AND o.status<'x' ORDER BY o.id"#,
            vec![],
            r#"scan t0 [0, 1, 3]; filter n0 c2 < 'x'; scan t1 [0, 1]; Left join n1 n2 c1=c0; filter n3 c4 is null; map n4 [0]; sink id by c0 asc first"#,
        ),
        (
            r#"SELECT o.id FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id LEFT OUTER JOIN "sales.order" AS p ON p.id=o.id ORDER BY o.id, c.id, p.id"#,
            vec![],
            r#"scan t0 [0, 1]; scan t1 [0]; scan t0 [0]; Inner join n0 n1 c1=c0; Left join n3 n2 c0=c0; map n4 [0, 2, 3]; sink id by c0 asc first,c1 asc first,c2 asc first"#,
        ),
        (
            r#"SELECT status, count(*), count(amountCents) AS n, sum(amountCents) AS total, min(dueAt), max(dueAt) AS last_due FROM "sales.order" GROUP BY status HAVING sum(amountCents)>1 AND min(amountCents)<=9 ORDER BY count(amountCents) DESC, status"#,
            vec![],
            r#"scan t0 [0, 2, 3, 5]; aggregate n0 [2] [Count(1), Sum(1), Extreme(Min, 3), Extreme(Max, 3), Extreme(Min, 1)]; filter n1 c3 > 1; filter n2 c6 <= 9; map n3 [0, 1, 2, 3, 4, 5]; sink status,count(*),n,total,min(dueAt),last_due by c2 desc last,c0 asc first"#,
        ),
        (
            r#"SELECT count(*) AS n FROM "sales.order" HAVING n>0"#,
            vec![],
            r#"scan t0 [0]; aggregate n0 [] []; filter n1 c0 > 0; map n2 [0]; sink n by "#,
        ),
        (
            r#"SELECT c.region, sum(o.amountCents) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
            vec![],
            r#"scan t0 [0, 1, 2]; scan t1 [0, 1]; Inner join n0 n1 c1=c0; aggregate n2 [4] [Sum(2)]; map n3 [0, 2]; sink region,sum(o.amountCents) by c0 asc first"#,
        ),
        (
            r#"SELECT DISTINCT status FROM "sales.order" ORDER BY status"#,
            vec![],
            r#"scan t0 [0, 3]; map n0 [1]; distinct n1; sink status by c0 asc first"#,
        ),
        (
            r#"SELECT DISTINCT status FROM "sales.order" GROUP BY status ORDER BY status"#,
            vec![],
            r#"scan t0 [0, 3]; aggregate n0 [1] []; map n1 [0]; distinct n2; sink status by c0 asc first"#,
        ),
        (
            r#"SELECT status FROM "sales.order" ORDER BY dueAt, id LIMIT 3"#,
            vec![],
            r#"scan t0 [0, 3, 5]; map n0 [1, 2, 0]; sink status by c1 asc first,c2 asc first limit 3 offset 0"#,
        ),
        (
            r#"SELECT id FROM "sales.order" ORDER BY id LIMIT ? OFFSET ?"#,
            vec![Integer, Integer],
            r#"scan t0 [0]; map n0 [0]; sink id by c0 asc first limit $0 offset $1"#,
        ),
        (
            r#"SELECT id FROM "sales.order" ORDER BY id LIMIT ?, ?"#,
            vec![Integer, Integer],
            r#"scan t0 [0]; map n0 [0]; sink id by c0 asc first limit $1 offset $0"#,
        ),
        (
            r#"SELECT status, count(*) FROM "sales.order" WHERE done=? AND amountCents>? GROUP BY status HAVING count(*)>? OR status=? ORDER BY status LIMIT ?"#,
            vec![Bool, Integer, Integer, Text, Integer],
            r#"scan t0 [0, 2, 3, 4]; filter n0 c3 = $0; filter n1 c1 > $1; aggregate n2 [2] []; filter n3 (c1 > $2 or c0 = $3); map n4 [0, 1]; sink status,count(*) by c0 asc first limit $4 offset 0"#,
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE status=$2 AND amountCents>$1 AND dueAt<$2 ORDER BY id LIMIT $3 OFFSET $1"#,
            vec![Integer, Text, Integer],
            r#"scan t0 [0, 2, 3, 5]; filter n0 c2 = $1; filter n1 c1 > $0; filter n2 c3 < $1; map n3 [0]; sink id by c0 asc first limit $2 offset $0"#,
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE status=? ORDER BY id"#,
            vec![Null],
            r#"scan t0 [0, 3]; filter n0 c1 = null; map n1 [0]; sink id by c0 asc first"#,
        ),
        (
            r#"SELECT x, id FROM "sales.reading" ORDER BY id"#,
            vec![],
            r#"scan t2 [0, 2]; map n0 [1, 0]; sink x,id by c1 asc first"#,
        ),
        (
            r#"SELECT * FROM "sales.reading" ORDER BY id"#,
            vec![],
            r#"scan t2 [0, 1, 2]; map n0 [0, 1, 2]; sink id,tag,x by c0 asc first"#,
        ),
        (
            r#"SELECT tag, count(x) AS n FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
            vec![],
            r#"scan t2 [0, 1, 2]; aggregate n0 [1] [Count(2)]; map n1 [0, 2]; sink tag,n by c0 asc first"#,
        ),
        (
            r#"SELECT id FROM "sales.reading" WHERE x>1.5 AND x<=? ORDER BY x, id"#,
            vec![Real],
            r#"scan t2 [0, 2]; filter n0 c1 > 1.5; filter n1 c1 <= $0; map n2 [0, 1]; sink id by c1 asc first,c0 asc first"#,
        ),
        (
            r#"SELECT id FROM "sales.reading" WHERE x IS NULL OR x IN (-2e1,?,NULL) ORDER BY id"#,
            vec![Null],
            r#"scan t2 [0, 2]; filter n0 (c1 is null or c1 in -20.0,null,null); map n1 [0]; sink id by c0 asc first"#,
        ),
        (
            r#"SELECT x, count(*) FROM "sales.reading" GROUP BY x ORDER BY x"#,
            vec![],
            r#"scan t2 [0, 2]; aggregate n0 [1] []; map n1 [0, 1]; sink x,count(*) by c0 asc first"#,
        ),
        (
            r#"SELECT DISTINCT x FROM "sales.reading" ORDER BY x"#,
            vec![],
            r#"scan t2 [0, 2]; map n0 [1]; distinct n1; sink x by c0 asc first"#,
        ),
        (
            r#"SELECT tag, min(x), max(x) AS high FROM "sales.reading" GROUP BY tag HAVING max(x)>-2.5 ORDER BY tag"#,
            vec![],
            r#"scan t2 [0, 1, 2]; aggregate n0 [1] [Extreme(Min, 2), Extreme(Max, 2)]; filter n1 c3 > -2.5; map n2 [0, 2, 3]; sink tag,min(x),high by c0 asc first"#,
        ),
        (
            r#"SELECT a.id FROM "sales.reading" AS a JOIN "sales.reading" AS b ON a.x=b.x ORDER BY a.id,b.id"#,
            vec![],
            r#"scan t2 [0, 2]; scan t2 [0, 2]; Inner join n0 n1 c1=c1; map n2 [0, 2]; sink id by c0 asc first,c1 asc first"#,
        ),
    ]
}

#[test]
fn accepted_statements_resolve_to_these_nodes() {
    let specs = specs();
    for (sql, params, expected) in accepted() {
        let plan = resolve(sql, &params, &specs).unwrap();
        assert_eq!(render(&plan), expected, "{sql}");
    }
}

/// Each pair differs in one thing, so only that thing can refuse the second.
fn refused() -> Vec<(String, Vec<ParameterKind>, String, Vec<ParameterKind>)> {
    use ParameterKind::{Integer, Text};
    let one = r#"SELECT id FROM "sales.order" ORDER BY id"#;
    let joined = r#"SELECT o.id FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id ORDER BY o.id"#;
    let filtered = r#"SELECT id FROM "sales.order" WHERE status='a' ORDER BY id"#;
    let grouped =
        r#"SELECT status, count(*) AS n FROM "sales.order" GROUP BY status ORDER BY status"#;
    let edit = |base: &str, from: &str, to: &str| {
        assert!(base.contains(from), "{base} has no {from}");
        (
            base.to_owned(),
            Vec::new(),
            base.replacen(from, to, 1),
            Vec::new(),
        )
    };
    let nested = |depth: usize| {
        let (open, close) = ("(".repeat(depth), ")".repeat(depth));
        filtered.replacen("status='a'", &format!("{open}status='a'{close}"), 1)
    };
    let longer = |base: String, other: String| (base, Vec::new(), other, Vec::new());
    let commented = format!("{one} /* c */");
    let mut cases = vec![
        // SQLite's expression depth.
        longer(nested(1000), nested(1001)),
        // The lexer.
        edit(&commented, " */", ""),
        edit(filtered, "'a'", "'a"),
        edit(one, "BY id", "BY id\0"),
        // The parser.
        edit(one, "BY id", "BY id; SELECT"),
        edit(one, "SELECT id", "SELECT id AS last"),
        edit(one, "SELECT id", "SELECT id AS koapp_ivm"),
        edit(joined, " JOIN", " INNER"),
        // Names.
        edit(joined, "SELECT o.id", "SELECT id"),
        edit(one, "SELECT id", "SELECT id AS rowid"),
        edit(one, "SELECT id", "SELECT id, status AS id"),
        edit(one, "SELECT id", "SELECT id, missing"),
        edit(joined, "AS c ON", "AS o ON"),
        edit(grouped, "BY status ORDER", "BY status, status ORDER"),
        edit(grouped, "SELECT status,", "SELECT status, id,"),
        // Kinds.
        edit(grouped, "count(*)", "sum(status)"),
        edit(one, "ORDER", "HAVING id='a' ORDER"),
        // DISTINCT orders by its columns only.
        edit(one, "BY id", "BY count(*)"),
        edit(one, "SELECT id", "SELECT DISTINCT status"),
        // Joins.
        edit(
            joined,
            "o.customerId=c.id",
            "o.customerId=c.id AND count(*)>0",
        ),
        edit(joined, "o.customerId=c.id", "o.customerId=c.id AND shown>0"),
        edit(joined, " JOIN", " NATURAL JOIN"),
        edit(
            r#"SELECT o.id FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id JOIN "sales.customer" AS d ON o.customerId=d.id ORDER BY o.id,c.id,d.id"#,
            "ON o.customerId=c.id",
            "ON o.customerId=d.id",
        ),
    ];
    let status = r#"SELECT id FROM "sales.order" WHERE status=? ORDER BY id"#.to_owned();
    let mixed = r#"SELECT id FROM "sales.order" WHERE status=? AND id=? ORDER BY id"#;
    cases.extend([
        (status.clone(), vec![Text], status.clone(), vec![]),
        (status.clone(), vec![Text], status, vec![Text, Text]),
        (
            mixed.to_owned(),
            vec![Text, Text],
            mixed.replacen("id=?", "id=$2", 1),
            vec![Text, Text],
        ),
        (
            format!("{one} LIMIT ?"),
            vec![Integer],
            format!("{one} LIMIT ?"),
            vec![Text],
        ),
    ]);
    // A limit takes no other kind.
    cases.push(edit(&format!("{one} LIMIT 1"), "LIMIT 1", "LIMIT 1.0"));
    cases
}

#[test]
fn integers_and_reals_compare_with_each_other() {
    use ParameterKind::{Integer, Real};
    let specs = specs();
    for (sql, params) in [
        (
            r#"SELECT id FROM "sales.reading" WHERE x>1 OR x=-0.0 ORDER BY id"#,
            vec![],
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE amountCents=1.0 ORDER BY id"#,
            vec![],
        ),
        (
            r#"SELECT id FROM "sales.reading" WHERE x=? ORDER BY id"#,
            vec![Integer],
        ),
        (
            r#"SELECT id FROM "sales.order" WHERE amountCents IN (?,2) ORDER BY id"#,
            vec![Real],
        ),
        (
            r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag HAVING sum(x)>0 AND count(x)>0.5 ORDER BY s, tag"#,
            vec![],
        ),
    ] {
        assert!(resolve(sql, &params, &specs).is_some(), "{sql}");
    }
}

#[test]
fn averages_and_totals_take_one_number_column() {
    let specs = specs();
    let base = r#"SELECT tag, avg(x) AS a, total(x) AS t FROM "sales.reading" GROUP BY tag HAVING AVG(x)>0 AND Total(x)<>1.5 ORDER BY total(x), a, tag"#;
    let global = r#"SELECT avg(amountCents), total(amountCents) FROM "sales.order""#;
    for sql in [base, global] {
        assert!(resolve(sql, &[], &specs).is_some(), "{sql}");
    }
    for (from, to) in [
        ("avg(x) AS a", "avg(tag) AS a"),
        ("total(x) AS t", "total(id) AS t"),
        ("avg(x) AS a", "avg(DISTINCT x) AS a"),
        ("total(x) AS t", "total(*) AS t"),
        ("total(x) AS t", "total(x,x) AS t"),
        ("total(x) AS t", "total() AS t"),
    ] {
        let sql = base.replacen(from, to, 1);
        assert_ne!(sql, base);
        assert_eq!(resolve(&sql, &[], &specs), None, "{sql}");
    }
    let done = global.replace("amountCents", "done");
    assert_eq!(resolve(&done, &[], &specs), None, "{done}");
}

#[test]
fn one_change_to_an_accepted_statement_refuses_it() {
    let specs = specs();
    for (base, params, changed, other) in refused() {
        assert!(resolve(&base, &params, &specs).is_some(), "{base}");
        assert_eq!(resolve(&changed, &other, &specs), None, "{changed}");
    }
}

/// The read check does not see a column that `USING` merges, so a plan must
/// require it of both tables, also when the output does not use it.
#[test]
fn a_using_column_is_required_of_both_tables() {
    let plan = resolve(
        r#"SELECT a.id FROM "sales.order" a JOIN "sales.order" b USING (customerId)"#,
        &[],
        &specs(),
    )
    .unwrap();
    let specs = specs();
    let required: Vec<bool> = plan
        .sources
        .iter()
        .map(|source| match source {
            crate::ivm_plan::logical::Relation::Table(source) => {
                let column = specs[source.schema]
                    .columns
                    .iter()
                    .position(|column| column.name == "customerId")
                    .unwrap();
                source.required.contains(&column)
            }
            _ => false,
        })
        .collect();
    assert_eq!(required, [true, true]);
}

/// A run of UNION ALL is one node, which gives each arm its number and the
/// columns that tell its rows apart. The operator after it reads the named ones.
#[test]
fn a_compound_query_resolves_to_these_nodes() {
    let plan = resolve(
        r#"SELECT status s FROM "sales.order" UNION ALL SELECT region FROM "sales.customer"
           UNION ALL SELECT name FROM "sales.customer" UNION SELECT tag FROM "sales.reading"
           ORDER BY s DESC"#,
        &[],
        &specs(),
    )
    .unwrap();
    let arm = |scan: &str, name: &str| format!("({scan}; map n0 [1, 0]; sink {name}, by )");
    let arms = [
        arm("scan t0 [0, 3]", "s"),
        arm("scan t1 [0, 1]", "region"),
        arm("scan t1 [0, 2]", "name"),
        arm("scan t2 [0, 1]", "tag"),
    ];
    assert_eq!(
        render(&plan),
        format!(
            "{}; set None [(0, [Column(0), Arm(0), Column(1), Null, Null]), \
             (1, [Column(0), Arm(1), Null, Column(1), Null]), \
             (2, [Column(0), Arm(2), Null, Null, Column(1)])]; \
             set Some(Union) [(4, [Column(0)]), (3, [Column(0)])]; map n5 [0]; \
             sink s by c0 desc last",
            arms.join("; ")
        )
    );
}

#[test]
fn another_meaning_of_json_each_and_of_its_columns_refuses_a_plan() {
    let each = "EXISTS (SELECT 1 FROM json_each(t.name) WHERE value = t.region)";
    let table = "\"sales.customer\"";
    assert!(
        resolve(
            &format!("SELECT id FROM {table} t WHERE {each}"),
            &[],
            &specs()
        )
        .is_some()
    );
    for sql in [
        format!("WITH json_each AS (SELECT id FROM {table}) SELECT id FROM {table} t WHERE {each}"),
        format!(
            "SELECT json_each.id FROM {table} json_each WHERE EXISTS (SELECT 1 FROM json_each(name))"
        ),
        format!("SELECT id FROM (SELECT * FROM {table}) AS json_each, {table} t WHERE {each}"),
    ] {
        assert!(resolve(&sql, &[], &specs()).is_none(), "{sql}");
    }
    // A name of the row outside, which the arguments can read.
    let sql =
        format!("SELECT id FROM {table} value WHERE EXISTS (SELECT 1 FROM json_each(value.name))");
    assert!(resolve(&sql, &[], &specs()).is_some());
}

#[test]
fn a_query_over_json_each_has_the_limits_of_an_expression() {
    let resolves = |term: String| {
        let sql = format!("SELECT id FROM \"sales.customer\" t WHERE {term}");
        resolve(&sql, &[], &specs()).is_some()
    };
    let each = |term: String| format!("EXISTS (SELECT 1 FROM json_each(t.name) WHERE {term})");
    assert!(resolves(each("NOT NOT 1".into())));
    assert!(!resolves(each(format!("{}1", "NOT ".repeat(400)))));
    // The stack of the storage thread.
    let thread = std::thread::Builder::new().stack_size(2 << 20);
    let nested = (0..300).fold("1".to_owned(), |term, _| each(term));
    let resolved = thread.spawn(move || resolves(nested)).unwrap();
    assert!(!resolved.join().unwrap());
}

#[test]
fn a_value_of_a_list_is_of_its_own_query() {
    let resolves = |term: &str| {
        let sql = format!("SELECT id, {term} AS v FROM \"sales.customer\" t");
        resolve(&sql, &[], &specs()).is_some()
    };
    for term in [
        "(SELECT count(*) FROM json_each(t.name))",
        "(SELECT sum(1) FROM json_each(t.name))",
        "(SELECT max(value) FROM json_each(t.name))",
        "(SELECT count(t.id || value) FROM json_each(t.name))",
        "(SELECT count(t.id) FILTER (WHERE value = 1) FROM json_each(t.name))",
        "(SELECT group_concat(t.id ORDER BY value) FROM json_each(t.name))",
        "(SELECT max(t.id, t.region) FROM json_each(t.name))",
        "(SELECT upper(t.id) FROM json_each(t.name))",
        "(SELECT t.id || '' FROM json_each(t.name))",
    ] {
        assert!(resolves(term), "{term}");
    }
    for term in [
        // SQLite gives these aggregates to the query around.
        "(SELECT max(t.name) FROM json_each(t.name))",
        "(SELECT count(t.id) FILTER (WHERE t.id <> '') FROM json_each(t.name))",
        "(SELECT group_concat(t.id ORDER BY t.id) FROM json_each(t.name))",
        "(SELECT 1 FROM json_each(t.name) HAVING min(t.id) > '')",
        // The value would have the type of the column of the row.
        "(SELECT t.id FROM json_each(t.name))",
        "(SELECT ((t.id)) FROM json_each(t.name))",
        "(SELECT likely(t.id COLLATE NOCASE) FROM json_each(t.name))",
        "(SELECT value, key FROM json_each(t.name))",
        "(SELECT * FROM json_each(t.name))",
    ] {
        assert!(!resolves(term), "{term}");
    }
}
