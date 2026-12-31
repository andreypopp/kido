use std::time::Duration;

use super::*;
use crate::storage::sql::{Allowance, Changes, TableChanges};

const SUMS: &str = "SELECT c.name, sum(o.amountCents), count(*) FROM \"sales.order\" AS o
     JOIN \"sales.customer\" AS c ON o.customerId = c.id GROUP BY c.name ORDER BY c.name";
const TOTAL: &str = "SELECT sum(amountCents), count(*) FROM \"sales.order\"";
const TOP: &str = "SELECT id, amountCents FROM \"sales.order\" ORDER BY amountCents, id LIMIT 3";
const TIED: &str = "SELECT id, status FROM \"sales.order\" ORDER BY status LIMIT 2";

/// What a reader read from one snapshot.
pub(in super::super) struct Snapshot {
    pub(in super::super) run: Run,
    pub(super) answer: QueryResult,
    pub(super) portions: Vec<(usize, Portion)>,
    pub(super) check: Vec<Vec<Scalar>>,
}

use super::super::super::start::Portion;

impl Fixture {
    fn seeded() -> Self {
        let mut f = Self::planned();
        f.registry.time_limit(None);
        for n in 1..=3 {
            f.customer(n);
        }
        for n in 1..=8 {
            f.order(n, n % 3 + 1, n * 10);
        }
        f
    }

    fn customer(&mut self, n: u64) {
        self.write(&format!(
            "INSERT INTO \"sales.customer\" (id, name, region) VALUES ('customer_{n:020}', 'n{n}', 'r')"
        ));
    }

    fn order(&mut self, n: u64, customer: u64, amount: u64) {
        self.write(&format!(
            "INSERT INTO \"sales.order\" (id, customerId, amountCents, status)
             VALUES ('order_{n:020}', 'customer_{customer:020}', {amount}, 's')"
        ));
    }

    /// One of the writes that change the rows of each query here.
    fn disturb(&mut self, n: u64, choice: usize) {
        let order = choice_of(n, 8);
        match choice % 5 {
            0 => self.order(100 + n, n % 3 + 1, n),
            1 => self.write(&format!(
                "UPDATE \"sales.order\" SET amountCents = amountCents + {n} WHERE id = 'order_{order:020}'"
            )),
            2 => self.write(&format!(
                "DELETE FROM \"sales.order\" WHERE id = 'order_{order:020}'"
            )),
            3 => self.write(&format!(
                "UPDATE \"sales.order\" SET customerId = 'customer_{:020}' WHERE id = 'order_{order:020}'",
                n % 3 + 1
            )),
            _ => self.write(&format!(
                "UPDATE \"sales.customer\" SET name = 'n{n}' WHERE id = 'customer_{:020}'",
                n % 3 + 1
            )),
        }
    }

    /// Acknowledges the run and reads its snapshot.
    pub(in super::super) fn snapshot(&mut self, read: &Read) -> Snapshot {
        assert_eq!(self.registry.acknowledged(read.run), Progress::Continue);
        let compiled = self.compiled();
        let tx = self.reader.transaction().unwrap();
        let context = QueryContext::reading(&tx, &compiled).unwrap();
        let answer = context.watch(&read.statement).map_err(|_| ()).unwrap();
        let mut portions = Vec::new();
        for (slot, scan) in read.scans.iter().enumerate() {
            let flow = scan
                .read(&context, |portion| {
                    portions.push((slot, portion));
                    ControlFlow::Continue(())
                })
                .unwrap();
            assert!(flow.is_continue());
        }
        let mut check = Vec::new();
        context
            .watch_rows(&read.check, &mut |row| {
                check.push(row.to_vec());
                ControlFlow::Continue(())
            })
            .map_err(|_| ())
            .unwrap();
        Snapshot {
            run: read.run,
            answer,
            portions,
            check,
        }
    }

    pub(in super::super) fn finish(&mut self, run: Run, keys: usize) -> Progress {
        let registry = &mut self.registry;
        self.db
            .store
            .transaction(WAIT, |tx| {
                let compiled = sql::compiled(tx);
                Ok(registry.finish(run, keys, tx, &compiled).unwrap())
            })
            .unwrap()
    }

    /// Sends the snapshot, with `between` before each call, and gives the
    /// result of the last call.
    pub(in super::super) fn deliver(
        &mut self,
        snapshot: Snapshot,
        part: usize,
        between: &mut impl FnMut(&mut Self),
    ) -> Progress {
        let Snapshot {
            run,
            answer,
            portions,
            check,
        } = snapshot;
        between(self);
        assert_eq!(
            self.registry.answered(run, answer).unwrap(),
            Progress::Continue
        );
        for (slot, mut portion) in portions {
            let source = Some(portion.slot());
            while self.registry.flushing(run, source) {
                between(self);
                match self.registry.flush(run, source) {
                    Progress::Continue => {}
                    progress => return progress,
                }
            }
            while portion.rows() > 0 {
                between(self);
                let head = portion.split(part);
                let progress = self.registry.portion(run, slot, head);
                if progress != Progress::Continue {
                    return progress;
                }
            }
        }
        while self.registry.flushing(run, None) {
            between(self);
            match self.registry.flush(run, None) {
                Progress::Continue => {}
                progress => return progress,
            }
        }
        let mut check = CheckRows::new(check);
        while check.rows() > 0 {
            between(self);
            match self.registry.check(run, check.split(part)) {
                Progress::Continue => {}
                Progress::Enough => break,
                progress => return progress,
            }
        }
        loop {
            between(self);
            match self.finish(run, part) {
                Progress::Continue => {}
                progress => return progress,
            }
        }
    }

    /// The rows of the watch are those of SQLite now.
    pub(super) fn same_as_sqlite(&mut self, watch: Watch, sql: &str) {
        let client = Client::new(match self.registry.outcome(peer(1), watch, None).unwrap() {
            Next::Ready(outcome) => outcome,
            other => panic!("no reset: {other:?}"),
        });
        self.db
            .store
            .transaction(WAIT, |tx| oracle(tx, &statement(sql, Vec::new()), &client))
            .unwrap();
    }

    pub(super) fn plan(&self, watch: Watch) -> WatchPlan {
        self.registry.plan(peer(1), watch).unwrap()
    }
}

fn choice_of(n: u64, of: u64) -> u64 {
    n.wrapping_mul(0x9E37_79B9_7F4A_7C15).rotate_left(17) % of + 1
}

#[test]
fn a_plan_takes_over_and_later_commits_step_it() {
    for sql in [SUMS, TOTAL, TOP] {
        let mut f = Fixture::seeded();
        let (watch, opened) = f.open(1, sql);
        let first = read(opened);
        assert!(!first.scans.is_empty(), "{sql}");
        let snapshot = f.snapshot(&first);
        assert_eq!(f.deliver(snapshot, 3, &mut |_| {}), Progress::Live, "{sql}");
        assert_eq!(f.plan(watch), WatchPlan::Incremental);
        assert_eq!(f.rows(1, watch).1, 2, "the keys are new");
        f.same_as_sqlite(watch, sql);
        f.order(20, 1, 1);
        assert!(matches!(f.refresh(1, watch), Opened::Ready));
        f.same_as_sqlite(watch, sql);
        assert_eq!(f.registry.stats().seeds, 1);
    }
}

#[test]
fn a_change_after_the_snapshot_is_not_lost_and_one_before_is_not_counted_twice() {
    for sql in [SUMS, TOTAL] {
        for part in [1, 3, 1_000] {
            let mut f = Fixture::seeded();
            let (watch, opened) = f.open(1, sql);
            // In the snapshot.
            f.order(30, 1, 7);
            let snapshot = f.snapshot(&read(opened));
            // After it: a new row, then other values of an old one.
            f.order(31, 2, 11);
            f.write("UPDATE \"sales.order\" SET amountCents = 1000 WHERE amountCents = 10");
            assert_eq!(f.deliver(snapshot, part, &mut |_| {}), Progress::Live);
            f.same_as_sqlite(watch, sql);
            assert_eq!(f.plan(watch), WatchPlan::Incremental);
        }
    }
}

#[test]
fn commits_between_all_calls_of_a_run_keep_the_rows_of_sqlite() {
    for seed in 1..=30_u64 {
        let sql = [SUMS, TOTAL, TOP][(seed % 3) as usize];
        let mut f = Fixture::seeded();
        let (watch, opened) = f.open(1, sql);
        let mut n = seed * 1_000;
        let mut writes = 0;
        let mut disturb = |f: &mut Fixture| {
            n += 1;
            // The keys of a run that stages more in each round never end.
            if choice_of(n, 3) == 1 && writes < 10 {
                writes += 1;
                f.disturb(n, choice_of(n * 7, 5) as usize);
            }
        };
        disturb(&mut f);
        let snapshot = f.snapshot(&read(opened));
        let part = choice_of(seed, 4) as usize;
        assert_eq!(
            f.deliver(snapshot, part, &mut disturb),
            Progress::Live,
            "seed {seed}"
        );
        assert_eq!(f.plan(watch), WatchPlan::Incremental);
        // The last commit can be after the last call.
        assert!(matches!(f.refresh(1, watch), Opened::Ready));
        f.same_as_sqlite(watch, sql);
        for later in 0..5 {
            f.disturb(seed * 100 + later, later as usize);
            assert!(matches!(f.refresh(1, watch), Opened::Ready));
            f.same_as_sqlite(watch, sql);
            assert_eq!(f.plan(watch), WatchPlan::Incremental, "seed {seed}");
        }
    }
}

#[test]
fn the_check_takes_any_rows_of_a_cut_tie_group_and_no_wrong_row() {
    let mut f = Fixture::seeded();
    let (watch, opened) = f.open(1, TIED);
    let first = read(opened);
    assert_ne!(first.check.sql, first.statement.sql);
    let mut snapshot = f.snapshot(&first);
    snapshot.check.reverse();
    assert_eq!(f.deliver(snapshot, 1, &mut |_| {}), Progress::Live);
    assert_eq!(f.rows(1, watch).0, 2);

    for wrong in [true, false] {
        let mut f = Fixture::seeded();
        let (watch, opened) = f.open(1, TIED);
        let mut snapshot = f.snapshot(&read(opened));
        if wrong {
            for row in &mut snapshot.check {
                row[1] = Scalar::Text("t".to_owned());
            }
        } else {
            snapshot.check.truncate(1);
        }
        assert_eq!(f.deliver(snapshot, 1, &mut |_| {}), Progress::Sqlite);
        assert_eq!(f.plan(watch), WatchPlan::Sqlite);
        // The statement does not get a plan again.
        f.order(40, 1, 1);
        assert!(read(f.refresh(1, watch)).scans.is_empty());
    }
}

#[test]
fn the_check_says_when_it_has_enough_rows() {
    let mut f = Fixture::seeded();
    let (_, opened) = f.open(1, TOP);
    let first = read(opened);
    let snapshot = f.snapshot(&first);
    assert_eq!(snapshot.check.len(), 8);
    f.registry.answered(first.run, snapshot.answer).unwrap();
    for (slot, portion) in snapshot.portions {
        f.registry.portion(first.run, slot, portion);
    }
    let mut rows = CheckRows::new(snapshot.check);
    assert_eq!(
        f.registry.check(first.run, rows.split(2)),
        Progress::Continue
    );
    assert_eq!(f.registry.check(first.run, rows.split(2)), Progress::Enough);
    assert_eq!(f.registry.check(first.run, rows), Progress::Enough);
    assert_eq!(f.finish(first.run, 1), Progress::Live);
    assert_eq!(f.finish(first.run, 1), Progress::Gone);
}

/// Starts a seed and sends its answer and its scans.
fn scanned(f: &mut Fixture, sql: &str) -> (Watch, Run) {
    let (watch, opened) = f.open(1, sql);
    let first = read(opened);
    let snapshot = f.snapshot(&first);
    f.registry.answered(first.run, snapshot.answer).unwrap();
    for (slot, portion) in snapshot.portions {
        assert_eq!(
            f.registry.portion(first.run, slot, portion),
            Progress::Continue
        );
    }
    let rows = CheckRows::new(snapshot.check);
    assert_ne!(f.registry.check(first.run, rows), Progress::Sqlite);
    (watch, first.run)
}

#[test]
fn a_change_of_a_whole_table_asks_for_a_new_read() {
    let mut f = Fixture::seeded();
    let (watch, run) = scanned(&mut f, TOTAL);
    f.registry.commit(Changes::Tables(
        [("sales.order".into(), TableChanges::All)].into(),
    ));
    assert_eq!(f.finish(run, 1), Progress::Again);
    assert_eq!(f.finish(run, 1), Progress::Gone);
    assert_eq!(f.registry.stats().seed_restarts, 1);
    assert_eq!(f.plan(watch), WatchPlan::Sqlite);
}

#[test]
fn a_reset_and_a_definition_end_a_seed() {
    let mut f = Fixture::seeded();
    let (watch, run) = scanned(&mut f, TOTAL);
    f.registry.commit(Changes::Reset);
    assert_eq!(f.registry.take_ended(), [run]);
    assert_eq!(f.finish(run, 1), Progress::Gone);
    let next = read(f.refresh(1, watch));
    assert!(!next.scans.is_empty());

    let service = f.service.clone();
    f.db.store
        .transaction(WAIT, |tx| {
            sql::define(
                tx,
                &service,
                &decode(
                    br#"{"name":"extra","schema":{"type":"object","additionalProperties":false,
                    "properties":{"id":{"type":"string","pattern":"^extra_[0-9a-hjkmnp-tv-z]{20}$"}},
                    "required":["id"]}}"#,
                )
                .unwrap(),
            )
        })
        .unwrap();
    assert_eq!(f.finish(next.run, 1), Progress::Gone);
    assert_eq!(f.registry.take_ended(), [next.run]);
}

#[test]
fn a_stop_after_the_answer_ends_only_the_seed() {
    for stop in [Registry::cancel, Registry::stopped] {
        let mut f = Fixture::seeded();
        f.registry.cost(Duration::from_millis(10));
        let (watch, run) = scanned(&mut f, TOTAL);
        stop(&mut f.registry, run);
        assert_eq!(f.finish(run, 1), Progress::Gone);
        assert!(f.registry.take_ended().is_empty());
        assert!(matches!(f.refresh(1, watch), Opened::Ready));
        // The next plan waits for the queries.
        f.order(50, 1, 1);
        let mut queries = 0;
        loop {
            let next = read(f.refresh(1, watch));
            if !next.scans.is_empty() {
                break;
            }
            f.run(&next);
            queries += 1;
            assert!(queries < 100);
            f.order(50 + queries, 1, 1);
        }
        assert!(queries > 0);
        assert!(f.registry.capture_projection().len() == 1);
    }
}

#[test]
fn a_seed_beside_a_dirty_view_leaves_the_queries_to_sqlite() {
    let mut f = Fixture::seeded();
    let (watch, run) = scanned(&mut f, TOTAL);
    f.order(60, 1, 5);
    let query = read(f.refresh(1, watch));
    assert!(query.scans.is_empty());
    f.registry.acknowledged(query.run);
    // The plan takes over while the query owes its answer.
    let p = f.finish(run, 100);
    assert_eq!(p, Progress::Live, "{:?}", f.registry.stats());
    assert_eq!(f.registry.take_ended(), [query.run]);
    assert!(matches!(f.refresh(1, watch), Opened::Ready));
    f.same_as_sqlite(watch, TOTAL);
}

#[test]
fn the_last_unwatch_and_a_lack_of_memory_drop_a_seed() {
    let mut f = Fixture::seeded();
    let (watch, run) = scanned(&mut f, TOTAL);
    assert!(f.registry.stats().retained_bytes > 0);
    assert!(f.registry.unwatch(peer(1), watch));
    assert_eq!(f.registry.take_ended(), [run]);
    assert_eq!(f.registry.stats().retained_bytes, 0);
    assert!(f.registry.capture_projection().is_empty());

    let mut f = Fixture::seeded();
    let (watch, run) = scanned(&mut f, TOTAL);
    let held = f.registry.stats().retained_bytes;
    f.registry.allowance = Allowance::with_reserve(held, 0);
    f.order(70, 1, 5);
    assert_eq!(f.finish(run, 100), Progress::Again);
    assert_eq!(f.plan(watch), WatchPlan::Sqlite);
}

#[test]
fn keys_that_keep_coming_end_the_run_after_some_rounds() {
    let mut f = Fixture::seeded();
    let (_, run) = scanned(&mut f, TOTAL);
    // Each round has two keys, and two more arrive while it runs.
    f.order(98, 1, 1);
    f.order(99, 1, 1);
    let mut calls = 0;
    loop {
        calls += 1;
        assert!(calls < 100);
        f.order(100 + calls, 1, 1);
        match f.finish(run, 1) {
            Progress::Continue => {}
            progress => {
                assert_eq!(progress, Progress::Again);
                break;
            }
        }
    }
}

#[test]
fn a_stopped_seed_does_not_forget_a_plan_that_needed_more_work() {
    let mut f = Fixture::seeded();
    let (watch, run) = scanned(&mut f, TOTAL);
    let key = f.registry.view_id(peer(1), watch).unwrap();
    let view = f.registry.views.get_mut(&key).unwrap();
    view.fail(Fallback::of_plan(3, true));
    f.registry.stopped(run);
    let fallback = f.registry.views[&key].fallback().unwrap();
    assert!(fallback.after_work());
    assert_eq!(fallback.failures(), 4);
}

#[test]
fn a_seed_that_stops_waits_for_the_time_since_the_snapshot() {
    let mut f = Fixture::seeded();
    f.registry.sqlite_only = false;
    // Without a snapshot there was no try.
    let (watch, opened) = f.open(1, TOTAL);
    let first = read(opened);
    f.registry.stopped(first.run);
    let next = read(f.refresh(1, watch));
    assert!(!next.scans.is_empty());
    // With one, the next plan waits, also if no call did any work.
    f.registry.acknowledged(next.run);
    f.registry.stopped(next.run);
    assert!(read(f.refresh(1, watch)).scans.is_empty());
}

#[test]
fn a_run_without_a_snapshot_or_an_answer_gives_no_plan() {
    let mut f = Fixture::seeded();
    let (watch, opened) = f.open(1, TOTAL);
    let first = read(opened);
    let other = read(f.open(2, TOP).1);
    let mut snapshot = f.snapshot(&other);
    let (slot, portion) = snapshot.portions.remove(0);
    // `first` was never acknowledged.
    let answer = f.query(&first);
    f.registry.answered(first.run, answer).unwrap();
    assert_eq!(
        f.registry.portion(first.run, slot, portion),
        Progress::Again
    );
    assert_eq!(f.plan(watch), WatchPlan::Sqlite);

    let (watch, opened) = f.open(1, SUMS);
    let early = read(opened);
    f.registry.acknowledged(early.run);
    assert_eq!(f.finish(early.run, 1), Progress::Again);
    assert_eq!(f.plan(watch), WatchPlan::Sqlite);
}

#[test]
fn near_sums_of_reals_in_the_order_can_change_their_places() {
    let sql = "SELECT tag FROM \"sales.reading\" GROUP BY tag ORDER BY sum(x)";
    let mut f = Fixture::seeded();
    let service = f.service.clone();
    f.db.store
        .transaction(WAIT, |tx| {
            sql::define(tx, &service, &decode(READING).unwrap())
        })
        .unwrap();
    for (n, tag, x) in [(1, "a", "1.0"), (2, "b", "1.0000000000000002")] {
        f.write(&reading(n, tag, "1", x));
    }
    let (watch, opened) = f.open(1, sql);
    let mut snapshot = f.snapshot(&read(opened));
    snapshot.check.reverse();
    assert_eq!(f.deliver(snapshot, 1, &mut |_| {}), Progress::Live);
    assert_eq!(f.plan(watch), WatchPlan::Incremental);
    assert_eq!(f.registry.stats().near_ties, 1);
}

#[test]
fn a_seed_computes_its_windows_in_parts() {
    const LATEST: &str = r#"SELECT id, row_number() OVER (PARTITION BY customerId
        ORDER BY amountCents DESC, id) n FROM "sales.order" ORDER BY id LIMIT 20"#;
    for cancel in [false, true] {
        let mut f = Fixture::seeded();
        for n in 4..=200 {
            f.customer(n);
        }
        f.write(
            r#"WITH RECURSIVE c(n) AS (SELECT 1000 UNION ALL SELECT n + 1 FROM c WHERE n < 13999)
               INSERT INTO "sales.order" (id, customerId, amountCents, status)
               SELECT 'order_' || printf('%020d', n), 'customer_' || printf('%020d', n % 200 + 1),
               n, 's' FROM c"#,
        );
        let before = f.registry.stats().retained_bytes;
        let (watch, opened) = f.open(1, LATEST);
        let read = read(opened);
        let Snapshot {
            run,
            answer,
            portions,
            check,
        } = f.snapshot(&read);
        assert_eq!(
            f.registry.answered(run, answer).unwrap(),
            Progress::Continue
        );
        for (slot, portion) in portions {
            let source = Some(portion.slot());
            while f.registry.flushing(run, source) {
                assert_eq!(f.registry.flush(run, source), Progress::Continue);
            }
            assert_eq!(f.registry.portion(run, slot, portion), Progress::Continue);
        }
        assert!(f.registry.flushing(run, None));
        assert_eq!(f.registry.flush(run, None), Progress::Continue);
        assert!(f.registry.flushing(run, None), "one call computes a part");
        // It is staged, and applied after the windows.
        f.order(20, 1, 1_000_000);
        if cancel {
            f.registry.cancel(run);
            assert!(!f.registry.flushing(run, None));
            assert_eq!(f.registry.flush(run, None), Progress::Gone);
            f.registry.unwatch(peer(1), watch);
            assert_eq!(f.registry.stats().retained_bytes, before);
            continue;
        }
        while f.registry.flushing(run, None) {
            assert_eq!(f.registry.flush(run, None), Progress::Continue);
        }
        let mut progress = f.registry.check(run, CheckRows::new(check));
        while matches!(progress, Progress::Continue | Progress::Enough) {
            progress = f.finish(run, 100);
        }
        assert_eq!(progress, Progress::Live);
        assert_eq!(f.plan(watch), WatchPlan::Incremental);
        f.same_as_sqlite(watch, LATEST);
    }
}
