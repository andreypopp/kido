#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

//! The watches whose SQL runs on the read threads: who waits for which run.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io;
use std::num::NonZeroU64;
use std::sync::mpsc::{Receiver, Sender, SyncSender};
use std::time::{Duration, Instant};

use ko_wire::protocol::tools::{
    Message, Service,
    data::{Outcome, Statement, Version, Watch},
};

use super::child::{Child, FromStorage, Work, error};
use super::frame::Output;
use super::job::{self, Rejection};
#[cfg(test)]
use super::read::hook;
use super::{Failure, Reply, invalid};
use crate::storage::{
    Database, sql,
    sql::QueryResult,
    watch::{CheckRows, Next, Opened, Peer, Portion, Progress, Run, WatchError},
};

const WAIT_TIME: Duration = Duration::from_secs(20);
/// The time that a reader has to take its snapshot, while the storage thread runs no job.
const ACKNOWLEDGE_TIME: Duration = Duration::from_millis(100);
/// The time that one slice of the work of a seed aims at.
const SLICE: Duration = Duration::from_millis(2);
/// The rows of a `portion` or `check` call, and the keys of a `finish` call.
const MOST: usize = 4_096;
/// The rows or keys of the first such call of a run.
const FIRST: usize = 256;

/// The end of the work of a reader.
#[derive(Debug)]
pub(in crate::storage::worker) enum Report {
    Answered(QueryResult),
    /// The query reads a table function with arguments whose rows the view does not have.
    Missing(sql::Call),
    Failed(Failure, Option<Message>),
    Fatal(io::Error),
    Rows(Portion),
    Check(CheckRows),
    /// The last portion is sent.
    Complete,
    /// A stored value does not fit its column.
    Value,
}

/// Rows of a run which no call of the registry had.
#[derive(Debug)]
enum Piece {
    Rows(Portion),
    Check(CheckRows),
}

impl Piece {
    fn rows(&self) -> usize {
        match self {
            Self::Rows(rows) => rows.rows(),
            Self::Check(rows) => rows.rows(),
        }
    }

    fn split(&mut self, rows: usize) -> Self {
        match self {
            Self::Rows(all) => Self::Rows(all.split(rows)),
            Self::Check(all) => Self::Check(all.split(rows)),
        }
    }
}

/// A run which has a reader, or waits for one, or has rows to use.
#[derive(Debug)]
struct Flight {
    waiters: BTreeSet<NonZeroU64>,
    /// Its reader has scans, so it is long.
    scans: bool,
    /// Of the next `portion` or `check` call.
    rows: usize,
    /// Of the next `finish` call.
    keys: usize,
    /// Its drop stops the portions of the reader.
    credit: Option<Sender<()>>,
    pieces: VecDeque<Piece>,
    /// The scans and the check are over, or the run has no reader.
    complete: bool,
    /// The clients of the run have their rows, so no error of it reaches a waiter.
    answered: bool,
    /// Of the first waiter. A hook of a test knows the run by it.
    #[cfg(test)]
    peer: u64,
}

impl Default for Flight {
    fn default() -> Self {
        Self {
            waiters: BTreeSet::new(),
            scans: false,
            rows: FIRST,
            keys: FIRST,
            credit: None,
            pieces: VecDeque::new(),
            complete: false,
            answered: false,
            #[cfg(test)]
            peer: 0,
        }
    }
}

/// A `Next` without a result, or a `Watch` without its first one.
#[derive(Debug)]
struct Waiter {
    peer: NonZeroU64,
    actor: Service,
    watch: Watch,
    after: Option<Version>,
    /// A `Watch` has no result yet, and no time limit.
    opening: bool,
    /// The end of the wait of a `Next` for a change.
    cutoff: Option<Instant>,
    /// The run that this waits for, and whether it needs a refresh after it.
    run: Option<(Run, bool)>,
}

#[derive(Debug, Default)]
pub(super) struct Watches {
    waiters: BTreeMap<NonZeroU64, Waiter>,
    cutoffs: BTreeSet<(Instant, NonZeroU64)>,
    runs: BTreeMap<Run, Flight>,
    /// The runs with rows or a `finish` to do, which take turns.
    turns: VecDeque<Run>,
    /// The waiter of each watch of a connection.
    watched: BTreeMap<(Peer, Watch), NonZeroU64>,
    /// The waiters without a run which can have a result.
    due: BTreeSet<NonZeroU64>,
}

/// The number for the next call, from the time that `done` took.
fn adapted(done: usize, took: Duration) -> usize {
    let next = (done as u128)
        .saturating_mul(SLICE.as_micros())
        .checked_div(took.as_micros().max(1));
    usize::try_from(next.unwrap_or_default())
        .unwrap_or(MOST)
        .clamp(1, MOST)
}

impl Watches {
    fn remove(&mut self, sequence: NonZeroU64) -> Option<Waiter> {
        let waiter = self.waiters.remove(&sequence)?;
        self.watched.remove(&(Peer::new(waiter.peer), waiter.watch));
        self.due.remove(&sequence);
        if let Some(cutoff) = waiter.cutoff {
            self.cutoffs.remove(&(cutoff, sequence));
        }
        if let Some((run, _)) = waiter.run
            && let Some(flight) = self.runs.get_mut(&run)
        {
            flight.waiters.remove(&sequence);
        }
        Some(waiter)
    }

    fn add(&mut self, sequence: NonZeroU64, waiter: Waiter) {
        let key = (Peer::new(waiter.peer), waiter.watch);
        self.watched.insert(key, sequence);
        if let Some(cutoff) = waiter.cutoff {
            self.cutoffs.insert((cutoff, sequence));
        }
        self.waiters.insert(sequence, waiter);
    }

    pub(super) fn join(&mut self, sequence: NonZeroU64, run: Run, later: bool) {
        if let Some(waiter) = self.waiters.get_mut(&sequence) {
            waiter.run = Some((run, later));
            let flight = self.runs.entry(run).or_default();
            flight.waiters.insert(sequence);
            #[cfg(test)]
            if flight.peer == 0 {
                flight.peer = waiter.peer.get();
            }
        }
    }

    /// Forgets a run which ended, and takes its waiters.
    fn leave(&mut self, run: Run) -> Vec<(NonZeroU64, bool)> {
        let flight = self.runs.remove(&run).unwrap_or_default();
        self.turns.retain(|turn| *turn != run);
        self.release(flight.waiters)
    }

    fn release(&mut self, waiters: BTreeSet<NonZeroU64>) -> Vec<(NonZeroU64, bool)> {
        waiters
            .into_iter()
            .filter_map(|sequence| {
                let (_, later) = self.waiters.get_mut(&sequence)?.run.take()?;
                Some((sequence, later))
            })
            .collect()
    }

    fn turn(&mut self, run: Run) {
        if !self.turns.contains(&run) {
            self.turns.push_back(run);
        }
    }

    /// Lets the time of a `Next` end, as `refresh_one` does before it calls `idle`.
    #[cfg(test)]
    pub(super) fn expire(&mut self, sequence: NonZeroU64) {
        if let Some(waiter) = self.waiters.get_mut(&sequence)
            && let Some(cutoff) = waiter.cutoff.replace(Instant::now())
        {
            self.cutoffs.remove(&(cutoff, sequence));
        }
    }

    #[cfg(test)]
    pub(super) fn holds(&self, run: Run) -> bool {
        self.runs.contains_key(&run)
    }

    pub(super) fn cutoff(&self) -> Option<Instant> {
        self.cutoffs.first().map(|(end, _)| *end)
    }
}

fn flight_has_work(flight: Option<&Flight>) -> bool {
    flight.is_some_and(|flight| flight.complete || !flight.pieces.is_empty())
}

impl Child<'_> {
    pub(super) fn open_watch(
        &mut self,
        database: &mut Database,
        (sequence, peer): (NonZeroU64, NonZeroU64),
        actor: Service,
        statement: Statement,
    ) -> io::Result<()> {
        let Ok(statement) = sql::Statement::try_from(statement) else {
            return self.queue(error(sequence, Failure::Invalid)?);
        };
        let opened = job::compiled(
            database,
            &mut self.registry,
            Some(&actor),
            |registry, tx, compiled| {
                registry
                    .open(tx, compiled, Peer::new(peer), &actor, statement)
                    .map_err(job::watch_error)
            },
        )?;
        let (watch, opened) = match opened {
            Ok(opened) => opened,
            Err(refused) => return self.queue(job::refusal(sequence, refused)?),
        };
        let waiter = Waiter {
            peer,
            actor,
            watch,
            after: None,
            opening: true,
            cutoff: None,
            run: None,
        };
        self.watches.add(sequence, waiter);
        let at_once = matches!(opened, Opened::Ready);
        if !at_once {
            self.park(sequence)?;
        }
        self.apply(sequence, opened, at_once)
    }

    pub(super) fn next_watch(
        &mut self,
        database: &mut Database,
        (sequence, peer): (NonZeroU64, NonZeroU64),
        actor: Service,
        (watch, after): (Watch, Option<Version>),
    ) -> io::Result<()> {
        if self.watches.watched.contains_key(&(Peer::new(peer), watch)) {
            return self.queue(error(sequence, Failure::Busy)?);
        }
        let cutoff = super::super::until(WAIT_TIME)?;
        let waiter = Waiter {
            peer,
            actor,
            watch,
            after,
            opening: false,
            cutoff: Some(cutoff),
            run: None,
        };
        self.watches.add(sequence, waiter);
        match self.stale(database, sequence)? {
            Ok(false) => self.park(sequence),
            Ok(true) => {
                self.park(sequence)?;
                self.advance(database, sequence)
            }
            Err(refused) => {
                self.watches.remove(sequence);
                self.queue(job::refusal(sequence, refused)?)
            }
        }
    }

    /// Whether the watch of a waiter needs a refresh, for an actor who still has access.
    fn stale(
        &mut self,
        database: &mut Database,
        sequence: NonZeroU64,
    ) -> io::Result<Result<bool, job::Refusal>> {
        let waiter = self.watches.waiters.get(&sequence).ok_or_else(invalid)?;
        let (peer, watch, after) = (Peer::new(waiter.peer), waiter.watch, waiter.after);
        job::compiled(
            database,
            &mut self.registry,
            Some(&waiter.actor),
            |registry, _, _| {
                registry
                    .needs_refresh(peer, watch, after)
                    .map_err(job::watch_error)
            },
        )
    }

    fn park(&self, sequence: NonZeroU64) -> io::Result<()> {
        let output = Output::record(&Reply::Parked { sequence })?;
        self.count(&output);
        self.post(FromStorage::Parked(sequence, output))
    }

    /// Refreshes the watch of a waiter which waits for no run.
    fn advance(&mut self, database: &mut Database, sequence: NonZeroU64) -> io::Result<()> {
        let Some(waiter) = self.watches.waiters.get(&sequence) else {
            return Ok(());
        };
        let (peer, watch) = (Peer::new(waiter.peer), waiter.watch);
        let opened = job::compiled(
            database,
            &mut self.registry,
            Some(&waiter.actor),
            |registry, tx, compiled| {
                registry
                    .refresh(peer, watch, tx, compiled)
                    .map_err(job::watch_error)
            },
        )?;
        match opened {
            Ok(opened) => self.apply(sequence, opened, false),
            Err((kind, message)) => self.refuse_waiter(sequence, kind, message),
        }
    }

    /// `at_once`: the job of the waiter is not parked.
    fn apply(&mut self, sequence: NonZeroU64, opened: Opened, at_once: bool) -> io::Result<()> {
        match opened {
            Opened::Ready => self.deliver(sequence, at_once),
            // The waiter stays parked until the answer of the service.
            Opened::Call => Ok(()),
            Opened::Wait(run) => {
                self.watches.join(sequence, run, false);
                Ok(())
            }
            Opened::Later(run) => {
                self.watches.join(sequence, run, true);
                Ok(())
            }
            Opened::Step(run) => {
                self.watches.join(sequence, run, false);
                if let Some(flight) = self.watches.runs.get_mut(&run) {
                    flight.complete = true;
                    self.watches.turn(run);
                }
                Ok(())
            }
            Opened::Read(read) => {
                let actor = match self.watches.waiters.get(&sequence) {
                    Some(waiter) => waiter.actor.clone(),
                    None => return Err(invalid()),
                };
                self.watches.join(sequence, read.run, false);
                if let Some(flight) = self.watches.runs.get_mut(&read.run) {
                    flight.scans = !read.scans.is_empty();
                }
                self.post(FromStorage::Run(Box::new(Work::Run { actor, read })))
            }
        }
    }

    /// Answers a waiter if the registry has a result for it.
    pub(super) fn deliver(&mut self, sequence: NonZeroU64, at_once: bool) -> io::Result<()> {
        // A parked waiter stays without a run, and `refresh_one` answers it later.
        if !at_once && !self.has_room() {
            self.watches.due.insert(sequence);
            return Ok(());
        }
        let Some(waiter) = self.watches.waiters.get(&sequence) else {
            return Ok(());
        };
        let next = self
            .registry
            .outcome(Peer::new(waiter.peer), waiter.watch, waiter.after);
        let over = waiter.cutoff.is_some_and(|cutoff| cutoff <= Instant::now());
        let watch = waiter.watch;
        let next = match next {
            // The time of the `Next` ended while a run owed it an answer.
            Ok(Next::Current(version)) if over => {
                return self.answer_idle(sequence, watch, version);
            }
            // A commit since the run can have left the view dirty, or a step can run.
            Ok(Next::Current(_)) | Err(WatchError::Busy) => {
                self.watches.due.insert(sequence);
                return Ok(());
            }
            next => next.map_err(job::watch_error),
        };
        let output = match next {
            Ok(Next::Current(_)) => return Ok(()),
            Ok(Next::Ready(outcome)) => match job::encode(sequence, outcome) {
                Ok(output) => Ok(output),
                Err(rejection) => Err(job::rejected(sequence, rejection)?),
            },
            Err(rejection) => Err(job::rejected(sequence, rejection)?),
        };
        let failed = output.is_err();
        let Some(waiter) = self.watches.remove(sequence) else {
            return Ok(());
        };
        if failed && waiter.opening {
            self.registry.unwatch(Peer::new(waiter.peer), waiter.watch);
        }
        let output = output.unwrap_or_else(|error| error);
        if at_once {
            self.queue(output)
        } else {
            self.answer(sequence, Ok(output))
        }
    }

    fn refuse_waiter(
        &mut self,
        sequence: NonZeroU64,
        kind: Failure,
        message: Option<Message>,
    ) -> io::Result<()> {
        let Some(waiter) = self.watches.remove(sequence) else {
            return Ok(());
        };
        if waiter.opening {
            self.registry.unwatch(Peer::new(waiter.peer), waiter.watch);
        }
        self.answer(sequence, job::refusal(sequence, (kind, message)))
    }

    /// Cancels the one waiter of this job.
    pub(super) fn cancel_waiter(&mut self, sequence: NonZeroU64) -> io::Result<()> {
        self.refuse_waiter(sequence, Failure::Cancelled, None)
    }

    pub(super) fn cancel_waiters(
        &mut self,
        peer: NonZeroU64,
        watch: Option<Watch>,
    ) -> io::Result<()> {
        if let Some(watch) = watch {
            return match self.watches.watched.get(&(Peer::new(peer), watch)) {
                Some(&sequence) => self.cancel_waiter(sequence),
                None => Ok(()),
            };
        }
        let peer = Peer::new(peer);
        let first = (peer, Watch::from(NonZeroU64::MIN));
        let gone: Vec<_> = self
            .watches
            .watched
            .range(first..)
            .take_while(|((of, _), _)| *of == peer)
            .map(|(_, sequence)| *sequence)
            .collect();
        for sequence in gone {
            self.cancel_waiter(sequence)?;
        }
        Ok(())
    }

    /// Lets the reader of `run` take its snapshot, with no commit until it has it.
    pub(super) fn snapshot(
        &mut self,
        run: Run,
        go: &SyncSender<()>,
        acknowledged: &Receiver<()>,
        credit: Sender<()>,
    ) {
        // Without `go` the reader of a run which ended does not wait, and it hands back.
        if self.watches.runs.contains_key(&run)
            && go.send(()).is_ok()
            && acknowledged.recv_timeout(ACKNOWLEDGE_TIME).is_ok()
        {
            self.registry.acknowledged(run);
            if let Some(flight) = self.watches.runs.get_mut(&run) {
                flight.credit = Some(credit);
            }
        }
    }

    pub(super) fn report(
        &mut self,
        database: &mut Database,
        run: Run,
        report: Report,
    ) -> io::Result<()> {
        // A storage fault ends the process, also if nobody waits for the run any more.
        if let Report::Fatal(error) = report {
            return Err(error);
        }
        let Some(flight) = self.watches.runs.get_mut(&run) else {
            return Ok(());
        };
        let answered = flight.answered;
        flight.answered |= matches!(report, Report::Answered(_));
        match report {
            Report::Fatal(error) => Err(error),
            Report::Missing(call) => match self.registry.missing(run, call) {
                None => self.refresh_run(database, run),
                Some((kind, message)) => self.report(database, run, Report::Failed(kind, message)),
            },
            Report::Failed(kind, message) => {
                self.registry.cancel(run);
                if answered {
                    return self.refresh_run(database, run);
                }
                self.answer_run(database, run, Some((kind, message)), false)
            }
            Report::Answered(result) => match self.registry.answered(run, result) {
                // `take_ended` gives it.
                Ok(Progress::Gone) => Ok(()),
                Ok(progress) => {
                    self.answer_run(database, run, None, false)?;
                    // A run with scans lives on.
                    if progress != Progress::Continue {
                        self.stop_run(run)?;
                    }
                    Ok(())
                }
                // Each waiter loses its watch, not only an opening one.
                Err(failure) => match job::watch_error(failure) {
                    Rejection::Job(kind) => {
                        self.answer_run(database, run, Some((kind, None)), true)
                    }
                    Rejection::Statement(kind, message) => {
                        self.answer_run(database, run, Some((kind, Some(message))), true)
                    }
                    Rejection::Fatal(error) => Err(error),
                },
            },
            Report::Rows(rows) => {
                self.piece(run, Piece::Rows(rows));
                Ok(())
            }
            Report::Check(rows) => {
                self.piece(run, Piece::Check(rows));
                Ok(())
            }
            Report::Complete => {
                if let Some(flight) = self.watches.runs.get_mut(&run) {
                    flight.complete = true;
                    self.watches.turn(run);
                }
                Ok(())
            }
            Report::Value => {
                self.registry.stopped(run);
                self.stop_run(run)
            }
        }
    }

    fn piece(&mut self, run: Run, piece: Piece) {
        // After `Enough` the reader can send a portion which it was free to send.
        if let Some(flight) = self.watches.runs.get_mut(&run)
            && !flight.complete
        {
            flight.pieces.push_back(piece);
            self.watches.turn(run);
        }
    }

    /// The waiters of `run` get its rows, or its error.
    fn answer_run(
        &mut self,
        database: &mut Database,
        run: Run,
        refused: Option<job::Refusal>,
        unwatch: bool,
    ) -> io::Result<()> {
        let waiters = match self.watches.runs.get_mut(&run) {
            Some(flight) => std::mem::take(&mut flight.waiters),
            None => return Ok(()),
        };
        let waiters = self.watches.release(waiters);
        // The results come before any other work, so no commit can change them.
        for (sequence, later) in &waiters {
            match &refused {
                Some((kind, message)) => {
                    if unwatch && let Some(waiter) = self.watches.waiters.get(sequence) {
                        self.registry.unwatch(Peer::new(waiter.peer), waiter.watch);
                    }
                    self.refuse_waiter(*sequence, *kind, message.clone())?;
                }
                None if !later => self.deliver(*sequence, false)?,
                None => (),
            }
        }
        if refused.is_some() {
            self.watches.leave(run);
            return Ok(());
        }
        for (sequence, later) in waiters {
            if later {
                self.advance(database, sequence)?;
            }
        }
        Ok(())
    }

    /// Forgets a run, and refreshes the watches which wait for it.
    fn refresh_run(&mut self, database: &mut Database, run: Run) -> io::Result<()> {
        let waiters = self.watches.leave(run);
        self.post(FromStorage::StopRun(run))?;
        for (sequence, _) in waiters {
            self.advance(database, sequence)?;
        }
        Ok(())
    }

    /// Forgets a run and stops its reader.
    fn stop_run(&mut self, run: Run) -> io::Result<()> {
        self.watches.leave(run);
        self.post(FromStorage::StopRun(run))
    }

    /// One call of the registry for the rows of a run, or for its `finish`.
    pub(super) fn slice(&mut self, database: &mut Database) -> io::Result<bool> {
        let Some(run) = self.watches.turns.pop_front() else {
            return Ok(false);
        };
        let Some(flight) = self.watches.runs.get_mut(&run) else {
            return Ok(true);
        };
        #[cfg(test)]
        let hooked = format!("storage {}", flight.peer);
        // The plan computes its windows part by part before the rows of the
        // next source, and before it takes the check.
        let next = match flight.pieces.front() {
            Some(Piece::Rows(rows)) => Some(Some(rows.slot())),
            Some(Piece::Check(_)) => Some(None),
            None => flight.complete.then_some(None),
        };
        let due = next.filter(|&next| self.registry.flushing(run, next));
        let progress = if let Some(next) = due {
            self.registry.flush(run, next)
        } else if let Some(mut piece) = flight.pieces.pop_front() {
            #[cfg(test)]
            hook::run(&hooked, hook::Phase::Portion);
            let part = if piece.rows() > flight.rows {
                let part = piece.split(flight.rows);
                flight.pieces.push_front(piece);
                part
            } else {
                // The reader can send the next one. It can have ended.
                if let Some(credit) = &flight.credit {
                    let _ = credit.send(());
                }
                piece
            };
            let done = part.rows();
            let start = Instant::now();
            let progress = match part {
                Piece::Rows(rows) => self.registry.portion(run, 0, rows),
                Piece::Check(rows) => self.registry.check(run, rows),
            };
            flight.rows = adapted(done, start.elapsed());
            progress
        } else if flight.complete {
            #[cfg(test)]
            hook::run(&hooked, hook::Phase::Finish);
            let (keys, answered) = (flight.keys, flight.answered);
            let start = Instant::now();
            let finished = job::compiled(
                database,
                &mut self.registry,
                None,
                |registry, tx, compiled| {
                    registry
                        .finish(run, keys, tx, compiled)
                        .map_err(job::watch_error)
                },
            )?;
            flight.keys = adapted(keys, start.elapsed());
            match finished {
                Ok(progress) => progress,
                // The run is gone, so no call for it can follow.
                Err(_) if answered => {
                    self.refresh_run(database, run)?;
                    return Ok(true);
                }
                Err((kind, message)) => {
                    let waiters = self.watches.leave(run);
                    self.post(FromStorage::StopRun(run))?;
                    for (sequence, _) in waiters {
                        self.refuse_waiter(sequence, kind, message.clone())?;
                    }
                    return Ok(true);
                }
            }
        } else {
            return Ok(true);
        };
        #[cfg(test)]
        if progress == Progress::Live {
            hook::run(&hooked, hook::Phase::Live);
        }
        match progress {
            Progress::Continue => {
                if flight_has_work(self.watches.runs.get(&run)) {
                    self.watches.turn(run);
                }
            }
            Progress::Enough => {
                if let Some(flight) = self.watches.runs.get_mut(&run) {
                    flight.pieces.clear();
                    flight.complete = true;
                    flight.credit = None;
                    self.watches.turn(run);
                }
                self.post(FromStorage::StopRun(run))?;
            }
            Progress::Live | Progress::Sqlite | Progress::Again | Progress::Gone => {
                let waiters = self.watches.leave(run);
                self.post(FromStorage::StopRun(run))?;
                for (sequence, _) in waiters {
                    if progress == Progress::Live {
                        self.deliver(sequence, false)?;
                    } else {
                        self.advance(database, sequence)?;
                    }
                }
            }
        }
        Ok(true)
    }

    /// Stops the runs which read their scans, oldest first. Their watches stay on SQLite.
    /// A run without a snapshot holds no WAL, and a stop gives it no wait time.
    pub(super) fn stop_scans(&mut self, database: &mut Database) -> io::Result<()> {
        let long: Vec<_> = self
            .watches
            .runs
            .iter()
            .filter(|(_, flight)| flight.scans && flight.credit.is_some() && !flight.complete)
            .map(|(run, _)| *run)
            .collect();
        for run in long {
            self.registry.stopped(run);
            self.refresh_run(database, run)?;
        }
        Ok(())
    }

    /// The answer of the service to a call of a view.
    pub(super) fn fetched(
        &mut self,
        number: NonZeroU64,
        answer: Result<sql::Rows, job::Refusal>,
    ) -> io::Result<()> {
        let Some(((kind, message), subscribers)) = self.registry.fetched(number, answer) else {
            return Ok(());
        };
        for watched in subscribers {
            if let Some(&sequence) = self.watches.watched.get(&watched)
                && self
                    .watches
                    .waiters
                    .get(&sequence)
                    .is_some_and(|waiter| waiter.opening)
            {
                self.refuse_waiter(sequence, kind, message.clone())?;
            }
        }
        Ok(())
    }

    /// Stops the runs that the registry ended, and refreshes the watches which still wait.
    /// Sends the calls of the views to the link thread, and their ends.
    pub(super) fn ended(&mut self, database: &mut Database) -> io::Result<()> {
        loop {
            // In this order: a call can be in both.
            for (number, caller, call) in self.registry.take_asked() {
                self.post(FromStorage::Call(number, caller, Box::new(call)))?;
            }
            for number in self.registry.take_stopped() {
                self.post(FromStorage::StopCall(number))?;
            }
            let ended = self.registry.take_ended();
            if ended.is_empty() {
                return Ok(());
            }
            for run in ended {
                self.post(FromStorage::StopRun(run))?;
                for (sequence, _) in self.watches.leave(run) {
                    self.advance(database, sequence)?;
                }
            }
        }
    }

    /// Looks at one waiter which can have a result, or whose time is over.
    pub(super) fn refresh_one(&mut self, database: &mut Database) -> io::Result<bool> {
        for watched in self.registry.take_changed() {
            if let Some(&sequence) = self.watches.watched.get(&watched)
                && self
                    .watches
                    .waiters
                    .get(&sequence)
                    .is_some_and(|waiter| waiter.run.is_none())
            {
                self.watches.due.insert(sequence);
            }
        }
        if !self.has_room() {
            return Ok(false);
        }
        let now = Instant::now();
        if let Some(&(end, sequence)) = self.watches.cutoffs.first()
            && end <= now
        {
            self.watches.cutoffs.pop_first();
            self.idle(database, sequence)?;
            return Ok(true);
        }
        let Some(sequence) = self.watches.due.pop_first() else {
            return Ok(false);
        };
        if let Some(waiter) = self.watches.waiters.get(&sequence)
            && waiter.run.is_none()
            && self
                .registry
                .needs_refresh(Peer::new(waiter.peer), waiter.watch, waiter.after)
                .unwrap_or(true)
        {
            self.advance(database, sequence)?;
        }
        Ok(true)
    }

    fn answer_idle(
        &mut self,
        sequence: NonZeroU64,
        watch: Watch,
        version: Version,
    ) -> io::Result<()> {
        self.watches.remove(sequence);
        let output = Output::record(&Reply::Result {
            sequence,
            outcome: Outcome::Idle { watch, version },
        });
        self.answer(sequence, output)
    }

    /// The time of a `Next` is over. Without a current version it waits for its result.
    fn idle(&mut self, database: &mut Database, sequence: NonZeroU64) -> io::Result<()> {
        if let Err((kind, message)) = self.stale(database, sequence)? {
            return self.refuse_waiter(sequence, kind, message);
        }
        let Some(waiter) = self.watches.waiters.get(&sequence) else {
            return Ok(());
        };
        let (watch, run) = (waiter.watch, waiter.run);
        match self
            .registry
            .outcome(Peer::new(waiter.peer), watch, waiter.after)
        {
            Ok(Next::Current(version)) => self.answer_idle(sequence, watch, version),
            Ok(Next::Ready(_)) | Err(_) if run.is_none() => self.advance(database, sequence),
            Ok(Next::Ready(_)) | Err(_) => Ok(()),
        }
    }
}
