//! Random queries and commits: after each commit, what a watch client holds is
//! compared with SQLite. A failure prints a reduced case as SQL.

#![allow(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "test code"
)]

use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroU64,
    panic::{AssertUnwindSafe, catch_unwind},
    time::Duration,
};

use ko_wire::protocol::{
    decode,
    tools::{EnrollmentSecret, Service, ServiceName},
};
use rusqlite::Transaction;

use super::Project;
use crate::storage::{
    Database,
    sql::{self, Statement},
    watch::{Next, Peer, Registry, WatchPlan},
};

mod compare;
mod count;
mod data;
mod query;
mod reduce;
mod sums;

use reduce::{reduce, report};

use compare::{Client, Held, History, Shown, identities, oracle, remember, rows_match};
use count::{Observer, Tally};
use data::{Commit, IDS, MANY_IDS, Model, Rng};
use query::{Expected, FIELDS, Query, Reason, TABLES, Ty, generate::generate as query_of};

const WAIT: Duration = Duration::from_secs(8);
const LEADER: u64 = 1;
const LAGGER: u64 = 2;
const OTHER: u64 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Path {
    Images,
    Probes,
}

#[derive(Debug, Clone)]
struct Case {
    query: Query,
    setup: Vec<Statement>,
    commits: Vec<Commit>,
    path: Path,
    /// A second watch of the same registry, which shares its captured rows.
    second: Option<Query>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Rows,
    Version,
    Keys,
    Plan,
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
    /// SQLite has a value that a client cannot hold, and the watch ends.
    Unrepresentable,
    /// SQLite gives an INTEGER from a REAL column, which `compare.rs` describes.
    SqliteKind,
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
    );
    for _ in 0..4 {
        rng.below(2);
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
    let read: Vec<usize> = (1..FIELDS.len())
        .filter(|&field| {
            sql.split(|c: char| !(c.is_ascii_alphanumeric() || c == '.'))
                .any(|word| word.ends_with(&format!(".{}", FIELDS[field].name)))
        })
        .collect();
    let commits = (0..10 + rng.below(21))
        .map(|_| model.commit(&mut rng, &used, &read))
        .collect();
    Case {
        query,
        setup,
        commits,
        path: Path::Images,
        second,
    }
}

/// Opens the second watch of a case.
fn open_other(
    db: &mut Database,
    registry: &mut Registry,
    service: &Service,
    query: &Query,
) -> Result<Result<Client, End>, Failure> {
    let schema = db.store.schema.clone();
    let (outcome, full) = db
        .store
        .transaction(WAIT, |tx| {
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
    let client = Client::new(outcome);
    rows_match(&client, &full, query)?;
    Ok(Ok(client))
}

/// Pulls the second watch and compares it.
fn pull_other(
    db: &mut Database,
    registry: &mut Registry,
    client: &mut Client,
    query: &Query,
) -> Result<Option<End>, Failure> {
    let schema = db.store.schema.clone();
    let (next, full) = db
        .store
        .transaction(WAIT, |tx| {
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
        .transaction(WAIT, |tx| {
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
    let tx = db
        .store
        .connection
        .unchecked_transaction()
        .map_err(invalid)?;
    db.store.schema.transaction().load(&tx).map_err(invalid)?;
    drop(tx);
    Ok((db, service))
}

/// The tables that the program of `sql` opens.
fn opened(tx: &Transaction<'_>, statement: &Statement) -> rusqlite::Result<BTreeSet<String>> {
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
            tables.insert(roots[&row.get::<_, i64>(3)?].to_ascii_lowercase());
        }
    }
    Ok(tables)
}

fn run(case: &Case, mut tally: Option<&mut Tally>) -> Result<End, Failure> {
    let query = &case.query;
    let project = Project::new();
    let (mut db, service) = setup(&project, &case.setup)?;
    let mut registry = Registry::new(db.id());
    // A slow host must not fail a case.
    registry.time_limit(None);
    let schema = db.store.schema.clone();
    let statement = query.statement();
    let expected = query.expected();
    let want = match expected {
        Expected::Incremental => WatchPlan::Incremental,
        Expected::Sqlite(_) => WatchPlan::Sqlite,
    };
    let peer = |n| Peer::new(NonZeroU64::new(n).unwrap());

    let mut observer = tally.is_some().then(|| Observer::new(query));
    let mut clients = Vec::new();
    let mut held: Held = Vec::new();
    // Of the leader, for a plan.
    let mut shown = Shown::default();
    let mut history = History::default();
    for who in [LEADER, LAGGER] {
        let (opened_watch, full, tables) = db
            .store
            .transaction(WAIT, |tx| {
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
            Err(end) => return Ok(end),
        };
        let watch = match opened_watch {
            Ok(watch) => watch,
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
        let client = Client::new(watch);
        rows_match(&client, &full, query)?;
        let plan = registry.plan(peer(who), client.watch).unwrap();
        if plan != want {
            return Err(failure(
                Kind::Plan,
                format!("expected {expected:?}, planner chose {plan:?}"),
            ));
        }
        if who == LEADER {
            held = remember(&client, &full, query);
            if want == WatchPlan::Incremental {
                let all = db
                    .store
                    .transaction(WAIT, |tx| Ok(identities(tx, query)))
                    .map_err(invalid)??;
                shown = Shown::new(&client, all, query);
                history.record(&shown);
            }
            if let Some(observer) = &mut observer {
                let snapshot = db
                    .store
                    .transaction(WAIT, |tx| observer.snapshot(tx))
                    .map_err(invalid)?;
                observer.open(query, &full, snapshot);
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

    for (at, commit) in case.commits.iter().enumerate() {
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
        if let Some((client, second)) = &mut other
            && let Some(end) =
                pull_other(&mut db, &mut registry, client, second).map_err(|mut f| {
                    f.detail = format!("after commit {at}: {}", f.detail);
                    f
                })?
        {
            return Ok(end);
        }
        let before = registry.stats();
        let lags = at % 3 == 2 || at + 1 == case.commits.len();
        let (leader_next, lagger_next, full) = db
            .store
            .transaction(WAIT, |tx| {
                let compiled = schema.transaction().load(tx)?;
                let mut next = |who, client: &Client| {
                    let (watch, after) = (client.watch, Some(client.version));
                    registry.next(tx, &compiled, peer(who), watch, after)
                };
                let first = next(LEADER, &leader);
                let second = lags.then(|| next(LAGGER, &lagger));
                Ok((first, second, oracle(tx, query)))
            })
            .map_err(invalid)?;
        let full = match full? {
            Ok(full) => full,
            Err(end) => return Ok(end),
        };
        let here = |mut f: Failure| {
            f.detail = format!("after commit {at}: {}", f.detail);
            f
        };
        let next = leader_next.map_err(|e| here(failure(Kind::Watch, format!("next: {e:?}"))))?;
        let unchanged = matches!(next, Next::Current(_));
        leader.apply(next).map_err(here)?;
        rows_match(&leader, &full, query).map_err(here)?;
        if let Some(next) = lagger_next {
            let next = next.map_err(|e| here(failure(Kind::Watch, format!("next: {e:?}"))))?;
            lagger.apply(next).map_err(here)?;
            rows_match(&lagger, &full, query).map_err(here)?;
        }
        let plan = registry.plan(peer(LEADER), leader.watch).unwrap();
        if plan != want {
            return Err(here(failure(
                Kind::Plan,
                format!("expected {expected:?}, planner now has {plan:?}"),
            )));
        }
        let stats = registry.stats();
        // The counters of the registry are of all its watches.
        if want == WatchPlan::Incremental
            && other.is_none()
            && (stats.reseeds, stats.read_misses, stats.near_ties) != (0, 0, 0)
        {
            return Err(here(failure(Kind::Stats, format!("{stats:?}"))));
        }
        let now = remember(&leader, &full, query);
        if let (Some(observer), Some(tally)) = (&mut observer, tally.as_deref_mut()) {
            let snapshot = db
                .store
                .transaction(WAIT, |tx| observer.snapshot(tx))
                .map_err(invalid)?;
            observer.commit(tally, query, commit, &full, snapshot);
        }
        if want == WatchPlan::Incremental {
            let all = db
                .store
                .transaction(WAIT, |tx| Ok(identities(tx, query)))
                .map_err(invalid)??;
            let after = Shown::new(&leader, all, query);
            // The counters are of all watches, so they speak only for one.
            let seeded = other.is_none()
                && (stats.reseeds, stats.changed_reseeds, stats.work_reseeds)
                    != (before.reseeds, before.changed_reseeds, before.work_reseeds);
            let check = if seeded {
                history.seeded(&after)
            } else {
                history.follows(&shown, &after, unchanged)
            };
            check.map_err(|(kind, detail)| here(failure(kind, detail)))?;
            history.record(&after);
            shown = after;
        } else if query.total()
            && held.iter().map(|h| &h.0.1).eq(now.iter().map(|n| &n.0.1))
            && !unchanged
        {
            // The plan of SQLite compares rows.
            return Err(here(failure(
                Kind::Version,
                "a new version for an unchanged result",
            )));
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
struct Counts {
    cases: u64,
    unrepresentable: u64,
    sqlite_kind: u64,
    incremental: u64,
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
            Expected::Incremental => counts.incremental += 1,
            Expected::Sqlite(reason) => *counts.reasons.entry(reason).or_default() += 1,
        }
        for path in [Path::Images, Path::Probes] {
            case.path = path;
            // The counters take each case once.
            let counted = tally
                .as_deref_mut()
                .filter(|_| path == Path::Images)
                .map(|[small, big]| if large(seed) { big } else { small });
            match attempt(&case, counted) {
                Ok(End::Compared) => {}
                Ok(End::Unrepresentable) => counts.unrepresentable += 1,
                Ok(End::SqliteKind) => counts.sqlite_kind += 1,
                Err(failure) => {
                    counts.failures += 1;
                    // One reduced case for each kind of failure of each plan.
                    let class = (failure.kind, case.query.expected(), path);
                    if !seen.contains(&class) && reports.len() < 12 {
                        seen.push(class);
                        let small = reduce(case.clone(), failure.kind);
                        reports.push(report(seed, &small));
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
    let (counts, reports) = check(0..18, false, None);
    assert!(reports.is_empty(), "{counts:?}\n{}", reports.join("\n"));
    assert!(counts.incremental > counts.cases / 3, "{counts:?}");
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
    println!(
        "incremental: {:.1}%",
        counts.incremental as f64 * 100.0 / counts.cases as f64
    );
    assert!(reports.is_empty(), "{} failures", counts.failures);
    // Below 1 case in 1,000, and each case runs on both paths.
    assert!(
        counts.sqlite_kind <= 2 * counts.cases.div_ceil(1000),
        "{counts:?}"
    );
}
