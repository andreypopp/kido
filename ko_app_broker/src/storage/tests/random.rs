//! Random queries and commits: after each commit, what a watch client holds is
//! compared with SQLite. A failure prints a reduced case as SQL.

#![allow(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "test code"
)]

use crate::TableName;
use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroU64,
    panic::{AssertUnwindSafe, catch_unwind},
    time::{Duration, Instant},
};

use crate::storage::hooks::Transaction;
use ko_wire::protocol::{
    decode,
    tools::{EnrollmentSecret, Service, ServiceName},
};
use rusqlite::TransactionBehavior;

use super::Project;
use crate::ipc::GUARD;
use crate::storage::{
    Database,
    sql::{self, Allowance, Scalar, Statement},
    watch::{Next, Peer, Registry, WatchError, WatchPlan},
};

mod compare;
mod compound;
mod concat;
mod count;
mod data;
mod expr;
mod heavy;
mod limits;
mod nested;
mod query;
mod reader;
mod reduce;
mod single;
mod sums;
mod ties;
mod unnest;
mod using;
mod watched;
mod window;
mod written;

use reduce::{reduce, report};

use compare::{Client, Held, History, Shown, identities, oracle, remember, rows_match};
use count::{Distinct, Observer, Tally};
use data::{Commit, Domain, IDS, MANY_IDS, Model, Rng};
use expr::{Checked, ExprQuery, Feature};
use query::{Expected, FIELDS, Reason, TABLES, Ty, generate::generate as query_of};
use watched::Watched;

const LEADER: u64 = 1;
const LAGGER: u64 = 2;
const OTHER: u64 = 3;

/// The seeds of expression queries, and of the statements written by hand.
const EXPRESSIONS: u64 = 1 << 34;
const WRITTEN: u64 = 1 << 35;
const NESTED: u64 = 1 << 36;
const USING: u64 = 1 << 37;
const COMPOUND: u64 = 1 << 38;
/// One row beside an aggregate, and the other forms that gained a plan later.
const SINGLE: u64 = 1 << 39;
const WINDOW: u64 = 1 << 40;
/// Window functions over rows that are tied at the open.
const TIES: u64 = 1 << 41;
/// Queries in FROM with LIMIT.
const LIMITED: u64 = 1 << 42;
/// Expression queries with values from queries over lists of the row.
const LISTS: u64 = 1 << 43;
/// Queries with lists of earlier sources in FROM.
const UNNEST: u64 = 1 << 44;
/// `group_concat` and the JSON aggregates.
const CONCAT: u64 = 1 << 45;
const TWO_63: f64 = 9_223_372_036_854_775_808.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Path {
    Images,
    Probes,
}

#[derive(Debug, Clone)]
struct Case {
    query: Watched,
    setup: Vec<Statement>,
    commits: Vec<Commit>,
    path: Path,
    /// A second watch of the same registry, which shares its captured rows.
    second: Option<Watched>,
    heavy: Option<heavy::Kind>,
    /// Whether to wait at the end for the return of a view.
    calm: bool,
    tight: Option<limits::Tight>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Rows,
    Version,
    Keys,
    Stats,
    Sources,
    Watch,
    Panic,
    /// The case itself is not valid.
    Invalid,
}

#[derive(Debug)]
struct Failure {
    kind: Kind,
    detail: String,
}

fn failure(kind: Kind, detail: impl Into<String>) -> Failure {
    Failure {
        kind,
        detail: detail.into(),
    }
}

fn invalid(error: impl std::fmt::Display) -> Failure {
    failure(Kind::Invalid, error.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    Compared,
    /// SQLite refuses the statement for a value, and so does the watch.
    Errored,
    /// The watch has rows where SQLite refuses the statement.
    ErroredRows,
    /// SQLite has a value that a client cannot hold, and the watch ends.
    Unrepresentable,
    /// A watch went to SQLite at the time limit.
    TimedOut,
    /// Not even the result of SQLite fits a small watch memory.
    Refused,
}

/// A fifth of the seeds have many ids and weak or no filters.
fn large(seed: u64) -> bool {
    seed % 5 == 4
}

fn generate(seed: u64) -> Case {
    let ids = if large(seed) { MANY_IDS } else { IDS };
    let mut rng = Rng(
        seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0x2545_F491_4F6C_DD1D,
        ids,
        Domain::Words,
    );
    for _ in 0..4 {
        rng.below(2);
    }
    if seed >= EXPRESSIONS {
        return expression_case(seed, &mut rng);
    }
    if seed >= heavy::HEAVY {
        let (case, calm, tight) = if seed >= limits::LIMITS {
            limits::case(seed, &mut rng)
        } else {
            (heavy::case(seed, &mut rng), false, None)
        };
        return Case {
            query: Watched::Tree(Box::new(case.query)),
            setup: case.setup,
            commits: case.commits,
            path: Path::Images,
            second: None,
            heavy: Some(case.kind),
            calm,
            tight,
        };
    }
    let query = query_of(&mut rng);
    let mut model = Model::default();
    let setup = model.seed(&mut rng);
    let second = (rng.below(4) == 0).then(|| query_of(&mut rng));
    let mut used = query.reads();
    let mut sql = query.statement().sql;
    if let Some(second) = &second {
        used.extend(second.reads());
        sql += &second.statement().sql;
    }
    let read = columns_of(&sql);
    let commits = (0..10 + rng.below(21))
        .map(|_| model.commit(&mut rng, &used, &read))
        .collect();
    Case {
        query: Watched::Tree(Box::new(query)),
        setup,
        commits,
        path: Path::Images,
        second: second.map(|q| Watched::Tree(Box::new(q))),
        heavy: None,
        calm: false,
        tight: None,
    }
}

/// The columns that a statement names.
fn columns_of(sql: &str) -> Vec<usize> {
    (1..FIELDS.len())
        .filter(|&field| {
            sql.split(|c: char| !(c.is_ascii_alphanumeric() || c == '.'))
                .any(|word| word.ends_with(&format!(".{}", FIELDS[field].name)))
        })
        .collect()
}

/// Shuffles the inserts, and inserts some rows a second time after a delete.
fn out_of_order(setup: &mut Vec<Statement>, rng: &mut Rng) {
    for at in (1..setup.len()).rev() {
        setup.swap(at, rng.below(at + 1));
    }
    let mut again = Vec::new();
    for insert in setup.iter() {
        if rng.chance(30)
            && let Some(table) = insert.sql.split_whitespace().nth(2)
            && let Some(id) = insert.params.first()
        {
            again.push(Statement {
                sql: format!("DELETE FROM {table} WHERE id = ?"),
                params: vec![id.clone()],
            });
            again.push(insert.clone());
        }
    }
    setup.extend(again);
}

fn expression_case(seed: u64, rng: &mut Rng) -> Case {
    let limited = (LIMITED..LISTS).contains(&seed);
    let query = if seed >= CONCAT {
        rng.1 = IDS;
        Watched::Concat(Box::new(concat::generate(rng)))
    } else if seed >= UNNEST {
        rng.1 = IDS;
        let query = unnest::generate(rng);
        rng.2 = if query.mixed {
            Domain::MixedLists
        } else {
            Domain::Lists
        };
        Watched::Unnest(Box::new(query))
    } else if limited {
        rng.1 = IDS;
        Watched::Nested(Box::new(nested::generate_limited(rng)))
    } else if (TIES..LIMITED).contains(&seed) {
        rng.1 = IDS;
        Watched::Windows(Box::new(window::generate_tied(rng)))
    } else if (WINDOW..TIES).contains(&seed) {
        rng.1 = IDS;
        Watched::Windows(Box::new(window::generate(rng)))
    } else if (SINGLE..WINDOW).contains(&seed) {
        rng.1 = IDS;
        Watched::Single(Box::new(single::generate(rng)))
    } else if (COMPOUND..SINGLE).contains(&seed) {
        rng.1 = IDS;
        Watched::Compound(Box::new(compound::generate(rng)))
    } else if (USING..COMPOUND).contains(&seed) {
        rng.1 = IDS;
        Watched::Using(Box::new(using::generate(rng)))
    } else if (NESTED..USING).contains(&seed) {
        // Few rows, for subqueries of each row.
        rng.1 = IDS;
        Watched::Nested(Box::new(nested::generate(rng)))
    } else if (WRITTEN..NESTED).contains(&seed) {
        let count = written::WRITTEN.len() as u64;
        let at = usize::try_from((seed - WRITTEN) % count).unwrap();
        rng.2 = written::WRITTEN[at].domain;
        Watched::Written(written::WRITTEN[at])
    } else {
        let query = expr::generate::generate(rng, seed >= LISTS);
        // Joins without a condition stay cheap with few rows.
        if query.joins.len() > 1 {
            rng.1 = IDS;
        }
        Watched::Expr(Box::new(query))
    };
    let mut model = Model::default();
    let mut setup = model.seed(rng);
    // Tables that are empty at the start.
    let reversed = matches!(&query, Watched::Written(query) if query.reversed);
    if rng.chance(12) && !(TIES..LIMITED).contains(&seed) && !reversed {
        (model, setup) = (Model::default(), Vec::new());
    }
    // The first comparison drops a plan that is wrong, so it must see no row.
    if matches!(
        query,
        Watched::Using(_) | Watched::Compound(_) | Watched::Windows(_)
    ) && rng.chance(30)
        && seed < TIES
    {
        (model, setup) = (Model::default(), Vec::new());
    }
    // Ties that come only in a later commit keep the plan of a shared window.
    if matches!(&query, Watched::Windows(query) if query.shared()) && rng.chance(60) && seed < TIES
    {
        (model, setup) = (Model::default(), Vec::new());
    }
    // One row also over empty tables.
    if matches!(query, Watched::Single(_)) && rng.chance(35) {
        (model, setup) = (Model::default(), Vec::new());
    }
    // A list in a call of a window keeps no plan over rows, so only empty tables
    // at the open show a wrong one.
    if matches!(&query, Watched::Concat(query) if query.starts_empty()) {
        (model, setup) = (Model::default(), Vec::new());
    }
    if matches!(&query, Watched::Written(query) if query.starts_empty()) {
        (model, setup) = (Model::default(), Vec::new());
    }
    // No row, and so no padded row, before the commits.
    if let Watched::Expr(expr) = &query {
        let percent = if expr.joins.iter().any(|join| join.kind.outer()) {
            35
        } else {
            5
        };
        if rng.chance(percent) {
            setup.extend(model.clear(expr.from).statements);
        }
    }
    // SQLite reads tied rows as they were inserted, which is not the order of
    // their ids here.
    if limited || matches!(query, Watched::Windows(_)) && (seed >= TIES || rng.chance(50)) {
        out_of_order(&mut setup, rng);
    }
    // Rowid order against id order.
    if reversed {
        setup.sort_by_cached_key(|insert| format!("{:?}", insert.params.first()));
        setup.reverse();
    }
    let used = query.reads();
    let read = columns_of(&query.statement().sql);
    let mut commits = Vec::new();
    let count = 10 + rng.below(15);
    // The plan has to last for some commits, and then meets the new kind.
    let turns = match &query {
        Watched::Nested(nested) => nested.turns(),
        Watched::Compound(compound) => compound.turns(),
        _ => None,
    };
    for at in 0..count {
        // A table that gets empty, and fills again with the commits after.
        if at == count / 3 && matches!(query, Watched::Single(_)) && rng.chance(30) {
            commits.push(model.clear(used[rng.below(used.len())]));
        }
        if let Some(table) = turns.filter(|_| at == count / 2) {
            // The value that the turning columns of both profiles test.
            commits.push(model.turn(table, nested::TURN));
        }
        // The rows that LIMIT takes go often, so that others come.
        if limited && at % 2 == 1 {
            let table = used[rng.below(used.len())];
            commits.extend(model.cut(rng, table, &read));
        }
        let table = used[rng.below(used.len())];
        let column = read.get(rng.below(read.len().max(1))).copied();
        match column.filter(|_| rng.chance(12)) {
            Some(column) => commits.extend(model.vanish(rng, table, column).into_iter().flatten()),
            None if rng.chance(1) => commits.push(model.clear(table)),
            None => commits.push(model.commit(rng, &used, &read)),
        }
    }
    Case {
        query,
        setup,
        commits,
        path: Path::Images,
        second: None,
        heavy: None,
        calm: false,
        tight: None,
    }
}

/// Opens the second watch of a case.
fn open_other(
    db: &mut Database,
    registry: &mut Registry,
    service: &Service,
    query: &Watched,
) -> Result<Result<Client, End>, Failure> {
    let schema = db.store.schema.clone();
    let (outcome, full) = db
        .store
        .transaction(GUARD, |tx| {
            let peer = Peer::new(NonZeroU64::new(OTHER).unwrap());
            let compiled = schema.transaction().load(tx)?;
            let outcome = registry.watch(tx, &compiled, peer, service, query.statement());
            Ok((outcome, oracle(tx, query)))
        })
        .map_err(invalid)?;
    let full = match full? {
        Ok(full) => full,
        Err(end) => return Ok(Err(end)),
    };
    let outcome = outcome.map_err(|e| failure(Kind::Watch, format!("open second: {e:?}")))?;
    let mut client = Client::new(outcome);
    let peer = Peer::new(NonZeroU64::new(OTHER).unwrap());
    client.sqlite = matches!(registry.plan(peer, client.watch), Ok(WatchPlan::Sqlite));
    rows_match(&client, &full, query)?;
    Ok(Ok(client))
}

/// Pulls the second watch and compares it.
fn pull_other(
    db: &mut Database,
    registry: &mut Registry,
    client: &mut Client,
    query: &Watched,
) -> Result<Option<End>, Failure> {
    let schema = db.store.schema.clone();
    let (next, full) = db
        .store
        .transaction(GUARD, |tx| {
            let peer = Peer::new(NonZeroU64::new(OTHER).unwrap());
            let compiled = schema.transaction().load(tx)?;
            let next = registry.next(tx, &compiled, peer, client.watch, Some(client.version));
            Ok((next, oracle(tx, query)))
        })
        .map_err(invalid)?;
    let full = match full? {
        Ok(full) => full,
        Err(end) => return Ok(Some(end)),
    };
    let next = next.map_err(|e| failure(Kind::Watch, format!("next of second: {e:?}")))?;
    client.apply(next)?;
    let peer = Peer::new(NonZeroU64::new(OTHER).unwrap());
    client.sqlite = matches!(registry.plan(peer, client.watch), Ok(WatchPlan::Sqlite));
    rows_match(client, &full, query).map_err(|mut f| {
        f.detail = format!("second watch: {}", f.detail);
        f
    })?;
    Ok(None)
}

/// The table `t` of each service.
fn definition() -> String {
    let mut properties = Vec::new();
    let mut required = Vec::new();
    for field in &FIELDS {
        let name = field.name;
        let kind = match field.ty {
            Ty::Text | Ty::Ref => "string",
            Ty::Int => "integer",
            Ty::Real => "number",
            Ty::Bool => "boolean",
        };
        // The row id prefix omits the service, so all tables share their id values.
        let format = if name == "id" {
            r#","pattern":"^t_[0-9a-hjkmnp-tv-z]{20}$""#
        } else {
            ""
        };
        properties.push(format!(r#""{name}":{{"type":"{kind}"{format}}}"#));
        if !field.nullable {
            required.push(format!(r#""{name}""#));
        }
    }
    format!(
        r#"{{"name":"t","schema":{{"type":"object","additionalProperties":false,"properties":{{{}}},"required":[{}]}}}}"#,
        properties.join(","),
        required.join(",")
    )
}

fn setup(project: &Project, statements: &[Statement]) -> Result<(Database, Service), Failure> {
    let mut db = project.open();
    let services: Vec<Service> = (0..TABLES)
        .map(|table| {
            db.enroll(
                &ServiceName::try_from(format!("s{table}")).unwrap(),
                &EnrollmentSecret::try_from("1".repeat(64)).unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service
        })
        .collect();
    let service = services[0].clone();
    db.store
        .transaction(GUARD, |tx| {
            for owner in &services {
                sql::define(tx, owner, &decode(definition().as_bytes()).unwrap())?;
            }
            for statement in statements {
                sql::execute(tx, statement, sql::Mode::Execute)?;
            }
            Ok(())
        })
        .map_err(invalid)?;
    // The store keeps a schema only from a read transaction, as the reads of production.
    let tx = Transaction::new_unchecked(&db.store.connection, TransactionBehavior::Deferred)
        .map_err(invalid)?;
    db.store.schema.transaction().load(&tx).map_err(invalid)?;
    drop(tx);
    Ok((db, service))
}

/// The tables that the program of `sql` opens.
fn opened(tx: &Transaction<'_>, statement: &Statement) -> rusqlite::Result<BTreeSet<TableName>> {
    let mut roots = BTreeMap::new();
    let mut schema = tx.prepare("SELECT rootpage, tbl_name FROM main.sqlite_schema")?;
    let mut rows = schema.query([])?;
    while let Some(row) = rows.next()? {
        roots.insert(row.get::<_, i64>(0)?, row.get::<_, String>(1)?);
    }
    let mut program = tx.prepare(&format!("EXPLAIN {}", statement.sql))?;
    let mut rows = program.raw_query();
    let mut tables = BTreeSet::new();
    while let Some(row) = rows.next()? {
        let (opcode, database): (String, i64) = (row.get(1)?, row.get(4)?);
        if matches!(opcode.as_str(), "OpenRead" | "ReopenIdx") && database == 0 {
            tables.insert(TableName::from(roots[&row.get::<_, i64>(3)?].as_str()));
        }
    }
    Ok(tables)
}

/// Whether a table holds a value that a sum of `REAL` values cannot take.
fn holds_large(db: &mut Database) -> Result<bool, Failure> {
    let sql = r#"SELECT count(*) FROM "s0.t" WHERE abs(r) >= ?"#;
    db.store
        .connection
        .query_row(sql, [heavy::big()], |row| row.get::<_, i64>(0))
        .map(|count| count > 0)
        .map_err(invalid)
}

/// Whether the present values make the view of an expression query leave its
/// plan. `seen` holds, for each computed value, the kinds since the last seed.
fn mixed(
    db: &mut Database,
    query: &ExprQuery,
    rows_of: fn(&ExprQuery, &expr::Expr) -> Statement,
    seen: &mut Vec<[bool; 2]>,
) -> Result<bool, Failure> {
    let checked = query.checked();
    seen.resize(checked.len(), [false; 2]);
    let mut leaves = false;
    db.store
        .transaction(GUARD, |tx| {
            for ((kind, expr), seen) in checked.iter().zip(seen.iter_mut()) {
                // A statement that fails for a value has no rows.
                let Ok(result) = sql::execute(tx, &rows_of(query, expr), sql::Mode::Watch) else {
                    continue;
                };
                let values = || result.rows.iter().map(|row| &row[0]);
                if *kind == Checked::Sum {
                    let mut groups = BTreeMap::<String, u128>::new();
                    for row in &result.rows {
                        if let Scalar::Integer(n) = row[0] {
                            *groups.entry(format!("{:?}", &row[1..])).or_default() +=
                                u128::from(n.unsigned_abs());
                        }
                    }
                    leaves |= groups.values().any(|sum| *sum > i64::MAX as u128)
                        || values().any(|v| matches!(v, Scalar::Text(_)));
                    continue;
                }
                seen[0] |= values().any(|v| matches!(v, Scalar::Integer(_)));
                seen[1] |= values().any(|v| {
                    // A real outside of `i64` equals no integer.
                    matches!(v, Scalar::Real(n) if *kind == Checked::Extreme
                        || n.fract() == 0.0 && (-TWO_63..TWO_63).contains(n))
                });
                leaves |= seen[0] && seen[1]
                    || values()
                        .any(|v| matches!(v, Scalar::Real(n) if *n == 0.0 && n.is_sign_negative()));
            }
            Ok(())
        })
        .map_err(invalid)?;
    Ok(leaves)
}

/// A limit refusal never counts as unsupported, and a view on SQLite has a reason.
fn refusal(registry: &Registry, plan: WatchPlan) -> Result<(), Failure> {
    let stats = registry.stats();
    let reasons = stats.work_errors + stats.timeouts + stats.no_memory + stats.value_errors;
    if stats.unsupported > 0 || plan == WatchPlan::Sqlite && reasons == 0 {
        return Err(failure(Kind::Stats, format!("{plan:?} with {stats:?}")));
    }
    Ok(())
}

/// Whether a watch can end for `error`: under a small memory, with a result
/// of at least half of it.
fn too_large(case: &Case, error: &WatchError, full: &[compare::Keyed]) -> bool {
    matches!(error, WatchError::Limit)
        && matches!(case.tight, Some(limits::Tight::Memory(views))
            if format!("{full:?}").len() >= views / 2)
}

/// The rows of the table that the large cases write.
fn rows_of_first(db: &mut Database) -> Result<usize, Failure> {
    db.store
        .connection
        .query_row(r#"SELECT count(*) FROM "s0.t""#, [], |row| row.get(0))
        .map_err(invalid)
}

/// Whether a text of the case can have a NUL.
fn has_nul(case: &Case) -> bool {
    case.setup
        .iter()
        .chain(case.commits.iter().flat_map(|commit| &commit.statements))
        .flat_map(|statement| &statement.params)
        .any(|param| matches!(param, Scalar::Text(text) if text.contains('\0')))
}

/// Whether the values of the present rows can keep a view on SQLite.
fn may_stay(case: &Case, db: &mut Database) -> Result<bool, Failure> {
    let values = match &case.query {
        Watched::Expr(expr) => mixed(db, expr, ExprQuery::all_rows_of, &mut Vec::new())?,
        _ => false,
    };
    Ok(values || case.query.either(has_nul(case)))
}

/// Counts a view that does not have the plan that the rules give; the case goes
/// on with the plan that it has. The first of a run.
fn unplanned(expected: Expected, plan: WatchPlan, opened: bool, value_error: bool) {
    heavy::seen(|seen| {
        seen.unplanned
            .get_or_insert((expected, plan, opened, value_error));
    });
}

fn decided_plan(query: &Watched, plan: WatchPlan) -> Result<(), Failure> {
    if query.strict() && plan == WatchPlan::Incremental {
        return Err(failure(
            Kind::Rows,
            "a plan for a column that no group key decides".to_owned(),
        ));
    }
    Ok(())
}

fn run(case: &Case, mut tally: Option<&mut Tally>) -> Result<End, Failure> {
    let query = &case.query;
    let project = Project::new();
    let (mut db, service) = setup(&project, &case.setup)?;
    let mut registry = match case.tight {
        Some(limits::Tight::Memory(views)) => {
            // The reserve is for the recordings of changes.
            let reserve = 4 << 20;
            Registry::with_allowance(db.id(), Allowance::with_reserve(views + reserve, reserve))
        }
        _ => Registry::new(db.id()),
    };
    // A slow host must not fail a case.
    registry.time_limit(match case.tight {
        Some(limits::Tight::Time(limit)) => Some(limit),
        _ => None,
    });
    let schema = db.store.schema.clone();
    let statement = query.statement();
    let expected = query.expected();
    let want = match expected {
        Expected::Incremental => WatchPlan::Incremental,
        Expected::Sqlite(_) => WatchPlan::Sqlite,
    };
    let peer = |n| Peer::new(NonZeroU64::new(n).unwrap());

    let thrown = case.heavy == Some(heavy::Kind::Thrown);
    let keyed = match query {
        Watched::Expr(expr) if want == WatchPlan::Incremental => Some(expr),
        _ => None,
    };
    let mut first = if thrown && holds_large(&mut db)? {
        WatchPlan::Sqlite
    } else {
        want
    };
    let (mut kinds, mut wide) = (Vec::new(), Vec::new());
    // Only rows that no result holds mix the kinds: either plan is right.
    let mut unsure = false;
    if let Some(expr) = keyed {
        unsure = mixed(&mut db, expr, ExprQuery::all_rows_of, &mut wide)?;
        if mixed(&mut db, expr, ExprQuery::rows_of, &mut kinds)? {
            (first, unsure) = (WatchPlan::Sqlite, false);
        }
    }
    let either = query.either(has_nul(case));
    let limited = case.heavy == Some(heavy::Kind::Limits);
    let mut observer = query.tree().filter(|_| tally.is_some()).map(Observer::new);
    let mut distinct: Vec<Distinct> = match query {
        Watched::Expr(expr) => expr
            .distinct_aggregates()
            .into_iter()
            .map(|aggregate| Distinct::new(expr.distinct_counts(aggregate)))
            .collect(),
        _ => Vec::new(),
    };
    let mut clients = Vec::new();
    let mut held: Held = Vec::new();
    // Of the leader, for a plan.
    let mut shown = Shown::default();
    let mut history = History::default();
    for who in [LEADER, LAGGER] {
        let (opened_watch, full, tables) = db
            .store
            .transaction(GUARD, |tx| {
                let compiled = schema.transaction().load(tx)?;
                let watch = registry.watch(tx, &compiled, peer(who), &service, statement.clone());
                let full = oracle(tx, query);
                let sources =
                    sql::execute(tx, &statement, sql::Mode::Watch).map(|result| result.sources);
                let tables = match sources {
                    Ok(sources) => Some((opened(tx, &statement)?, sources)),
                    Err(_) => None,
                };
                Ok((watch, full, tables))
            })
            .map_err(invalid)?;
        let full = match full? {
            Ok(full) => full,
            Err(End::Errored) if opened_watch.is_ok() => return Ok(End::ErroredRows),
            Err(end) => return Ok(end),
        };
        let watch = match opened_watch {
            Ok(watch) => watch,
            Err(error) if too_large(case, &error, &full) => return Ok(End::Refused),
            Err(error) => return Err(failure(Kind::Watch, format!("open: {error:?}"))),
        };
        if let Some((tables, sources)) = tables
            && !tables.is_subset(&sources)
        {
            return Err(failure(
                Kind::Sources,
                format!("opens {tables:?}, sources {sources:?}"),
            ));
        }
        let mut client = Client::new(watch);
        let plan = registry.plan(peer(who), client.watch).unwrap();
        client.sqlite = plan == WatchPlan::Sqlite;
        decided_plan(query, plan)?;
        rows_match(&client, &full, query)?;
        let stats = registry.stats();
        let failed = stats.value_errors + stats.work_errors + stats.no_memory + stats.timeouts;
        // A tie at a cut alone may not lose the plan.
        if plan == WatchPlan::Sqlite && full.has_ties && failed == 0 && query.limited() {
            let planned = db
                .store
                .transaction(GUARD, |tx| {
                    let compiled = crate::storage::sql::compiled(tx);
                    let context = crate::storage::sql::QueryContext::reading(tx, &compiled)?;
                    crate::storage::watch::planned_limit(&context, &statement)
                })
                .map_err(invalid)?;
            match planned {
                Some(true) => {
                    return Err(failure(
                        Kind::Watch,
                        "a tie at a cut: a plan, and the view opens on SQLite",
                    ));
                }
                Some(false) => heavy::seen(|seen| seen.unwritten = true),
                None => {}
            }
        }
        // The third profile takes each plan.
        let first = if limited || either || unsure {
            if limited {
                refusal(&registry, plan)?;
            }
            plan
        } else {
            first
        };
        if plan != first && registry.stats().timeouts > 0 {
            return Ok(End::TimedOut);
        }
        // A form with a value of a list must have its plan. SQLite drops the
        // query of a condition that a constant decides, and the program is
        // refused for its count of SELECTs.
        let decided = ["IN ())", "TRUE OR ", "FALSE AND "];
        if !decided.iter().any(|text| statement.sql.contains(text))
            && first == WatchPlan::Incremental
            && plan == WatchPlan::Sqlite
            && registry.stats().value_errors == 0
            && matches!(query, Watched::Expr(expr) if expr.features().contains(&Feature::List))
        {
            return Err(failure(Kind::Watch, "no plan for a value of a list"));
        }
        // A list in FROM must have its plan, but for a guard.
        let stats = registry.stats();
        if matches!(query, Watched::Unnest(_))
            && want == WatchPlan::Incremental
            && plan == WatchPlan::Sqlite
            && !(either && stats.value_errors > 0)
        {
            return Err(failure(
                Kind::Watch,
                format!("no plan for a list: {stats:?}"),
            ));
        }
        if plan != first {
            unplanned(expected, plan, true, registry.stats().value_errors > 0);
        }
        if who == LEADER {
            heavy::seen(|seen| {
                seen.opened = plan == WatchPlan::Incremental;
                seen.tie_open = full.has_ties;
                seen.otherwise = full.otherwise(query.window().0);
            });
            held = remember(&client, &full, query);
            if plan == WatchPlan::Sqlite {
                history.record(&Shown::new(&client, Vec::new(), query));
            } else {
                let all = db
                    .store
                    .transaction(GUARD, |tx| Ok(identities(tx, query)))
                    .map_err(invalid)??;
                shown = Shown::new(&client, all, query);
                history.record(&shown);
                if let Some(observer) = &mut observer {
                    observer.tied(None, &shown);
                }
            }
            if let Some((observer, tree)) = observer.as_mut().zip(query.tree()) {
                let snapshot = db
                    .store
                    .transaction(GUARD, |tx| observer.snapshot(tx))
                    .map_err(invalid)?;
                observer.open(tree, &full, snapshot);
            }
        }
        clients.push(client);
    }
    let [mut leader, mut lagger] = <[Client; 2]>::try_from(clients).unwrap();
    let mut other = None;
    if let Some(second) = &case.second {
        let client = match open_other(&mut db, &mut registry, &service, second)? {
            Ok(client) => client,
            Err(end) => return Ok(end),
        };
        other = Some((client, second));
    }

    let mut last = registry.plan(peer(LEADER), leader.watch).unwrap();
    // Successful steps since a work reseed of the present plan.
    let mut since_work: Option<u32> = None;
    let mut overflowed = false;
    let (mut listed, mut touches, mut at) = (0, 0_u64, 0_usize);
    let mut large_now = thrown && holds_large(&mut db)?;
    loop {
        // A view on SQLite without a large value must come back.
        let stats = registry.stats();
        // After the commits of a limit case, a view that left for work, time or
        // a value must be able to return.
        let calm = limited
            && listed == case.commits.len()
            && case.calm
            && last == WatchPlan::Sqlite
            && stats.work_errors + stats.timeouts + stats.value_errors > 0
            && stats.no_memory == 0;
        let touching = calm || thrown && last == WatchPlan::Sqlite && !large_now;
        let commit = if touching {
            touches += 1;
            if touches > if calm { 3_000 } else { 20_000 } {
                unplanned(expected, last, false, stats.value_errors > 0);
                return Ok(End::Compared);
            }
            heavy::seen(|seen| seen.touches += 1);
            &if calm {
                limits::touch(touches)
            } else {
                heavy::touch(touches)
            }
        } else if let Some(commit) = case.commits.get(listed) {
            listed += 1;
            commit
        } else {
            break;
        };
        at += 1;
        let before = registry.stats();
        let large = case.heavy.is_some() && case.path == Path::Probes;
        let held_before = if large { rows_of_first(&mut db)? } else { 0 };
        let reseeds = before.changed_reseeds;
        // The reducer can leave a commit empty, and storage refuses that.
        if commit.statements.is_empty() {
            continue;
        }
        let result = match case.path {
            Path::Images => db.capture_write_projected(&service, &mut registry, &commit.statements),
            Path::Probes => db.capture_write(
                sql::CaptureStrategy::PerWrite,
                &service,
                &mut registry,
                &commit.statements,
            ),
        };
        match (result, commit.rollback) {
            (Ok((_, changes)), false) => registry.commit(changes),
            (Err(_), true) => {}
            (result, _) => {
                return Err(invalid(format!(
                    "commit {at}: rollback {}, {:?}",
                    commit.rollback,
                    result.map(|_| ())
                )));
            }
        }
        // The capture of keys gives up after 10,000 rows, and each view is rebuilt.
        let over = large && held_before + rows_of_first(&mut db)? > 10_000;
        overflowed |= over;
        if let Some((client, second)) = &mut other
            && let Some(end) =
                pull_other(&mut db, &mut registry, client, second).map_err(|mut f| {
                    f.detail = format!("after commit {at}: {}", f.detail);
                    f
                })?
        {
            return Ok(end);
        }
        let lags = at % 3 == 0 || listed == case.commits.len();
        let mut took = Duration::ZERO;
        let (leader_next, lagger_next, full) = db
            .store
            .transaction(GUARD, |tx| {
                let compiled = schema.transaction().load(tx)?;
                let mut next = |who, client: &Client| {
                    let (watch, after) = (client.watch, Some(client.version));
                    registry.next(tx, &compiled, peer(who), watch, after)
                };
                // The first pull refreshes the view.
                let start = Instant::now();
                let first = next(LEADER, &leader);
                took = start.elapsed();
                let second = lags.then(|| next(LAGGER, &lagger));
                Ok((first, second, oracle(tx, query)))
            })
            .map_err(invalid)?;
        let full = match full? {
            Ok(full) => full,
            Err(End::Errored)
                if [Some(&leader_next), lagger_next.as_ref()]
                    .into_iter()
                    .flatten()
                    .any(Result::is_ok) =>
            {
                return Ok(End::ErroredRows);
            }
            Err(end) => return Ok(end),
        };
        if [Some(&leader_next), lagger_next.as_ref()]
            .into_iter()
            .flatten()
            .any(|next| matches!(next, Err(error) if too_large(case, error, &full)))
        {
            return Ok(End::Refused);
        }
        let here = |mut f: Failure| {
            f.detail = format!("after commit {at}: {}", f.detail);
            f
        };
        let next = leader_next.map_err(|e| here(failure(Kind::Watch, format!("next: {e:?}"))))?;
        let unchanged = matches!(next, Next::Current(_));
        let had = leader.rows();
        leader.apply(next).map_err(here)?;
        // One view serves both watches.
        let plan = registry.plan(peer(LEADER), leader.watch).unwrap();
        decided_plan(query, plan).map_err(here)?;
        heavy::seen(|seen| {
            seen.back |= seen.lost && plan != WatchPlan::Sqlite;
            seen.lost |= seen.opened && plan == WatchPlan::Sqlite;
        });
        leader.sqlite = plan == WatchPlan::Sqlite;
        heavy::seen(|seen| seen.tie_later |= full.has_ties);
        rows_match(&leader, &full, query).map_err(here)?;
        if let Some(next) = lagger_next {
            let next = next.map_err(|e| here(failure(Kind::Watch, format!("next: {e:?}"))))?;
            lagger.apply(next).map_err(here)?;
            lagger.sqlite = leader.sqlite;
            rows_match(&lagger, &full, query).map_err(here)?;
        }
        let stats = registry.stats();
        let mut wanted = if limited { plan } else { want };
        if thrown {
            large_now = holds_large(&mut db)?;
            wanted = match (large_now, last) {
                (true, _) => WatchPlan::Sqlite,
                (false, WatchPlan::Incremental) => WatchPlan::Incremental,
                (false, WatchPlan::Sqlite) => plan,
            };
        }
        if let Some(expr) = keyed {
            // The next plan seeds from the present rows.
            if last == WatchPlan::Sqlite {
                kinds.clear();
                wide.clear();
            }
            let unsure = mixed(&mut db, expr, ExprQuery::all_rows_of, &mut wide)?;
            wanted = match (mixed(&mut db, expr, ExprQuery::rows_of, &mut kinds)?, last) {
                (true, _) => WatchPlan::Sqlite,
                (false, WatchPlan::Incremental) if unsure => plan,
                (false, WatchPlan::Incremental) => WatchPlan::Incremental,
                (false, WatchPlan::Sqlite) => plan,
            };
        }
        if either {
            wanted = plan;
        }
        if plan != wanted && stats.timeouts > 0 {
            return Ok(End::TimedOut);
        }
        let moved = plan != last;
        if moved {
            heavy::seen(|seen| match plan {
                WatchPlan::Incremental => seen.returns += 1,
                WatchPlan::Sqlite => seen.throws += 1,
            });
        }
        last = plan;
        if limited {
            let worked = stats.work_reseeds - before.work_reseeds;
            refusal(&registry, plan).map_err(here)?;
            heavy::seen(|seen| seen.slowest = seen.slowest.max(took));
            if worked > 0 {
                if worked > 1 || since_work.is_some() {
                    return Err(here(failure(
                        Kind::Stats,
                        format!("a second work reseed after {since_work:?} steps: {stats:?}"),
                    )));
                }
                since_work = Some(0);
            } else if stats.refreshes > before.refreshes
                && plan == WatchPlan::Incremental
                && !moved
                && stats.changed_reseeds == reseeds
            {
                since_work = since_work.map(|n| n + 1).filter(|&n| n < 64);
            }
            if plan == WatchPlan::Sqlite {
                since_work = None;
            }
            heavy::seen(|seen| {
                seen.work_reseeds = stats.work_reseeds;
                seen.work_errors = stats.work_errors;
                seen.timeouts = stats.timeouts;
                seen.no_memory = stats.no_memory;
                seen.value_errors = stats.value_errors;
                seen.changed |= !unchanged;
            });
        } else if case.heavy.is_some() {
            let seeded = stats.changed_reseeds - reseeds;
            heavy::seen(|seen| {
                seen.reseeds += seeded;
                seen.work_reseeds = stats.work_reseeds;
            });
            // Without an expectation, only a commit of more than 4,096 keys may.
            let fine = match commit.reseed {
                Some(expected) => seeded == u64::from(expected),
                None => seeded == 0 || case.heavy == Some(heavy::Kind::BulkLarge),
            };
            if !fine {
                return Err(here(failure(
                    Kind::Stats,
                    format!("expected reseed {:?}: {stats:?}", commit.reseed),
                )));
            }
            if !unchanged && !commit.rollback {
                heavy::seen(|seen| seen.changed = true);
            }
        }
        if matches!(query, Watched::Unnest(_))
            && want == WatchPlan::Incremental
            && (plan != wanted || plan == WatchPlan::Sqlite && stats.value_errors == 0)
        {
            return Err(here(failure(
                Kind::Watch,
                format!("no plan for a list: {stats:?}"),
            )));
        }
        if plan != wanted {
            let failed = stats.value_errors > before.value_errors;
            unplanned(expected, plan, false, failed);
        }
        // The counters of the registry are of all its watches.
        if want == WatchPlan::Incremental
            && heavy::SEEN.get().unplanned.is_none()
            && !matches!(case.tight, Some(limits::Tight::Memory(_)))
            && other.is_none()
            && (
                stats.reseeds * u64::from(!overflowed),
                stats.read_misses,
                stats.near_ties,
            ) != (0, 0, 0)
        {
            return Err(here(failure(Kind::Stats, format!("{stats:?}"))));
        }
        let now = remember(&leader, &full, query);
        if let (Some(observer), Some(tally), Some(tree)) =
            (&mut observer, tally.as_deref_mut(), query.tree())
        {
            let snapshot = db
                .store
                .transaction(GUARD, |tx| observer.snapshot(tx))
                .map_err(invalid)?;
            observer.commit(tally, tree, commit, &full, snapshot);
        }
        for counted in &mut distinct {
            let rows = db
                .store
                .transaction(GUARD, |tx| {
                    Ok(sql::execute(tx, &counted.statement, sql::Mode::Watch))
                })
                .map_err(invalid)?
                .map_err(|e| invalid(format!("distinct: {e}: {}", counted.statement.sql)))?
                .rows;
            let returned = counted.follow(&rows);
            heavy::seen(|seen| seen.zero_returns += returned);
        }
        if query.tree().is_none()
            && !commit.rollback
            && !held.iter().map(|h| &h.0.1).eq(now.iter().map(|n| &n.0.1))
        {
            heavy::seen(|seen| seen.changed = true);
        }
        // A seed in place of a step gives a new version and new keys.
        let reseeded = stats.changed_reseeds != reseeds
            || stats.work_reseeds != before.work_reseeds
            || stats.reseeds != before.reseeds;
        if plan == WatchPlan::Incremental {
            let all = db
                .store
                .transaction(GUARD, |tx| Ok(identities(tx, query)))
                .map_err(invalid)??;
            let after = Shown::new(&leader, all, query);
            // The counters are of all watches, so they speak only for one.
            let check = if moved || (other.is_none() && reseeded) {
                history.seeded(&after)
            } else {
                history.follows(&shown, &after, unchanged)
            };
            check.map_err(|(kind, detail)| here(failure(kind, detail)))?;
            history.record(&after);
            if let Some(observer) = &mut observer {
                observer.tied(Some(&shown), &after);
            }
            shown = after;
        } else {
            // A capture that gave up drops the result, so the next version is new.
            if query.total()
                && had == leader.rows()
                && !over
                && !moved
                && !reseeded
                && held.iter().map(|h| &h.0.1).eq(now.iter().map(|n| &n.0.1))
                && !unchanged
            {
                // The plan of SQLite compares rows.
                return Err(here(failure(
                    Kind::Version,
                    "a new version for an unchanged result",
                )));
            }
            // Its keys count for the next plan.
            history.record(&Shown::new(&leader, Vec::new(), query));
        }
        held = now;
    }
    if let (Some(observer), Some(tally)) = (observer, tally) {
        observer.finish(tally);
    }
    drop(db.close());
    Ok(End::Compared)
}

fn attempt(case: &Case, tally: Option<&mut Tally>) -> Result<End, Failure> {
    catch_unwind(AssertUnwindSafe(|| run(case, tally))).unwrap_or_else(|panic| {
        let text = panic
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| panic.downcast_ref::<&str>().copied())
            .unwrap_or("?");
        Err(failure(Kind::Panic, text))
    })
}

#[derive(Debug, Default)]
struct HeavyCount {
    cases: u64,
    incremental: u64,
    /// Incremental cases with a commit that changed the result.
    incremental_changed: u64,
    changed: u64,
    throws: u64,
    returns: u64,
    cases_with_two_returns: u64,
    reseeds: u64,
    touches: u64,
    work_reseeds: u64,
    /// The cases in which each counter grew.
    in_cases: BTreeMap<&'static str, u64>,
    slowest: Duration,
}

/// The cases of one form or join kind, by the plans that the registry gave.
#[derive(Debug, Default)]
struct PlanCount {
    cases: u64,
    /// The cases for which the rules give a plan.
    expected: u64,
    at_open: u64,
    /// Of those with a plan at the open: it stayed over all commits, or not.
    kept: u64,
    lost: u64,
    /// Of those lost: the view had a plan again after a later commit.
    back: u64,
    changed: u64,
}

impl PlanCount {
    fn add(&mut self, expected: bool, seen: heavy::Seen) {
        self.cases += 1;
        self.expected += u64::from(expected);
        self.at_open += u64::from(seen.opened);
        self.kept += u64::from(seen.opened && !seen.lost);
        self.lost += u64::from(seen.lost);
        self.back += u64::from(seen.back);
        self.changed += u64::from(seen.changed);
    }
}

#[derive(Debug, Default)]
struct Counts {
    cases: u64,
    unrepresentable: u64,
    timed_out: u64,
    refused: u64,
    heavy: BTreeMap<heavy::Kind, HeavyCount>,
    errored: u64,
    errored_rows: u64,
    /// For each form of expressions.
    forms: BTreeMap<Option<Feature>, PlanCount>,
    /// For each kind of join in a case.
    joins: BTreeMap<String, PlanCount>,
    /// All cases, by the measured plan.
    plans: PlanCount,
    /// Groups of a distinct aggregate that went to no value and returned, and
    /// the cases with one.
    zero_returns: [u64; 2],
    /// Cells equal in number and of another kind, and the cases with one.
    kinds: [u64; 2],
    /// Cells of tied rows that the check took by their peer group.
    tie_cells: u64,
    /// Runs without the plan of the rules, by how they differ.
    unplanned: BTreeMap<String, u64>,
    expected_incremental: u64,
    reasons: BTreeMap<Reason, u64>,
    failures: u64,
}

/// Each seed through both capture paths.
fn check(
    seeds: std::ops::Range<u64>,
    progress: bool,
    mut tally: Option<&mut [Tally; 2]>,
) -> (Counts, Vec<String>) {
    let mut counts = Counts::default();
    let mut reports = Vec::new();
    let mut seen = Vec::new();
    for seed in seeds {
        let mut case = generate(seed);
        counts.cases += 1;
        match case.query.expected() {
            Expected::Incremental => counts.expected_incremental += 1,
            Expected::Sqlite(reason) => *counts.reasons.entry(reason).or_default() += 1,
        }
        for path in [Path::Images, Path::Probes] {
            case.path = path;
            // The counters take each case once.
            let counted = tally
                .as_deref_mut()
                .filter(|_| path == Path::Images)
                .map(|[small, big]| if large(seed) { big } else { small });
            heavy::SEEN.set(heavy::Seen::default());
            nested::forget();
            let counted = counted.filter(|_| case.heavy.is_none());
            let result = attempt(&case, counted);
            if path == Path::Images && seed >= EXPRESSIONS {
                let seen = heavy::SEEN.get();
                let forms: Vec<Option<Feature>> = match &case.query {
                    Watched::Expr(query) => query.features().into_iter().map(Some).collect(),
                    _ => vec![None],
                };
                let incremental = case.query.expected() == Expected::Incremental;
                for form in forms {
                    counts.forms.entry(form).or_default().add(incremental, seen);
                }
                let kinds: BTreeSet<String> = match &case.query {
                    Watched::Nested(query) => query.forms(),
                    Watched::Using(query) => query.forms(),
                    Watched::Compound(query) => query.forms(),
                    Watched::Single(query) => query.forms(),
                    Watched::Windows(query) => query.forms(),
                    Watched::Expr(query) if query.joins.is_empty() => ["none".to_owned()].into(),
                    Watched::Expr(query) => query
                        .joins
                        .iter()
                        .map(|join| format!("{:?}", join.kind))
                        .collect(),
                    _ => ["written".to_owned()].into(),
                };
                let mut kinds = kinds;
                if seen.otherwise {
                    let shared = match &case.query {
                        Watched::Windows(query) => query.shared(),
                        query => query.expected() != Expected::Incremental,
                    };
                    let how = if shared { "shared name" } else { "inline OVER" };
                    kinds.insert(format!("numbered otherwise at the open, {how}"));
                }
                if seen.tie_open && !seen.opened {
                    kinds.insert("ties at the open, no plan".to_owned());
                }
                if seed >= LIMITED {
                    if seen.opened {
                        kinds.insert("limited: plan at the open".to_owned());
                    }
                    if seen.tie_open || seen.tie_later {
                        kinds.insert("limited: tie at a cut".to_owned());
                    }
                    if seen.unwritten {
                        kinds.insert("limited: tie at a cut, text not written".to_owned());
                    }
                    if seen.refill {
                        kinds.insert("limited: refill".to_owned());
                    }
                }
                if seen.tie_open {
                    kinds.insert("ties at the open".to_owned());
                } else if seen.tie_later {
                    kinds.insert("ties that come only later".to_owned());
                }
                for kind in kinds {
                    counts.joins.entry(kind).or_default().add(incremental, seen);
                }
                if seen.opened {
                    counts.zero_returns[0] += seen.zero_returns;
                    counts.zero_returns[1] += u64::from(seen.zero_returns > 0);
                }
            }
            if path == Path::Images {
                let seen = heavy::SEEN.get();
                let expected = case.query.expected() == Expected::Incremental;
                counts.plans.add(expected, seen);
                counts.kinds[0] += seen.kind_cells;
                counts.kinds[1] += u64::from(seen.kind_cells > 0);
                counts.tie_cells += seen.tie_cells;
            }
            if let Some((
                expected @ Expected::Sqlite(Reason::Never(_)),
                WatchPlan::Incremental,
                ..,
            )) = heavy::SEEN.get().unplanned
            {
                let sql = case.query.statement().sql;
                println!("PLAN for {expected:?}, seed {seed}: {sql}");
            }
            if let Some((expected, plan, opened, value_error)) = heavy::SEEN.get().unplanned {
                let when = if opened { "at the open" } else { "later" };
                let key = format!("{expected:?}, {plan:?} {when}, value error {value_error}");
                *counts.unplanned.entry(key).or_default() += 1;
            }
            if let Some(kind) = case.heavy
                && path == Path::Images
            {
                let seen = heavy::SEEN.get();
                let incremental = case.query.expected() == Expected::Incremental;
                let count = counts.heavy.entry(kind).or_default();
                count.cases += 1;
                count.incremental += u64::from(incremental);
                count.incremental_changed += u64::from(incremental && seen.changed);
                count.changed += u64::from(seen.changed);
                count.throws += seen.throws;
                count.returns += seen.returns;
                count.cases_with_two_returns += u64::from(seen.returns > 1);
                count.reseeds += seen.reseeds;
                count.touches += seen.touches;
                count.slowest = count.slowest.max(seen.slowest);
                count.work_reseeds += seen.work_reseeds;
                for (name, value) in [
                    ("work_errors", seen.work_errors),
                    ("work_reseeds", seen.work_reseeds),
                    ("timeouts", seen.timeouts),
                    ("no_memory", seen.no_memory),
                    ("value_errors", seen.value_errors),
                    ("returns", seen.returns),
                ] {
                    if value > 0 {
                        *count.in_cases.entry(name).or_default() += 1;
                    }
                }
            }
            match result {
                Ok(End::Compared) => {}
                Ok(End::Errored) => counts.errored += 1,
                Ok(End::ErroredRows) => {
                    counts.errored_rows += 1;
                    if progress && counts.errored_rows <= 3 {
                        let sql = case.query.statement().sql;
                        println!("rows for a failing statement, seed {seed} {path:?}: {sql}");
                    }
                }
                Ok(End::Unrepresentable) => counts.unrepresentable += 1,
                Ok(End::TimedOut) => counts.timed_out += 1,
                Ok(End::Refused) => counts.refused += 1,
                Err(failure) => {
                    counts.failures += 1;
                    // One reduced case for each kind of failure of each plan.
                    let class = (failure.kind, case.query.expected(), path);
                    if !seen.contains(&class) && reports.len() < 12 {
                        seen.push(class);
                        if progress {
                            let sql = case.query.statement().sql;
                            println!("seed {seed} {path:?}: {failure:?}\nsql: {sql}");
                        }
                        // A large case takes too long to reduce.
                        if matches!(
                            case.heavy,
                            Some(heavy::Kind::BulkLarge | heavy::Kind::Limits)
                        ) {
                            reports.push(format!("seed {seed} {path:?}: {failure:?}"));
                        } else {
                            let small = reduce(case.clone(), failure.kind);
                            reports.push(report(seed, &small));
                        }
                        if progress {
                            println!("{}", reports.last().unwrap());
                        }
                    }
                    break;
                }
            }
        }
        if progress && counts.cases % 500 == 0 {
            println!("seed {seed}: {counts:?}");
        }
    }
    (counts, reports)
}

#[test]
fn random_watches_match_sqlite() {
    let (counts, reports) = check(0..15, false, None);
    assert!(reports.is_empty(), "{counts:?}\n{}", reports.join("\n"));
    assert!(counts.expected_incremental > counts.cases / 3, "{counts:?}");
}

#[test]
fn random_expression_watches_match_sqlite() {
    // All written statements take too long in debug: every 40th, from the
    // seeds of `KO_IVM_SEEDS` all of them.
    let written = (WRITTEN..WRITTEN + written::WRITTEN.len() as u64).step_by(40);
    let expressions = (EXPRESSIONS..EXPRESSIONS + 4)
        .chain(LISTS..LISTS + 4)
        .chain(UNNEST..UNNEST + 8)
        .chain(CONCAT..CONCAT + 16);
    for seed in expressions.chain(written) {
        let (counts, reports) = check(seed..seed + 1, false, None);
        assert!(reports.is_empty(), "{counts:?}\n{}", reports.join("\n"));
    }
}

#[test]
#[ignore = "KO_IVM_SEED=n or KO_IVM_SEEDS=from..to, with --nocapture"]
fn random_watches_of_seeds() {
    let number = |text: &str| text.parse::<u64>().unwrap();
    let seeds = if let Ok(seed) = std::env::var("KO_IVM_SEED") {
        number(&seed)..number(&seed) + 1
    } else {
        let text = std::env::var("KO_IVM_SEEDS").unwrap();
        let (from, to) = text.split_once("..").unwrap();
        number(from)..number(to)
    };
    let mut tally = <[Tally; 2]>::default();
    let (counts, reports) = check(seeds, true, Some(&mut tally));
    let [small, big] = &mut tally;
    println!("seeds with few ids\n{}", small.report());
    println!("seeds with many ids\n{}", big.report());
    println!("{counts:?}");
    let percent = |count: u64| count as f64 * 100.0 / counts.cases as f64;
    println!(
        "plan at the open: {:.1}%, expected: {:.1}%",
        percent(counts.plans.at_open),
        percent(counts.expected_incremental)
    );
    for (form, count) in &counts.forms {
        println!("form {form:?}: {count:?}");
    }
    for (kind, count) in &counts.joins {
        println!("join {kind}: {count:?}");
    }
    assert!(reports.is_empty(), "{} failures", counts.failures);
}
