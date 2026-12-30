//! Temporary: turns logical nodes back into the flat `Plan`, so that `execute`
//! runs the new front end until the node-step executor replaces both.

use super::logical::{self, Metric, Node};
use super::{
    Atom, Column, Expr, JoinKind, JoinSpec, Order, Output, ParameterKind, Plan, Predicate,
    SourceSpec, resolve::resolve,
};

#[derive(Clone, Debug)]
struct Columns {
    /// What each column of a node holds, in terms of the sources.
    exprs: Vec<Expr>,
    aggregated: bool,
}

impl Columns {
    fn column(&self, position: usize) -> Option<Column> {
        match self.exprs.get(position)? {
            &Expr::Column(column) => Some(column),
            _ => None,
        }
    }
}

pub(super) fn lower(plan: logical::Plan) -> Option<Plan> {
    let mut nodes: Vec<Columns> = Vec::new();
    let mut joins = Vec::new();
    let mut filters = Vec::new();
    let mut having = Vec::new();
    let mut group_by = Vec::new();
    let mut distinct = false;
    for (node, _) in &plan.nodes {
        let columns = match node {
            &Node::Scan { source } => Columns {
                exprs: plan
                    .sources
                    .get(source)?
                    .required
                    .iter()
                    .map(|&index| Expr::Column(Column { source, index }))
                    .collect(),
                aggregated: false,
            },
            Node::Filter { input, predicate } => {
                let input = nodes.get(*input)?.clone();
                let term = predicate.clone();
                if input.aggregated {
                    having.push(term.map(&mut |atom| {
                        Some(Atom {
                            column: *input.exprs.get(atom.column)?,
                            test: atom.test,
                        })
                    })?);
                } else {
                    filters.push(term.map(&mut |atom| {
                        Some(Atom {
                            column: input.column(atom.column)?,
                            test: atom.test,
                        })
                    })?);
                }
                input
            }
            &Node::Join {
                kind,
                left,
                right,
                left_key,
                right_key,
            } => {
                let (left, right) = (nodes.get(left)?, nodes.get(right)?);
                joins.push(JoinSpec {
                    kind,
                    prior: left.column(left_key)?,
                    new: right.column(right_key)?,
                });
                Columns {
                    exprs: [left.exprs.as_slice(), &right.exprs].concat(),
                    aggregated: false,
                }
            }
            Node::Aggregate {
                input,
                keys,
                metrics,
            } => {
                let input = nodes.get(*input)?;
                group_by = keys
                    .iter()
                    .map(|&key| input.column(key))
                    .collect::<Option<_>>()?;
                let mut exprs: Vec<_> = group_by.iter().copied().map(Expr::Column).collect();
                exprs.push(Expr::Count(None));
                for &metric in metrics {
                    exprs.push(match metric {
                        Metric::Count(at) => Expr::Count(Some(input.column(at)?)),
                        Metric::Sum(at) => Expr::Sum(input.column(at)?),
                        Metric::Extreme(end, at) => Expr::Extreme(end, input.column(at)?),
                    });
                }
                Columns {
                    exprs,
                    aggregated: true,
                }
            }
            Node::Map { input, columns } => {
                let input = nodes.get(*input)?;
                Columns {
                    exprs: columns
                        .iter()
                        .map(|&at| input.exprs.get(at).copied())
                        .collect::<Option<_>>()?,
                    aggregated: input.aggregated,
                }
            }
            &Node::Distinct { input } => {
                distinct = true;
                nodes.get(input)?.clone()
            }
        };
        nodes.push(columns);
    }
    let last = nodes.last()?;
    let order_by = plan
        .sink
        .order
        .iter()
        .map(|term| {
            Some(Order {
                expr: *last.exprs.get(term.column)?,
                descending: term.descending,
                nulls_first: term.nulls_first,
            })
        })
        .collect::<Option<_>>()?;
    let outputs = plan
        .sink
        .names
        .into_iter()
        .zip(&last.exprs)
        .map(|(name, &expr)| Output { name, expr })
        .collect();
    Some(Plan {
        sources: plan.sources,
        joins,
        filters,
        outputs,
        group_by,
        having,
        distinct,
        order_by,
        window: plan.sink.window,
    })
}

/// The order of filters shows only among those of one input, and among those
/// that run after the joins.
fn by_input(mut plan: Plan) -> Plan {
    let outer = plan.joins.iter().any(|join| join.kind == JoinKind::Left);
    plan.filters.sort_by_key(|filter| match filter {
        Predicate::Atom(atom) if !outer => atom.column.source,
        _ => usize::MAX,
    });
    plan
}

/// Holds the logical planner to the decision and the plan of the flat one.
pub(super) fn assert_same(
    sql: &str,
    params: &[ParameterKind],
    specs: &[SourceSpec],
    flat: Option<&Plan>,
) {
    let logical = resolve(sql, params, specs).map(|plan| lower(plan).unwrap());
    assert_eq!(
        logical.map(by_input),
        flat.cloned().map(by_input),
        "{sql} {params:?}"
    );
}

#[cfg(test)]
mod tests {
    #![allow(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

    use super::super::scalar::Affinity;
    use std::hint::black_box;

    use ko_sys::clock::thread_cpu_time;

    use super::super::{ColumnSpec, Kind, compile, flat};
    use super::*;

    const INTEGER: Kind = Kind::NonNegativeInteger;

    fn specs() -> [SourceSpec; 2] {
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
        ]
    }

    #[test]
    fn nodes_are_in_topological_order_with_positions_and_types() {
        let sql = r#"SELECT c.region, count(*), sum(o.amountCents) FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region HAVING count(*)>1 ORDER BY c.region"#;
        let plan = resolve(sql, &[], &specs()).unwrap();
        let nodes: Vec<_> = plan.nodes.iter().map(|(node, _)| node).collect();
        assert!(matches!(
            nodes.as_slice(),
            [
                Node::Scan { source: 0 },
                Node::Scan { source: 1 },
                Node::Join {
                    left: 0,
                    right: 1,
                    left_key: 1,
                    right_key: 0,
                    ..
                },
                Node::Aggregate { input: 2, .. },
                Node::Filter { input: 3, .. },
                Node::Map { input: 4, .. },
            ]
        ));
        let types = |node: usize| {
            plan.columns(node)
                .unwrap()
                .iter()
                .map(|column| (column.affinity, column.kind, column.nullable))
                .collect::<Vec<_>>()
        };
        let text = (Affinity::Text, Some(Kind::Text));
        assert_eq!(
            types(2).get(3..),
            Some([(text.0, text.1, true), (text.0, text.1, true)].as_slice())
        );
        let number = Some(INTEGER);
        assert_eq!(
            types(5),
            [
                (text.0, text.1, true),
                (Affinity::None, number, false),
                (Affinity::None, number, true),
            ]
        );
    }

    #[test]
    fn both_planners_agree_on_every_combination_of_clauses() {
        let selects = [
            "*",
            "o.*",
            "o.id",
            "o.status, count(*) AS n",
            "o.status, sum(o.amountCents) AS t, min(o.id)",
            "count(*)",
            "DISTINCT o.status",
            "o.status AS id",
            "o.id AS x, o.status AS X",
            "max(o.id), count(o.amountCents)",
            "c.region, count(*) AS n",
            "c.*, o.id AS k",
        ];
        let sources = [
            r#""sales.order" AS o"#,
            r#""sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id"#,
            r#""sales.order" AS o LEFT JOIN "sales.customer" AS c ON c.id=o.customerId"#,
            r#""sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id LEFT OUTER JOIN "sales.order" AS p ON p.id=o.id"#,
        ];
        let wheres: [(&str, &[ParameterKind]); 5] = [
            ("", &[]),
            (" WHERE o.status=?", &[ParameterKind::Text]),
            (" WHERE o.amountCents>1 AND o.status IN ('a',NULL)", &[]),
            (
                " WHERE (o.status='a' OR c.region IS NULL) AND o.done=true",
                &[],
            ),
            (" WHERE status<'b' AND o.id IS NOT NULL", &[]),
        ];
        let groups = [
            "",
            " GROUP BY o.status",
            " GROUP BY c.region, o.status",
            " GROUP BY status",
        ];
        let havings: [(&str, &[ParameterKind]); 4] = [
            ("", &[]),
            (" HAVING count(*)>?", &[ParameterKind::Integer]),
            (" HAVING n>1 AND status='a'", &[]),
            (" HAVING sum(o.amountCents)>1 OR max(o.id) IS NULL", &[]),
        ];
        let orders = [
            "",
            " ORDER BY o.id",
            " ORDER BY o.id, c.id, p.id",
            " ORDER BY o.status, c.region",
            " ORDER BY n DESC NULLS LAST, o.status",
            " ORDER BY sum(o.amountCents), c.region, o.status",
            " ORDER BY id",
        ];
        let limits: [(&str, &[ParameterKind]); 2] = [
            ("", &[]),
            (
                " LIMIT ?, ?",
                &[ParameterKind::Integer, ParameterKind::Integer],
            ),
        ];
        let specs = specs();
        let mut accepted = 0usize;
        for select in selects {
            for from in sources {
                for (filter, first) in wheres {
                    for group in groups {
                        for (having, second) in havings {
                            for order in orders {
                                for (limit, third) in limits {
                                    let sql = format!(
                                        "SELECT {select} FROM {from}{filter}{group}{having}{order}{limit}"
                                    );
                                    let params = [first, second, third].concat();
                                    // `compile` compares the two planners.
                                    accepted +=
                                        usize::from(compile(&sql, &params, &specs).is_some());
                                }
                            }
                        }
                    }
                }
            }
        }
        assert!(accepted > 1000, "{accepted}");
    }

    fn padded(mut sql: String, bytes: usize) -> String {
        sql.push_str(" --");
        while sql.len() < bytes {
            sql.push('x');
        }
        sql
    }

    fn listed(values: usize, value: &str, tail: &str) -> String {
        let values = vec![value; values].join(",");
        format!(r#"SELECT id FROM "sales.order" WHERE status IN ({values}) ORDER BY id{tail}"#)
    }

    fn nested(depth: usize) -> String {
        let (open, close) = ("(".repeat(depth), ")".repeat(depth));
        format!(r#"SELECT id FROM "sales.order" WHERE {open}status='a'{close} ORDER BY id"#)
    }

    #[test]
    fn both_planners_accept_and_refuse_the_listed_statements() {
        use ParameterKind::{Integer, Null, Real, Text};
        let plain = |sql: &str| (sql.to_owned(), Vec::new());
        let bound = |sql: &str, params: &[ParameterKind]| (sql.to_owned(), params.to_vec());
        let one = r#"SELECT id FROM "sales.order" ORDER BY id"#;
        let two = r#"FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id"#;
        let accepted = [
            plain(one),
            (padded(one.to_owned(), 8192), Vec::new()),
            (listed(250, "'a'", ";"), Vec::new()),
            (nested(16), Vec::new()),
            plain("select * from \"sales.order\" /* c */ order by ID -- c"),
            plain(&format!("SELECT o.id {two} ORDER BY o.id")),
            plain(
                r#"SELECT status, count(*) AS n FROM "sales.order" GROUP BY status HAVING n>1 ORDER BY n, status"#,
            ),
            bound(
                r#"SELECT id FROM "sales.order" WHERE status=$2 AND amountCents>$1 ORDER BY id"#,
                &[Integer, Text],
            ),
            bound(
                r#"SELECT id FROM "sales.order" WHERE status=? ORDER BY id LIMIT ?, ?"#,
                &[Null, Integer, Integer],
            ),
        ];
        let refused = [
            // Bytes, tokens, depth, and the lexer.
            (padded(one.to_owned(), 8193), Vec::new()),
            (listed(251, "'a'", ""), Vec::new()),
            (nested(17), Vec::new()),
            plain(&format!("{one} /* open")),
            plain(r#"SELECT id FROM "sales.order" WHERE status='a ORDER BY id"#),
            plain(&format!("{one}\0")),
            // The parser.
            plain(&format!("{one}; {one}")),
            plain(r#"SELECT id AS last FROM "sales.order" ORDER BY id"#),
            plain(r#"SELECT id AS koapp_ivm FROM "sales.order" ORDER BY id"#),
            // Names.
            plain(&format!("SELECT id {two} ORDER BY o.id")),
            plain(r#"SELECT id AS rowid FROM "sales.order" ORDER BY id"#),
            plain(r#"SELECT status AS id FROM "sales.order" ORDER BY id"#),
            plain(r#"SELECT missing FROM "sales.order" ORDER BY id"#),
            // Parameters and kinds.
            bound(one, &[Integer]),
            bound(
                r#"SELECT id FROM "sales.order" WHERE status=? AND id=$2 ORDER BY id"#,
                &[Text, Text],
            ),
            bound(
                r#"SELECT id FROM "sales.order" WHERE status=? ORDER BY id"#,
                &[Real],
            ),
            bound(
                r#"SELECT id FROM "sales.order" WHERE status=? ORDER BY id"#,
                &[],
            ),
            plain(r#"SELECT sum(status) FROM "sales.order""#),
            plain(r#"SELECT max(done) FROM "sales.order""#),
            plain(r#"SELECT id FROM "sales.order" WHERE status=1 ORDER BY id"#),
            // The proof of a total order.
            plain(r#"SELECT id FROM "sales.order" ORDER BY status"#),
            plain(&format!("SELECT o.id {two} ORDER BY o.status")),
            plain(
                r#"SELECT status, id, count(*) FROM "sales.order" GROUP BY status, id ORDER BY status"#,
            ),
            plain(r#"SELECT id FROM "sales.order" LIMIT 1"#),
        ];
        let specs = specs();
        for (expected, cases) in [(true, accepted.as_slice()), (false, &refused)] {
            for (sql, params) in cases {
                let old = flat(sql, params, &specs);
                let new = resolve(sql, params, &specs).map(|plan| lower(plan).unwrap());
                assert_eq!(old.is_some(), expected, "{sql}");
                assert_eq!(new.map(by_input), old.map(by_input), "{sql}");
            }
        }
    }

    #[test]
    #[ignore = "release benchmark; run with --ignored --nocapture"]
    #[allow(
        clippy::print_stderr,
        reason = "the timing table is the output of this benchmark"
    )]
    fn release_compile_benchmark() {
        const SAMPLES: usize = 9;
        const COMPILES: u32 = 2000;
        let value = format!("'{}'", "v".repeat(28));
        let long = listed(248, &value, "");
        // The unbound selects of `tests/sales`, which this module cannot load again.
        let order = r#"FROM "sales.order" AS o"#;
        let joined = format!(r#"{order} JOIN "sales.customer" AS c ON o.customerId = c.id"#);
        let queries = [
            (
                "order-book",
                format!(
                    "SELECT o.id, o.customerId, o.amountCents, o.status, o.dueAt {order} ORDER BY o.status, o.dueAt NULLS LAST, o.id"
                ),
            ),
            (
                "orders-by-status",
                format!(
                    "SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents {order} GROUP BY o.status ORDER BY o.status"
                ),
            ),
            (
                "customer-orders",
                format!("SELECT o.id, c.region, o.status, o.amountCents {joined} ORDER BY o.id"),
            ),
            (
                "sales-by-region",
                format!(
                    "SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents {joined} GROUP BY c.region ORDER BY c.region"
                ),
            ),
            ("long", long),
        ];
        let specs = specs();
        eprintln!("query,bytes,planner,median us,min us,max us");
        for (name, sql) in &queries {
            let old = || flat(black_box(sql), &[], &specs);
            let new = || resolve(black_box(sql), &[], &specs).and_then(lower);
            assert!(old().is_some());
            assert_eq!(new().map(by_input), old().map(by_input));
            let planners: [(&str, &dyn Fn() -> Option<Plan>); 2] =
                [("flat", &old), ("logical", &new)];
            let mut times = [Vec::new(), Vec::new()];
            for sample in 0..SAMPLES {
                let mut turn = [0, 1];
                if sample % 2 == 1 {
                    turn.reverse();
                }
                for planner in turn {
                    let compile = planners[planner].1;
                    let start = thread_cpu_time();
                    for _ in 0..COMPILES {
                        black_box(compile());
                    }
                    let spent = thread_cpu_time().saturating_sub(start);
                    times[planner].push(spent.as_secs_f64() * 1e6 / f64::from(COMPILES));
                }
            }
            for ((planner, _), mut times) in planners.into_iter().zip(times) {
                times.sort_unstable_by(f64::total_cmp);
                eprintln!(
                    "{name},{},{planner},{:.2},{:.2},{:.2}",
                    sql.len(),
                    times[SAMPLES / 2],
                    times[0],
                    times[SAMPLES - 1]
                );
            }
        }
    }
}
