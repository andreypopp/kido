#![allow(clippy::arithmetic_side_effects)]

use std::fs::File;
use std::ops::ControlFlow;

use crate::storage::hooks::Connection;

use super::super::start::{CheckRows, Read, Run, Scan, ScanError};
pub(super) use super::super::start::{Opened, Progress};
use super::*;
use crate::ivm_plan::{ColumnSpec, Kind};
use crate::storage::sql::{Compiled, QueryContext, QueryResult};

const NAMES: &str = "SELECT name FROM \"sales.customer\" ORDER BY name";
const STATUSES: &str = "SELECT status FROM \"sales.order\" ORDER BY status";

mod calls;
mod part2;
mod seed;

pub(super) struct Fixture {
    pub(super) db: Database,
    reader: Connection,
    pub(super) service: Service,
    pub(super) registry: Registry,
    commits: u64,
    _project: Project,
}

impl Fixture {
    /// Without plans, for the runs that are only a query.
    pub(super) fn new() -> Self {
        let mut fixture = Self::planned();
        fixture.registry.sqlite_only = true;
        fixture
    }

    pub(super) fn planned() -> Self {
        let project = Project::new();
        let (db, service, registry) = setup(&project);
        let reader = db
            .store
            .files
            .connect(File::open("/dev/urandom").unwrap())
            .unwrap();
        reader.pragma_update(None, "query_only", true).unwrap();
        Self {
            db,
            reader,
            service,
            registry,
            commits: 0,
            _project: project,
        }
    }

    fn compiled(&mut self) -> std::sync::Arc<Compiled> {
        self.db
            .store
            .transaction(WAIT, |tx| Ok(sql::compiled(tx)))
            .unwrap()
    }

    fn write(&mut self, sql: &str) {
        publish(
            &mut self.db,
            &mut self.registry,
            &[statement(sql, Vec::new())],
            true,
        );
    }

    fn insert(&mut self, table: usize) {
        self.commits += 1;
        let n = self.commits;
        self.write(&if table == 0 {
            format!(
                "INSERT INTO \"sales.customer\" (id, name, region) VALUES ('customer_{n:020}', 'n{n:05}', 'r')"
            )
        } else {
            format!(
                "INSERT INTO \"sales.order\" (id, customerId, amountCents, status)
                 VALUES ('order_{n:020}', 'customer_{n:020}', 1, 's{n:05}')"
            )
        });
    }

    /// The snapshot and the query of a reader.
    fn query(&mut self, read: &Read) -> QueryResult {
        let compiled = self.compiled();
        let tx = self.reader.transaction().unwrap();
        QueryContext::reading(&tx, &compiled)
            .unwrap()
            .watch(&read.statement)
            .map_err(|_| ())
            .unwrap()
    }

    fn open(&mut self, who: u64, sql: &str) -> (Watch, Opened) {
        self.open_with(who, sql, Vec::new())
    }

    fn open_with(&mut self, who: u64, sql: &str, params: Vec<Scalar>) -> (Watch, Opened) {
        let (registry, service) = (&mut self.registry, &self.service);
        self.db
            .store
            .transaction(WAIT, |tx| {
                let compiled = sql::compiled(tx);
                let query = statement(sql, params.clone());
                Ok(registry.open(tx, &compiled, peer(who), service, query))
            })
            .unwrap()
            .unwrap()
    }

    pub(super) fn refresh(&mut self, who: u64, watch: Watch) -> Opened {
        self.try_refresh(who, watch).unwrap()
    }

    fn try_refresh(&mut self, who: u64, watch: Watch) -> Result<Opened, WatchError> {
        let registry = &mut self.registry;
        self.db
            .store
            .transaction(WAIT, |tx| {
                let compiled = sql::compiled(tx);
                Ok(registry.refresh(peer(who), watch, tx, &compiled))
            })
            .unwrap()
    }

    fn answer(&mut self, read: &Read, rows: QueryResult) {
        assert_eq!(
            self.registry.answered(read.run, rows).unwrap(),
            Progress::Sqlite
        );
    }

    fn run(&mut self, read: &Read) {
        assert_eq!(self.registry.acknowledged(read.run), Progress::Continue);
        let rows = self.query(read);
        self.answer(read, rows);
    }

    fn again(&mut self, who: u64, watch: Watch) {
        let next = read(self.refresh(who, watch));
        self.run(&next);
    }

    /// The number of rows and the version.
    fn rows(&mut self, who: u64, watch: Watch) -> (usize, u64) {
        match self.registry.outcome(peer(who), watch, None).unwrap() {
            Next::Ready(Outcome::Reset { items, version, .. }) => {
                (items.len(), NonZeroU64::from(version).get())
            }
            other => panic!("no reset: {other:?}"),
        }
    }
}

fn read(opened: Opened) -> Read {
    match opened {
        Opened::Read(read) => read,
        other => panic!("no read: {other:?}"),
    }
}

#[test]
fn a_second_client_waits_until_a_commit_after_the_snapshot() {
    let mut f = Fixture::new();
    let (_, first) = f.open(1, NAMES);
    let first = read(first);
    assert!(first.scans.is_empty());
    assert!(f.registry.has_watches());
    // Before the snapshot, a commit is in it.
    f.insert(0);
    assert!(matches!(f.open(2, NAMES).1, Opened::Wait(run) if run == first.run));
    f.registry.acknowledged(first.run);
    assert!(matches!(f.open(3, NAMES).1, Opened::Wait(_)));
    let rows = f.query(&first);
    f.insert(0);
    let (watch, late) = f.open(4, NAMES);
    assert!(matches!(late, Opened::Later(run) if run == first.run));
    f.answer(&first, rows);
    assert_eq!(f.rows(4, watch), (1, 1));
    let second = read(f.refresh(4, watch));
    f.run(&second);
    assert_eq!(f.rows(4, watch), (2, 2));
}

#[test]
fn a_commit_to_another_table_does_not_make_a_known_view_later() {
    let mut f = Fixture::new();
    let (watch, opened) = f.open(1, NAMES);
    f.run(&read(opened));
    f.insert(0);
    let next = read(f.refresh(1, watch));
    f.registry.acknowledged(next.run);
    f.insert(1);
    assert!(matches!(f.refresh(1, watch), Opened::Wait(_)));
}

#[test]
fn a_commit_between_the_snapshot_and_the_answer_leaves_the_view_dirty() {
    let mut f = Fixture::new();
    let (watch, opened) = f.open(1, NAMES);
    let first = read(opened);
    f.registry.acknowledged(first.run);
    let rows = f.query(&first);
    f.insert(0);
    f.answer(&first, rows);
    assert_eq!(f.rows(1, watch), (0, 1));
    f.again(1, watch);
    assert_eq!(f.rows(1, watch), (1, 2));
    assert!(matches!(f.refresh(1, watch), Opened::Ready));
}

#[test]
fn staging_starts_at_the_acknowledgement() {
    let mut f = Fixture::new();
    let (watch, opened) = f.open(1, NAMES);
    let first = read(opened);
    f.insert(0);
    f.run(&first);
    assert!(matches!(f.refresh(1, watch), Opened::Ready));
}

#[test]
fn the_version_grows_only_if_the_rows_differ() {
    let mut f = Fixture::new();
    f.insert(0);
    let (watch, opened) = f.open(1, NAMES);
    f.run(&read(opened));
    f.write("UPDATE \"sales.customer\" SET region = 'other'");
    f.again(1, watch);
    assert_eq!(f.rows(1, watch), (1, 1));
    let current = f
        .registry
        .outcome(peer(1), watch, Some(NonZeroU64::MIN.into()));
    assert!(matches!(current, Ok(Next::Current(_))));
    f.write("UPDATE \"sales.customer\" SET name = 'changed'");
    f.again(1, watch);
    assert_eq!(f.rows(1, watch), (1, 2));
}

#[test]
fn the_keys_of_replaced_rows_are_kept() {
    let mut f = Fixture::new();
    for _ in 0..5 {
        f.insert(0);
    }
    let (watch, opened) = f.open(1, NAMES);
    f.run(&read(opened));
    f.write("DELETE FROM \"sales.customer\" WHERE name > 'n00001'");
    f.again(1, watch);
    assert_eq!(f.rows(1, watch).0, 1);
    assert_eq!(f.registry.keys(peer(1), watch).unwrap(), 5);
}

#[test]
fn a_run_ends_with_the_last_subscriber() {
    let mut f = Fixture::new();
    let (first, opened) = f.open(1, NAMES);
    let run = read(opened).run;
    let (second, _) = f.open(2, NAMES);
    assert!(f.registry.unwatch(peer(1), first));
    assert!(f.registry.take_ended().is_empty());
    assert!(f.registry.unwatch(peer(2), second));
    assert_eq!(f.registry.take_ended(), [run]);
    assert!(f.registry.take_ended().is_empty());
    assert!(!f.registry.has_watches());
    assert_eq!(f.registry.acknowledged(run), Progress::Gone);
    let empty = QueryResult {
        columns: Vec::new(),
        rows: Vec::new(),
        row_count: 0,
        sources: BTreeSet::new(),
    };
    assert_eq!(f.registry.answered(run, empty).unwrap(), Progress::Gone);
    let (_, opened) = f.open(3, NAMES);
    let next = read(opened).run;
    assert!(next > run);
    f.registry.retire_peer(peer(3));
    assert_eq!(f.registry.take_ended(), [next]);
}

#[test]
fn a_cancel_keeps_only_a_view_with_rows() {
    let mut f = Fixture::new();
    let (watch, opened) = f.open(1, NAMES);
    f.registry.cancel(read(opened).run);
    assert!(!f.registry.has_watches());
    assert!(matches!(
        f.registry.outcome(peer(1), watch, None),
        Err(WatchError::Unknown)
    ));
    let (watch, opened) = f.open(1, NAMES);
    f.run(&read(opened));
    f.insert(0);
    let run = read(f.refresh(1, watch)).run;
    f.registry.cancel(run);
    assert_eq!(f.rows(1, watch), (0, 1));
    f.again(1, watch);
    assert_eq!(f.rows(1, watch), (1, 2));
}

#[test]
fn a_stopped_read_keeps_the_view() {
    let mut f = Fixture::new();
    let (watch, opened) = f.open(1, NAMES);
    let run = read(opened).run;
    f.registry.stopped(run);
    assert!(f.registry.has_watches());
    assert!(read(f.refresh(1, watch)).run > run);
}

#[test]
fn a_definition_and_invalidate_end_every_run() {
    let mut f = Fixture::new();
    let (watch, opened) = f.open(1, NAMES);
    f.run(&read(opened));
    f.insert(0);
    let names = read(f.refresh(1, watch)).run;
    let (_, opened) = f.open(2, STATUSES);
    let statuses = read(opened).run;
    f.registry.invalidate();
    assert_eq!(f.registry.take_ended(), [names, statuses]);
    let next = read(f.refresh(1, watch));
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
    assert!(read(f.refresh(1, watch)).run > next.run);
    assert_eq!(f.registry.take_ended(), [next.run]);
}

#[test]
fn an_index_change_discards_the_read_of_an_older_schema() {
    // The broker invalidates after its define. A registry call with the new schema also does.
    for invalidate in [true, false] {
        let mut f = Fixture::new();
        let (watch, opened) = f.open(1, NAMES);
        let first = read(opened);
        f.registry.acknowledged(first.run);
        let rows = f.query(&first);
        f.insert(0);
        let mut customer: sql::Definition = decode(CUSTOMER).unwrap();
        customer.indexes = vec![Index {
            unique: false,
            on: vec![IndexColumn {
                field: "name".to_owned(),
                desc: false,
            }],
            condition: None,
        }];
        let service = f.service.clone();
        let version = f.compiled().version;
        f.db.store
            .checked_primary_transaction(
                rusqlite::TransactionBehavior::Immediate,
                WAIT,
                |tx, capture| {
                    capture.uninstall(tx)?;
                    sql::define(tx, &service, &customer)
                },
            )
            .ok()
            .unwrap();
        assert_ne!(f.compiled().version, version);
        let second = if invalidate {
            f.registry.invalidate();
            None
        } else {
            Some(read(f.refresh(1, watch)))
        };
        assert_eq!(
            f.registry.answered(first.run, rows).unwrap(),
            Progress::Gone
        );
        assert_eq!(f.registry.take_ended(), [first.run]);
        let second = second.unwrap_or_else(|| read(f.refresh(1, watch)));
        f.run(&second);
        assert_eq!(f.rows(1, watch), (1, 1));
    }
}

#[test]
fn the_two_kinds_of_calls_do_not_share_a_registry() {
    let mut f = Fixture::new();
    f.open(1, NAMES);
    let service = f.service.clone();
    let registry = &mut f.registry;
    let refused = f.db.store.transaction(WAIT, |tx| {
        Ok(registry.watch(
            tx,
            &sql::compiled(tx),
            peer(2),
            &service,
            statement(NAMES, Vec::new()),
        ))
    });
    assert!(matches!(refused.unwrap(), Err(WatchError::Rejected)));
}

fn source(table: &str, columns: &[(&str, Kind)]) -> SourceSpec {
    SourceSpec {
        name: table.into(),
        columns: columns
            .iter()
            .map(|&(name, kind)| ColumnSpec {
                name: name.to_owned(),
                kind,
                nullable: false,
            })
            .collect(),
        primary_key: 0,
    }
}

#[test]
fn a_scan_gives_portions_and_tells_a_bad_value_from_the_sink() {
    let mut f = Fixture::new();
    for _ in 0..3 {
        f.insert(0);
    }
    let compiled = f.compiled();
    let tx = f.reader.transaction().unwrap();
    let context = QueryContext::reading(&tx, &compiled).unwrap();
    let scan = Scan::new(
        0,
        source(
            "sales.customer",
            &[("id", Kind::Text), ("name", Kind::Text)],
        ),
    );
    let mut portions = Vec::new();
    let flow = scan
        .read(&context, |portion| {
            portions.push(portion);
            ControlFlow::Continue(())
        })
        .unwrap();
    assert!(flow.is_continue());
    let [portion] = portions.as_mut_slice() else {
        panic!("one portion")
    };
    let bytes = portion.bytes();
    let first = portion.split(2);
    assert_eq!((first.rows(), portion.rows()), (2, 1));
    assert_eq!(first.bytes() + portion.bytes(), bytes);
    assert!(
        scan.read(&context, |_| ControlFlow::Break(()))
            .unwrap()
            .is_break()
    );
    let bad = Scan::new(
        0,
        source(
            "sales.customer",
            &[("id", Kind::Text), ("name", Kind::Integer)],
        ),
    );
    assert!(matches!(
        bad.read(&context, |_| ControlFlow::Continue(())),
        Err(ScanError::Value)
    ));
    let mut check = CheckRows::new(vec![vec![Scalar::Null]; 3]);
    let bytes = check.bytes();
    let head = check.split(1);
    assert_eq!((head.rows(), check.rows()), (1, 2));
    assert_eq!(head.bytes() + check.bytes(), bytes);
    let run = {
        drop(tx);
        read(f.open(1, NAMES).1).run
    };
    assert_eq!(
        f.registry.portion(run, 0, portions.remove(0)),
        Progress::Gone
    );
    assert_eq!(f.registry.check(run, check), Progress::Gone);
    let compiled = f.compiled();
    let registry = &mut f.registry;
    let finished = f.db.store.transaction(WAIT, |tx| {
        Ok(registry.finish(run, 1, tx, &compiled).unwrap())
    });
    assert_eq!(finished.unwrap(), Progress::Gone);
}

/// A client that waits for rows of a view, which must have `floor` rows.
struct Waiter {
    who: u64,
    watch: Watch,
    view: usize,
    floor: usize,
    run: Run,
    later: bool,
}

#[derive(Default)]
struct Model {
    rows: [usize; 2],
    /// The runs that owe an answer, with the rows of their snapshot.
    runs: Vec<(Read, Option<QueryResult>)>,
    watches: Vec<(u64, Watch, usize)>,
    waiters: Vec<Waiter>,
}

impl Model {
    fn start(
        &mut self,
        f: &mut Fixture,
        who: u64,
        watch: Watch,
        view: usize,
        floor: usize,
        opened: Opened,
    ) {
        let (run, later) = match opened {
            Opened::Ready => {
                assert!(f.rows(who, watch).0 >= floor, "ready with old rows");
                return;
            }
            Opened::Read(read) => {
                let run = read.run;
                self.runs.push((read, None));
                (run, false)
            }
            Opened::Step(_) => panic!("a step"),
            Opened::Wait(run) => (run, false),
            Opened::Later(run) => (run, true),
            Opened::Call => panic!("no view reads a table function"),
        };
        self.waiters.push(Waiter {
            who,
            watch,
            view,
            floor,
            run,
            later,
        });
    }

    fn ended(&mut self, f: &mut Fixture, run: Run, answered: bool) {
        let (done, rest) = std::mem::take(&mut self.waiters)
            .into_iter()
            .partition::<Vec<_>, _>(|waiter| waiter.run == run);
        self.waiters = rest;
        for waiter in done {
            if !self.watches.iter().any(|w| w.1 == waiter.watch) {
                continue;
            }
            if answered && !waiter.later {
                let rows = f.rows(waiter.who, waiter.watch).0;
                assert!(rows >= waiter.floor, "{rows} rows, not {}", waiter.floor);
            } else {
                match f.try_refresh(waiter.who, waiter.watch) {
                    Ok(opened) => {
                        self.start(
                            f,
                            waiter.who,
                            waiter.watch,
                            waiter.view,
                            waiter.floor,
                            opened,
                        );
                    }
                    // A cancel removed a view without rows.
                    Err(WatchError::Unknown) => self.watches.retain(|w| w.1 != waiter.watch),
                    Err(error) => panic!("{error}"),
                }
            }
        }
    }

    fn step(&mut self, f: &mut Fixture, random: &mut impl FnMut(usize) -> usize) {
        match random(8) {
            0 if self.watches.len() < 12 => {
                let view = random(2);
                let who = random(3) as u64 + 1;
                let (watch, opened) = f.open(who, [NAMES, STATUSES][view]);
                self.watches.push((who, watch, view));
                self.start(f, who, watch, view, self.rows[view], opened);
            }
            1 if !self.runs.is_empty() => {
                let index = random(self.runs.len());
                let (read, rows) = &mut self.runs[index];
                if rows.is_none() {
                    assert_eq!(f.registry.acknowledged(read.run), Progress::Continue);
                    *rows = Some(f.query(read));
                }
            }
            2 => {
                let table = random(2);
                f.insert(table);
                self.rows[table] += 1;
            }
            3 if !self.runs.is_empty() => {
                let index = random(self.runs.len());
                if self.runs[index].1.is_some() {
                    let (read, rows) = self.runs.remove(index);
                    f.answer(&read, rows.unwrap());
                    self.ended(f, read.run, true);
                }
            }
            4 if !self.watches.is_empty() => {
                let (who, watch, view) = self.watches[random(self.watches.len())];
                if !self.waiters.iter().any(|waiter| waiter.watch == watch) {
                    let opened = f.refresh(who, watch);
                    self.start(f, who, watch, view, self.rows[view], opened);
                }
            }
            5 if !self.watches.is_empty() => {
                let (who, watch, _) = self.watches.remove(random(self.watches.len()));
                assert!(f.registry.unwatch(peer(who), watch));
                self.waiters.retain(|waiter| waiter.watch != watch);
                for run in f.registry.take_ended() {
                    self.runs.retain(|(read, _)| read.run != run);
                    assert!(self.waiters.iter().all(|waiter| waiter.run != run));
                }
            }
            op @ (6 | 7) if !self.runs.is_empty() && random(3) == 0 => {
                let (read, _) = self.runs.remove(random(self.runs.len()));
                if op == 6 {
                    f.registry.cancel(read.run);
                    // The waiters get the error.
                    self.waiters
                        .retain(|waiter| waiter.run != read.run || waiter.later);
                } else {
                    f.registry.stopped(read.run);
                }
                let registry = &f.registry;
                self.watches
                    .retain(|&(who, watch, _)| registry.plan(peer(who), watch).is_ok());
                self.ended(f, read.run, false);
            }
            _ => {}
        }
    }
}

#[test]
fn no_client_gets_rows_older_than_a_commit_before_its_call() {
    for seed in 1..=12_u64 {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut random = move |n: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % n as u64) as usize
        };
        let mut f = Fixture::new();
        let mut model = Model::default();
        for _ in 0..250 {
            model.step(&mut f, &mut random);
        }
    }
}
