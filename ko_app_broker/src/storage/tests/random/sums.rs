//! Fixed queries on values outside the domain of the random queries, where
//! rounding, limits and exact comparison matter.

use std::num::NonZeroU64;

use ko_wire::protocol::tools::{Service, data::Cell};

use super::compare::Client;
use super::data::Rng;
use super::{Project, WAIT, setup};
use crate::storage::{
    Database,
    sql::{self, Scalar, Statement},
    watch::{Peer, Registry, WatchPlan},
};

struct Watched {
    db: Database,
    service: Service,
    registry: Registry,
    client: Client,
    statement: Statement,
}

fn peer() -> Peer {
    Peer::new(NonZeroU64::MIN)
}

fn statement(sql: &str, params: Vec<Scalar>) -> Statement {
    Statement {
        sql: sql.to_owned(),
        params,
    }
}

fn id(n: usize) -> Scalar {
    Scalar::Text(format!("00000000-0000-4000-8000-{n:012}"))
}

/// A row of t0 with the group `i` and the value `r`.
fn insert(n: usize, i: i64, r: f64) -> Statement {
    statement(
        "INSERT OR REPLACE INTO \"sales.t0\" (id, s, i, r, b, k) VALUES (?, 'a', ?, ?, TRUE, ?)",
        vec![id(n), Scalar::Integer(i), Scalar::Real(r), id(0)],
    )
}

impl Watched {
    fn open(project: &Project, rows: &[Statement], query: Statement) -> Self {
        let (mut db, service) = setup(project, rows).unwrap();
        let mut registry = Registry::new(db.id());
        let schema = db.store.schema.clone();
        let outcome = db
            .store
            .transaction(WAIT, |tx| {
                let compiled = schema.transaction().load(tx)?;
                Ok(registry.watch(tx, &compiled, peer(), &service, query.clone()))
            })
            .unwrap()
            .unwrap_or_else(|e| panic!("{e:?}: {} {:?}", query.sql, query.params));
        Self {
            db,
            service,
            registry,
            client: Client::new(outcome),
            statement: query,
        }
    }

    fn commit(&mut self, statements: &[Statement]) {
        let (_, changes) = self
            .db
            .capture_write_projected(&self.service, &mut self.registry, statements)
            .unwrap();
        self.registry.commit(changes);
    }

    fn plan(&self) -> WatchPlan {
        self.registry.plan(peer(), self.client.watch).unwrap()
    }

    fn sqlite(&mut self, query: &Statement) -> Vec<Vec<Scalar>> {
        self.db
            .store
            .transaction(WAIT, |tx| {
                Ok(sql::execute(tx, query, sql::Mode::Watch).unwrap().rows)
            })
            .unwrap()
    }

    /// The rows of the client and those of SQLite now.
    fn pull(&mut self) -> (Vec<Vec<Scalar>>, Vec<Vec<Scalar>>) {
        let (client, registry) = (&mut self.client, &mut self.registry);
        let schema = self.db.store.schema.clone();
        let next = self
            .db
            .store
            .transaction(WAIT, |tx| {
                let compiled = schema.transaction().load(tx)?;
                let (watch, after) = (client.watch, Some(client.version));
                Ok(registry.next(tx, &compiled, peer(), watch, after))
            })
            .unwrap()
            .unwrap();
        client.apply(next).unwrap();
        let held = client
            .rows()
            .into_iter()
            .map(|row| {
                row.into_iter()
                    .map(|c| Scalar::try_from(c).unwrap())
                    .collect()
            })
            .collect();
        let query = self.statement.clone();
        (held, self.sqlite(&query))
    }

    fn assert_equal(&mut self, context: &str) {
        let (held, full) = self.pull();
        let cells = |rows: Vec<Vec<Scalar>>| -> Vec<Vec<Cell>> {
            rows.iter()
                .map(|row| row.iter().map(|v| Cell::try_from(v).unwrap()).collect())
                .collect()
        };
        assert_eq!(cells(held), cells(full), "{context}");
    }
}

fn real(value: &Scalar) -> f64 {
    match value {
        Scalar::Real(value) => *value,
        other => panic!("not a real: {other:?}"),
    }
}

/// Sums, totals and averages of large and cancelling values are within
/// `4u|S| + 4(nu)^2 T` of SQLite.
#[test]
fn real_sums_stay_within_the_error_bound() {
    const VALUES: [f64; 10] = [
        1e100,
        -1e100,
        3.5e15,
        -3.5e15,
        9_007_199_254_740_992.0,
        0.1,
        -0.1,
        1.0 / 3.0,
        1e-300,
        -7.25,
    ];
    const U: f64 = f64::EPSILON / 2.0;
    let mut incremental = 0;
    for seed in 0..4 {
        let mut rng = Rng(seed, 12);
        let row = |rng: &mut Rng| {
            let value = VALUES[rng.below(VALUES.len())];
            insert(rng.below(12), i64::from(rng.chance(50)), value)
        };
        let rows: Vec<Statement> = (0..4).map(|_| row(&mut rng)).collect();
        let project = Project::new();
        let mut watched = Watched::open(
            &project,
            &rows,
            statement(
                "SELECT i, SUM(r), TOTAL(r), AVG(r) FROM \"sales.t0\" GROUP BY i ORDER BY i",
                Vec::new(),
            ),
        );
        let sizes = statement(
            "SELECT i, COUNT(r), TOTAL(abs(r)) FROM \"sales.t0\" GROUP BY i ORDER BY i",
            Vec::new(),
        );
        for commit in 0..20 {
            let change = if rng.chance(30) {
                statement(
                    "DELETE FROM \"sales.t0\" WHERE id = ?",
                    vec![id(rng.below(12))],
                )
            } else {
                row(&mut rng)
            };
            watched.commit(&[change]);
            let (held, full) = watched.pull();
            let sizes = watched.sqlite(&sizes);
            assert_eq!(held.len(), full.len(), "seed {seed}, commit {commit}");
            for ((held, full), size) in held.iter().zip(&full).zip(&sizes) {
                assert_eq!(held[0], full[0]);
                let Scalar::Integer(n) = size[1] else {
                    panic!("{size:?}")
                };
                let n = f64::from(u32::try_from(n).unwrap());
                let bound = |s: f64| 4.0 * U * s.abs() + 4.0 * (n * U).powi(2) * real(&size[2]);
                let sum = bound(real(&full[1]));
                for (column, bound) in [(1, sum), (2, sum), (3, sum / n + U * real(&full[3]).abs())]
                {
                    let (ours, theirs) = (real(&held[column]), real(&full[column]));
                    assert!(
                        (ours - theirs).abs() <= bound,
                        "seed {seed}, commit {commit}, column {column}: {ours:e}, SQLite {theirs:e}"
                    );
                }
            }
        }
        incremental += usize::from(watched.plan() == WatchPlan::Incremental);
    }
    assert!(incremental > 0);
}

#[test]
fn a_sum_with_a_value_of_2_to_960_goes_to_sqlite() {
    let limit = 2.0_f64.powi(960);
    let project = Project::new();
    let query = statement("SELECT SUM(r) FROM \"sales.t0\"", Vec::new());
    let mut watched = Watched::open(&project, &[insert(1, 0, 1.0)], query.clone());
    for (row, value, plan) in [
        (2, limit.next_down(), WatchPlan::Incremental),
        (3, -limit.next_down(), WatchPlan::Incremental),
        (4, limit, WatchPlan::Sqlite),
    ] {
        watched.commit(&[insert(row, 0, value)]);
        watched.assert_equal(&format!("{value:e}"));
        assert_eq!(watched.plan(), plan, "{value:e}");
    }
    for value in [limit, -limit] {
        let project = Project::new();
        let watched = Watched::open(&project, &[insert(1, 0, value)], query.clone());
        assert_eq!(watched.plan(), WatchPlan::Sqlite, "{value:e}");
    }
}

/// Opens a watch, adds rows that hold `values`, and compares after each.
fn compare_values(query: Statement, values: &[f64], plan: WatchPlan) {
    let context = format!("{} {:?}", query.sql, query.params);
    let project = Project::new();
    let mut watched = Watched::open(&project, &[insert(0, 0, values[0])], query);
    assert_eq!(watched.plan(), plan, "{context}");
    for (n, &value) in values.iter().enumerate() {
        watched.commit(&[insert(n + 1, 0, value)]);
        watched.assert_equal(&format!("{context}, {value:e}"));
    }
    assert_eq!(watched.plan(), plan, "{context}");
}

#[test]
fn integers_above_2_to_53_compare_exactly_with_reals() {
    const BIG: f64 = 9_007_199_254_740_992.0;
    let values = [BIG, BIG + 2.0, BIG - 1.0, -BIG, 1.0];
    let select = "SELECT id FROM \"sales.t0\" WHERE";
    for n in [1_i64 << 53, (1 << 53) + 1] {
        for op in ["=", "<>", "<", "<=", ">", ">="] {
            for query in [
                statement(&format!("{select} r {op} {n} ORDER BY id"), Vec::new()),
                statement(
                    &format!("{select} r {op} ? ORDER BY id"),
                    vec![Scalar::Integer(n)],
                ),
            ] {
                compare_values(query, &values, WatchPlan::Incremental);
            }
        }
    }
    compare_values(
        statement(
            "SELECT a0.id AS x, a1.id AS y FROM \"sales.t0\" AS a0 JOIN \"sales.t0\" AS a1 \
             ON a0.r = a1.r ORDER BY a0.id, a1.id",
            Vec::new(),
        ),
        &values,
        WatchPlan::Incremental,
    );
}

#[test]
fn literals_at_the_limits_read_the_values_of_sqlite() {
    for (literal, plan) in [
        ("999999999999999e19", WatchPlan::Incremental),
        ("999999999999999e-10", WatchPlan::Incremental),
        ("123456789012345e-10", WatchPlan::Incremental),
        ("12345.6789012345", WatchPlan::Incremental),
        ("1E+19", WatchPlan::Incremental),
        ("-7e-10", WatchPlan::Incremental),
        ("1e20", WatchPlan::Sqlite),
        ("1e-11", WatchPlan::Sqlite),
        ("1234567890123456.0", WatchPlan::Sqlite),
    ] {
        let value: f64 = literal.parse().unwrap();
        for op in ["=", "<", ">="] {
            let query = statement(
                &format!("SELECT id FROM \"sales.t0\" WHERE r {op} {literal} ORDER BY id"),
                Vec::new(),
            );
            compare_values(query, &[value, value.next_up(), value.next_down()], plan);
        }
    }
}

/// Group 0 sums to one ulp above 1.0 here and to 1.0 in SQLite, group 1 to 1.0
/// in both. `HAVING`, `ORDER BY` and a window edge can then differ.
#[test]
fn near_ties_of_real_sums_can_differ_until_the_sums_are_apart() {
    let above = 1.0_f64.next_up();
    let rows: Vec<Statement> = [
        (0, 1.0),
        (0, 2f64.powi(-53)),
        (0, 2f64.powi(-106)),
        (1, 1.0),
        (1, 0.0),
        (1, 0.0),
    ]
    .into_iter()
    .enumerate()
    .map(|(n, (i, r))| insert(n, i, r))
    .collect();
    let row = |i, sum| vec![Scalar::Integer(i), Scalar::Real(sum)];
    for (tail, ours, theirs) in [
        (
            "HAVING SUM(r) > 1.0 ORDER BY i",
            vec![row(0, above)],
            vec![],
        ),
        (
            "ORDER BY SUM(r), i",
            vec![row(1, 1.0), row(0, above)],
            vec![row(0, 1.0), row(1, 1.0)],
        ),
        (
            "ORDER BY SUM(r) DESC, i DESC LIMIT 1",
            vec![row(0, above)],
            vec![row(1, 1.0)],
        ),
    ] {
        let query = format!("SELECT i, SUM(r) FROM \"sales.t0\" GROUP BY i {tail}");
        let project = Project::new();
        let mut watched = Watched::open(&project, &rows, statement(&query, Vec::new()));
        assert_eq!(watched.pull(), (ours, theirs), "{query}");
        assert_eq!(watched.plan(), WatchPlan::Incremental, "{query}");
        assert_eq!(watched.registry.stats().near_ties, 1, "{query}");
        watched.commit(&[statement(
            "DELETE FROM \"sales.t0\" WHERE i = 0 AND r < 0.5",
            Vec::new(),
        )]);
        watched.assert_equal(&query);
        assert_eq!(watched.plan(), WatchPlan::Incremental, "{query}");
    }
}
