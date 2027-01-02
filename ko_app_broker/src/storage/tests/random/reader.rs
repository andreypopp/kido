//! The present cases through the calls for reader threads: a second connection
//! reads each snapshot, and the commits fall between the calls.

use std::{
    ops::ControlFlow,
    time::{Duration, Instant},
};

use crate::storage::hooks::Connection;

mod drive;

use super::ties::Full;
use super::*;
use crate::storage::{
    sql::{Changes, QueryContext, QueryResult, Scalar, TableChanges},
    watch::{CheckRows, Opened, Portion, Progress, Read, Run},
};

/// What a reader sends, from one snapshot, one call at a time.
struct Snapshot {
    answer: Option<QueryResult>,
    portions: Vec<(usize, Portion)>,
    check: Option<CheckRows>,
}

struct Flight {
    run: Run,
    waiters: Vec<usize>,
    /// Not yet started by the reader.
    read: Option<Read>,
    /// `None` for a step, which has no reader.
    snapshot: Option<Snapshot>,
    /// The result of SQLite at the snapshot.
    full: Full,
    seed: bool,
}

#[derive(Debug, Default, Clone, Copy)]
struct Seen {
    cases: u64,
    incremental: u64,
    takeovers: u64,
    steps: u64,
    wait: u64,
    later: u64,
    again: u64,
    gone: u64,
    enough: u64,
    staged_commits: u64,
    /// Cases with a commit between two parts of a seed.
    staged_cases: u64,
    /// Cases with a takeover, a step, `Again`, `Later`, `Wait` and `Gone`.
    cases_with: [u64; 6],
}

struct Reader<'a> {
    case: &'a Case,
    db: Database,
    service: Service,
    registry: Registry,
    reader: Connection,
    rng: Rng,
    clients: Vec<Option<(Client, bool)>>,
    watches: Vec<Option<ko_wire::protocol::tools::data::Watch>>,
    flights: Vec<Flight>,
    /// Of the first client: its last version of the present plan.
    shown: Option<Shown>,
    /// Its last version is from SQLite.
    from_sqlite: bool,
    history: History,
    counted: (u64, u64, u64),
    at: usize,
    seen: &'a mut Seen,
    staged: bool,
    /// The run that ends now is a step in parts.
    stepped: bool,
}

/// An `Err(Ok(..))` ends the case without a failure.
type Stop = Result<End, Failure>;

fn peer(client: usize) -> Peer {
    Peer::new(NonZeroU64::new(client as u64 + 1).unwrap())
}

fn broken(detail: String) -> Stop {
    Err(failure(Kind::Watch, detail))
}

impl Reader<'_> {
    fn full(&mut self) -> Result<Full, Stop> {
        let query = &self.case.query;
        match self.db.store.transaction(GUARD, |tx| Ok(oracle(tx, query))) {
            Ok(Ok(Ok(full))) => Ok(full),
            Ok(Ok(Err(end))) => Err(Ok(end)),
            Ok(Err(failure)) => Err(Err(failure)),
            Err(error) => Err(Err(invalid(error))),
        }
    }

    fn open(&mut self, client: usize) -> Result<(), Stop> {
        let (registry, service) = (&mut self.registry, &self.service);
        let statement = self.case.query.statement();
        let schema = self.db.store.schema.clone();
        let opened = self
            .db
            .store
            .transaction(GUARD, |tx| {
                let compiled = schema.transaction().load(tx)?;
                Ok(registry.open(tx, &compiled, peer(client), service, statement))
            })
            .map_err(|e| Err(invalid(e)))?;
        let (watch, opened) = opened.map_err(|e| broken(format!("open: {e:?}")))?;
        self.watches[client] = Some(watch);
        self.opened(client, opened)
    }

    fn refresh(&mut self, client: usize) -> Result<(), Stop> {
        let Some(watch) = self.watches[client] else {
            return self.open(client);
        };
        if self.flights.iter().any(|f| f.waiters.contains(&client)) {
            return Ok(());
        }
        let registry = &mut self.registry;
        let schema = self.db.store.schema.clone();
        let opened = self
            .db
            .store
            .transaction(GUARD, |tx| {
                let compiled = schema.transaction().load(tx)?;
                Ok(registry.refresh(peer(client), watch, tx, &compiled))
            })
            .map_err(|e| Err(invalid(e)))?;
        let opened = opened.map_err(|e| broken(format!("refresh: {e:?}")))?;
        self.opened(client, opened)
    }

    fn opened(&mut self, client: usize, opened: Opened) -> Result<(), Stop> {
        match opened {
            Opened::Call => return Err(broken("a call of a table function".to_owned())),
            Opened::Ready => {
                // Rows that are ready are those of now.
                let full = self.full()?;
                self.serve(&[client], &full, true)?;
            }
            Opened::Read(read) => self.flights.push(Flight {
                run: read.run,
                waiters: vec![client],
                seed: !read.scans.is_empty(),
                read: Some(read),
                snapshot: None,
                full: Full::default(),
            }),
            Opened::Step(run) => {
                self.seen.steps += 1;
                self.flights.push(Flight {
                    run,
                    waiters: vec![client],
                    seed: false,
                    read: None,
                    snapshot: None,
                    full: Full::default(),
                });
            }
            Opened::Wait(run) => {
                self.seen.wait += 1;
                match self.flights.iter_mut().find(|f| f.run == run) {
                    Some(flight) => flight.waiters.push(client),
                    None => return Err(broken(format!("wait for no run {run:?}"))),
                }
            }
            Opened::Later(_) => self.seen.later += 1,
        }
        Ok(())
    }

    /// The rows of each of `waiters`, and of the first client, against `full`.
    /// `fresh` says that the view was just brought up to date.
    fn serve(&mut self, waiters: &[usize], full: &Full, fresh: bool) -> Result<(), Stop> {
        let stats = self.registry.stats();
        let counted = (stats.reseeds, stats.changed_reseeds, stats.work_reseeds);
        if counted != self.counted {
            self.counted = counted;
            self.shown = None;
        }
        for client in 0..self.clients.len() {
            if client != 0 && !waiters.contains(&client) {
                continue;
            }
            let Some(watch) = self.watches[client] else {
                continue;
            };
            let after = self.clients[client].as_ref().map(|c| c.0.version);
            let next = match self.registry.outcome(peer(client), watch, after) {
                Ok(next) => next,
                Err(error) => return Err(broken(format!("outcome: {error:?}"))),
            };
            let unchanged = matches!(next, Next::Current(_));
            let old = after;
            let before = self.clients[client].as_ref().map(|c| c.0.rows());
            match (&mut self.clients[client], next) {
                (Some(held), next) => held.0.apply(next).map_err(Err)?,
                (held @ None, Next::Ready(outcome)) => {
                    *held = Some((Client::new(outcome), false));
                }
                (None, next) => return Err(broken(format!("first outcome: {next:?}"))),
            }
            let plan = self.registry.plan(peer(client), watch).unwrap();
            let held = &mut self.clients[client].as_mut().unwrap().0;
            held.sqlite = plan == WatchPlan::Sqlite;
            if old.is_some_and(|old| held.version < old) {
                return Err(Err(failure(Kind::Version, "the version went back")));
            }
            let query = &self.case.query;
            rows_match(held, full, query).map_err(Err)?;
            // A plan that any client saw can be lost before the first one reads.
            if plan != WatchPlan::Sqlite {
                self.from_sqlite = false;
            }
            if plan == WatchPlan::Sqlite {
                // Only the first client sees each version.
                // A plan that was lost always gives a new version.
                if client == 0
                    && self.from_sqlite
                    && query.total()
                    && !unchanged
                    && before == Some(held.rows())
                {
                    return Err(Err(failure(Kind::Version, "a new version for equal rows")));
                }
                if client == 0 {
                    // The keys of SQLite count for the next plan.
                    self.history.record(&Shown::new(held, Vec::new(), query));
                    self.shown = None;
                    self.from_sqlite = true;
                }
            } else if client == 0 && !(unchanged && (!fresh || self.shown.is_none())) {
                // An old version has no identities of now.
                self.from_sqlite = false;
                // The identities are of now, so only a current result has them.
                if self.full()? != *full {
                    return Err(broken("a plan serves an old result".to_owned()));
                }
                let all = self
                    .db
                    .store
                    .transaction(GUARD, |tx| Ok(identities(tx, query)))
                    .map_err(|e| Err(invalid(e)))?
                    .map_err(Err)?;
                let held = &self.clients[0].as_ref().unwrap().0;
                let after = Shown::new(held, all, query);
                let check = match &self.shown {
                    Some(shown) if self.stepped => self.history.stepped(shown, &after, unchanged),
                    Some(shown) => self.history.follows(shown, &after, unchanged),
                    None => self.history.seeded(&after),
                };
                check.map_err(|(kind, detail)| Err(failure(kind, detail)))?;
                self.history.record(&after);
                self.shown = Some(after);
            }
        }
        Ok(())
    }

    /// One call of one run.
    fn advance(&mut self, index: usize) -> Result<(), Stop> {
        let mut flight = self.flights.remove(index);
        let run = flight.run;
        if let Some(read) = flight.read.take() {
            if self.registry.acknowledged(run) != Progress::Continue {
                self.seen.gone += 1;
                return Ok(());
            }
            flight.full = self.full()?;
            flight.snapshot = Some(self.snapshot(&read).map_err(Err)?);
            self.flights.push(flight);
            return Ok(());
        }
        let part = 1 + self.rng.below(4);
        let Some(snapshot) = &mut flight.snapshot else {
            let progress = self.finish(run, part)?;
            return self.after(flight, progress);
        };
        if let Some(answer) = snapshot.answer.take() {
            let progress = self
                .registry
                .answered(run, answer)
                .map_err(|e| broken(format!("answered: {e:?}")))?;
            let waiters = std::mem::take(&mut flight.waiters);
            if progress == Progress::Gone {
                self.seen.gone += 1;
                return Ok(());
            }
            self.serve(&waiters, &flight.full, false)?;
            if progress == Progress::Continue {
                self.flights.push(flight);
            }
            return Ok(());
        }
        let next = snapshot.portions.first().map(|(_, portion)| portion.slot());
        let progress = if self.registry.flushing(run, next) {
            self.registry.flush(run, next)
        } else if let Some((slot, portion)) = snapshot.portions.first_mut() {
            let slot = *slot;
            let head = portion.split(part);
            if portion.rows() == 0 {
                snapshot.portions.remove(0);
            }
            self.registry.portion(run, slot, head)
        } else if let Some(mut check) = snapshot.check.take() {
            let progress = self.registry.check(run, check.split(part));
            match progress {
                Progress::Enough => self.seen.enough += 1,
                _ if check.rows() > 0 => snapshot.check = Some(check),
                _ => {}
            }
            if progress == Progress::Enough {
                Progress::Continue
            } else {
                progress
            }
        } else {
            self.finish(run, part)?
        };
        self.after(flight, progress)
    }

    fn after(&mut self, mut flight: Flight, progress: Progress) -> Result<(), Stop> {
        match progress {
            Progress::Continue => self.flights.push(flight),
            Progress::Live => {
                if flight.seed {
                    self.seen.takeovers += 1;
                    self.shown = None;
                }
                let full = self.full()?;
                flight.waiters.clear();
                // Each client that has a watch gets the rows of the plan.
                let all: Vec<usize> = (0..self.clients.len())
                    .filter(|&c| self.watches[c].is_some())
                    .collect();
                self.stepped = !flight.seed;
                let served = self.serve(&all, &full, true);
                self.stepped = false;
                served?;
            }
            Progress::Again => self.seen.again += 1,
            Progress::Gone => self.seen.gone += 1,
            Progress::Sqlite => {}
            Progress::Enough => return Err(broken("Enough outside the check".to_owned())),
        }
        Ok(())
    }

    fn finish(&mut self, run: Run, keys: usize) -> Result<Progress, Stop> {
        let registry = &mut self.registry;
        let schema = self.db.store.schema.clone();
        let progress = self
            .db
            .store
            .transaction(GUARD, |tx| {
                let compiled = schema.transaction().load(tx)?;
                Ok(registry.finish(run, keys, tx, &compiled))
            })
            .map_err(|e| Err(invalid(e)))?;
        progress.map_err(|e| broken(format!("finish: {e:?}")))
    }

    /// The query, the scans and the check of a run, from one snapshot.
    fn snapshot(&mut self, read: &Read) -> Result<Snapshot, Failure> {
        let schema = self.db.store.schema.clone();
        let tx = self.reader.transaction().map_err(invalid)?;
        let compiled = schema.transaction().load(&tx).map_err(invalid)?;
        let context = QueryContext::reading(&tx, &compiled).map_err(invalid)?;
        let answer = context
            .watch(&read.statement)
            .map_err(|e| failure(Kind::Watch, format!("reader query: {e:?}")))?;
        let mut portions = Vec::new();
        for (slot, scan) in read.scans.iter().enumerate() {
            let _ = scan
                .read(&context, |portion| {
                    portions.push((slot, portion));
                    ControlFlow::Continue(())
                })
                .map_err(|e| failure(Kind::Watch, format!("scan: {e:?}")))?;
        }
        let check = if read.scans.is_empty() {
            None
        } else {
            let mut rows: Vec<Vec<Scalar>> = Vec::new();
            context
                .watch_rows(&read.check, &mut |row| {
                    rows.push(row.to_vec());
                    ControlFlow::Continue(())
                })
                .map_err(|e| failure(Kind::Watch, format!("check: {e:?}")))?;
            (!rows.is_empty()).then(|| CheckRows::new(rows))
        };
        Ok(Snapshot {
            answer: Some(answer),
            portions,
            check,
        })
    }

    fn commit(&mut self) -> Result<(), Stop> {
        let commit = &self.case.commits[self.at];
        self.at += 1;
        if commit.statements.is_empty() {
            return Ok(());
        }
        if self.flights.iter().any(|f| f.seed && f.read.is_none()) {
            self.seen.staged_commits += 1;
            self.staged = true;
        }
        let result = match self.case.path {
            Path::Images => self.db.capture_write_projected(
                &self.service,
                &mut self.registry,
                &commit.statements,
            ),
            Path::Probes => self.db.capture_write(
                sql::CaptureStrategy::PerWrite,
                &self.service,
                &mut self.registry,
                &commit.statements,
            ),
        };
        match (result, commit.rollback) {
            (Ok((_, changes)), false) => {
                // A commit that lost its keys ends a seed.
                let lost = self.rng.chance(6);
                if lost {
                    // The registry drops a result of SQLite, so the next version is new.
                    self.from_sqlite = false;
                }
                let changes = match changes {
                    _ if !lost => changes,
                    // Keys that are unknown make a seed ask for a new read.
                    Changes::Tables(tables) if self.rng.chance(50) => Changes::Tables(
                        tables
                            .into_keys()
                            .map(|table| (table, TableChanges::All))
                            .collect(),
                    ),
                    _ => Changes::Reset,
                };
                self.registry.commit(changes);
            }
            (Err(_), true) => {}
            (result, _) => return Err(Err(invalid(format!("commit: {:?}", result.map(|_| ()))))),
        }
        Ok(())
    }

    fn ended(&mut self) {
        for run in self.registry.take_ended() {
            self.flights.retain(|f| f.run != run);
        }
    }

    fn run(&mut self, want: WatchPlan) -> Result<(), Stop> {
        self.open(0)?;
        while self.at < self.case.commits.len() {
            match self.rng.below(8) {
                0 => self.commit()?,
                1 => {
                    let client = self.rng.below(self.clients.len());
                    self.refresh(client)?;
                }
                _ if !self.flights.is_empty() => {
                    let flight = self.rng.below(self.flights.len());
                    self.advance(flight)?;
                }
                _ => self.refresh(0)?,
            }
            if self.rng.chance(60) {
                self.ended();
            }
        }
        // Without more commits, each run ends and a plan takes over.
        let started = Instant::now();
        loop {
            while !self.flights.is_empty() {
                self.advance(0)?;
                self.ended();
            }
            for client in 0..self.clients.len() {
                self.refresh(client)?;
                self.ended();
            }
            if !self.flights.is_empty() {
                continue;
            }
            let plan = self
                .registry
                .plan(peer(0), self.watches[0].unwrap())
                .unwrap();
            if plan == want || may_stay(self.case, &mut self.db).map_err(Err)? {
                break;
            }
            // A view that lost its plan waits before it seeds again, and a clean
            // view of SQLite reads again only after a change.
            self.registry.commit(Changes::Reset);
            self.from_sqlite = false;
            self.ended();
            // A plan where the rules give none does not go away with time.
            let limit = if want == WatchPlan::Sqlite {
                Duration::from_millis(100)
            } else {
                Duration::from_secs(2)
            };
            if started.elapsed() > limit {
                println!("PLAN {want:?} never came, {plan:?}");
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        let full = self.full()?;
        self.serve(&(0..self.clients.len()).collect::<Vec<_>>(), &full, false)
    }
}
