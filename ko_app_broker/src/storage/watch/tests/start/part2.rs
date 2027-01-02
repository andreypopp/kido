use std::collections::BTreeSet;

use super::seed::Snapshot;
use super::*;
use crate::storage::sql::{Allowance, Changes, Column, Image, RowChange, TableChanges};
use crate::storage::tests::js;

const ORDERS: &str = "SELECT id, amountCents FROM \"sales.order\" ORDER BY id LIMIT 100";
const TOTAL: &str = "SELECT sum(amountCents), count(*) FROM \"sales.order\"";

impl Fixture {
    fn orders(rows: u64) -> Self {
        let mut f = Self::planned();
        f.registry.time_limit(None);
        f.registry.allowance = Allowance::new(1 << 30);
        f.capture(&format!(
            "WITH RECURSIVE c(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM c WHERE n < {rows})
             INSERT INTO \"sales.order\" (id, customerId, amountCents, status)
             SELECT 'order_' || printf('%020d', n), 'customer_00000000000000000001', n, 's' FROM c"
        ));
        f
    }

    fn update(&mut self, rows: u64) {
        self.capture(&format!(
            "UPDATE \"sales.order\" SET amountCents = amountCents + 1
             WHERE id <= 'order_' || printf('%020d', {rows})"
        ));
    }

    /// A write as production captures it, with room for many rows.
    fn capture(&mut self, sql: &str) {
        let (_, changes) = self
            .db
            .capture_write_projected(
                &self.service,
                &mut self.registry,
                &[statement(sql, Vec::new())],
            )
            .unwrap();
        self.registry.commit(changes);
    }

    /// A watch whose plan has the view.
    fn planned_watch(&mut self, sql: &str) -> Watch {
        let (watch, opened) = self.open(1, sql);
        let snapshot = self.snapshot(&read(opened));
        assert_eq!(self.deliver(snapshot, 50_000, &mut |_| {}), Progress::Live);
        watch
    }

    fn items(&mut self, watch: Watch) -> Vec<Item> {
        match self.registry.outcome(peer(1), watch, None).unwrap() {
            Next::Ready(Outcome::Reset { items, .. }) => items,
            other => panic!("no reset: {other:?}"),
        }
    }
}

fn step_of(opened: Opened) -> Run {
    match opened {
        Opened::Step(run) => run,
        other => panic!("no step: {other:?}"),
    }
}

#[test]
fn many_changed_keys_step_in_parts_and_nothing_between_is_published() {
    let mut f = Fixture::orders(70_000);
    let mut single = Fixture::orders(70_000);
    let watch = f.planned_watch(ORDERS);
    let other = single.planned_watch(ORDERS);
    // The first row stays as it is.
    let kept = f.items(watch)[0].key;
    for fixture in [&mut f, &mut single] {
        fixture.capture(
            "UPDATE \"sales.order\" SET amountCents = amountCents + 1
             WHERE id > 'order_00000000000000000001' AND id <= 'order_00000000000000020001'",
        );
    }
    let run = step_of(f.refresh(1, watch));
    assert!(matches!(f.open(2, ORDERS).1, Opened::Wait(waits) if waits == run));
    let mut calls = 0;
    loop {
        match f.finish(run, 1_000) {
            Progress::Continue => {}
            progress => {
                assert_eq!(progress, Progress::Live);
                break;
            }
        }
        assert!(matches!(
            f.registry.outcome(peer(1), watch, None),
            Err(WatchError::Busy)
        ));
        assert!(matches!(f.refresh(1, watch), Opened::Wait(_)));
        calls += 1;
        if calls < 4 {
            for fixture in [&mut f, &mut single] {
                fixture.capture(
                    "UPDATE \"sales.order\" SET amountCents = amountCents + 1
                     WHERE id = 'order_00000000000000000002'",
                );
            }
        }
    }
    assert!(calls >= 4);
    f.same_as_sqlite(watch, ORDERS);
    let run = step_of(single.refresh(1, other));
    assert_eq!(single.finish(run, 100_000), Progress::Live);
    // A part can number the rows that it changes in another order than one
    // step. The rows are equal, and a row that stays keeps its key.
    let rows = |items: Vec<Item>| {
        let rows = items.iter().map(|item| js::row(&item.row.0));
        rows.collect::<Vec<_>>()
    };
    assert_eq!(f.items(watch)[0].key, kept);
    assert_eq!(rows(f.items(watch)), rows(single.items(other)));
    assert_eq!(f.rows(1, watch).1, 3, "one version for the whole step");
    assert_eq!(f.registry.stats().seeds, 1);
    assert_eq!(f.plan(watch), WatchPlan::Incremental);
}

#[test]
fn a_dropped_step_gives_again_and_then_a_read() {
    // A reset, a time limit, and a cancel.
    for how in 0..3 {
        let mut f = Fixture::orders(20_000);
        let watch = f.planned_watch(ORDERS);
        f.update(5_000);
        let run = step_of(f.refresh(1, watch));
        assert_eq!(f.finish(run, 100), Progress::Continue);
        match how {
            0 => {
                f.registry.commit(Changes::Tables(
                    [("sales.order".into(), TableChanges::All)].into(),
                ));
                assert_eq!(f.finish(run, 100), Progress::Again);
            }
            1 => {
                f.registry.time_limit(Some(std::time::Duration::ZERO));
                assert_eq!(f.finish(run, 100), Progress::Again);
                assert_eq!(f.registry.stats().timeouts, 1);
            }
            _ => f.registry.cancel(run),
        }
        assert_eq!(f.finish(run, 100), Progress::Gone, "{how}");
        assert_eq!(f.plan(watch), WatchPlan::Sqlite);
        let next = read(f.refresh(1, watch));
        // After its time, a plan waits.
        assert_eq!(next.scans.is_empty(), how == 1, "{how}");
    }
}

#[test]
fn a_change_of_most_rows_and_a_failed_step_give_a_read_and_no_query() {
    let mut f = Fixture::orders(20_000);
    let watch = f.planned_watch(ORDERS);
    let queries = f.registry.stats().sqlite_queries;
    f.update(10_000);
    assert!(!read(f.refresh(1, watch)).scans.is_empty());
    assert_eq!(f.registry.stats().changed_reseeds, 1);
    assert_eq!(f.registry.stats().sqlite_queries, queries);

    let mut f = Fixture::orders(2_000);
    let watch = f.planned_watch(TOTAL);
    let queries = f.registry.stats().sqlite_queries;
    f.capture("UPDATE \"sales.order\" SET amountCents = 9007199254740991");
    assert!(read(f.refresh(1, watch)).scans.is_empty());
    assert_eq!(f.registry.stats().value_errors, 1);
    assert_eq!(f.registry.stats().sqlite_queries, queries);
}

#[test]
fn a_storage_error_of_finish_is_no_error_of_the_values() {
    let mut f = Fixture::orders(10);
    let (watch, opened) = f.open(1, TOTAL);
    let snapshot = f.snapshot(&read(opened));
    let run = snapshot.run;
    f.registry.answered(run, snapshot.answer).unwrap();
    for (slot, portion) in snapshot.portions {
        f.registry.portion(run, slot, portion);
    }
    f.registry.check(run, CheckRows::new(snapshot.check));
    // A key without its row, which finish has to look up.
    f.registry.commit(Changes::Tables(
        [(
            "sales.order".into(),
            TableChanges::Keys {
                recorded: None,
                keys: [(
                    "order_00000000000000000001".to_owned(),
                    RowChange::Changed {
                        before: Image::Unknown,
                        after: Image::Unknown,
                    },
                )]
                .into(),
            },
        )]
        .into(),
    ));
    let compiled = f.compiled();
    let registry = &mut f.registry;
    f.db.store.connection.steps(1);
    let finished = f.db.store.transaction(WAIT, |tx| {
        let stop = tx.hooks().stop_when(|| true);
        let finished = registry.finish(run, 10, tx, &compiled);
        drop(stop);
        Ok(finished)
    });
    assert!(matches!(
        finished.unwrap(),
        Err(WatchError::Interrupted | WatchError::Storage(_))
    ));
    let stats = f.registry.stats();
    assert_eq!((stats.value_errors, f.finish(run, 1)), (0, Progress::Gone));
    assert_eq!(f.plan(watch), WatchPlan::Sqlite);
    f.order_one();
    assert!(!read(f.refresh(1, watch)).scans.is_empty());
}

impl Fixture {
    fn order_one(&mut self) {
        self.capture(
            "UPDATE \"sales.order\" SET amountCents = amountCents + 1
             WHERE id = 'order_00000000000000000001'",
        );
    }
}

#[test]
fn memory_that_is_short_ends_a_seed_and_all_of_it_returns() {
    // Before each call of a seed.
    for short in 0..3 {
        let mut f = Fixture::orders(100);
        assert_eq!(f.registry.allowance.views(), 0);
        let (watch, opened) = f.open(1, TOTAL);
        let mut snapshot = f.snapshot(&read(opened));
        let run = snapshot.run;
        f.registry.answered(run, snapshot.answer).unwrap();
        let held = f.registry.stats().retained_bytes;
        let shrink = |f: &mut Fixture| f.registry.allowance = Allowance::with_reserve(held, 0);
        if short == 0 {
            shrink(&mut f);
        }
        let (slot, portion) = snapshot.portions.remove(0);
        let mut progress = f.registry.portion(run, slot, portion);
        if progress == Progress::Continue {
            if short == 1 {
                shrink(&mut f);
            }
            progress = f.registry.check(run, CheckRows::new(snapshot.check));
            if progress != Progress::Sqlite {
                if short == 2 {
                    shrink(&mut f);
                }
                progress = f.finish(run, 1);
            }
        }
        assert_eq!(progress, Progress::Sqlite, "{short}");
        assert_eq!(f.registry.stats().no_memory, 1);
        assert!(f.registry.unwatch(peer(1), watch));
        assert_eq!(f.registry.stats().retained_bytes, 0);
        assert_eq!(f.registry.allowance.views(), 0);
    }
}

#[test]
fn a_live_plan_has_the_memory_before_a_seed() {
    let mut f = Fixture::orders(100);
    let watch = f.planned_watch(TOTAL);
    let (_, opened) = f.open(2, ORDERS);
    let snapshot = f.snapshot(&read(opened));
    let run = snapshot.run;
    f.registry.answered(run, snapshot.answer).unwrap();
    for (slot, portion) in snapshot.portions {
        f.registry.portion(run, slot, portion);
    }
    let held = f.registry.stats().retained_bytes;
    f.registry.allowance = Allowance::with_reserve(held, 1);
    f.order_one();
    assert_eq!(f.registry.take_ended(), [run]);
    assert_eq!(f.plan(watch), WatchPlan::Incremental);
    assert_eq!(f.finish(run, 1), Progress::Gone);
}

#[test]
fn take_changed_gives_each_subscription_once() {
    let mut f = Fixture::orders(10);
    let first = f.planned_watch(TOTAL);
    let (second, opened) = f.open(2, TOTAL);
    assert!(matches!(opened, Opened::Ready));
    let both = [(peer(1), first), (peer(2), second)];
    let changed = |f: &mut Fixture| f.registry.take_changed();
    changed(&mut f);
    f.order_one();
    f.order_one();
    assert_eq!(changed(&mut f), both);
    assert!(changed(&mut f).is_empty());
    // The step itself changes the rows.
    assert!(matches!(f.refresh(1, first), Opened::Ready));
    assert_eq!(changed(&mut f), both);
    f.registry.invalidate();
    assert_eq!(changed(&mut f), both);
    f.order_one();
    let next = read(f.refresh(1, first));
    let snapshot = f.snapshot(&next);
    f.deliver_any(snapshot, &mut |_| {});
    assert!(f.registry.unwatch(peer(2), second));
    assert_eq!(changed(&mut f), [(peer(1), first)]);
    assert!(f.registry.unwatch(peer(1), first));
    assert!(changed(&mut f).is_empty());
}

#[test]
fn a_commit_reads_only_the_views_of_its_tables() {
    let mut f = Fixture::planned();
    // The guard of the subscriptions is not the subject, so the views go in
    // without it.
    for n in 0..5_000_u64 {
        let key: Watch = NonZeroU64::new(n + 1).unwrap().into();
        let result = QueryResult {
            columns: vec![Column {
                name: "id".to_owned(),
                json: false,
            }],
            rows: Vec::new(),
            row_count: 0,
            sources: BTreeSet::from([format!("sales.t{}", n % 50).into()]),
        };
        f.registry
            .insert_sqlite(key, peer(n + 1), &f.service, result);
    }
    f.registry.commit(Changes::Tables(
        [("sales.t7".into(), TableChanges::All)].into(),
    ));
    assert_eq!(f.registry.stats().views_visited, 100);
    assert_eq!(f.registry.take_changed().len(), 100);
    f.registry.commit(Changes::Tables(
        [("sales.other".into(), TableChanges::All)].into(),
    ));
    assert_eq!(f.registry.stats().views_visited, 100);
}

#[test]
fn a_reset_and_a_definition_at_every_point_still_end_with_sqlites_rows() {
    for point in 0..6 {
        for reset in [true, false] {
            let mut f = Fixture::orders(10);
            let (watch, opened) = f.open(1, ORDERS);
            let first = read(opened);
            let mut at = 0;
            let mut disturb = |f: &mut Fixture| {
                if at == point {
                    if reset {
                        f.registry.commit(Changes::Reset);
                    } else {
                        f.define(point);
                    }
                }
                at += 1;
                f.order_one();
            };
            let snapshot = f.snapshot(&first);
            disturb(&mut f);
            f.deliver_any(snapshot, &mut disturb);
            // The next runs have no disturbance.
            for _ in 0..3 {
                match f.refresh(1, watch) {
                    Opened::Ready => break,
                    Opened::Read(next) => {
                        let snapshot = f.snapshot(&next);
                        f.deliver_any(snapshot, &mut |_| {});
                    }
                    other => panic!("{other:?}"),
                }
            }
            f.same_as_sqlite(watch, ORDERS);
            assert_eq!(f.plan(watch), WatchPlan::Incremental, "{point} {reset}");
        }
    }
}

impl Fixture {
    fn define(&mut self, n: u64) {
        let definition = format!(
            r#"{{"name":"extra{n}","schema":{{"type":"object","additionalProperties":false,
            "properties":{{"id":{{"type":"string","pattern":"^extra{n}_[0-9a-hjkmnp-tv-z]{{20}}$"}}}},
            "required":["id"]}}}}"#
        );
        // The primary connection can have the triggers of a capture.
        let mut other = self
            .db
            .store
            .files
            .connect(File::open("/dev/urandom").unwrap())
            .unwrap();
        let tx = other.transaction().unwrap();
        sql::define(&tx, &self.service, &decode(definition.as_bytes()).unwrap()).unwrap();
        tx.commit().unwrap();
        // The registry sees the new schema with its next call.
        let compiled = self.compiled();
        let registry = &mut self.registry;
        self.db
            .store
            .transaction(WAIT, |tx| registry.sample(tx, &compiled))
            .unwrap();
    }

    /// Sends what a run still takes. A run that ended takes nothing.
    fn deliver_any(&mut self, snapshot: Snapshot, between: &mut impl FnMut(&mut Self)) {
        let run = snapshot.run;
        if self.registry.answered(run, snapshot.answer).unwrap() == Progress::Gone {
            return;
        }
        between(self);
        for (slot, portion) in snapshot.portions {
            self.registry.portion(run, slot, portion);
            between(self);
        }
        self.registry.check(run, CheckRows::new(snapshot.check));
        between(self);
        while self.finish(run, 1) == Progress::Continue {
            between(self);
        }
    }
}

/// A step run with its view and the clients that wait for it.
type StepRun = (Run, usize, Vec<(u64, Watch)>);

/// Clients of two views with plans, and the steps that run.
#[derive(Default)]
struct Steps {
    clients: Vec<(u64, Watch, usize)>,
    runs: Vec<StepRun>,
    last_peer: u64,
    /// The steps that ended with the plan, and those of them that had a
    /// commit between their parts.
    live: usize,
    disturbed: usize,
    commits: usize,
    at_start: Vec<(Run, usize)>,
}

const VIEWS: [&str; 2] = [ORDERS, TOTAL];

impl Steps {
    fn rows_of_sqlite(f: &mut Fixture, who: u64, watch: Watch, view: usize) {
        let client = match f.registry.outcome(peer(who), watch, None).unwrap() {
            Next::Ready(outcome) => Client::new(outcome),
            other => panic!("no reset: {other:?}"),
        };
        let query = statement(VIEWS[view], Vec::new());
        f.db.store
            .transaction(WAIT, |tx| oracle(tx, &query, &client))
            .unwrap();
    }

    /// What a client does with the answer of `open` or `refresh`.
    fn serve(&mut self, f: &mut Fixture, who: u64, watch: Watch, view: usize, opened: Opened) {
        match opened {
            Opened::Ready => Self::rows_of_sqlite(f, who, watch, view),
            Opened::Step(run) => {
                self.at_start.push((run, self.commits));
                self.runs.push((run, view, vec![(who, watch)]));
            }
            Opened::Wait(run) => {
                let waiters = self.runs.iter_mut().find(|known| known.0 == run).unwrap();
                assert_eq!(waiters.1, view);
                waiters.2.push((who, watch));
            }
            Opened::Read(read) => {
                let snapshot = f.snapshot(&read);
                f.deliver_any(snapshot, &mut |_| {});
                Self::rows_of_sqlite(f, who, watch, view);
            }
            Opened::Later(run) => panic!("later {run:?}"),
            Opened::Call => panic!("no view reads a table function"),
        }
    }

    /// The waiters of a run that ended call again.
    fn ended(&mut self, f: &mut Fixture, run: Run) {
        let Some(at) = self.runs.iter().position(|known| known.0 == run) else {
            return;
        };
        let (_, view, waiters) = self.runs.remove(at);
        for (who, watch) in waiters {
            if self.clients.contains(&(who, watch, view)) {
                let opened = f.refresh(who, watch);
                self.serve(f, who, watch, view, opened);
            }
        }
    }

    fn step(&mut self, f: &mut Fixture, random: &mut impl FnMut(usize) -> usize) {
        match random(12) {
            0 if self.clients.len() < 6 => {
                let view = random(2);
                self.last_peer += 1;
                let who = self.last_peer;
                let (watch, opened) = f.open(who, VIEWS[view]);
                self.clients.push((who, watch, view));
                self.serve(f, who, watch, view, opened);
            }
            1 if !self.clients.is_empty() => {
                let (who, watch, view) = self.clients[random(self.clients.len())];
                let opened = f.refresh(who, watch);
                self.serve(f, who, watch, view, opened);
            }
            2..=4 => {
                self.commits += 1;
                let n = self.commits;
                let id = random(30) + 1;
                match random(4) {
                    0 => f.capture(&format!(
                        "INSERT INTO \"sales.order\" (id, customerId, amountCents, status)
                         VALUES ('order_{:020}', 'customer_00000000000000000001', {n}, 's')",
                        1_000 + n
                    )),
                    1 => f.capture(&format!(
                        "DELETE FROM \"sales.order\" WHERE id = 'order_{id:020}'"
                    )),
                    _ => f.update(id as u64),
                }
            }
            5..=7 if !self.runs.is_empty() => {
                let (run, view, ..) = self.runs[random(self.runs.len())];
                for &(who, watch, of) in &self.clients {
                    if of == view {
                        assert!(matches!(
                            f.registry.outcome(peer(who), watch, None),
                            Err(WatchError::Busy)
                        ));
                    }
                }
                let progress = f.finish(run, random(12) + 1);
                if progress == Progress::Live {
                    self.live += 1;
                    let started = self.at_start.iter().find(|start| start.0 == run).unwrap().1;
                    self.disturbed += usize::from(self.commits > started);
                    let (_, view, waiters) = self
                        .runs
                        .remove(self.runs.iter().position(|r| r.0 == run).unwrap());
                    for (who, watch) in waiters {
                        if self.clients.contains(&(who, watch, view)) {
                            Self::rows_of_sqlite(f, who, watch, view);
                        }
                    }
                } else if progress != Progress::Continue {
                    assert_eq!(progress, Progress::Again);
                    self.ended(f, run);
                }
            }
            8 if !self.clients.is_empty() && random(2) == 0 => {
                let (who, watch, _) = self.clients.remove(random(self.clients.len()));
                assert!(f.registry.unwatch(peer(who), watch));
                for run in f.registry.take_ended() {
                    self.ended(f, run);
                }
            }
            9 if !self.runs.is_empty() && random(3) == 0 => {
                let run = self.runs[random(self.runs.len())].0;
                if random(2) == 0 {
                    f.registry.stopped(run);
                } else {
                    f.registry.cancel(run);
                }
                self.ended(f, run);
            }
            10 | 11 if random(6) == 0 => {
                if random(2) == 0 {
                    f.registry.commit(Changes::Reset);
                } else {
                    self.last_peer += 1;
                    f.define(self.last_peer);
                }
                for run in f.registry.take_ended() {
                    self.ended(f, run);
                }
            }
            _ => {}
        }
    }
}

#[test]
fn random_steps_in_parts_never_show_old_or_partial_rows() {
    let (mut live, mut disturbed) = (0, 0);
    for seed in 1..=30_u64 {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut random = move |n: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % n as u64) as usize
        };
        let mut f = Fixture::orders(30);
        f.registry.step_keys(3);
        let mut model = Steps::default();
        for _ in 0..300 {
            model.step(&mut f, &mut random);
        }
        live += model.live;
        disturbed += model.disturbed;
    }
    // The model reaches what it is for.
    assert!(live > 50 && disturbed > 20, "{live} {disturbed}");
}
