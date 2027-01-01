//! Runs each seed through the reader and counts what it reached.

use std::fs::File;

use super::*;

/// Counts over both paths of each case.
fn drive(seed: u64, case: &Case, seen: &mut Seen) -> Stop {
    let project = Project::new();
    let (db, service) = setup(&project, &case.setup)?;
    let mut registry = Registry::new(db.id());
    registry.time_limit(None);
    let mut rng = Rng(seed ^ 0x5EED, 0, Domain::Words);
    let keys = 1 + rng.below(4);
    // The other seeds keep the size of a part, so that a fault of an inline
    // step cannot hide behind the check after a step in parts.
    if seed % 2 == 1 {
        registry.step_keys(keys);
    }
    let reader = db
        .store
        .files
        .connect(File::open("/dev/urandom").unwrap())
        .map_err(invalid)?;
    reader
        .pragma_update(None, "query_only", true)
        .map_err(invalid)?;
    let want = match case.query.expected() {
        Expected::Incremental => WatchPlan::Incremental,
        Expected::Sqlite(_) => WatchPlan::Sqlite,
    };
    let clients = 2 + rng.below(2);
    let mut driver = Reader {
        case,
        db,
        service,
        registry,
        reader,
        rng,
        clients: (0..clients).map(|_| None).collect(),
        watches: vec![None; clients],
        flights: Vec::new(),
        shown: None,
        from_sqlite: false,
        history: History::default(),
        counted: (0, 0, 0),
        at: 0,
        seen,
        staged: false,
        stepped: false,
    };
    let events = |s: &Seen| [s.takeovers, s.steps, s.again, s.later, s.wait, s.gone];
    let before = events(driver.seen);
    let result = driver.run(want);
    let after = events(driver.seen);
    for (n, total) in driver.seen.cases_with.iter_mut().enumerate() {
        *total += u64::from(after[n] > before[n]);
    }
    let at = driver.at;
    driver.seen.staged_cases += u64::from(driver.staged);
    drop(driver.reader);
    drop(driver.db.close());
    match result {
        Ok(()) => Ok(End::Compared),
        Err(stop) => stop.map_err(|mut f| {
            f.detail = format!("after commit {at}: {}", f.detail);
            f
        }),
    }
}

fn check_readers(seeds: std::ops::Range<u64>) -> (Seen, Vec<String>) {
    let mut seen = Seen::default();
    let mut failures = Vec::new();
    for seed in seeds {
        let mut case = generate(seed);
        seen.cases += 1;
        seen.incremental += u64::from(matches!(case.query.expected(), Expected::Incremental));
        for path in [Path::Images, Path::Probes] {
            case.path = path;
            super::super::nested::forget();
            let result = catch_unwind(AssertUnwindSafe(|| drive(seed, &case, &mut seen)));
            let failure = match result {
                Ok(Ok(_)) => continue,
                Ok(Err(failure)) => format!("{:?} {}", failure.kind, failure.detail),
                Err(panic) => format!(
                    "Panic {}",
                    panic.downcast_ref::<String>().map_or("?", String::as_str)
                ),
            };
            let line = format!(
                "seed {seed} {path:?} {:.600}\nsql: {}",
                failure.replace('\n', " "),
                case.query.statement().sql
            );
            println!("{line}");
            failures.push(line);
            break;
        }
        // A long run shows how far it is.
        if seen.cases % 50 == 0 {
            println!("{} seeds done", seen.cases);
        }
    }
    (seen, failures)
}

#[test]
fn random_watches_match_sqlite_through_reader_calls() {
    let (seen, failures) = check_readers(0..6);
    assert!(failures.is_empty(), "{seen:?}\n{}", failures.join("\n"));
    assert!(seen.takeovers > 0 && seen.staged_commits > 0, "{seen:?}");
}

#[test]
#[ignore = "KO_IVM_SEEDS=from..to, with --nocapture"]
fn random_watches_of_seeds_through_reader_calls() {
    let text = std::env::var("KO_IVM_SEEDS").unwrap();
    let (from, to) = text.split_once("..").unwrap();
    let (seen, failures) = check_readers(from.parse().unwrap()..to.parse().unwrap());
    println!("{seen:?}");
    assert!(failures.is_empty(), "{} failures", failures.len());
}
