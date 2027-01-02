#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use crate::storage::hooks::Connection;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io;
use std::num::NonZeroU64;
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, TryRecvError};
use std::time::{Duration, Instant};

use ko_sys::event::{Events, Interest, Mode, Poll, Wake};
use ko_sys::fd::Queue;

use ko_wire::protocol::tools::data::{FunctionRows, Operation, Watch};
use ko_wire::protocol::tools::{Message, Service};

use super::child::{Ended, FromStorage, Missing, ToStorage, UNSENT, Work, error};
use super::frame::{Input, Output};
use super::job;
use super::read::{self, Read, Readers};
use super::watches::Report;
use super::{Failure, Refused, Reply, Request, ToolOp, TxOp, TxResult, WATCH_CALL, invalid};
use crate::ipc::record;
use crate::storage::cancel::Cancel;
use crate::storage::checkpoint::{Gate, Gauge, Limits};
use crate::storage::sql::{self, Memory};
use crate::storage::watch::Run;
use crate::storage::worker::{self, schedule, threads::Outcome};
use schedule::{Cancelled, Kind, Lane, Owner, Schedule, Start};

/// Records that one turn reads from the data socket.
const RECORDS: usize = 64;
/// A data peer counts up from 1, so it never has this bit.
const KEY_PEER: u64 = 1 << 63;
/// With the sequence of a job, the key of the transaction of its held write.
pub(super) const HELD: u64 = 1 << 61;
const ROWS_FULL: &str = "The rows of table functions use more than 64 MiB. Try again, \
                         or ask for fewer rows.";
const CONTROL_PEER: NonZeroU64 = NonZeroU64::MAX;
/// With the order of the job, the peer of a run. A data peer and a key peer never have it.
const RUN_PEER: u64 = 1 << 62;
/// A connection of a read transaction without use closes after this time.
const IDLE_CONNECTION: Duration = Duration::from_secs(60);

#[derive(Debug)]
struct Running {
    order: NonZeroU64,
    /// `None` for a record of the control socket.
    sequence: Option<NonZeroU64>,
    key: Option<NonZeroU64>,
    cancel: Cancel,
}

/// A job on a read thread.
#[derive(Debug)]
struct Reading {
    /// The key of a job of a read transaction.
    key: Option<NonZeroU64>,
    /// Whether the job commits or rolls back, if it ends its read transaction.
    commit: Option<bool>,
    start: Instant,
    sequence: NonZeroU64,
    cancel: Cancel,
    /// The run of a watch, which has no sequence of the protocol.
    run: Option<Run>,
}

/// A read transaction, from its `Begin` to its end.
#[derive(Debug)]
struct Snapshot {
    /// `None` before the `Begin` runs, and while a job runs.
    connection: Option<Connection>,
    /// The start of its `Begin`.
    begun: Instant,
    used: Instant,
}

#[derive(Debug)]
struct Queued {
    order: NonZeroU64,
    /// The key of a transaction job, and its operation.
    transaction: Option<(NonZeroU64, Stage)>,
    /// The peer and the watch of a `Next`.
    next: Option<(NonZeroU64, Watch)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    Begin,
    Execute,
    End,
}

/// The link thread: it owns both sockets and the schedule, and runs no SQL.
#[derive(Debug)]
pub(in crate::storage::worker) struct Relay<'a> {
    control: &'a UnixStream,
    data: &'a UnixStream,
    record_timeout: Duration,
    storage: Sender<ToStorage>,
    replies: Receiver<FromStorage>,
    wake: Arc<Wake>,
    unsent: Arc<AtomicUsize>,
    /// `UNSENT`, except in a test.
    limit: usize,
    input: Input,
    output: VecDeque<Output>,
    output_end: Option<Instant>,
    control_input: Vec<u8>,
    control_output: Queue,
    control_end: Option<Instant>,
    /// An `Enroll` or `Auth` that has no reply yet.
    control_pending: bool,
    control_previous: Option<NonZeroU64>,
    previous: Option<NonZeroU64>,
    prepared: BTreeMap<NonZeroU64, Work>,
    /// Its services are the names of the apps, which take turns for the readers.
    schedule: Schedule<String, Work>,
    order: u64,
    queued: BTreeMap<NonZeroU64, Queued>,
    running: Option<Running>,
    readers: Readers,
    /// The order of the job of each run which did not end.
    runs: BTreeMap<Run, NonZeroU64>,
    /// The jobs on read threads, by their order.
    reading: BTreeMap<NonZeroU64, Reading>,
    gauge: Arc<Gauge>,
    gate: Gate,
    /// Unfinished transaction jobs of each key that are in the schedule.
    keys: BTreeMap<NonZeroU64, usize>,
    /// The keys of write transactions that did not end.
    writes: BTreeSet<NonZeroU64>,
    /// The read transactions that did not end.
    snapshots: BTreeMap<NonZeroU64, Snapshot>,
    /// Read transactions which ended for silence, until a job of them learns it.
    expired: BTreeSet<NonZeroU64>,
    /// Connections of read transactions that ended, with the time.
    idle: Vec<(Connection, Instant)>,
    silence: Duration,
    /// The end of the last job of the holder of the write lock.
    holder_end: Instant,
    /// The sequence of the write which waits for `Request::Settle`. Who takes it owns
    /// what happens next: the answer or the expiry.
    held: Option<NonZeroU64>,
    /// Since when a job waits for the write lock.
    waiting: Option<Instant>,
    /// The peer of each queued rollback, by its order.
    rollbacks: BTreeMap<NonZeroU64, NonZeroU64>,
    parked: BTreeSet<NonZeroU64>,
    /// The jobs which wait for the rows of a table function, by sequence. They are in no
    /// queue.
    waiting_calls: BTreeMap<NonZeroU64, Box<Missing>>,
    /// The calls of the views which a service has.
    watch_calls: BTreeMap<NonZeroU64, Box<sql::Call>>,
    /// The bytes of the rows that jobs have.
    rows_bytes: Arc<AtomicUsize>,
    /// Stops the SQL that does not have the flag of its job.
    stop: Cancel,
}

impl<'a> Relay<'a> {
    pub(in crate::storage::worker) fn new(
        (control, data): (&'a UnixStream, &'a UnixStream),
        (record_timeout, limits): (Duration, Limits),
        storage: Sender<ToStorage>,
        replies: Receiver<FromStorage>,
        (wake, unsent): (Arc<Wake>, Arc<AtomicUsize>),
        stop: Cancel,
        (readers, gauge): (Readers, Arc<Gauge>),
    ) -> Self {
        Self {
            control,
            data,
            record_timeout,
            storage,
            replies,
            wake,
            unsent,
            limit: UNSENT,
            input: Input::default(),
            output: VecDeque::new(),
            output_end: None,
            control_input: Vec::new(),
            control_output: Queue::default(),
            control_end: None,
            control_pending: false,
            control_previous: None,
            previous: None,
            prepared: BTreeMap::new(),
            schedule: Schedule::new(readers.maximum()),
            readers,
            runs: BTreeMap::new(),
            reading: BTreeMap::new(),
            gauge,
            gate: Gate::default(),
            order: 0,
            queued: BTreeMap::new(),
            running: None,
            keys: BTreeMap::new(),
            writes: BTreeSet::new(),
            snapshots: BTreeMap::new(),
            expired: BTreeSet::new(),
            idle: Vec::new(),
            silence: limits.silence,
            holder_end: Instant::now(),
            waiting: None,
            held: None,
            rollbacks: BTreeMap::new(),
            parked: BTreeSet::new(),
            waiting_calls: BTreeMap::new(),
            watch_calls: BTreeMap::new(),
            rows_bytes: Arc::default(),
            stop,
        }
    }

    /// Returns `true` for a `Close` record, and `false` if the supervisor or the storage thread
    /// ended. The running SQL is stopped.
    pub(in crate::storage::worker) fn run(mut self) -> io::Result<bool> {
        let result = self.serve();
        if let Some(running) = &self.running {
            running.cancel.cancel();
        }
        self.stop.cancel();
        // The last checkpoint needs that no read connection is open.
        let stopped = self.readers.stop();
        result.and_then(|closed| stopped.map(|()| closed))
    }

    fn serve(&mut self) -> io::Result<bool> {
        let mut poll = Poll::new();
        let control = poll.watch(self.control.as_fd(), Interest::Read);
        let data = poll.watch(self.data.as_fd(), Interest::Read);
        poll.watch(self.wake.fd(), Interest::Read);
        let timer = poll.timer();
        let mut events = Events::default();
        loop {
            self.wake.drain();
            loop {
                match self.replies.try_recv() {
                    Ok(reply) => self.reply(reply)?,
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return Ok(false),
                }
            }
            for order in self.readers.take_reading() {
                if self.reading.contains_key(&order) {
                    self.schedule.classified(order);
                }
            }
            while let Some((order, outcome)) = self.readers.take() {
                self.read(order, outcome)?;
            }
            let now = Instant::now();
            if [self.output_end, self.control_end, self.input.deadline()]
                .into_iter()
                .flatten()
                .any(|end| end <= now)
            {
                return Err(io::ErrorKind::TimedOut.into());
            }
            if let Some(closed) = self.control()? {
                return Ok(closed);
            }
            for _ in 0..RECORDS {
                let Some(request) = self.input.record(self.data, self.record_timeout)? else {
                    break;
                };
                self.request(request)?;
            }
            // `write` first: the output that it sends can be what `dispatch` waits for.
            self.write()?;
            self.dispatch()?;
            let expiry = self.expire(now)?;
            poll.interest(control, Interest::of(true, !self.control_output.is_empty()));
            poll.interest(data, Interest::of(true, !self.output.is_empty()));
            let buffered = self.input.buffered().then_some(now);
            match [
                self.output_end,
                self.control_end,
                self.input.deadline(),
                buffered,
                self.gate.deadline(),
                expiry,
            ]
            .into_iter()
            .flatten()
            .min()
            {
                Some(end) => {
                    poll.start(timer, end.saturating_duration_since(Instant::now()), None)?
                }
                None => poll.stop(timer),
            }
            poll.turn(Mode::Wait, &mut events)?;
        }
    }

    fn control(&mut self) -> io::Result<Option<bool>> {
        if !self.control_output.is_empty() {
            if worker::trailing(self.control)? {
                return Ok(Some(false));
            }
            worker::flush(self.control, &mut self.control_output)?;
            if self.control_output.is_empty() {
                self.control_end = None;
            }
            return Ok(None);
        }
        let request =
            match worker::receive::<worker::Request>(self.control, &mut self.control_input)? {
                worker::Input::Eof => return Ok(Some(false)),
                worker::Input::Pending => {
                    if self.control_end.is_none() && !self.control_input.is_empty() {
                        self.control_end = Some(super::super::until(self.record_timeout)?);
                    }
                    return Ok(None);
                }
                worker::Input::Record(request) => request,
            };
        self.control_end = None;
        let sequence = match &request {
            worker::Request::Open { .. } => return Err(invalid()),
            worker::Request::Close {} => return Ok(Some(true)),
            worker::Request::Enroll { sequence, .. } | worker::Request::Auth { sequence, .. } => {
                *sequence
            }
        };
        if Some(sequence) <= self.control_previous || self.control_pending {
            return Err(invalid());
        }
        if worker::trailing(self.control)? {
            return Ok(Some(false));
        }
        self.control_previous = Some(sequence);
        self.control_pending = true;
        self.submit(CONTROL_PEER, Work::Catalog(request))?;
        Ok(None)
    }

    fn request(&mut self, request: Request) -> io::Result<()> {
        match request {
            Request::Prepare {
                sequence,
                peer,
                actor,
                op,
            } => self.prepare(
                sequence,
                Work::Job {
                    sequence,
                    peer,
                    actor,
                    op,
                    rows: Vec::new(),
                },
            ),
            Request::PrepareTool {
                sequence,
                peer,
                actor,
                op,
            } => self.prepare(
                sequence,
                Work::Tool {
                    sequence,
                    actor,
                    peer,
                    op,
                },
            ),
            Request::PrepareTx { sequence, key, op } => {
                self.prepare(sequence, Work::Tx { sequence, key, op })
            }
            Request::Go { sequence } => {
                let work = self.prepared.remove(&sequence).ok_or_else(invalid)?;
                self.go(work)
            }
            Request::Cancel { target } => self.cancel(target),
            Request::Retire { peer } => self.retire(peer),
            Request::Called { sequence, answer } => self.called(sequence, answer),
            Request::Settle { sequence, refused } => {
                // Without it the expiry was first, and its reply is on the way.
                if self.held.take_if(|held| *held == sequence).is_none() {
                    return Ok(());
                }
                let key = self.schedule.holder().ok_or_else(invalid)?;
                let work = Work::Settle {
                    sequence,
                    key,
                    refused,
                };
                self.submit(key_peer(key)?, work)
            }
            Request::Ping { sequence } => {
                let pong = Output::record(&Reply::Pong { sequence })?;
                self.unsent.fetch_add(pong.len(), Ordering::SeqCst);
                // A pong goes before the results, but not into a result that is partly sent.
                let at = usize::from(self.output.front().is_some_and(Output::started));
                self.output.insert(at, pong);
                Ok(())
            }
        }
    }

    /// Runs the job again with the rows of its call. A job which was cancelled waits no more.
    fn called(
        &mut self,
        sequence: NonZeroU64,
        answer: Result<FunctionRows, Refused>,
    ) -> io::Result<()> {
        if sequence.get() & WATCH_CALL != 0 {
            let Some(call) = self.watch_calls.remove(&sequence) else {
                return Ok(());
            };
            // A counter of its own always has room: the registry counts the rows of a view.
            let rows = answered(*call, answer, &Arc::default());
            return self.tell(ToStorage::Called(sequence, rows));
        }
        let Some(missing) = self.waiting_calls.remove(&sequence) else {
            return Ok(());
        };
        let Missing { mut work, call } = *missing;
        let rows = match answered(call, answer, &self.rows_bytes) {
            Ok(rows) => rows,
            Err(refused) => return self.send(job::refusal(sequence, refused)?),
        };
        let Work::Job {
            peer, rows: had, ..
        } = &mut work
        else {
            return Err(invalid());
        };
        had.push(Arc::new(rows));
        let peer = *peer;
        self.submit(peer, work)
    }

    /// The end of the run of a job which misses the rows of `call`.
    fn call(&mut self, missing: Box<Missing>, cancel: &Cancel) -> io::Result<()> {
        let Missing { work, call } = &*missing;
        let sequence = identity(work).ok_or_else(invalid)?;
        let Work::Job { actor, .. } = work else {
            return Err(invalid());
        };
        if cancel.is_cancelled() {
            return self.refuse(sequence);
        }
        if let Some(refused) = job::too_large(call) {
            return self.send(job::refusal(sequence, refused)?);
        }
        let output = call_record(sequence, actor, call)?;
        self.waiting_calls.insert(sequence, missing);
        self.send(output)
    }

    /// A view asks for the rows of a call.
    fn view_call(
        &mut self,
        number: NonZeroU64,
        caller: &Service,
        call: Box<sql::Call>,
    ) -> io::Result<()> {
        let output = call_record(number, caller, &call)?;
        self.watch_calls.insert(number, call);
        self.send(output)
    }

    fn prepare(&mut self, sequence: NonZeroU64, work: Work) -> io::Result<()> {
        if Some(sequence) <= self.previous {
            return Err(invalid());
        }
        self.previous = Some(sequence);
        self.prepared.insert(sequence, work);
        Ok(())
    }

    fn go(&mut self, work: Work) -> io::Result<()> {
        match &work {
            Work::Job {
                peer,
                op: Operation::Unwatch { watch },
                ..
            } => {
                self.refuse_next(*peer, watch)?;
                self.tell(ToStorage::Direct(work))
            }
            // In the queue it would wait behind a write of its connection, and that one for the
            // lock of the caller who waits for this.
            Work::Job {
                op: Operation::Changed { .. },
                ..
            } => self.tell(ToStorage::Direct(work)),
            Work::Tx { key, op, .. } => {
                let key = *key;
                match op {
                    TxOp::Begin { read_only: false } => {
                        self.writes.insert(key);
                    }
                    TxOp::Begin { read_only: true } => {
                        let now = Instant::now();
                        self.snapshots.insert(
                            key,
                            Snapshot {
                                connection: None,
                                begun: now,
                                used: now,
                            },
                        );
                    }
                    _ if !self.writes.contains(&key) && !self.snapshots.contains_key(&key) => {
                        return self.ended(work);
                    }
                    _ => (),
                }
                self.submit(key_peer(key)?, work)
            }
            Work::Job { peer, .. } | Work::Tool { peer, .. } => {
                let peer = *peer;
                self.submit(peer, work)
            }
            Work::Catalog(_) | Work::Settle { .. } | Work::Expire { .. } | Work::Run { .. } => {
                Err(invalid())
            }
        }
    }

    /// An `Unwatch` passes the queue, so a queued `Next` of its watch ends first.
    fn refuse_next(&mut self, peer: NonZeroU64, watch: &Watch) -> io::Result<()> {
        let running = self.running.as_ref().map(|job| job.order);
        let gone: Vec<_> = self
            .queued
            .iter()
            .filter(|(_, job)| Some(job.order) != running)
            .filter(|(_, job)| {
                job.next
                    .as_ref()
                    .is_some_and(|(owner, next)| *owner == peer && next == watch)
            })
            .map(|(sequence, _)| *sequence)
            .collect();
        for sequence in gone {
            self.cancel(sequence)?;
        }
        Ok(())
    }

    /// A job of a transaction which has ended or never began.
    fn ended(&mut self, work: Work) -> io::Result<()> {
        let Work::Tx {
            sequence, key, op, ..
        } = &work
        else {
            return Err(invalid());
        };
        if !self.expired.remove(key) {
            return self.tell(ToStorage::Direct(work));
        }
        let output = if matches!(op, TxOp::Rollback) {
            Output::record(&Reply::TxResult {
                sequence: *sequence,
                outcome: TxResult::RolledBack,
            })?
        } else {
            error(*sequence, Failure::Expired)?
        };
        self.send(output)
    }

    fn send(&mut self, output: Output) -> io::Result<()> {
        self.unsent.fetch_add(output.len(), Ordering::SeqCst);
        self.output.push_back(output);
        Ok(())
    }

    fn kind(&mut self, work: &Work) -> Kind {
        match work {
            Work::Tx { key, op, .. } => match op {
                TxOp::Begin { read_only: false } => Kind::Begin { key: *key },
                TxOp::Begin { read_only: true } => Kind::ReadBegin { key: *key },
                _ if self.snapshots.contains_key(key) => Kind::ReadTransaction { key: *key },
                _ => Kind::Transaction { key: *key },
            },
            Work::Settle { key, .. } | Work::Expire { key } => Kind::Transaction { key: *key },
            Work::Run { read, .. } => Kind::Run {
                long: !read.scans.is_empty(),
            },
            Work::Job {
                op: Operation::Execute { .. } | Operation::ExecuteBatch { .. },
                ..
            } => {
                // `None`: at least one text is not known, and none is known to write.
                let mut writes = Some(false);
                for text in texts(work) {
                    match self.readers.readonly(text) {
                        Some(false) => return Kind::Write,
                        Some(true) => (),
                        None => writes = None,
                    }
                }
                match writes {
                    Some(_) => Kind::Read,
                    None => Kind::Execute,
                }
            }
            Work::Job {
                op: Operation::Watch { .. } | Operation::Next { .. },
                ..
            }
            | Work::Tool {
                op:
                    ToolOp::Search { .. }
                    | ToolOp::Describe { .. }
                    | ToolOp::Tables { .. }
                    | ToolOp::DescribeTable { .. },
                ..
            } => Kind::Local,
            _ => Kind::Write,
        }
    }

    fn submit(&mut self, peer: NonZeroU64, work: Work) -> io::Result<()> {
        let order = self
            .order
            .checked_add(1)
            .and_then(NonZeroU64::new)
            .ok_or_else(invalid)?;
        self.order = order.get();
        let service = match &work {
            Work::Job { actor, .. } | Work::Run { actor, .. } => actor.name.as_ref().to_owned(),
            Work::Tool { actor, .. } => actor
                .as_ref()
                .map_or_else(String::new, |actor| actor.name.as_ref().to_owned()),
            // The storage thread has no turns, and a read transaction shares one.
            Work::Tx { .. } | Work::Settle { .. } | Work::Expire { .. } | Work::Catalog(_) => {
                String::new()
            }
        };
        let owner = Owner { peer, service };
        if let Some(sequence) = identity(&work) {
            let transaction = match &work {
                Work::Tx { key, op, .. } => Some((
                    *key,
                    match op {
                        TxOp::Begin { .. } => Stage::Begin,
                        TxOp::Execute { .. } => Stage::Execute,
                        TxOp::Commit | TxOp::Rollback => Stage::End,
                    },
                )),
                _ => None,
            };
            let next = match &work {
                Work::Job {
                    peer,
                    op: Operation::Next { watch, .. },
                    ..
                } => Some((*peer, *watch)),
                _ => None,
            };
            let job = Queued {
                order,
                transaction,
                next,
            };
            self.queued.insert(sequence, job);
        }
        if let Work::Tx { key, .. } | Work::Settle { key, .. } | Work::Expire { key } = &work {
            let jobs = self.keys.entry(*key).or_default();
            *jobs = jobs.saturating_add(1);
        }
        if matches!(
            &work,
            Work::Tx {
                op: TxOp::Rollback,
                ..
            }
        ) {
            self.rollbacks.insert(order, peer);
        }
        let kind = self.kind(&work);
        self.schedule
            .submit(order, owner, kind, work)
            .map_err(|_| invalid())
    }

    /// A job without `go` ends here. A `Commit` or `Rollback` with `go` runs to its end.
    fn cancel(&mut self, target: NonZeroU64) -> io::Result<()> {
        if self.prepared.remove(&target).is_some() || self.waiting_calls.remove(&target).is_some() {
            return self.refuse(target);
        }
        // Before `queued`: a `Next` can be parked while its job has no `Done` yet.
        if self.parked.contains(&target) {
            return self.tell(ToStorage::Cancel(target));
        }
        let Some(queued) = self.queued.get(&target) else {
            return Ok(());
        };
        let order = queued.order;
        match queued.transaction {
            Some((_, Stage::End)) => return Ok(()),
            Some((key, stage)) => {
                if let Some(running) = self.running.as_ref().filter(|job| job.order == order) {
                    running.cancel.cancel();
                    return Ok(());
                }
                if let Some(reading) = self.reading.get(&order) {
                    reading.cancel.cancel();
                    return Ok(());
                }
                // It still runs, and rolls its transaction back.
                if stage == Stage::Execute {
                    self.schedule.mark(order);
                    return Ok(());
                }
                if matches!(self.schedule.cancel(order), Cancelled::Queued(_)) {
                    self.queued.remove(&target);
                    self.refuse(target)?;
                    self.end(key)?;
                }
            }
            None => {
                if matches!(self.schedule.cancel(order), Cancelled::Queued(_)) {
                    self.queued.remove(&target);
                    self.refuse(target)?;
                }
            }
        }
        Ok(())
    }

    /// The transaction of `key` is over: its lock and its snapshot are free.
    fn end(&mut self, key: NonZeroU64) -> io::Result<()> {
        self.writes.remove(&key);
        self.keys.remove(&key);
        if self.snapshots.remove(&key).is_some() {
            // The storage thread reads the gauge when it hears of the end.
            self.count_snapshots();
            if self.gauge.wanted.load(Ordering::SeqCst) {
                self.tell(ToStorage::ReadEnded)?;
            }
        }
        for (order, work) in self.schedule.end_transaction(key) {
            self.rollbacks.remove(&order);
            if let Some(sequence) = identity(&work) {
                self.queued.remove(&sequence);
            }
            if matches!(work, Work::Tx { .. }) {
                self.ended(work)?;
            }
        }
        Ok(())
    }

    /// Ends the silent holder of the write lock and the idle read transactions that are due.
    /// Returns the time of the next such end.
    fn expire(&mut self, now: Instant) -> io::Result<Option<Instant>> {
        self.idle
            .retain(|(_, since)| now.saturating_duration_since(*since) < IDLE_CONNECTION);
        let mut next = self
            .idle
            .iter()
            .filter_map(|(_, since)| since.checked_add(IDLE_CONNECTION))
            .min();
        if self.gauge.large.load(Ordering::SeqCst) {
            let mut due = Vec::new();
            for (key, snapshot) in &self.snapshots {
                if snapshot.connection.is_none() || self.keys.contains_key(key) {
                    continue;
                }
                match snapshot.used.checked_add(self.silence) {
                    Some(end) if end <= now => due.push(*key),
                    end => next = next.into_iter().chain(end).min(),
                }
            }
            let ended = !due.is_empty();
            for key in due {
                self.expired.insert(key);
                self.end(key)?;
            }
            // A `Begin` which waited for the place or for the checkpoint can start now.
            if ended {
                self.dispatch()?;
            }
        }
        if !self.schedule.lock_waiting() {
            self.waiting = None;
        } else {
            let waiting = *self.waiting.get_or_insert(now);
            if let Some(key) = self.schedule.holder()
                && !self.keys.contains_key(&key)
                && let Some(end) = waiting.max(self.holder_end).checked_add(self.silence)
            {
                if end <= now {
                    self.held = None;
                    self.submit(key_peer(key)?, Work::Expire { key })?;
                    self.dispatch()?;
                } else {
                    next = next.into_iter().chain(Some(end)).min();
                }
            }
        }
        self.count_snapshots();
        Ok(next)
    }

    fn count_snapshots(&self) {
        let open = self.snapshots.values().filter(|s| s.connection.is_some());
        self.gauge.snapshots.store(open.count(), Ordering::SeqCst);
    }

    /// One job of the transaction of `key` less runs.
    fn job_ended(&mut self, key: NonZeroU64) {
        if let Some(jobs) = self.keys.get_mut(&key) {
            *jobs = jobs.saturating_sub(1);
            if *jobs == 0 {
                self.keys.remove(&key);
            }
        }
    }

    fn retire(&mut self, peer: NonZeroU64) -> io::Result<()> {
        let owned = |work: &Work| matches!(work, Work::Job { peer: owner, .. } | Work::Tool { peer: owner, .. } if *owner == peer);
        let prepared = self.prepared.iter().filter(|(_, work)| owned(work));
        let waiting = self.waiting_calls.iter();
        let waiting = waiting.filter(|(_, missing)| owned(&missing.work));
        let gone: Vec<_> = prepared
            .map(|(sequence, _)| *sequence)
            .chain(waiting.map(|(sequence, _)| *sequence))
            .collect();
        for sequence in gone {
            self.cancel(sequence)?;
        }
        for (_, work) in self.schedule.retire(peer) {
            if let Some(sequence) = identity(&work) {
                self.queued.remove(&sequence);
                self.refuse(sequence)?;
            }
        }
        self.tell(ToStorage::Retire(peer))
    }

    fn dispatch(&mut self) -> io::Result<()> {
        let full = self.unsent.load(Ordering::SeqCst) > self.limit;
        let storage = if self.running.is_some() {
            None
        } else if full {
            // Only the jobs that a queued rollback waits for.
            let peers: Vec<_> = self.rollbacks.values().copied().collect();
            peers
                .into_iter()
                .find_map(|peer| self.schedule.next_of(peer))
        } else {
            self.schedule.next(Lane::Storage)
        };
        if let Some(start) = storage {
            self.running = Some(Running {
                order: start.sequence,
                sequence: identity(&start.payload),
                key: match &start.payload {
                    Work::Tx { key, .. } | Work::Settle { key, .. } | Work::Expire { key } => {
                        Some(*key)
                    }
                    _ => None,
                },
                cancel: start.cancel.clone(),
            });
            self.rollbacks.remove(&start.sequence);
            self.gauge
                .queued
                .store(self.schedule.storage_waits(), Ordering::SeqCst);
            self.tell(ToStorage::Queued(start.payload, start.cancel))?;
        }
        self.gauge
            .queued
            .store(self.schedule.storage_waits(), Ordering::SeqCst);
        // `open` first: it also ends a hold that is over, so that no timer stays due.
        while self.gate.open(Instant::now())
            && !full
            && let Some(start) = self.schedule.next(Lane::Read)
        {
            self.reads(&start)?;
            if let Work::Tx { key, .. } = &start.payload {
                let snapshot = self.snapshots.get_mut(key).ok_or_else(invalid)?;
                let connection = snapshot
                    .connection
                    .take()
                    .or_else(|| self.idle.pop().map(|(connection, _)| connection));
                self.readers
                    .start_held(start.sequence, start.cancel, connection, start.payload);
            } else {
                self.readers
                    .start(start.sequence, start.cancel, start.payload);
            }
        }
        if self.gate.open(Instant::now())
            && !full
            && let Some(start) = self.schedule.next_classify()
        {
            self.reads(&start)?;
            self.readers
                .classify(start.sequence, start.cancel, start.payload);
        }
        Ok(())
    }

    fn reads(&mut self, start: &Start<Work>) -> io::Result<()> {
        let run = match &start.payload {
            Work::Run { read, .. } => Some(read.run),
            _ => None,
        };
        let sequence = match run {
            Some(_) => NonZeroU64::MIN,
            None => identity(&start.payload).ok_or_else(invalid)?,
        };
        let reading = Reading {
            key: match &start.payload {
                Work::Tx { key, .. } => Some(*key),
                _ => None,
            },
            commit: match &start.payload {
                Work::Tx {
                    op: TxOp::Commit, ..
                } => Some(true),
                Work::Tx {
                    op: TxOp::Rollback, ..
                } => Some(false),
                _ => None,
            },
            start: Instant::now(),
            sequence,
            cancel: start.cancel.clone(),
            run,
        };
        self.reading.insert(start.sequence, reading);
        self.gauge.running.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn read(&mut self, order: NonZeroU64, outcome: Outcome<Read>) -> io::Result<()> {
        let job = self.reading.remove(&order).ok_or_else(invalid)?;
        self.gauge.running.fetch_sub(1, Ordering::SeqCst);
        if self.gauge.wanted.load(Ordering::SeqCst) {
            self.tell(ToStorage::ReadEnded)?;
        }
        let (outcome, returned) = match outcome {
            Outcome::Returned(read, connection) => (Outcome::Done(read), Some(connection)),
            outcome => (outcome, None),
        };
        // The connection went with the job which had no thread, so the snapshot has ended. A
        // read transaction has nothing to save, so both replies are true.
        let outcome = match (outcome, job.commit) {
            (Outcome::NoThread, Some(commit)) => {
                let outcome = if commit {
                    TxResult::Committed
                } else {
                    TxResult::RolledBack
                };
                Outcome::Done(Read::Ended(Output::record(&Reply::TxResult {
                    sequence: job.sequence,
                    outcome,
                })?))
            }
            (outcome, _) => outcome,
        };
        if let Some(key) = job.key {
            return self.held(order, key, job.sequence, outcome, returned);
        }
        if let Some(run) = job.run {
            return self.run_ended(order, run, &job.cancel, outcome);
        }
        let output = match outcome {
            Outcome::Done(Read::Rows(output)) => output,
            Outcome::Done(Read::Failed(output)) => output,
            Outcome::Done(Read::Classified(work)) if !job.cancel.is_cancelled() => {
                self.schedule.classified_read(order, work);
                return Ok(());
            }
            Outcome::Done(Read::Writes(work)) if !job.cancel.is_cancelled() => {
                self.schedule.move_to_storage(order, work);
                return Ok(());
            }
            Outcome::Done(Read::Writes(_) | Read::Classified(_)) => {
                error(job.sequence, Failure::Cancelled)?
            }
            Outcome::Done(Read::Call(missing)) => {
                self.schedule.finish(order);
                self.queued.remove(&job.sequence);
                return self.call(missing, &job.cancel);
            }
            Outcome::Done(Read::Fatal(error)) => return Err(error),
            Outcome::Open(error) if read::can_retry(&error) => read::refused(job.sequence)?,
            Outcome::Open(error) => return Err(error),
            Outcome::NoThread => read::refused(job.sequence)?,
            Outcome::Panicked => return Err(io::Error::other("a read thread panicked")),
            Outcome::Done(Read::Ended(_) | Read::RunEnded | Read::Again(_))
            | Outcome::Returned(..) => return Err(invalid()),
        };
        self.send(output)?;
        self.schedule.finish(order);
        self.queued.remove(&job.sequence);
        Ok(())
    }

    fn run_ended(
        &mut self,
        order: NonZeroU64,
        run: Run,
        cancel: &Cancel,
        outcome: Outcome<Read>,
    ) -> io::Result<()> {
        self.schedule.finish(order);
        // A stop of this run wins over its new start.
        let stopped = cancel.is_cancelled() || self.runs.remove(&run).is_none();
        let busy = || self.tell(ToStorage::Report(run, Report::Failed(Failure::Busy, None)));
        match outcome {
            Outcome::Done(Read::RunEnded) => Ok(()),
            Outcome::Done(Read::Again(_)) if stopped => Ok(()),
            // Behind the queued jobs, because a late start holds the storage thread.
            Outcome::Done(Read::Again(work)) => self.submit_run(run, work),
            Outcome::Open(error) if read::can_retry(&error) => busy(),
            Outcome::NoThread => busy(),
            Outcome::Open(error) => Err(error),
            Outcome::Panicked => Err(io::Error::other("a read thread panicked")),
            _ => Err(invalid()),
        }
    }

    fn submit_run(&mut self, run: Run, work: Work) -> io::Result<()> {
        // `submit` gives this order to the job.
        let order = self.order.checked_add(1).ok_or_else(invalid)?;
        let peer = NonZeroU64::new(order | RUN_PEER).ok_or_else(invalid)?;
        self.runs
            .insert(run, NonZeroU64::new(order).ok_or_else(invalid)?);
        self.submit(peer, work)
    }

    /// The end of a job of a read transaction.
    fn held(
        &mut self,
        order: NonZeroU64,
        key: NonZeroU64,
        sequence: NonZeroU64,
        outcome: Outcome<Read>,
        connection: Option<Connection>,
    ) -> io::Result<()> {
        let (output, open) = match outcome {
            Outcome::Done(Read::Rows(output)) => (output, true),
            Outcome::Done(Read::Failed(output) | Read::Ended(output)) => (output, false),
            Outcome::Done(Read::Fatal(error)) => return Err(error),
            Outcome::Open(error) if read::can_retry(&error) => (read::refused(sequence)?, false),
            Outcome::Open(error) => return Err(error),
            Outcome::NoThread => (read::refused(sequence)?, false),
            Outcome::Panicked => return Err(io::Error::other("a read thread panicked")),
            _ => return Err(invalid()),
        };
        self.send(output)?;
        self.schedule.finish(order);
        self.queued.remove(&sequence);
        self.job_ended(key);
        let now = Instant::now();
        if open && let Some(snapshot) = self.snapshots.get_mut(&key) {
            snapshot.connection = connection;
            snapshot.used = now;
            return Ok(());
        }
        if let Some(connection) = connection
            && connection.is_autocommit()
        {
            self.idle.push((connection, now));
        }
        self.end(key)
    }

    fn reply(&mut self, reply: FromStorage) -> io::Result<()> {
        match reply {
            FromStorage::Data(output) => self.output.push_back(output),
            FromStorage::Parked(sequence, output) => {
                self.parked.insert(sequence);
                self.output.push_back(output);
                // The cancel came while the job ran.
                if self
                    .running
                    .as_ref()
                    .is_some_and(|job| job.sequence == Some(sequence) && job.cancel.is_cancelled())
                {
                    self.tell(ToStorage::Cancel(sequence))?;
                }
            }
            FromStorage::Answered(sequence, output) => {
                self.parked.remove(&sequence);
                self.output.push_back(output);
            }
            FromStorage::Catalog(reply) => {
                self.control_pending = false;
                self.control_output = record(&reply)?;
                self.control_end = Some(super::super::until(self.record_timeout)?);
            }
            FromStorage::Large => (),
            // No hold helps under an idle snapshot, whose end tells the storage thread.
            FromStorage::Hold if self.snapshots.values().any(|s| s.connection.is_some()) => {
                self.gate.release();
            }
            FromStorage::Hold => {
                let oldest = self
                    .reading
                    .values()
                    .map(|job| job.start)
                    .chain(self.snapshots.values().map(|snapshot| snapshot.begun))
                    .min();
                self.gate.request(Instant::now(), oldest);
                if self.reading.is_empty() {
                    self.tell(ToStorage::ReadEnded)?;
                }
            }
            FromStorage::Release => self.gate.release(),
            FromStorage::Run(work) => {
                let Work::Run { read, .. } = &*work else {
                    return Err(invalid());
                };
                self.submit_run(read.run, *work)?;
            }
            FromStorage::Call(number, caller, call) => self.view_call(number, &caller, call)?,
            FromStorage::StopCall(number) => {
                if self.watch_calls.remove(&number).is_some() {
                    let stop = Reply::StopCall { sequence: number };
                    self.send(Output::record(&stop)?)?;
                }
            }
            FromStorage::StopRun(run) => {
                // A running job ends on its own, and then it does not start again.
                if let Some(order) = self.runs.remove(&run) {
                    self.schedule.cancel(order);
                }
            }
            FromStorage::Done(ended) => {
                let job = self.running.take().ok_or_else(invalid)?;
                self.schedule.finish(job.order);
                if let Some(sequence) = job.sequence {
                    self.queued.remove(&sequence);
                }
                if let Some(key) = job.key {
                    self.job_ended(key);
                }
                match ended {
                    Ended::Call(missing) => self.call(missing, &job.cancel)?,
                    Ended::Closed => {
                        if let Some(key) = job.key {
                            self.end(key)?;
                        }
                    }
                    Ended::Open => {
                        if job.key.is_some() && self.schedule.holder() == job.key {
                            self.holder_end = Instant::now();
                        }
                    }
                    Ended::Held {
                        sequence,
                        key,
                        write,
                    } => {
                        // A single job took no lock of a transaction before.
                        if job.key.is_none() {
                            self.writes.insert(key);
                            self.schedule.hold(key);
                        }
                        self.holder_end = Instant::now();
                        self.held = Some(sequence);
                        // After `held`: no `Settle` can come before it.
                        self.output.push_back(write);
                    }
                }
            }
        }
        Ok(())
    }

    fn write(&mut self) -> io::Result<()> {
        let Some(output) = self.output.front_mut() else {
            return Ok(());
        };
        if self.output_end.is_none() {
            self.output_end = Some(super::super::until(self.record_timeout)?);
        }
        if output.write(self.data)? {
            let length = output.len();
            self.output.pop_front();
            self.output_end = None;
            let before = self.unsent.fetch_sub(length, Ordering::SeqCst);
            if before > self.limit && before.saturating_sub(length) <= self.limit {
                self.tell(ToStorage::Resume)?;
            }
        }
        Ok(())
    }

    fn refuse(&mut self, sequence: NonZeroU64) -> io::Result<()> {
        self.send(error(sequence, Failure::Cancelled)?)
    }

    fn tell(&self, message: ToStorage) -> io::Result<()> {
        // A storage thread that ended also closes `replies`, which ends the loop.
        let _ = self.storage.send(message);
        Ok(())
    }
}

fn key_peer(key: NonZeroU64) -> io::Result<NonZeroU64> {
    NonZeroU64::new(key.get() | KEY_PEER).ok_or_else(invalid)
}

/// The statement texts of an `Execute` or a batch.
fn texts(work: &Work) -> impl Iterator<Item = &str> {
    let (one, many) = match work {
        Work::Job {
            op: Operation::Execute { statement },
            ..
        } => (Some(statement), None),
        Work::Job {
            op: Operation::ExecuteBatch { statements },
            ..
        } => (None, Some(statements)),
        _ => (None, None),
    };
    one.into_iter()
        .chain(many.into_iter().flatten())
        .map(|statement| statement.sql.as_str())
}

fn call_record(sequence: NonZeroU64, caller: &Service, call: &sql::Call) -> io::Result<Output> {
    Output::record(&Reply::Call {
        sequence,
        caller: caller.clone(),
        owner: call.owner().clone(),
        function: call.function().to_owned(),
        args: call.args().to_vec(),
    })
}

/// The rows of `call` from the answer of its service, counted in `bytes`.
fn answered(
    call: sql::Call,
    answer: Result<FunctionRows, Refused>,
    bytes: &Arc<AtomicUsize>,
) -> Result<sql::Rows, job::Refusal> {
    let rows = answer.map_err(|Refused { kind, message }| (kind, message))?;
    let Some(memory) = Memory::new(&rows, bytes) else {
        return Err((Failure::Busy, Message::try_from(ROWS_FULL.to_owned()).ok()));
    };
    sql::Rows::new(call, rows, memory).map_err(|call| {
        let text = format!(
            "\"{}.{}\" gave rows of another form than its output",
            call.owner().name.as_ref(),
            call.function()
        );
        (Failure::Refused, Message::try_from(text).ok())
    })
}

/// The protocol sequence of a job of the data socket.
fn identity(work: &Work) -> Option<NonZeroU64> {
    match work {
        Work::Job { sequence, .. } | Work::Tool { sequence, .. } | Work::Tx { sequence, .. } => {
            Some(*sequence)
        }
        Work::Catalog(_) | Work::Settle { .. } | Work::Expire { .. } | Work::Run { .. } => None,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::panic, clippy::arithmetic_side_effects)]

    use std::io::{BufRead, BufReader, Write};
    use std::net::Shutdown;
    use std::sync::mpsc;
    use std::thread::JoinHandle;

    use ko_wire::protocol;
    use ko_wire::protocol::tools::{
        Service,
        data::{Cell, Outcome, RowCount, Statement, Version},
    };
    use serde::{Serialize, de::DeserializeOwned};

    use super::super::read::hook::{self, Phase};
    use super::*;
    use crate::ipc::GUARD;
    use crate::storage::checkpoint;
    use crate::storage::tests::{Project, start_worker};
    use crate::storage::watch::Opened;
    use crate::storage::worker::threads;

    const ENDLESS: &str =
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";
    const WATCHED: &str = r#"SELECT id FROM "example.item" ORDER BY id"#;

    struct Worker {
        project: Project,
        control: BufReader<UnixStream>,
        data: BufReader<UnixStream>,
        thread: Option<JoinHandle<io::Result<()>>>,
        actor: Service,
        sequence: u64,
    }

    fn write<T: Serialize>(stream: &BufReader<UnixStream>, value: &T) {
        writeln!(stream.get_ref(), "{}", protocol::json(value)).unwrap();
    }

    fn read<T: Serialize + DeserializeOwned>(stream: &mut BufReader<UnixStream>) -> T {
        let mut line = String::new();
        assert_ne!(stream.read_line(&mut line).unwrap(), 0);
        protocol::decode(line.as_bytes()).unwrap()
    }

    fn statement(sql: &str) -> Operation {
        Operation::Execute {
            statement: Statement {
                sql: sql.to_owned(),
                params: Vec::new(),
            },
        }
    }

    fn number(n: u64) -> NonZeroU64 {
        NonZeroU64::new(n).unwrap()
    }

    fn insert_sql(n: u32) -> String {
        format!(r#"INSERT INTO "example.item" VALUES ('item_00000000{n:012}')"#)
    }

    fn insert(n: u32) -> Operation {
        statement(&insert_sql(n))
    }

    impl Worker {
        fn open() -> Self {
            Self::start(Project::new())
        }

        fn start(project: Project) -> Self {
            Self::start_with(project, GUARD)
        }

        fn start_with(project: Project, record_timeout: Duration) -> Self {
            let (control, data, thread) = start_worker(project.session_lock(), record_timeout);
            data.set_read_timeout(Some(GUARD)).unwrap();
            let mut control = BufReader::new(control);
            write(
                &control,
                &worker::Request::Open {
                    project: project.target(),
                },
            );
            assert!(matches!(
                read::<worker::Reply>(&mut control),
                worker::Reply::Ready { .. }
            ));
            write(
                &control,
                &worker::Request::Enroll {
                    sequence: NonZeroU64::MIN,
                    name: "example".to_owned().try_into().unwrap(),
                    secret: "1".repeat(64).try_into().unwrap(),
                    title: None,
                    description: None,
                },
            );
            let worker::Reply::Accepted { service, .. } = read(&mut control) else {
                panic!("expected acceptance")
            };
            let mut worker = Self {
                project,
                control,
                data: BufReader::new(data),
                thread: Some(thread),
                actor: service,
                sequence: 0,
            };
            let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
            let define = worker.run(1, Operation::Define { definition });
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Result { sequence, .. } if sequence == define
            ));
            worker
        }

        fn send(&self, request: &Request) {
            write(&self.data, request);
        }

        fn prepare(&mut self, peer: u64, op: Operation) -> NonZeroU64 {
            self.sequence += 1;
            let sequence = number(self.sequence);
            self.send(&Request::Prepare {
                sequence,
                peer: number(peer),
                actor: self.actor.clone(),
                op,
            });
            sequence
        }

        fn run(&mut self, peer: u64, op: Operation) -> NonZeroU64 {
            let sequence = self.prepare(peer, op);
            self.send(&Request::Go { sequence });
            sequence
        }

        fn watch(&mut self, peer: u64) -> (Watch, Version) {
            let watched = Statement {
                sql: WATCHED.to_owned(),
                params: Vec::new(),
            };
            self.run(peer, Operation::Watch { statement: watched });
            self.opened()
        }

        /// The first result of a watch, which follows `parked` if its query has to run.
        fn opened(&mut self) -> (Watch, Version) {
            loop {
                match read(&mut self.data) {
                    Reply::Parked { .. } => (),
                    Reply::Result {
                        outcome: Outcome::Reset { watch, version, .. },
                        ..
                    } => break (watch, version),
                    reply => panic!("expected a watch: {reply:?}"),
                }
            }
        }

        fn park(&mut self, peer: u64, (watch, version): (Watch, Version)) -> NonZeroU64 {
            let after = Some(version);
            let sequence = self.run(peer, Operation::Next { watch, after });
            assert!(matches!(
                read::<Reply>(&mut self.data),
                Reply::Parked { sequence: parked } if parked == sequence
            ));
            sequence
        }

        fn rows(&mut self) -> usize {
            self.run(99, statement(r#"SELECT id FROM "example.item""#));
            let Reply::Result {
                outcome: Outcome::Executed { result },
                ..
            } = read(&mut self.data)
            else {
                panic!("expected rows")
            };
            result.rows.len()
        }

        fn ping(&mut self) {
            self.send(&Request::Ping {
                sequence: number(500),
            });
            let reply = read::<Reply>(&mut self.data);
            assert!(
                matches!(reply, Reply::Pong { sequence } if sequence == number(500)),
                "{reply:?}"
            );
        }

        /// Waits until the storage thread runs `sql`.
        fn dispatched(&mut self, sql: &str) {
            self.ping();
            super::super::probe::wait(sql);
        }

        /// The result or the failure of each of `count` jobs.
        fn replies(&mut self, count: usize) -> BTreeMap<NonZeroU64, Result<Outcome, Failure>> {
            (0..count)
                .map(|_| match read::<Reply>(&mut self.data) {
                    Reply::Result { sequence, outcome } => (sequence, Ok(outcome)),
                    Reply::Error { sequence, kind, .. } => (sequence, Err(kind)),
                    reply => panic!("{reply:?}"),
                })
                .collect()
        }

        fn result(&mut self, sequence: NonZeroU64) -> Result<Outcome, Failure> {
            let mut replies = self.replies(1);
            replies
                .remove(&sequence)
                .unwrap_or_else(|| panic!("{sequence}: {replies:?}"))
        }

        /// A read that only a cancel ends, and that runs when this returns.
        fn endless(&mut self, peer: u64, name: &str) -> NonZeroU64 {
            let sql = format!("{ENDLESS} /* {name} */");
            let job = self.run(peer, statement(&sql));
            self.dispatched(&sql);
            job
        }

        /// A write that only a cancel ends, and that runs when this returns.
        fn endless_write(&mut self, peer: u64, name: &str) -> NonZeroU64 {
            let sql = format!(
                r#"INSERT INTO "example.item" WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT '{name}' FROM c WHERE x < 0"#
            );
            let job = self.run(peer, statement(&sql));
            super::super::probe::wait(&format!("write {sql}"));
            job
        }

        fn send_tx(&mut self, key: u64, op: TxOp) -> NonZeroU64 {
            self.sequence += 1;
            let sequence = number(self.sequence);
            let key = number(key);
            self.send(&Request::PrepareTx { sequence, key, op });
            self.send(&Request::Go { sequence });
            sequence
        }

        fn sql(&self, sql: &str) -> TxOp {
            let Operation::Execute { statement } = statement(sql) else {
                panic!("expected a statement")
            };
            TxOp::Execute {
                actor: self.actor.clone(),
                command: crate::storage::worker::data::Command::Statement(statement),
            }
        }

        /// The next reply, with its sequence.
        fn next_reply(&mut self) -> (NonZeroU64, Result<Option<usize>, Failure>) {
            match read::<Reply>(&mut self.data) {
                Reply::TxResult { sequence, outcome } => {
                    let rows = match outcome {
                        TxResult::Executed {
                            outcome: Outcome::Executed { result },
                        } => Some(result.rows.len()),
                        _ => None,
                    };
                    (sequence, Ok(rows))
                }
                Reply::Result { sequence, .. } => (sequence, Ok(None)),
                Reply::Error { sequence, kind, .. } => (sequence, Err(kind)),
                reply => panic!("{reply:?}"),
            }
        }

        fn expect(&mut self, sequence: NonZeroU64) -> Result<Option<usize>, Failure> {
            let (got, result) = self.next_reply();
            assert_eq!(got, sequence);
            result
        }

        fn tx(&mut self, key: u64, op: TxOp) -> Result<Option<usize>, Failure> {
            let sequence = self.send_tx(key, op);
            self.expect(sequence)
        }

        /// A worker whose lock holder ends as soon as it is silent and another job waits.
        fn impatient() -> Self {
            let project = Project::new();
            checkpoint::injected::set(
                project.state().to_path_buf(),
                checkpoint::Limits {
                    silence: Duration::ZERO,
                    ..checkpoint::Limits::default()
                },
            );
            Self::start(project)
        }

        fn close(mut self) -> Project {
            write(&self.control, &worker::Request::Close {});
            assert_eq!(
                read::<worker::Reply>(&mut self.control),
                worker::Reply::Closed {}
            );
            self.thread.take().unwrap().join().unwrap().unwrap();
            self.project
        }
    }

    const BEGIN: TxOp = TxOp::Begin { read_only: false };
    const SNAPSHOT: TxOp = TxOp::Begin { read_only: true };
    const ITEMS: &str = r#"SELECT id FROM "example.item""#;

    #[test]
    fn writes_of_a_known_text_wait_for_the_lock_in_arrival_order_and_reads_do_not() {
        let mut worker = Worker::open();
        // Order holds over connections only for a known text: an unknown one is classified first.
        let insert = |n: u32| Operation::Execute {
            statement: Statement {
                sql: r#"INSERT INTO "example.item" VALUES (?)"#.to_owned(),
                params: vec![Cell::Text {
                    value: format!("item_00000000{n:012}"),
                }],
            },
        };
        let known = worker.run(1, insert(99));
        assert!(worker.result(known).is_ok());
        worker.tx(1, BEGIN).unwrap();
        assert_eq!(worker.tx(1, worker.sql(ITEMS)), Ok(Some(1)));
        let second = worker.send_tx(2, BEGIN);
        let writes: Vec<_> = (0..20)
            .map(|n| worker.run(2 + u64::from(n), insert(n)))
            .collect();
        let dropped = worker.send_tx(3, BEGIN);
        let last = worker.run(50, insert(30));
        write(
            &worker.control,
            &worker::Request::Enroll {
                sequence: number(2),
                name: "other".to_owned().try_into().unwrap(),
                secret: "2".repeat(64).try_into().unwrap(),
                title: None,
                description: None,
            },
        );
        assert_eq!(worker.rows(), 1);
        worker.send(&Request::Cancel { target: dropped });
        assert_eq!(worker.expect(dropped), Err(Failure::Cancelled));
        assert_eq!(worker.tx(1, worker.sql(&insert_sql(100))), Ok(Some(0)));
        worker.tx(1, TxOp::Commit).unwrap();
        worker.expect(second).unwrap();
        // The second read and write starts after the first, so it is not busy.
        assert_eq!(worker.tx(2, worker.sql(ITEMS)), Ok(Some(2)));
        assert_eq!(worker.tx(2, worker.sql(&insert_sql(101))), Ok(Some(0)));
        worker.tx(2, TxOp::Commit).unwrap();
        for sequence in writes.into_iter().chain([last]) {
            worker.expect(sequence).unwrap();
        }
        assert!(matches!(
            read::<worker::Reply>(&mut worker.control),
            worker::Reply::Accepted { .. }
        ));
        assert_eq!(worker.rows(), 24);
        worker.close();
    }

    #[test]
    fn a_silent_holder_ends_only_when_another_job_waits() {
        let mut worker = Worker::impatient();
        worker.tx(1, BEGIN).unwrap();
        for n in 0..3 {
            worker.tx(1, worker.sql(&insert_sql(n))).unwrap();
        }
        worker.tx(1, TxOp::Commit).unwrap();
        for (key, end) in [(2, TxOp::Commit), (3, worker.sql(ITEMS))] {
            worker.tx(key, BEGIN).unwrap();
            worker
                .tx(key, worker.sql(&insert_sql(10)))
                .unwrap_or_default();
            let waiter = worker.run(9, insert(10 + u32::try_from(key).unwrap()));
            worker.expect(waiter).unwrap();
            assert_eq!(worker.tx(key, end), Err(Failure::Expired));
            worker.tx(key, TxOp::Rollback).unwrap();
        }
        assert_eq!(worker.rows(), 5);
        worker.close();
    }

    #[test]
    fn a_running_statement_is_not_silence() {
        let mut worker = Worker::impatient();
        let begin = worker.send_tx(1, BEGIN);
        let counting = worker.send_tx(
            1,
            worker.sql(
                "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 100000) SELECT count(*) FROM c",
            ),
        );
        let waiter = worker.run(2, insert(1));
        worker.expect(begin).unwrap();
        assert_eq!(worker.expect(counting), Ok(Some(1)));
        worker.expect(waiter).unwrap();
        assert_eq!(worker.tx(1, TxOp::Commit), Err(Failure::Expired));
        worker.close();
    }

    #[test]
    fn a_cancelled_statement_of_the_holder_frees_the_lock() {
        let mut worker = Worker::open();
        worker.tx(1, BEGIN).unwrap();
        let endless = format!("{ENDLESS} /* holder */");
        let job = worker.send_tx(1, worker.sql(&endless));
        let waiter = worker.run(2, insert(1));
        worker.ping();
        worker.send(&Request::Cancel { target: job });
        assert_eq!(worker.expect(job), Err(Failure::Cancelled));
        worker.expect(waiter).unwrap();
        assert_eq!(worker.rows(), 1);
        worker.close();
    }

    #[test]
    fn a_read_transaction_keeps_one_snapshot_and_holds_no_lock() {
        let mut worker = Worker::open();
        worker.tx(9, BEGIN).unwrap();
        worker.tx(1, SNAPSHOT).unwrap();
        worker.tx(9, TxOp::Rollback).unwrap();
        assert_eq!(worker.tx(1, worker.sql(ITEMS)), Ok(Some(0)));
        let other = worker.run(2, insert(1));
        worker.expect(other).unwrap();
        assert_eq!(worker.tx(1, worker.sql(ITEMS)), Ok(Some(0)));
        assert_eq!(worker.rows(), 1);
        assert_eq!(worker.tx(1, TxOp::Commit), Ok(None));
        worker.tx(2, SNAPSHOT).unwrap();
        assert_eq!(worker.tx(2, worker.sql(ITEMS)), Ok(Some(1)));
        assert_eq!(
            worker.tx(2, worker.sql(&insert_sql(2))),
            Err(Failure::Refused)
        );
        assert_eq!(worker.tx(2, worker.sql(ITEMS)), Err(Failure::Refused));
        worker.tx(2, TxOp::Rollback).unwrap();
        assert_eq!(worker.rows(), 1);
        worker.close();
    }

    #[test]
    fn an_idle_read_transaction_ends_while_the_wal_is_large() {
        let project = Project::new();
        checkpoint::injected::set(
            project.state().to_path_buf(),
            checkpoint::Limits {
                due: 0,
                expire: 0,
                silence: Duration::ZERO,
                ..checkpoint::Limits::default()
            },
        );
        let mut worker = Worker::start(project);
        worker.tx(1, SNAPSHOT).unwrap();
        let end = Instant::now() + GUARD;
        let mut n = 0;
        // The checkpoint which finds the WAL large runs after the reply of a write.
        let failure = loop {
            assert!(Instant::now() < end, "the read transaction did not end");
            n += 1;
            let write = worker.run(2, insert(n));
            worker.expect(write).unwrap();
            if let Err(failure) = worker.tx(1, worker.sql(ITEMS)) {
                break failure;
            }
        };
        assert_eq!(failure, Failure::Expired);
        worker.tx(1, TxOp::Rollback).unwrap();
        worker.close();
    }

    #[test]
    fn a_wal_past_the_stop_limit_ends_the_runs_with_scans() {
        let project = Project::new();
        checkpoint::injected::set(
            project.state().to_path_buf(),
            checkpoint::Limits {
                due: 0,
                stop: 0,
                silence: Duration::ZERO,
                ..checkpoint::Limits::default()
            },
        );
        let mut worker = Worker::start(project);
        let sql = r#"SELECT id FROM "example.item" /* scans a large WAL */"#;
        let (held, release) = hook::hold(sql, hook::Phase::Answer);
        worker.run(1, watched(sql));
        held.recv_timeout(GUARD).unwrap();
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        // Its write makes the WAL large, so the run with the scan stops.
        worker.run(2, insert(1));
        let mut rows = None;
        let mut written = false;
        while rows.is_none() || !written {
            match read::<Reply>(&mut worker.data) {
                Reply::Result {
                    outcome: Outcome::Reset { items, .. },
                    ..
                } => rows = Some(ids(&items)),
                Reply::Result { .. } => written = true,
                Reply::Parked { .. } => (),
                reply => panic!("unexpected: {reply:?}"),
            }
        }
        release.send(()).unwrap();
        worker.close();
    }

    #[test]
    fn an_idle_read_transaction_does_not_make_the_checkpoint_spin() {
        let project = Project::new();
        checkpoint::injected::set(
            project.state().to_path_buf(),
            checkpoint::Limits {
                due: 0,
                urgent: 0,
                force: 0,
                ..checkpoint::Limits::default()
            },
        );
        let mut worker = Worker::start(project);
        worker.tx(1, SNAPSHOT).unwrap();
        let database = worker.project.state().join("db");
        let before = checkpoint::injected::counts(&database);
        for n in 0..3 {
            let write = worker.run(2, insert(n));
            worker.expect(write).unwrap();
        }
        for _ in 0..20 {
            assert_eq!(worker.rows(), 3);
        }
        let after = checkpoint::injected::counts(&database);
        let attempts = after.attempts - before.attempts;
        // At most one for each commit and each end of a read.
        assert!((1..=40).contains(&attempts), "{attempts} attempts");
        assert!(after.holds - before.holds <= 40, "{after:?}");
        worker.tx(1, TxOp::Rollback).unwrap();
        worker.close();
    }

    #[test]
    fn each_end_of_a_transaction_lets_the_waiting_writer_run() {
        let mut worker = Worker::open();
        for (key, broken) in [(1, "SELEC"), (2, "SELECT * FROM koapp_database")] {
            worker.tx(key, BEGIN).unwrap();
            let waiter = worker.run(2, insert(u32::try_from(key).unwrap()));
            let statement = worker.send_tx(key, worker.sql(broken));
            assert!(worker.expect(statement).is_err());
            worker.expect(waiter).unwrap();
            worker.tx(key, TxOp::Rollback).unwrap();
        }
        // A cancelled `Begin` which waits in the queue.
        worker.tx(3, BEGIN).unwrap();
        let queued = worker.send_tx(4, BEGIN);
        let waiter = worker.run(2, insert(3));
        worker.send(&Request::Cancel { target: queued });
        assert_eq!(worker.expect(queued), Err(Failure::Cancelled));
        worker.tx(3, TxOp::Rollback).unwrap();
        worker.expect(waiter).unwrap();
        // A retired peer: its queued write ends, the write behind it runs.
        worker.tx(5, BEGIN).unwrap();
        let gone = worker.run(7, insert(70));
        let waiter = worker.run(2, insert(4));
        worker.send(&Request::Retire { peer: number(7) });
        assert_eq!(worker.expect(gone), Err(Failure::Cancelled));
        worker.tx(5, TxOp::Rollback).unwrap();
        worker.expect(waiter).unwrap();
        assert_eq!(worker.rows(), 4);
        worker.close();
    }

    #[test]
    fn a_cancel_of_a_prepared_or_queued_job_of_a_transaction_frees_the_lock() {
        let mut worker = Worker::open();
        let prepare = |worker: &mut Worker, key: u64, op| {
            worker.sequence += 1;
            let sequence = number(worker.sequence);
            worker.send(&Request::PrepareTx {
                sequence,
                key: number(key),
                op,
            });
            worker.send(&Request::Cancel { target: sequence });
            assert_eq!(worker.expect(sequence), Err(Failure::Cancelled));
        };
        prepare(&mut worker, 1, BEGIN);
        let free = worker.run(2, insert(1));
        worker.expect(free).unwrap();

        worker.tx(2, BEGIN).unwrap();
        let waiter = worker.run(2, insert(2));
        let statement = worker.sql(ITEMS);
        prepare(&mut worker, 2, statement);
        worker.tx(2, TxOp::Rollback).unwrap();
        worker.expect(waiter).unwrap();

        // Queued behind the running statement.
        worker.tx(3, BEGIN).unwrap();
        let waiter = worker.run(2, insert(3));
        let endless = worker.send_tx(3, worker.sql(&format!("{ENDLESS} /* first */")));
        let queued = worker.send_tx(3, worker.sql(ITEMS));
        worker.send(&Request::Cancel { target: queued });
        worker.send(&Request::Cancel { target: endless });
        assert_eq!(worker.expect(endless), Err(Failure::Cancelled));
        assert!(worker.expect(queued).is_err());
        worker.expect(waiter).unwrap();
        worker.tx(3, TxOp::Rollback).unwrap();
        assert_eq!(worker.rows(), 3);
        worker.close();
    }

    #[test]
    fn a_cancel_stops_a_statement_of_a_read_transaction() {
        let mut worker = Worker::open();
        worker.tx(1, SNAPSHOT).unwrap();
        let endless = worker.send_tx(1, worker.sql(ENDLESS));
        worker.ping();
        worker.send(&Request::Cancel { target: endless });
        assert_eq!(worker.expect(endless), Err(Failure::Cancelled));
        assert_eq!(worker.tx(1, worker.sql(ITEMS)), Err(Failure::Refused));
        worker.tx(1, TxOp::Rollback).unwrap();
        worker.close();
    }

    /// A write for the link also before a reader has seen its text.
    fn define() -> Operation {
        let definition = protocol::decode(br#"{"name":"Other","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^other_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
        Operation::Define { definition }
    }

    #[test]
    fn writes_enrollment_authentication_and_begin_start_in_arrival_order() {
        link_alone(|relay, inbox| {
            let actor: Service = protocol::decode(SALES).unwrap();
            let secret = || "1".repeat(64).try_into().unwrap();
            let write = |relay: &mut Relay<'_>, sequence| {
                relay
                    .go(Work::Job {
                        sequence: number(sequence),
                        peer: number(sequence),
                        actor: actor.clone(),
                        op: define(),
                        rows: Vec::new(),
                    })
                    .unwrap();
            };
            let catalog = |relay: &mut Relay<'_>, request| {
                relay.submit(CONTROL_PEER, Work::Catalog(request)).unwrap();
            };
            let tx = |relay: &mut Relay<'_>, sequence, op| {
                relay
                    .go(Work::Tx {
                        sequence: number(sequence),
                        key: NonZeroU64::MIN,
                        op,
                    })
                    .unwrap();
            };
            write(relay, 1);
            catalog(
                relay,
                worker::Request::Enroll {
                    sequence: number(2),
                    name: "other".to_owned().try_into().unwrap(),
                    secret: secret(),
                    title: None,
                    description: None,
                },
            );
            write(relay, 3);
            tx(relay, 4, BEGIN);
            catalog(
                relay,
                worker::Request::Auth {
                    sequence: number(5),
                    credential: ko_wire::protocol::tools::Credential {
                        service: actor.clone(),
                        secret: secret(),
                    },
                    title: None,
                    description: None,
                },
            );
            write(relay, 6);
            let started = |relay: &mut Relay<'_>| {
                let mut started = Vec::new();
                loop {
                    relay.dispatch().unwrap();
                    let Ok(ToStorage::Queued(work, _)) = inbox.try_recv() else {
                        break started;
                    };
                    let (sequence, open) = match &work {
                        Work::Catalog(worker::Request::Enroll { sequence, .. })
                        | Work::Catalog(worker::Request::Auth { sequence, .. }) => {
                            (sequence.get(), false)
                        }
                        work => {
                            let sequence = identity(work).unwrap().get();
                            (sequence, sequence == 4)
                        }
                    };
                    started.push(sequence);
                    relay
                        .reply(FromStorage::Done(if open {
                            Ended::Open
                        } else {
                            Ended::Closed
                        }))
                        .unwrap();
                }
            };
            // The lock of the `Begin` holds the later writers back.
            assert_eq!(started(relay), [1, 2, 3, 4]);
            tx(relay, 7, TxOp::Rollback);
            assert_eq!(started(relay), [7, 5, 6]);
        });
    }

    #[test]
    fn a_statement_behind_the_queued_expiry_goes_to_the_record_of_storage() {
        link_alone(|relay, inbox| {
            relay.silence = Duration::ZERO;
            let tx = |relay: &mut Relay<'_>, sequence, op| {
                relay
                    .go(Work::Tx {
                        sequence: number(sequence),
                        key: NonZeroU64::MIN,
                        op,
                    })
                    .unwrap();
            };
            tx(relay, 1, BEGIN);
            relay.dispatch().unwrap();
            assert!(matches!(inbox.try_recv(), Ok(ToStorage::Queued(..))));
            relay.reply(FromStorage::Done(Ended::Open)).unwrap();
            relay
                .go(Work::Job {
                    sequence: number(2),
                    peer: number(2),
                    actor: protocol::decode(SALES).unwrap(),
                    op: define(),
                    rows: Vec::new(),
                })
                .unwrap();
            relay.expire(Instant::now()).unwrap();
            assert!(matches!(
                inbox.try_recv(),
                Ok(ToStorage::Queued(Work::Expire { .. }, _))
            ));
            tx(relay, 3, TxOp::Commit);
            relay.reply(FromStorage::Done(Ended::Closed)).unwrap();
            assert!(
                std::iter::from_fn(|| inbox.try_recv().ok())
                    .any(|message| matches!(message, ToStorage::Direct(Work::Tx { .. })))
            );
        });
    }

    #[test]
    fn a_settle_which_follows_its_write_at_once_is_not_dropped() {
        link_alone(|relay, inbox| {
            relay
                .go(Work::Job {
                    sequence: number(1),
                    peer: number(1),
                    actor: protocol::decode(SALES).unwrap(),
                    op: define(),
                    rows: Vec::new(),
                })
                .unwrap();
            relay.dispatch().unwrap();
            assert!(matches!(inbox.try_recv(), Ok(ToStorage::Queued(..))));
            assert!(relay.output.is_empty());
            let write = Output::record(&Reply::Pong {
                sequence: number(1),
            })
            .unwrap();
            relay
                .reply(FromStorage::Done(Ended::Held {
                    sequence: number(1),
                    key: number(HELD | 1),
                    write,
                }))
                .unwrap();
            // The `Write` leaves only now, and its answer finds the held write.
            assert_eq!(relay.output.len(), 1);
            relay
                .request(Request::Settle {
                    sequence: number(1),
                    refused: None,
                })
                .unwrap();
            relay.dispatch().unwrap();
            assert!(matches!(
                inbox.try_recv(),
                Ok(ToStorage::Queued(Work::Settle { .. }, _))
            ));
        });
    }

    fn snapshot(relay: &mut Relay<'_>, key: u64, used: Instant) {
        relay.snapshots.insert(
            number(key),
            Snapshot {
                connection: Some(Connection::open_in_memory().unwrap()),
                begun: used,
                used,
            },
        );
    }

    fn tx_work(sequence: u64, key: u64, op: TxOp) -> Work {
        Work::Tx {
            sequence: number(sequence),
            key: number(key),
            op,
        }
    }

    #[test]
    fn the_end_of_a_read_transaction_without_a_thread_is_a_true_reply() {
        for commit in [false, true] {
            link_alone(|relay, _| {
                snapshot(relay, 1, Instant::now());
                let op = if commit { TxOp::Commit } else { TxOp::Rollback };
                relay.go(tx_work(1, 1, op)).unwrap();
                relay.dispatch().unwrap();
                let order = *relay.reading.keys().next().unwrap();
                relay
                    .read(order, super::super::super::threads::Outcome::NoThread)
                    .unwrap();
                let expected = Output::record(&Reply::TxResult {
                    sequence: number(1),
                    outcome: if commit {
                        TxResult::Committed
                    } else {
                        TxResult::RolledBack
                    },
                })
                .unwrap();
                assert_eq!(format!("{:?}", relay.output), format!("[{expected:?}]"));
                assert!(relay.snapshots.is_empty());
            });
        }
    }

    #[test]
    fn the_gauge_has_the_end_of_a_snapshot_before_the_storage_thread_hears_of_it() {
        link_alone(|relay, _| {
            snapshot(relay, 1, Instant::now());
            relay.gauge.snapshots.store(1, Ordering::SeqCst);
            relay.gauge.wanted.store(true, Ordering::SeqCst);
            relay.end(number(1)).unwrap();
            assert_eq!(relay.gauge.snapshots.load(Ordering::SeqCst), 0);
        });
    }

    #[test]
    fn an_expired_snapshot_starts_what_waited_for_it() {
        link_alone(|relay, _| {
            let now = Instant::now();
            snapshot(relay, 1, now);
            relay.silence = Duration::ZERO;
            relay.gauge.large.store(true, Ordering::SeqCst);
            relay.go(tx_work(2, 2, SNAPSHOT)).unwrap();
            relay.expire(now).unwrap();
            assert_eq!(relay.reading.len(), 1);
        });
    }

    #[test]
    fn a_holder_with_short_statements_keeps_the_lock_past_the_silence_limit() {
        let silence = Duration::from_secs(2);
        let project = Project::new();
        checkpoint::injected::set(
            project.state().to_path_buf(),
            checkpoint::Limits {
                silence,
                ..checkpoint::Limits::default()
            },
        );
        let mut worker = Worker::start(project);
        worker.tx(1, BEGIN).unwrap();
        let waiter = worker.run(2, insert(1));
        let start = Instant::now();
        while start.elapsed() < silence * 2 {
            assert_eq!(worker.tx(1, worker.sql(ITEMS)), Ok(Some(0)));
        }
        assert_eq!(worker.tx(1, TxOp::Commit), Ok(None));
        worker.expect(waiter).unwrap();
        worker.close();
    }

    #[test]
    fn an_idle_read_connection_closes_after_a_minute() {
        link_alone(|relay, _| {
            let used = Instant::now();
            let connection = Connection::open_in_memory().unwrap();
            relay.idle.push((connection, used));
            relay.expire(used + Duration::from_secs(59)).unwrap();
            assert_eq!(relay.idle.len(), 1);
            relay.expire(used + Duration::from_secs(60)).unwrap();
            assert!(relay.idle.is_empty());
        });
    }

    #[test]
    fn a_waiting_auth_outlives_the_record_timeout() {
        let project = Project::new();
        let mut worker = Worker::start_with(project, Duration::from_millis(200));
        worker.tx(1, BEGIN).unwrap();
        write(
            &worker.control,
            &worker::Request::Auth {
                sequence: number(2),
                credential: ko_wire::protocol::tools::Credential {
                    service: worker.actor.clone(),
                    secret: "1".repeat(64).try_into().unwrap(),
                },
                title: None,
                description: None,
            },
        );
        // Twice the record timeout with no reply, and the worker lives.
        let control = worker.control.get_ref();
        control
            .set_read_timeout(Some(Duration::from_millis(400)))
            .unwrap();
        assert!(worker.control.fill_buf().is_err());
        worker.ping();
        worker
            .control
            .get_ref()
            .set_read_timeout(Some(GUARD))
            .unwrap();
        worker.tx(1, TxOp::Commit).unwrap();
        assert!(matches!(
            read::<worker::Reply>(&mut worker.control),
            worker::Reply::Accepted { .. }
        ));
        worker.close();
    }

    #[test]
    fn a_ping_is_answered_while_sql_runs() {
        let mut worker = Worker::open();
        let endless = format!("{ENDLESS} /* ping */");
        let job = worker.run(1, statement(&endless));
        worker.dispatched(&endless);
        worker.send(&Request::Ping {
            sequence: number(7),
        });
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Pong { sequence } if sequence == number(7)
        ));
        worker.send(&Request::Cancel { target: job });
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Error { sequence, kind: Failure::Cancelled, .. } if sequence == job
        ));
        worker.close();
    }

    #[test]
    fn retire_ends_every_job_of_its_peer_only() {
        let mut worker = Worker::open();
        let watch = worker.watch(1);
        let parked = worker.park(1, watch);
        let other_watch = worker.watch(2);
        let other_parked = worker.park(2, other_watch);
        let endless = format!("{ENDLESS} /* retire */");
        let running = worker.run(1, statement(&endless));
        worker.dispatched(&endless);
        let queued = worker.run(1, insert(1));
        let prepared = worker.prepare(1, insert(2));
        let other = worker.run(2, insert(3));
        worker.ping();
        worker.send(&Request::Retire { peer: number(1) });
        let mut cancelled = BTreeSet::new();
        let mut done = BTreeSet::new();
        for _ in 0..6 {
            match read::<Reply>(&mut worker.data) {
                Reply::Error {
                    sequence,
                    kind: Failure::Cancelled,
                    ..
                } => cancelled.insert(sequence),
                Reply::Result { sequence, .. } => done.insert(sequence),
                reply => panic!("{reply:?}"),
            };
        }
        assert_eq!(
            cancelled,
            BTreeSet::from([parked, running, queued, prepared])
        );
        assert_eq!(done, BTreeSet::from([other, other_parked]));
        assert_eq!(worker.rows(), 1);
        worker.close();
    }

    #[test]
    fn one_commit_answers_every_parked_next() {
        let mut worker = Worker::open();
        let mut parked = BTreeSet::new();
        for peer in 1..=8 {
            for _ in 0..16 {
                let watch = worker.watch(peer);
                parked.insert(worker.park(peer, watch));
            }
        }
        let write = worker.run(9, insert(1));
        for _ in 0..129 {
            let Reply::Result { sequence, .. } = read(&mut worker.data) else {
                panic!("expected a result")
            };
            assert!(sequence == write || parked.remove(&sequence));
        }
        assert!(parked.is_empty());
        worker.close();
    }

    #[test]
    fn a_job_without_go_does_not_start() {
        let mut worker = Worker::open();
        let job = worker.prepare(1, insert(1));
        assert_eq!(worker.rows(), 0);
        worker.send(&Request::Cancel { target: job });
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Error { sequence, kind: Failure::Cancelled, .. } if sequence == job
        ));
        assert_eq!(worker.rows(), 0);
        worker.close();
    }

    fn ends_at_eof(mut worker: Worker, drop_data: bool) {
        // The job runs when the ping that follows it has a reply.
        worker.send(&Request::Ping {
            sequence: number(1000),
        });
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Pong { .. }
        ));
        let start = std::time::Instant::now();
        let socket = if drop_data {
            &worker.data
        } else {
            &worker.control
        };
        socket.get_ref().shutdown(Shutdown::Both).unwrap();
        let _ = worker.thread.take().unwrap().join().unwrap();
        assert!(start.elapsed() < GUARD);
    }

    #[test]
    fn eof_on_either_socket_stops_a_running_query() {
        for drop_data in [false, true] {
            let mut worker = Worker::open();
            worker.run(1, statement(ENDLESS));
            ends_at_eof(worker, drop_data);
        }
    }

    #[test]
    fn eof_stops_a_running_transaction_query() {
        let mut worker = Worker::open();
        let key = NonZeroU64::MIN;
        let actor = worker.actor.clone();
        let Operation::Execute { statement } = statement(ENDLESS) else {
            panic!("expected a statement")
        };
        for op in [
            TxOp::Begin { read_only: false },
            TxOp::Execute {
                actor,
                command: crate::storage::worker::data::Command::Statement(statement),
            },
        ] {
            worker.sequence += 1;
            let sequence = number(worker.sequence);
            worker.send(&Request::PrepareTx { sequence, key, op });
            worker.send(&Request::Go { sequence });
        }
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::TxResult { .. }
        ));
        ends_at_eof(worker, true);
    }

    const SALES: &[u8] = br#"{"id":"00000000-0000-4000-8000-000000000001","name":"sales"}"#;

    #[test]
    fn a_known_text_goes_to_its_lane_without_a_classify_step() {
        let project = Project::new();
        let mut db = project.open();
        let store = db.store.schema.clone();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let read = r#"SELECT id FROM "sales.item""#;
        let write = r#"INSERT INTO "sales.item" VALUES ('item_00000000000000000001')"#;
        let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
        let mut registry = crate::storage::watch::Registry::new(db.id());
        let mut execute = |db: &mut crate::storage::Database, op| {
            crate::storage::worker::data::job::execute(db, &mut registry, number(1), &actor, &op)
                .map(crate::storage::worker::data::job::Executed::output)
                .unwrap();
        };
        execute(&mut db, Operation::Define { definition });
        // A read stores the compiled schema, which a write transaction does not.
        db.store
            .transaction(GUARD, |tx| store.transaction().load(tx).map(drop))
            .unwrap();
        for sql in [read, write] {
            execute(
                &mut db,
                Operation::Execute {
                    statement: Statement {
                        sql: sql.to_owned(),
                        params: Vec::new(),
                    },
                },
            );
        }
        let statement = |sql: &str| Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        let job = |op| Work::Job {
            sequence: number(1),
            peer: number(1),
            actor: actor.clone(),
            op,
            rows: Vec::new(),
        };
        let one = |sql| {
            job(Operation::Execute {
                statement: statement(sql),
            })
        };
        let batch = |sql: [&str; 2]| {
            job(Operation::ExecuteBatch {
                statements: sql.map(statement).to_vec(),
            })
        };
        link_alone(|relay, _| {
            let wake = Arc::new(Wake::new().unwrap());
            relay.readers = Readers::unused(wake, store.clone());
            assert_eq!(relay.kind(&one(read)), Kind::Read);
            assert_eq!(relay.kind(&one(write)), Kind::Write);
            assert_eq!(relay.kind(&one("SELECT 2")), Kind::Execute);
            assert_eq!(relay.kind(&batch([read, write])), Kind::Write);
            assert_eq!(relay.kind(&batch([read, "SELECT 2"])), Kind::Execute);
        });
        db.close().unwrap();
    }

    #[test]
    fn a_job_starts_when_the_output_before_it_is_sent() {
        let (control, _control_peer) = UnixStream::pair().unwrap();
        let (data, peer) = UnixStream::pair().unwrap();
        control.set_nonblocking(true).unwrap();
        data.set_nonblocking(true).unwrap();
        peer.set_read_timeout(Some(GUARD)).unwrap();
        let (to_storage, inbox) = std::sync::mpsc::channel();
        let (to_link, replies) = std::sync::mpsc::channel();
        let wake = Arc::new(Wake::new().unwrap());
        let unsent = Arc::new(AtomicUsize::new(0));
        let mut relay = Relay::new(
            (&control, &data),
            (GUARD, checkpoint::Limits::default()),
            to_storage,
            replies,
            (Arc::clone(&wake), Arc::clone(&unsent)),
            Cancel::new(),
            (
                Readers::unused(Arc::clone(&wake), Default::default()),
                Arc::default(),
            ),
        );
        relay.limit = 0;
        std::thread::scope(|scope| {
            let link = scope.spawn(move || relay.run());
            let peer = BufReader::new(peer);
            let actor: Service = protocol::decode(SALES).unwrap();
            for sequence in [number(1), number(2)] {
                write(
                    &peer,
                    &Request::Prepare {
                        sequence,
                        peer: number(1),
                        actor: actor.clone(),
                        op: Operation::Watch {
                            statement: Statement {
                                sql: "SELECT 1".to_owned(),
                                params: Vec::new(),
                            },
                        },
                    },
                );
                write(&peer, &Request::Go { sequence });
            }
            assert!(matches!(
                inbox.recv_timeout(GUARD).unwrap(),
                ToStorage::Queued(..)
            ));
            let output = error(number(1), Failure::Cancelled).unwrap();
            unsent.fetch_add(output.len(), Ordering::SeqCst);
            to_link.send(FromStorage::Data(output)).unwrap();
            to_link.send(FromStorage::Done(Ended::Closed)).unwrap();
            wake.wake();
            let started = std::iter::from_fn(|| inbox.recv_timeout(GUARD).ok())
                .any(|message| matches!(message, ToStorage::Queued(..)));
            peer.get_ref().shutdown(Shutdown::Both).unwrap();
            let _ = link.join().unwrap();
            assert!(started);
        });
    }

    #[test]
    fn eof_frees_a_reader_which_waits_for_the_storage_thread() {
        let project = Project::new();
        super::super::read::injected::set_maximum(project.state(), 1);
        let mut worker = Worker::start(project);
        let busy = worker.endless(1, "the only reader");
        let sql = r#"SELECT id FROM "example.item" /* waits for go */"#;
        let watched = Statement {
            sql: sql.to_owned(),
            params: Vec::new(),
        };
        let watch = worker.run(2, Operation::Watch { statement: watched });
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { sequence } if sequence == watch
        ));
        worker.endless_write(3, "holds the storage thread");
        worker.send(&Request::Cancel { target: busy });
        assert_eq!(worker.result(busy), Err(Failure::Cancelled));
        super::super::probe::wait(&format!("snapshot {sql}"));
        ends_at_eof(worker, true);
    }

    const BY_ID: &str = r#"SELECT id, tag FROM "example.reading" ORDER BY id"#;

    /// Reads replies until those of each of `jobs` came, and applies them to `views`.
    fn settle(
        worker: &mut Worker,
        views: &mut Views,
        pending: &mut BTreeMap<NonZeroU64, u64>,
        jobs: &[NonZeroU64],
    ) -> Vec<NonZeroU64> {
        let mut order = Vec::new();
        let mut waited: BTreeSet<_> = jobs.iter().copied().collect();
        while !waited.is_empty() {
            let reply = worker.unparked();
            let (Reply::Result { sequence, .. } | Reply::Error { sequence, .. }) = &reply else {
                panic!("unexpected: {reply:?}")
            };
            let sequence = *sequence;
            assert!(waited.remove(&sequence), "{reply:?}");
            order.push(sequence);
            // A cancelled job has nothing to apply.
            if !matches!(
                reply,
                Reply::Error {
                    kind: Failure::Cancelled,
                    ..
                }
            ) {
                apply(reply, views, pending);
            } else {
                pending.remove(&sequence);
            }
        }
        order
    }

    #[test]
    fn a_cancel_unwatch_or_retire_during_a_seed_leaves_the_other_client_its_rows() {
        use hook::Phase;
        #[derive(Debug, Clone, Copy)]
        enum End {
            Cancel,
            Unwatch,
            Retire,
        }
        const ROWS: u32 = 9_000;
        let project = Project::new();
        super::super::read::injected::set_maximum(project.state(), 1);
        let mut worker = Worker::start(project);
        define_readings(&mut worker);
        worker.done(1, readings(0, ROWS));
        let mut rows = ROWS;
        let mut peer = 300;
        for phase in [Phase::Portion, Phase::Finish] {
            for end in [End::Cancel, End::Unwatch, End::Retire] {
                peer += 1;
                let other = peer + 100;
                let sql = format!("{BY_ID} /* {phase:?} {end:?} */");
                let (answering, answer) = hook::hold(&sql, Phase::Answer);
                let (slicing, slice) = hook::hold(&format!("storage {peer}"), phase);
                let first = worker.run(peer, watched(&sql));
                answering.recv_timeout(GUARD).unwrap();
                let second = worker.run(other, watched(&sql));
                for _ in 0..2 {
                    assert!(matches!(
                        read::<Reply>(&mut worker.data),
                        Reply::Parked { .. }
                    ));
                }
                answer.send(()).unwrap();
                let mut kept = None;
                let mut ended = None;
                for _ in 0..2 {
                    let Reply::Result {
                        sequence,
                        outcome:
                            Outcome::Reset {
                                watch,
                                version,
                                items,
                                ..
                            },
                    } = worker.unparked()
                    else {
                        panic!("expected a reset");
                    };
                    if sequence == second {
                        kept = Some((watch, version, items, 0));
                    } else {
                        assert_eq!(sequence, first);
                        ended = Some((watch, version));
                    }
                }
                let (watch, version) = ended.unwrap();
                let mut views = BTreeMap::from([(other, kept.unwrap())]);
                slicing.recv_timeout(GUARD).unwrap();
                let mut jobs = Vec::new();
                match end {
                    End::Cancel => {
                        let after = Some(version);
                        let next = worker.run(peer, Operation::Next { watch, after });
                        worker.send(&Request::Cancel { target: next });
                        jobs.push(next);
                    }
                    End::Unwatch => jobs.push(worker.run(peer, Operation::Unwatch { watch })),
                    End::Retire => worker.send(&Request::Retire { peer: number(peer) }),
                }
                worker.send(&Request::Ping {
                    sequence: number(500),
                });
                loop {
                    match read::<Reply>(&mut worker.data) {
                        Reply::Pong { sequence } if sequence == number(500) => break,
                        Reply::Error {
                            sequence,
                            kind: Failure::Cancelled,
                            ..
                        } => jobs.retain(|job| *job != sequence),
                        reply => panic!("{reply:?}"),
                    }
                }
                slice.send(()).unwrap();
                settle(&mut worker, &mut views, &mut BTreeMap::new(), &jobs);
                let write = worker.run(2, readings(rows, 1));
                settle(&mut worker, &mut views, &mut BTreeMap::new(), &[write]);
                rows += 1;
                let (watch, version, ..) = views[&other];
                let after = Some(version);
                let next = worker.run(other, Operation::Next { watch, after });
                let mut pending = BTreeMap::from([(next, other)]);
                settle(&mut worker, &mut views, &mut pending, &[next]);
                assert_eq!(views[&other].2.len(), rows as usize, "{phase:?} {end:?}");
                // The one reader is free.
                worker.done(9, statement("SELECT 1"));
                worker.done(other, Operation::Unwatch { watch });
            }
        }
        worker.close();
    }

    const WIDE: &str = r#"{"name":"Reading","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^reading_[0-9a-hjkmnp-tv-z]{20}$"},"label":{"type":"string"}},"required":["id"]}}"#;

    /// Replaces the column `tag` of `example.Reading` with `label`.
    fn relabel(worker: &Worker) -> Operation {
        Operation::Migrate {
            root: worker.project.target().root.to_str().unwrap().to_owned(),
            sql: r#"INSERT INTO new."example.reading" (id, label) SELECT id, tag FROM "example.reading""#
                .to_owned(),
            services: vec![protocol::tools::data::ServiceTables {
                name: "example".to_owned().try_into().unwrap(),
                tables: vec![protocol::decode(WIDE.as_bytes()).unwrap()],
            }],
            drop: Vec::new(),
            empty: Vec::new(),
            check: false,
            backup: true,
        }
    }

    fn tx(worker: &mut Worker, key: NonZeroU64, op: TxOp) {
        worker.sequence += 1;
        let sequence = number(worker.sequence);
        worker.send(&Request::PrepareTx { sequence, key, op });
        worker.send(&Request::Go { sequence });
        let reply = read::<Reply>(&mut worker.data);
        assert!(matches!(reply, Reply::TxResult { .. }), "{reply:?}");
    }

    fn write_in_tx(worker: &mut Worker, key: NonZeroU64, sql: &str) {
        tx(worker, key, TxOp::Begin { read_only: false });
        let Operation::Execute { statement } = statement(sql) else {
            panic!("expected a statement")
        };
        let actor = worker.actor.clone();
        tx(
            worker,
            key,
            TxOp::Execute {
                actor,
                command: crate::storage::worker::data::Command::Statement(statement),
            },
        );
    }

    #[test]
    fn a_migration_waits_for_a_transaction_and_holds_back_writes_but_no_read() {
        use crate::storage::sql::{Step, planted};

        let mut worker = Worker::open();
        define_readings(&mut worker);
        worker.done(1, readings(0, 3));
        let key = NonZeroU64::MIN;
        let touch = r#"UPDATE "example.reading" SET tag = tag"#;
        let count = r#"SELECT count(*) FROM "example.reading""#;
        worker.done(3, statement(count));
        write_in_tx(&mut worker, key, touch);
        let (copying, reached) = std::sync::mpsc::channel();
        let (go, released) = std::sync::mpsc::channel::<()>();
        let released = std::sync::Mutex::new(released);
        planted::set(&worker.project.state(), Step::Copy, move || {
            copying.send(()).unwrap();
            released.lock().unwrap().recv_timeout(GUARD).unwrap();
            Ok(())
        });
        let migrate = relabel(&worker);
        let migrate = worker.run(9, migrate);
        worker.ping();
        // It did not start: the transaction is still open.
        assert!(reached.try_recv().is_err());
        tx(&mut worker, key, TxOp::Commit);
        reached.recv_timeout(GUARD).unwrap();
        let write = worker.run(4, statement(r#"DELETE FROM "example.reading""#));
        let read = worker.run(3, statement(count));
        let Ok(Outcome::Executed { result }) = worker.result(read) else {
            panic!("expected rows")
        };
        assert_eq!(result.rows.len(), 1);
        go.send(()).unwrap();
        assert!(matches!(
            worker.result(migrate),
            Ok(Outcome::Migrated { .. })
        ));
        assert!(worker.result(write).is_ok());
        planted::clear(&worker.project.state());
        worker.close();
    }

    #[test]
    fn a_migration_resets_the_watches_and_the_write_connection() {
        let mut worker = Worker::open();
        define_readings(&mut worker);
        worker.done(1, readings(0, 3));
        let mut views = BTreeMap::new();
        for (peer, sql) in [
            (1, r#"SELECT id FROM "example.reading""#),
            (2, r#"SELECT id, tag FROM "example.reading""#),
        ] {
            worker.run(peer, watched(sql));
            open_view_of(&mut worker, &mut views, peer);
        }
        let key = NonZeroU64::MIN;
        let touch = r#"UPDATE "example.reading" SET id = id"#;
        write_in_tx(&mut worker, key, touch);
        tx(&mut worker, key, TxOp::Commit);
        let migrate = relabel(&worker);
        worker.done(9, migrate);
        // At once, before any watch is reset.
        write_in_tx(&mut worker, key, touch);
        tx(&mut worker, key, TxOp::Commit);
        worker.done(8, statement(touch));
        worker.done(8, batch(&[touch, touch]));
        worker.done(
            8,
            statement(r#"INSERT INTO "example.reading" (label) VALUES ('new')"#),
        );
        let (watch, version, ..) = views[&1];
        let after = Some(version);
        let next = worker.run(1, Operation::Next { watch, after });
        let mut pending = BTreeMap::from([(next, 1)]);
        settle(&mut worker, &mut views, &mut pending, &[next]);
        assert_eq!(views[&1].2.len(), 4);
        let (watch, version, ..) = views[&2];
        let after = Some(version);
        let next = worker.run(2, Operation::Next { watch, after });
        let Reply::Error {
            sequence,
            message: Some(message),
            ..
        } = worker.unparked()
        else {
            panic!("expected an error")
        };
        assert_eq!(sequence, next);
        assert!(
            message.as_ref().contains("no such column: tag"),
            "{message:?}"
        );
        worker.run(3, watched(r#"SELECT label FROM "example.reading""#));
        assert_eq!(views.len(), 2);
        open_view_of(&mut worker, &mut views, 3);
        assert_eq!(views[&3].2.len(), 4);
        worker.close();
    }

    #[test]
    fn a_start_of_a_watch_which_spans_a_migration_is_not_stale() {
        use hook::Phase;

        for (peer, sql) in [
            (601, r#"SELECT id FROM "example.reading" /* spans 601 */"#),
            (
                602,
                r#"SELECT id, tag FROM "example.reading" /* spans 602 */"#,
            ),
        ] {
            let mut worker = Worker::open();
            define_readings(&mut worker);
            worker.done(1, readings(0, 3));
            let (held, release) = hook::hold(sql, Phase::Answer);
            let watch = worker.run(peer, watched(sql));
            held.recv_timeout(GUARD).unwrap();
            let migrate = relabel(&worker);
            let migrate = worker.run(9, migrate);
            let mut waited = BTreeSet::from([migrate]);
            let mut views = BTreeMap::new();
            let mut refused = false;
            let mut opened = false;
            while !waited.is_empty() || !opened {
                let reply = worker.unparked();
                let (Reply::Result { sequence, .. } | Reply::Error { sequence, .. }) = &reply
                else {
                    panic!("unexpected: {reply:?}")
                };
                if *sequence == watch {
                    opened = true;
                    match reply {
                        Reply::Error { .. } => refused = true,
                        reply => reset_view(reply, &mut views, peer),
                    }
                } else {
                    assert!(waited.remove(sequence), "{reply:?}");
                    assert!(matches!(reply, Reply::Result { .. }), "{reply:?}");
                    if *sequence == migrate {
                        let sql = r#"INSERT INTO "example.reading" (label) VALUES ('new')"#;
                        waited.insert(worker.run(8, statement(sql)));
                    }
                }
                // The held reader goes on only after the migration and a write.
                if waited.is_empty() {
                    let _ = release.send(());
                }
            }
            assert_eq!(refused, peer == 602, "{peer}");
            if !refused {
                let end = Instant::now() + GUARD;
                while views[&peer].2.len() != 4 {
                    assert!(Instant::now() < end, "the watch is stale");
                    let (watch, version, ..) = views[&peer];
                    let after = Some(version);
                    let next = worker.run(peer, Operation::Next { watch, after });
                    let mut pending = BTreeMap::from([(next, peer)]);
                    settle(&mut worker, &mut views, &mut pending, &[next]);
                }
            }
            worker.done(8, statement("SELECT 1"));
            worker.close();
        }
    }

    #[test]
    fn a_define_during_the_start_of_a_watch_leaves_it_with_the_right_rows() {
        use hook::Phase;
        const ROWS: u32 = 9_000;
        // A define of the table cannot change its columns, so it adds an index.
        const INDEXED: &str = r#"{"name":"Reading","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^reading_[0-9a-hjkmnp-tv-z]{20}$"},"tag":{"type":"string"}},"required":["id","tag"]},"indexes":[{"unique":false,"on":[{"field":"tag","desc":false}]}]}"#;
        const OTHER: &str = r#"{"name":"Extra","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^extra_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#;
        let row = statement(&format!(
            r#"INSERT INTO "example.reading" (id, tag) VALUES ('reading_{ROWS:020}', 'new')"#
        ));
        for (peer, phase, definition) in [
            (501, Phase::Answer, INDEXED),
            (502, Phase::Portion, INDEXED),
            (503, Phase::Finish, INDEXED),
            (504, Phase::Finish, OTHER),
        ] {
            let mut worker = Worker::open();
            define_readings(&mut worker);
            worker.done(1, readings(0, ROWS));
            let sql = format!("{BY_ID} /* define {peer} */");
            let definition = protocol::decode(definition.as_bytes()).unwrap();
            // The reader is held after its snapshot, or the storage thread at a slice.
            let key = match phase {
                Phase::Answer => sql.clone(),
                _ => format!("storage {peer}"),
            };
            let (held, release) = hook::hold(&key, phase);
            let watch = worker.run(peer, watched(&sql));
            let mut views = BTreeMap::new();
            if phase != Phase::Answer {
                open_view_of(&mut worker, &mut views, peer);
            }
            held.recv_timeout(GUARD).unwrap();
            let define = worker.run(9, Operation::Define { definition });
            let write = worker.run(8, row.clone());
            let mut waited = BTreeSet::from([define, write]);
            if phase == Phase::Answer {
                waited.insert(watch);
            } else {
                worker.ping();
                release.send(()).unwrap();
            }
            while !waited.is_empty() {
                let reply = worker.unparked();
                let (Reply::Result { sequence, .. } | Reply::Error { sequence, .. }) = &reply
                else {
                    panic!("unexpected: {reply:?}")
                };
                assert!(waited.remove(sequence), "{reply:?}");
                if *sequence == watch {
                    reset_view(reply, &mut views, peer);
                } else {
                    assert!(matches!(reply, Reply::Result { .. }), "{reply:?}");
                }
                // The held reader goes on only after the define and the write.
                if phase == Phase::Answer && !waited.contains(&define) && !waited.contains(&write) {
                    let _ = release.send(());
                }
            }
            let end = Instant::now() + GUARD;
            while views[&peer].2.len() != ROWS as usize + 1 {
                assert!(Instant::now() < end, "{peer}: the watch has not all rows");
                let (watch, version, ..) = views[&peer];
                let after = Some(version);
                let next = worker.run(peer, Operation::Next { watch, after });
                let mut pending = BTreeMap::from([(next, peer)]);
                settle(&mut worker, &mut views, &mut pending, &[next]);
            }
            let new = views[&peer]
                .2
                .iter()
                .filter(|item| matches!(&item.row.0[1], Cell::Text { value } if value == "new"))
                .count();
            assert_eq!(new, 1, "{peer}");
            worker.close();
        }
    }

    #[test]
    fn a_wal_past_the_stop_limit_stops_no_run_which_waits_for_its_reader() {
        let project = Project::new();
        checkpoint::injected::set(
            project.state().to_path_buf(),
            checkpoint::Limits {
                due: 0,
                stop: 0,
                silence: Duration::ZERO,
                ..checkpoint::Limits::default()
            },
        );
        // One slot for runs with scans.
        super::super::read::injected::set_maximum(project.state(), 4);
        let mut worker = Worker::start(project);
        let long = worker.endless(9, "a long read beside the large WAL");
        worker.done(8, insert(1));
        let mut waiting = BTreeSet::new();
        for peer in 1..=4 {
            let sql = format!(r#"SELECT id FROM "example.item" /* large WAL {peer} */"#);
            waiting.insert(worker.run(peer, watched(&sql)));
        }
        while !waiting.is_empty() {
            let Reply::Result {
                sequence,
                outcome: Outcome::Reset { items, .. },
            } = worker.unparked()
            else {
                panic!("expected a reset");
            };
            assert!(waiting.remove(&sequence));
            assert_eq!(ids(&items), [id(1)]);
        }
        worker.send(&Request::Cancel { target: long });
        assert_eq!(worker.result(long), Err(Failure::Cancelled));
        worker.close();
    }

    #[test]
    fn a_check_portion_after_enough_keeps_the_plan() {
        use hook::Phase;
        const ROWS: u32 = 9_000;
        // The scan sends ten portions, then the check. This is the second one of the check,
        // which the reader sends although the first one gave `Enough`.
        const LATE: u32 = 12;
        let mut worker = Worker::open();
        define_readings(&mut worker);
        worker.done(1, readings(0, ROWS));
        let sql = format!("{BY_ID} LIMIT 10 /* a late portion */");
        let (answering, answering_now) = mpsc::channel();
        let (answer, answered) = mpsc::channel::<()>();
        let (holding, held) = mpsc::channel();
        let (send, may_send) = mpsc::channel::<()>();
        let (sending, sent) = mpsc::channel();
        let (mut pieces, mut done) = (0, 0);
        // Each seed and each query of the statement has its own reader run.
        let readers = Arc::new(AtomicUsize::new(0));
        let started = Arc::clone(&readers);
        hook::set(&sql, move |phase| match phase {
            Phase::Go => {
                started.fetch_add(1, Ordering::Relaxed);
            }
            Phase::Answer => {
                let _ = answering.send(());
                let _ = answered.recv_timeout(GUARD);
            }
            Phase::Piece => {
                pieces += 1;
                if pieces == LATE {
                    let _ = holding.send(());
                    let _ = may_send.recv_timeout(GUARD);
                }
            }
            Phase::Sent => {
                done += 1;
                if done == LATE {
                    let _ = sending.send(());
                }
            }
            _ => (),
        });
        let (finishing, finishes) = mpsc::channel();
        let (finish, may_finish) = mpsc::channel::<()>();
        let (taking_over, taken_over) = mpsc::channel();
        let mut first = true;
        hook::set("storage 601", move |phase| match phase {
            Phase::Finish if std::mem::take(&mut first) => {
                let _ = finishing.send(());
                let _ = may_finish.recv_timeout(GUARD);
            }
            Phase::Live => {
                let _ = taking_over.send(());
            }
            _ => (),
        });
        worker.run(601, watched(&sql));
        answering_now.recv_timeout(GUARD).unwrap();
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        // More staged keys than one `finish` call takes.
        worker.done(
            2,
            statement(
                r#"UPDATE "example.reading" SET tag = 'u' WHERE id < 'reading_00000000000000001000'"#,
            ),
        );
        answer.send(()).unwrap();
        // Later runs of the watch are not held.
        drop(answer);
        let mut views = BTreeMap::new();
        open_view_of(&mut worker, &mut views, 601);
        held.recv_timeout(GUARD).unwrap();
        finishes.recv_timeout(GUARD).unwrap();
        send.send(()).unwrap();
        sent.recv_timeout(GUARD).unwrap();
        finish.send(()).unwrap();
        let next = |worker: &mut Worker, views: &mut Views| {
            let (watch, version, ..) = views[&601];
            let after = Some(version);
            let job = worker.run(601, Operation::Next { watch, after });
            let reply = worker.unparked();
            let patch = matches!(
                reply,
                Reply::Result {
                    outcome: Outcome::Patch { .. },
                    ..
                }
            );
            apply(reply, views, &mut BTreeMap::from([(job, 601)]));
            patch
        };
        let touch = |worker: &mut Worker, tag: &str| {
            worker.done(
                2,
                statement(&format!(
                    r#"UPDATE "example.reading" SET tag = '{tag}' WHERE id = 'reading_00000000000000000000'"#
                )),
            );
        };
        // The calls of `finish` run between other jobs, so no number of replies
        // says when the plan takes over.
        taken_over
            .recv_timeout(GUARD)
            .expect("the watch is not live");
        // The reset of the takeover. A live plan sends patches from there.
        next(&mut worker, &mut views);
        touch(&mut worker, "y");
        assert!(next(&mut worker, &mut views), "the watch is not live");
        assert_eq!(readers.load(Ordering::Relaxed), 1, "a second run");
        worker.close();
    }

    #[test]
    fn eof_frees_a_reader_which_waits_for_a_credit() {
        let mut worker = Worker::open();
        define_readings(&mut worker);
        worker.done(1, readings(0, 10_000));
        let sql = format!("{BY_ID} /* waits for a credit */");
        let (answering, answer) = hook::hold(&sql, hook::Phase::Answer);
        worker.run(1, watched(&sql));
        answering.recv_timeout(GUARD).unwrap();
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        worker.endless_write(3, "holds the storage thread from the portions");
        answer.send(()).unwrap();
        super::super::probe::wait(&format!("credit {sql}"));
        ends_at_eof(worker, true);
    }

    #[test]
    fn a_large_step_runs_between_other_jobs_and_has_their_commits() {
        // A step needs more than 4,096 changed keys, at most a third of the source rows.
        const ROWS: u32 = 16_000;
        let mut worker = Worker::open();
        define_readings(&mut worker);
        worker.done(1, readings(0, ROWS));
        let sql = format!("{TAGS} /* large step */");
        worker.run(1, watched(&sql));
        let mut views = BTreeMap::new();
        open_view(&mut worker, &mut views);
        let end = Instant::now() + GUARD;
        let mut n = ROWS;
        while !next_beside(&mut worker, &mut views, readings(n, 1)).0 {
            assert!(Instant::now() < end, "the plan did not become live");
            n += 1;
        }
        n += 1;
        let second = worker.run(4, watched(&sql));
        let Reply::Result {
            sequence,
            outcome:
                Outcome::Reset {
                    watch,
                    version,
                    items,
                    ..
                },
        } = worker.unparked()
        else {
            panic!("expected a reset");
        };
        assert_eq!(sequence, second);
        views.insert(4, (watch, version, items, 0));
        let mut pending = BTreeMap::new();
        // The last `Next` of the first client can have its answer from before the last write.
        if total(&views[&1].2) != total(&views[&4].2) {
            let (watch, version, ..) = views[&1];
            let after = Some(version);
            let next = worker.run(1, Operation::Next { watch, after });
            pending.insert(next, 1);
            settle(&mut worker, &mut views, &mut pending, &[next]);
        }
        for peer in [1, 4] {
            let (watch, version, ..) = views[&peer];
            let after = Some(version);
            let next = worker.run(peer, Operation::Next { watch, after });
            pending.insert(next, peer);
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Parked { .. }
            ));
        }
        let nexts: Vec<_> = pending.keys().copied().collect();
        let (slicing, slice) = hook::hold("storage 1", hook::Phase::Finish);
        let update = worker.run(2, statement(r#"UPDATE "example.reading" SET tag = 'u' WHERE id < 'reading_00000000000000005000'"#));
        settle(&mut worker, &mut views, &mut pending, &[update]);
        slicing.recv_timeout(GUARD).unwrap();
        let between = worker.run(3, readings(n, 1));
        worker.ping();
        slice.send(()).unwrap();
        let order = settle(
            &mut worker,
            &mut views,
            &mut pending,
            &[between, nexts[0], nexts[1]],
        );
        assert_eq!(order[0], between, "the other job waited for the step");
        for peer in [1, 4] {
            let rows = &views[&peer].2;
            assert_eq!(total(rows), i64::from(n) + 1, "{peer}");
            let updated = rows
                .iter()
                .find(|item| matches!(&item.row.0[0], Cell::Text { value } if value == "u"));
            let count = updated.map(|item| total(std::slice::from_ref(item)));
            assert_eq!(count, Some(5_000), "{peer}");
        }
        worker.close();
    }

    fn watched(sql: &str) -> Operation {
        Operation::Watch {
            statement: Statement {
                sql: sql.to_owned(),
                params: Vec::new(),
            },
        }
    }

    /// The first column of the rows of a reset, in order.
    fn ids(items: &[protocol::tools::data::Item]) -> Vec<String> {
        let mut ids: Vec<_> = items
            .iter()
            .map(|item| match &item.row.0[..] {
                [Cell::Text { value }] => value.clone(),
                cells => panic!("expected one text: {cells:?}"),
            })
            .collect();
        ids.sort();
        ids
    }

    fn id(n: u32) -> String {
        format!("item_00000000{n:012}")
    }

    impl Worker {
        /// Runs a job and reads its reply.
        fn done(&mut self, peer: u64, op: Operation) {
            let job = self.run(peer, op);
            let reply = read::<Reply>(&mut self.data);
            assert!(
                matches!(reply, Reply::Result { sequence, .. } if sequence == job),
                "{reply:?}"
            );
        }

        /// The next reply which is not `parked`.
        fn unparked(&mut self) -> Reply {
            loop {
                match read(&mut self.data) {
                    Reply::Parked { .. } => (),
                    reply => break reply,
                }
            }
        }

        /// The next reset of a watch, without the `parked` records before it.
        fn reset(&mut self) -> (Watch, Version, Vec<String>) {
            loop {
                match read(&mut self.data) {
                    Reply::Parked { .. } => (),
                    Reply::Result {
                        outcome:
                            Outcome::Reset {
                                watch,
                                version,
                                items,
                                ..
                            },
                        ..
                    } => break (watch, version, ids(&items)),
                    reply => panic!("expected a reset: {reply:?}"),
                }
            }
        }
    }

    #[test]
    fn a_reader_which_misses_the_acknowledgement_starts_again() {
        let mut worker = Worker::open();
        let sql = r#"SELECT id FROM "example.item" /* misses */"#;
        let (held, release) = hook::hold(sql, Phase::Acknowledge);
        worker.run(1, watched(sql));
        held.recv_timeout(GUARD).unwrap();
        // The reader has a snapshot from before this commit, and holds no job back.
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        worker.done(2, insert(1));
        release.send(()).unwrap();
        assert_eq!(worker.reset().2, [id(1)]);
        worker.close();
    }

    #[test]
    fn a_cancel_unwatch_or_retire_in_each_phase_of_a_run_frees_its_reader() {
        use hook::Phase;
        #[derive(Debug, Clone, Copy)]
        enum End {
            Cancel,
            Unwatch,
            Retire,
        }
        let project = Project::new();
        super::super::read::injected::set_maximum(project.state(), 1);
        let mut worker = Worker::start(project);
        let mut n = 0;
        for phase in [Phase::Acknowledge, Phase::Go, Phase::Answer] {
            for end in [End::Cancel, End::Unwatch, End::Retire] {
                n += 1;
                let sql = format!(
                    r#"SELECT id FROM "example.item" NATURAL JOIN "example.item" AS same /* {phase:?} {end:?} */"#
                );
                let peer = 10 + u64::from(n);
                let watched_before = matches!(end, End::Unwatch).then(|| {
                    worker.run(peer, watched(&sql));
                    let (watch, version, _) = worker.reset();
                    worker.done(2, insert(100 + n));
                    (watch, version)
                });
                let (held, release) = hook::hold(&sql, phase);
                let job = worker.run(
                    peer,
                    match watched_before {
                        Some((watch, version)) => Operation::Next {
                            watch,
                            after: Some(version),
                        },
                        None => watched(&sql),
                    },
                );
                held.recv_timeout(GUARD).unwrap();
                assert!(matches!(
                    read::<Reply>(&mut worker.data),
                    Reply::Parked { .. }
                ));
                match (end, watched_before) {
                    (End::Cancel, _) => {
                        worker.send(&Request::Cancel { target: job });
                        assert_eq!(worker.result(job), Err(Failure::Cancelled));
                    }
                    (End::Unwatch, Some((watch, _))) => {
                        let close = worker.run(peer, Operation::Unwatch { watch });
                        let replies = worker.replies(2);
                        assert_eq!(replies[&job], Err(Failure::Cancelled));
                        assert!(replies[&close].is_ok());
                    }
                    _ => {
                        worker.send(&Request::Retire { peer: number(peer) });
                        assert_eq!(worker.result(job), Err(Failure::Cancelled));
                    }
                }
                worker.done(3, insert(n));
                release.send(()).unwrap();
                // The one reader is free.
                worker.run(4, watched(&sql));
                let rows = worker.reset().2;
                assert!(rows.contains(&id(n)), "{phase:?} {end:?}: {rows:?}");
            }
        }
        worker.close();
    }

    #[test]
    fn a_commit_between_the_snapshot_and_the_answer_comes_with_the_next() {
        let mut worker = Worker::open();
        let sql = r#"SELECT id FROM "example.item" /* answers late */"#;
        let (held, release) = hook::hold(sql, Phase::Answer);
        worker.run(1, watched(sql));
        held.recv_timeout(GUARD).unwrap();
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        worker.done(2, insert(1));
        release.send(()).unwrap();
        let (watch, version, rows) = worker.reset();
        assert!(rows.is_empty());
        let after = Some(version);
        worker.run(1, Operation::Next { watch, after });
        assert_eq!(worker.reset().2, [id(1)]);
        worker.close();
    }

    #[test]
    fn a_slow_watch_holds_back_no_other_job() {
        let mut worker = Worker::open();
        let slow = format!("{ENDLESS} /* slow watch */");
        let watch = worker.run(1, watched(&slow));
        super::super::probe::wait(&slow);
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        worker.done(2, insert(1));
        assert_eq!(worker.rows(), 1);
        worker.run(3, watched(r#"SELECT id FROM "example.item" /* beside */"#));
        assert_eq!(worker.reset().2, [id(1)]);
        worker.send(&Request::Cancel { target: watch });
        assert_eq!(worker.result(watch), Err(Failure::Cancelled));
        worker.close();
    }

    #[test]
    fn a_watch_without_a_free_reader_starts_when_one_is_free() {
        let project = Project::new();
        super::super::read::injected::set_maximum(project.state(), 1);
        let mut worker = Worker::start(project);
        let busy = worker.endless(1, "no free reader");
        worker.run(2, watched(r#"SELECT id FROM "example.item" /* waits */"#));
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        worker.done(3, insert(1));
        worker.send(&Request::Cancel { target: busy });
        assert_eq!(worker.result(busy), Err(Failure::Cancelled));
        assert_eq!(worker.reset().2, [id(1)]);
        worker.close();
    }

    /// Random writes, with a `Next` of each watch parked or about to be, and delays in the
    /// runs. In the end each watch has the rows of its query.
    #[test]
    fn watches_equal_their_queries_after_random_writes_and_delayed_runs() {
        const WATCHES: [(&str, u32); 3] = [
            (r#"SELECT id FROM "example.item" /* random all */"#, 0),
            (
                r#"SELECT id FROM "example.item" WHERE id < 'item_00000000000000000004' /* random low */"#,
                4,
            ),
            (r#"SELECT id FROM "example.item" /* random same */"#, 0),
        ];
        let mut worker = Worker::open();
        for (index, (sql, _)) in (0_u64..).zip(WATCHES) {
            let mut runs = index;
            hook::set(sql, move |phase| {
                runs += 1;
                // Each third start misses the acknowledgement or answers late.
                let slow = match phase {
                    Phase::Acknowledge => runs % 7 == 0,
                    Phase::Go => runs % 5 == 0,
                    Phase::Answer => runs % 4 == 0,
                    Phase::Portion | Phase::Finish | Phase::Live | Phase::Piece | Phase::Sent => {
                        false
                    }
                };
                if slow {
                    std::thread::sleep(Duration::from_millis(120));
                }
            });
        }
        let mut views = BTreeMap::new();
        let mut pending = BTreeMap::new();
        for (peer, (sql, limit)) in (1..).zip(WATCHES) {
            worker.run(peer, watched(sql));
            let Reply::Result {
                outcome:
                    Outcome::Reset {
                        watch,
                        version,
                        items,
                        ..
                    },
                ..
            } = worker.unparked()
            else {
                panic!("expected a reset");
            };
            views.insert(peer, (watch, version, items, limit));
        }
        let mut present = BTreeSet::new();
        let mut seed = 0x2545_f491_u32;
        let mut random = move |below: u32| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed % below
        };
        let expected = |present: &BTreeSet<u32>, limit: u32| -> Vec<String> {
            let low = present.iter().filter(|n| limit == 0 || **n < limit);
            low.map(|n| id(*n)).collect()
        };
        let mut step = 0;
        loop {
            step += 1;
            let last = step > 60;
            if !last {
                let n = random(8);
                let sql = if present.remove(&n) {
                    format!(r#"DELETE FROM "example.item" WHERE id = '{}'"#, id(n))
                } else {
                    present.insert(n);
                    insert_sql(n)
                };
                worker.send_write(&sql, &mut views, &mut pending);
                if random(6) == 0
                    && let Some(&job) = pending.keys().next()
                {
                    worker.send(&Request::Cancel { target: job });
                }
                if random(9) == 0 {
                    let peer = u64::from(random(3)) + 1;
                    let (sql, _) = WATCHES[usize::try_from(peer - 1).unwrap()];
                    worker.rewatch(peer, sql, &mut views, &mut pending);
                }
                if step % 20 == 0 {
                    worker.define_more(step / 20, &mut views, &mut pending);
                }
            }
            for (&peer, &(watch, version, ref rows, limit)) in &views {
                let waits = pending.values().any(|&waiting| waiting == peer);
                if !waits && (!last || ids(rows) != expected(&present, limit)) {
                    let after = Some(version);
                    let job = worker.run(peer, Operation::Next { watch, after });
                    pending.insert(job, peer);
                }
            }
            let done = views
                .values()
                .all(|(_, _, rows, limit)| ids(rows) == expected(&present, *limit));
            if last && done {
                break;
            }
            if last {
                worker.receive(&mut views, &mut pending);
            }
        }
        worker.close();
    }

    type Views = BTreeMap<u64, (Watch, Version, Vec<protocol::tools::data::Item>, u32)>;

    impl Worker {
        /// Reads one reply of a `Next`, or of the job `write`.
        fn receive(
            &mut self,
            views: &mut Views,
            pending: &mut BTreeMap<NonZeroU64, u64>,
        ) -> Option<NonZeroU64> {
            let reply = read(&mut self.data);
            apply(reply, views, pending)
        }

        /// Ends the watch of `peer`, with its `Next` if one waits, and opens it again.
        fn rewatch(
            &mut self,
            peer: u64,
            sql: &str,
            views: &mut Views,
            pending: &mut BTreeMap<NonZeroU64, u64>,
        ) {
            let watch = views[&peer].0;
            let close = self.run(peer, Operation::Unwatch { watch });
            let mut closed = false;
            while !closed || pending.values().any(|&waiting| waiting == peer) {
                closed |= self.receive(views, pending) == Some(close);
            }
            let job = self.run(peer, watched(sql));
            loop {
                match read(&mut self.data) {
                    Reply::Result {
                        sequence,
                        outcome:
                            Outcome::Reset {
                                watch,
                                version,
                                items,
                                ..
                            },
                    } if sequence == job => {
                        let view = views.get_mut(&peer).unwrap();
                        (view.0, view.1, view.2) = (watch, version, items);
                        break;
                    }
                    reply => {
                        apply(reply, views, pending);
                    }
                }
            }
        }

        /// Changes the schema, so each statement compiles again.
        fn define_more(
            &mut self,
            n: u32,
            views: &mut Views,
            pending: &mut BTreeMap<NonZeroU64, u64>,
        ) {
            let definition = format!(
                r#"{{"name":"Extra{n}","schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string","pattern":"^extra{n}_[0-9a-hjkmnp-tv-z]{{20}}$"}}}},"required":["id"]}}}}"#
            );
            let definition = protocol::decode(definition.as_bytes()).unwrap();
            let define = self.run(9, Operation::Define { definition });
            while self.receive(views, pending) != Some(define) {}
        }

        fn send_write(
            &mut self,
            sql: &str,
            views: &mut Views,
            pending: &mut BTreeMap<NonZeroU64, u64>,
        ) {
            let write = self.run(9, statement(sql));
            while self.receive(views, pending) != Some(write) {}
        }
    }

    /// Applies a reply to the views, and gives the sequence of one which is not of a `Next`.
    fn apply(
        reply: Reply,
        views: &mut Views,
        pending: &mut BTreeMap<NonZeroU64, u64>,
    ) -> Option<NonZeroU64> {
        match reply {
            Reply::Parked { .. } => None,
            Reply::Error {
                sequence,
                kind: Failure::Cancelled,
                ..
            } if pending.remove(&sequence).is_some() => None,
            Reply::Result {
                sequence,
                outcome:
                    Outcome::Reset {
                        watch,
                        version,
                        items,
                        ..
                    },
            } => {
                let peer = pending.remove(&sequence).unwrap();
                let view = views.get_mut(&peer).unwrap();
                assert_eq!(view.0, watch);
                (view.1, view.2) = (version, items);
                None
            }
            Reply::Result {
                sequence,
                outcome:
                    Outcome::Patch {
                        watch,
                        from,
                        to,
                        remove,
                        put,
                    },
            } => {
                let peer = pending.remove(&sequence).unwrap();
                let view = views.get_mut(&peer).unwrap();
                assert_eq!((view.0, view.1), (watch, from));
                view.2.retain(|item| {
                    !remove.contains(&item.key) && put.iter().all(|put| put.key != item.key)
                });
                view.2
                    .extend(put.into_iter().map(|put| protocol::tools::data::Item {
                        key: put.key,
                        row: put.row,
                    }));
                view.1 = to;
                None
            }
            Reply::Result { sequence, .. } => Some(sequence),
            reply => panic!("unexpected: {reply:?}"),
        }
    }

    #[test]
    fn a_stop_of_a_run_wins_over_its_new_start() {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let mut registry = crate::storage::watch::Registry::new(db.id());
        let opened =
            super::super::job::compiled(&mut db, &mut registry, Some(&actor), |r, tx, compiled| {
                let statement = crate::storage::sql::Statement::try_from(Statement {
                    sql: "SELECT 1".to_owned(),
                    params: Vec::new(),
                })
                .map_err(|_| super::super::job::Rejection::Job(Failure::Invalid))?;
                let peer = crate::storage::watch::Peer::new(number(1));
                r.open(tx, compiled, peer, &actor, statement)
                    .map_err(super::super::job::watch_error)
            });
        let Ok(Ok((_, Opened::Read(run)))) = opened else {
            panic!("expected a read")
        };
        let work = |run: &crate::storage::watch::Read| Work::Run {
            actor: actor.clone(),
            read: crate::storage::watch::Read {
                run: run.run,
                statement: run.statement.clone(),
                scans: Vec::new(),
                check: run.statement.clone(),
                rows: Vec::new(),
            },
        };
        link_alone(|relay, _| {
            relay.reply(FromStorage::Run(Box::new(work(&run)))).unwrap();
            relay.dispatch().unwrap();
            let order = relay.runs[&run.run];
            // The reader holds the work while the stop arrives.
            relay.reply(FromStorage::StopRun(run.run)).unwrap();
            let again = threads::Outcome::Done(Read::Again(work(&run)));
            relay.read(order, again).unwrap();
            relay.dispatch().unwrap();
            assert!(relay.reading.is_empty() && relay.runs.is_empty());
            // The reader hands back first, and the stop finds the new start in the queue.
            relay.reply(FromStorage::Run(Box::new(work(&run)))).unwrap();
            relay.dispatch().unwrap();
            let order = relay.runs[&run.run];
            let again = threads::Outcome::Done(Read::Again(work(&run)));
            relay.read(order, again).unwrap();
            relay.reply(FromStorage::StopRun(run.run)).unwrap();
            relay.dispatch().unwrap();
            assert!(relay.reading.is_empty() && relay.runs.is_empty());
        });
    }

    #[test]
    fn eof_stops_a_slow_refresh() {
        let mut worker = Worker::open();
        // The query is short until a row exists.
        let slow = r#"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < (SELECT CASE WHEN count(*) > 0 THEN 1000000000 ELSE 1 END FROM "example.item")) SELECT count(*) AS n FROM c"#;
        let watched = Statement {
            sql: slow.to_owned(),
            params: Vec::new(),
        };
        worker.run(1, Operation::Watch { statement: watched });
        let watch = worker.opened();
        worker.park(1, watch);
        let write = worker.run(2, insert(1));
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Result { sequence, .. } if sequence == write
        ));
        ends_at_eof(worker, true);
    }

    #[test]
    fn a_panic_of_the_storage_thread_ends_the_worker() {
        let mut worker = Worker::open();
        worker.run(1, statement(super::super::child::PANIC));
        let error = worker.thread.take().unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.to_string(), "the storage thread panicked");
    }

    /// A relay without a storage thread and without read threads, with its storage inbox.
    fn link_alone(test: impl FnOnce(&mut Relay<'_>, &Receiver<ToStorage>)) {
        let (control, _control_peer) = UnixStream::pair().unwrap();
        let (data, _peer) = UnixStream::pair().unwrap();
        let (to_storage, inbox) = std::sync::mpsc::channel();
        let (_to_link, replies) = std::sync::mpsc::channel();
        let wake = Arc::new(Wake::new().unwrap());
        let mut relay = Relay::new(
            (&control, &data),
            (GUARD, checkpoint::Limits::default()),
            to_storage,
            replies,
            (Arc::clone(&wake), Arc::default()),
            Cancel::new(),
            (
                Readers::unused(Arc::clone(&wake), Default::default()),
                Arc::default(),
            ),
        );
        relay.limit = 0;
        test(&mut relay, &inbox);
    }

    #[test]
    fn an_expired_hold_ends_also_when_the_output_is_full() {
        link_alone(|relay, _| {
            let past = std::time::Instant::now()
                .checked_sub(Duration::from_secs(2))
                .unwrap();
            relay.gate.request(past, None);
            relay.unsent.store(1, Ordering::SeqCst);
            relay.dispatch().unwrap();
            assert_eq!(relay.gate.deadline(), None);
        });
    }

    #[test]
    fn a_queued_rollback_above_the_output_limit_starts_only_the_jobs_of_its_key() {
        link_alone(|relay, inbox| {
            let actor: Service = protocol::decode(SALES).unwrap();
            let Operation::Execute { statement: command } = insert(1) else {
                panic!("expected a statement")
            };
            relay
                .go(Work::Job {
                    sequence: number(1),
                    peer: number(1),
                    actor: actor.clone(),
                    op: Operation::Watch {
                        statement: command.clone(),
                    },
                    rows: Vec::new(),
                })
                .unwrap();
            let execute = TxOp::Execute {
                actor,
                command: crate::storage::worker::data::Command::Statement(command),
            };
            for (sequence, op) in [
                (2, TxOp::Begin { read_only: false }),
                (3, execute),
                (4, TxOp::Rollback),
            ] {
                relay
                    .go(Work::Tx {
                        sequence: number(sequence),
                        key: NonZeroU64::MIN,
                        op,
                    })
                    .unwrap();
            }
            relay.unsent.store(1, Ordering::SeqCst);
            let mut started = Vec::new();
            for _ in 0..4 {
                relay.dispatch().unwrap();
                relay.dispatch().unwrap();
                if let Ok(ToStorage::Queued(work, _)) = inbox.try_recv() {
                    let sequence = identity(&work).unwrap().get();
                    started.push(sequence);
                    let open = sequence < 4;
                    relay
                        .reply(FromStorage::Done(if open {
                            Ended::Open
                        } else {
                            Ended::Closed
                        }))
                        .unwrap();
                }
            }
            assert_eq!(started, [2, 3, 4]);
        });
    }

    #[test]
    fn a_statement_of_unknown_class_does_not_wait_for_slow_reads() {
        let project = Project::new();
        super::super::read::injected::set_maximum(project.state(), 2);
        let mut worker = Worker::start(project);
        write(
            &worker.control,
            &worker::Request::Enroll {
                sequence: number(2),
                name: "other".to_owned().try_into().unwrap(),
                secret: "2".repeat(64).try_into().unwrap(),
                title: None,
                description: None,
            },
        );
        let worker::Reply::Accepted { service, .. } = read(&mut worker.control) else {
            panic!("expected acceptance")
        };
        let first = worker.actor.clone();
        // Each service holds one of the two readers.
        worker.actor = service.clone();
        let other = worker.endless(2, "spare other");
        worker.actor = first.clone();
        let held = worker.endless(1, "spare first");
        for (n, actor, peer) in [(1, &first, 1), (2, &service, 3)] {
            worker.actor = actor.clone();
            let select = format!(r#"SELECT {n} AS n FROM "example.item""#);
            let single = worker.run(peer, insert(n * 10));
            let batched = worker.run(peer, batch(&[&select, &insert_sql(n * 10 + 1)]));
            let replies = worker.replies(2);
            assert!(replies[&single].is_ok(), "{replies:?}");
            assert!(replies[&batched].is_ok(), "{replies:?}");
        }
        // An unknown read waits for a reader, and a write behind it does not wait.
        worker.actor = first;
        let read = worker.run(1, statement("SELECT 7"));
        let write = worker.run(1, insert(3));
        assert!(worker.result(write).is_ok());
        worker.send(&Request::Cancel { target: held });
        let replies = worker.replies(2);
        assert_eq!(replies[&held], Err(Failure::Cancelled));
        assert!(replies[&read].is_ok());
        worker.send(&Request::Cancel { target: other });
        assert_eq!(worker.result(other), Err(Failure::Cancelled));
        worker.close();
    }

    #[test]
    fn an_unwatch_refuses_the_queued_next_of_its_watch() {
        let mut worker = Worker::open();
        let (watch, version) = worker.watch(1);
        let running = worker.endless_write(2, "unwatch");
        let after = Some(version);
        let next = worker.run(1, Operation::Next { watch, after });
        let unwatch = worker.run(1, Operation::Unwatch { watch });
        worker.send(&Request::Ping {
            sequence: number(500),
        });
        let mut cancelled = BTreeSet::new();
        // The link refuses the `Next` itself, so its reply can come before the `pong`.
        loop {
            match read::<Reply>(&mut worker.data) {
                Reply::Pong { sequence } if sequence == number(500) => break,
                Reply::Error {
                    sequence,
                    kind: Failure::Cancelled,
                    ..
                } if sequence == next => assert!(cancelled.insert(sequence)),
                reply => panic!("{reply:?}"),
            }
        }
        worker.send(&Request::Cancel { target: running });
        let mut done = BTreeSet::new();
        for _ in 0..3 - cancelled.len() {
            match read::<Reply>(&mut worker.data) {
                Reply::Error {
                    sequence,
                    kind: Failure::Cancelled,
                    ..
                } => cancelled.insert(sequence),
                Reply::Result { sequence, .. } => done.insert(sequence),
                reply => panic!("{reply:?}"),
            };
        }
        assert_eq!(cancelled, BTreeSet::from([next, running]));
        assert_eq!(done, BTreeSet::from([unwatch]));
        worker.close();
    }

    fn report(name: &str, value: Duration) {
        writeln!(std::io::stderr(), "MEASURE {name}: {value:?}").unwrap();
    }

    const TAGS: &str =
        r#"SELECT tag, count(*) AS n FROM "example.reading" GROUP BY tag ORDER BY tag"#;

    /// An insert of `count` rows from `first`, in three groups.
    fn readings(first: u32, count: u32) -> Operation {
        let last = first + count - 1;
        statement(&format!(
            r#"INSERT INTO "example.reading" WITH RECURSIVE c(x) AS (SELECT {first} UNION ALL SELECT x + 1 FROM c WHERE x < {last}) SELECT printf('reading_%020d', x), 'tag' || (x % 3) FROM c"#
        ))
    }

    fn define_readings(worker: &mut Worker) {
        let definition = protocol::decode(br#"{"name":"Reading","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^reading_[0-9a-hjkmnp-tv-z]{20}$"},"tag":{"type":"string"}},"required":["id","tag"]}}"#).unwrap();
        worker.done(1, Operation::Define { definition });
    }

    fn total(rows: &[protocol::tools::data::Item]) -> i64 {
        rows.iter()
            .map(|item| match &item.row.0[..] {
                [_, Cell::Integer { value }] => value.as_ref().parse::<i64>().unwrap(),
                cells => panic!("expected a count: {cells:?}"),
            })
            .sum()
    }

    /// Sends a `Next`, and `write` while it waits. Gives whether the answer is a patch, and
    /// the longest time of a write.
    fn next_beside(worker: &mut Worker, views: &mut Views, write: Operation) -> (bool, Duration) {
        let (watch, version, ..) = views[&1];
        let after = Some(version);
        let next = worker.run(1, Operation::Next { watch, after });
        let start = Instant::now();
        let write = worker.run(2, write);
        let mut pending = BTreeMap::from([(next, 1)]);
        let (mut patch, mut written) = (false, None);
        while written.is_none() || !pending.is_empty() {
            let reply = worker.unparked();
            patch |= matches!(
                reply,
                Reply::Result {
                    outcome: Outcome::Patch { .. },
                    ..
                }
            );
            if apply(reply, views, &mut pending) == Some(write) {
                written = Some(start.elapsed());
            }
        }
        (patch, written.unwrap_or_default())
    }

    fn open_view(worker: &mut Worker, views: &mut Views) {
        open_view_of(worker, views, 1);
    }

    fn open_view_of(worker: &mut Worker, views: &mut Views, peer: u64) {
        let reply = worker.unparked();
        reset_view(reply, views, peer);
    }

    fn reset_view(reply: Reply, views: &mut Views, peer: u64) {
        let Reply::Result {
            outcome:
                Outcome::Reset {
                    watch,
                    version,
                    items,
                    ..
                },
            ..
        } = reply
        else {
            panic!("expected a reset: {reply:?}");
        };
        views.insert(peer, (watch, version, items, 0));
    }

    #[test]
    fn a_large_grouping_goes_from_its_first_result_to_patches() {
        const ROWS: u32 = 20_000;
        let mut worker = Worker::open();
        define_readings(&mut worker);
        worker.done(1, readings(0, ROWS));
        let (held, release) = hook::hold(TAGS, hook::Phase::Answer);
        worker.run(1, watched(TAGS));
        held.recv_timeout(GUARD).unwrap();
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Parked { .. }
        ));
        // Committed during the seed, after the snapshot of its reader.
        worker.done(2, readings(ROWS, 1));
        release.send(()).unwrap();
        let mut views = BTreeMap::new();
        open_view(&mut worker, &mut views);
        assert_eq!(total(&views[&1].2), i64::from(ROWS));
        let end = Instant::now() + GUARD;
        let mut n = ROWS + 1;
        while !next_beside(&mut worker, &mut views, readings(n, 1)).0 {
            assert!(Instant::now() < end, "the plan did not become live");
            n += 1;
        }
        n += 1;
        assert!(next_beside(&mut worker, &mut views, readings(n, 1)).0);
        // The last `Next` can have its answer from before the last write.
        let count = i64::from(n) + 1;
        if total(&views[&1].2) != count {
            let (watch, version, ..) = views[&1];
            let after = Some(version);
            let next = worker.run(1, Operation::Next { watch, after });
            let reply = worker.unparked();
            apply(reply, &mut views, &mut BTreeMap::from([(next, 1)]));
        }
        assert_eq!(total(&views[&1].2), count);
        worker.close();
    }

    #[test]
    #[ignore = "a measurement, run by hand in a release build"]
    fn measure_large_watches() {
        const ROWS: u32 = 1_000_000;
        const WRITES: u32 = 200;
        let mut worker = Worker::open();
        define_readings(&mut worker);
        worker.done(1, readings(0, ROWS));
        let start = Instant::now();
        worker.run(1, watched(TAGS));
        let mut views = BTreeMap::new();
        open_view(&mut worker, &mut views);
        report("first result", start.elapsed());
        let mut longest = Duration::ZERO;
        let mut n = ROWS;
        let end = Instant::now() + GUARD;
        loop {
            let (patch, write) = next_beside(&mut worker, &mut views, readings(n, 1));
            n += 1;
            longest = longest.max(write);
            if patch {
                break;
            }
            assert!(Instant::now() < end, "the plan did not become live");
        }
        report("until the first patch", start.elapsed());
        report("longest small INSERT during the seed", longest);
        let mut time = Duration::ZERO;
        for _ in 0..WRITES {
            let (watch, version, ..) = views[&1];
            let after = Some(version);
            let next = worker.run(1, Operation::Next { watch, after });
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Parked { .. }
            ));
            let start = Instant::now();
            let write = worker.run(2, readings(n, 1));
            n += 1;
            let mut pending = BTreeMap::from([(next, 1)]);
            let mut written = false;
            while !written || !pending.is_empty() {
                let reply = worker.unparked();
                written |= apply(reply, &mut views, &mut pending) == Some(write);
                if pending.is_empty() {
                    time += start.elapsed();
                }
            }
        }
        report("commit to patch", time / WRITES);
        let (watch, ..) = views[&1];
        worker.done(1, Operation::Unwatch { watch });
        let small = |worker: &mut Worker, first: u32| {
            let start = Instant::now();
            for n in first..first + WRITES {
                worker.done(2, insert(n));
            }
            start.elapsed() / WRITES
        };
        report("small INSERT, no watch", small(&mut worker, 0));
        let opening = Instant::now();
        for watch in 0..5000_u32 {
            let sql = format!(
                r#"SELECT id FROM "example.item" WHERE id = 'item_00000000{:012}'"#,
                1_000_000 + watch
            );
            worker.run(3, watched(&sql));
            assert!(matches!(worker.unparked(), Reply::Result { .. }));
            if watch % 1000 == 999 {
                report("watches opened so far, by thousands", opening.elapsed());
            }
        }
        report(
            "small INSERT, 5,000 idle watches",
            small(&mut worker, WRITES),
        );
        worker.close();
    }

    #[test]
    #[ignore = "a measurement, run by hand in a release build"]
    fn measure_the_worker() {
        const COUNT: u32 = 2000;
        let mut worker = Worker::open();
        let start = std::time::Instant::now();
        for n in 0..COUNT {
            worker.run(1, insert(n));
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Result { .. }
            ));
        }
        report("small INSERT", start.elapsed() / COUNT);
        let point = r#"SELECT id FROM "example.item" WHERE id = 'item_00000000000000000001'"#;
        let start = std::time::Instant::now();
        for _ in 0..COUNT {
            worker.run(1, statement(point));
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Result { .. }
            ));
        }
        report("point SELECT", start.elapsed() / COUNT);
        let count = |rows: u64| {
            statement(&format!(
                "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < {rows}) SELECT count(*) AS n FROM c"
            ))
        };
        let mut rows = 100_000;
        let elapsed = loop {
            let start = std::time::Instant::now();
            worker.run(1, count(rows));
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Result { .. }
            ));
            let elapsed = start.elapsed();
            if elapsed > Duration::from_millis(150) {
                break elapsed;
            }
            rows = rows * 3 / 2;
        };
        report("one long read", elapsed);
        // The same SQL without the worker, with and without the handler of `cancel.rs`.
        let Operation::Execute { statement: long } = count(rows) else {
            panic!("expected a statement")
        };
        let plain = rusqlite::Connection::open_in_memory().unwrap();
        let time = |name| {
            let start = std::time::Instant::now();
            let found: i64 = plain.query_row(&long.sql, [], |row| row.get(0)).unwrap();
            assert_eq!(found.cast_unsigned(), rows);
            report(name, start.elapsed());
        };
        time("one long read, plain connection");
        let hooked = Connection::open_in_memory().unwrap();
        crate::storage::cancel::run(hooked.hooks(), &Cancel::new(), || {
            let start = std::time::Instant::now();
            let found: i64 = hooked.query_row(&long.sql, [], |row| row.get(0)).unwrap();
            assert_eq!(found.cast_unsigned(), rows);
            report(
                "one long read, plain connection with the handler",
                start.elapsed(),
            );
        });
        let start = std::time::Instant::now();
        for peer in 1..=8 {
            worker.run(peer, count(rows));
        }
        for _ in 0..8 {
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Result { .. }
            ));
        }
        report("8 parallel long reads, 8 connections", start.elapsed());
        // The text is known now, so the reads of one connection do not wait for each other.
        let start = std::time::Instant::now();
        worker.run(1, count(rows));
        worker.result(number(worker.sequence)).unwrap();
        let first = std::time::Instant::now();
        for _ in 0..8 {
            worker.run(1, count(rows));
        }
        worker.replies(8);
        report("one long read of a known text", first - start);
        report("8 parallel long reads, 1 connection", first.elapsed());
        let row = |n: u32| Operation::Execute {
            statement: Statement {
                sql: r#"INSERT INTO "example.item" VALUES ($1)"#.to_owned(),
                params: vec![Cell::Text { value: id_of(n) }],
            },
        };
        let start = std::time::Instant::now();
        for n in 0..COUNT {
            worker.run(1, row(COUNT + n));
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Result { .. }
            ));
        }
        report("small INSERT with a parameter", start.elapsed() / COUNT);
        worker.close();
    }

    fn rows_of(outcome: Result<Outcome, Failure>) -> usize {
        let Ok(Outcome::Executed { result }) = outcome else {
            panic!("{outcome:?}")
        };
        result.rows.len()
    }

    fn batch(statements: &[&str]) -> Operation {
        Operation::ExecuteBatch {
            statements: statements
                .iter()
                .map(|sql| Statement {
                    sql: (*sql).to_owned(),
                    params: Vec::new(),
                })
                .collect(),
        }
    }

    fn count_of(n: u32) -> RowCount {
        RowCount::try_from(n.to_string()).unwrap()
    }

    fn id_of(n: u32) -> String {
        format!("item_00000000{n:012}")
    }

    #[test]
    fn a_long_read_does_not_stop_reads_writes_or_cancels_of_others() {
        let mut worker = Worker::open();
        let long = worker.endless(1, "long");
        let write = worker.run(2, insert(1));
        assert!(worker.result(write).is_ok());
        let read = worker.run(3, statement(ITEMS));
        assert_eq!(rows_of(worker.result(read)), 1);
        let other = worker.endless(4, "other");
        worker.send(&Request::Cancel { target: other });
        assert_eq!(worker.result(other), Err(Failure::Cancelled));
        worker.send(&Request::Cancel { target: long });
        assert_eq!(worker.result(long), Err(Failure::Cancelled));
        worker.close();
    }

    #[test]
    fn a_read_starts_after_the_earlier_writes_of_its_connection() {
        let mut worker = Worker::open();
        for n in 1..=50 {
            let write = worker.run(1, insert(n));
            let read = worker.run(1, statement(ITEMS));
            let mut replies = worker.replies(2);
            assert!(replies.remove(&write).unwrap().is_ok());
            assert_eq!(rows_of(replies.remove(&read).unwrap()), n as usize);
        }
        let values = format!(r#"INSERT INTO "example.item" VALUES ('{}')"#, id_of(51));
        let write = worker.run(1, batch(&[&values]));
        let read = worker.run(1, statement(ITEMS));
        let mut replies = worker.replies(2);
        assert!(replies.remove(&write).unwrap().is_ok());
        assert_eq!(rows_of(replies.remove(&read).unwrap()), 51);
        // Another connection, after the reply of the write.
        let write = worker.run(1, insert(52));
        assert!(worker.result(write).is_ok());
        let read = worker.run(2, statement(ITEMS));
        assert_eq!(rows_of(worker.result(read)), 52);
        worker.close();
    }

    #[test]
    fn statements_that_write_run_once_on_the_storage_thread() {
        let mut worker = Worker::open();
        let returning = format!(
            r#"INSERT INTO "example.item" VALUES ('{}') RETURNING id"#,
            id_of(1)
        );
        let job = worker.run(1, statement(&returning));
        assert_eq!(rows_of(worker.result(job)), 1);
        let second = format!(r#"INSERT INTO "example.item" VALUES ('{}')"#, id_of(2));
        let job = worker.run(1, batch(&[ITEMS, &second]));
        let Ok(Outcome::Batch { results }) = worker.result(job) else {
            panic!("expected a batch")
        };
        assert_eq!(results[0].rows.len(), 1);
        assert_eq!(results[1].row_count, count_of(1));
        let none = r#"UPDATE "example.item" SET id = id WHERE id = 'none'"#;
        let job = worker.run(1, statement(none));
        assert!(matches!(
            worker.result(job),
            Ok(Outcome::Executed { result }) if result.row_count == count_of(0)
        ));
        assert_eq!(worker.rows(), 2);
        worker.close();
    }

    #[test]
    fn an_insert_that_takes_the_default_row_id_is_a_write() {
        let mut worker = Worker::open();
        let definition = protocol::decode(br#"{"name":"note","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^note_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#).unwrap();
        let define = worker.run(1, Operation::Define { definition });
        assert!(worker.result(define).is_ok());
        let insert = r#"INSERT INTO "example.note" DEFAULT VALUES RETURNING id"#;
        let job = worker.run(1, statement(insert));
        assert_eq!(rows_of(worker.result(job)), 1);
        let job = worker.run(
            1,
            statement(r#"SELECT new_id('note'), id FROM "example.note""#),
        );
        assert_eq!(rows_of(worker.result(job)), 1);
        worker.close();
    }

    #[test]
    fn a_reader_is_not_a_way_around_a_check() {
        let mut worker = Worker::open();
        for sql in [
            "SELECT * FROM koapp_services",
            "SELECT * FROM sqlite_schema",
            "SELECT load_extension('x')",
            "PRAGMA query_only = OFF",
            "PRAGMA wal_checkpoint(TRUNCATE)",
            "ATTACH 'x' AS y",
            "BEGIN",
        ] {
            let job = worker.run(1, statement(sql));
            assert!(
                matches!(worker.result(job), Err(Failure::Refused | Failure::Invalid)),
                "{sql}"
            );
        }
        let pragma = batch(&[
            "SELECT 1",
            "PRAGMA query_only = OFF",
            "DELETE FROM koapp_services",
        ]);
        let job = worker.run(1, pragma);
        assert!(worker.result(job).is_err());
        worker.close();
    }

    #[test]
    fn a_statement_without_a_time_limit_runs_to_its_end() {
        let mut worker = Worker::open();
        let count = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000) SELECT count(*) AS n FROM c";
        // On a reader, and on the storage thread with a write.
        for op in [statement(count), batch(&[&insert_sql(1), count])] {
            let start = std::time::Instant::now();
            let job = worker.run(1, op);
            assert!(worker.result(job).is_ok());
            assert!(start.elapsed() > Duration::from_millis(1));
        }
        worker.close();
    }

    #[test]
    fn retire_and_eof_end_running_queued_and_moved_jobs() {
        let mut worker = Worker::open();
        worker.learn("retired");
        let reading = worker.run(1, counting("retired", i64::MAX));
        super::super::probe::wait(&counting_sql("retired"));
        let writing = worker.endless_write(1, "retired write");
        // It waits for the write before it.
        let queued = worker.run(1, insert(1));
        worker.send(&Request::Retire { peer: number(1) });
        let replies = worker.replies(3);
        for job in [reading, writing, queued] {
            assert_eq!(replies[&job], Err(Failure::Cancelled));
        }
        // A write that runs long, so it moved from its reader.
        let moved = worker.endless_write(2, "moved");
        worker.send(&Request::Cancel { target: moved });
        assert_eq!(worker.result(moved), Err(Failure::Cancelled));
        assert_eq!(worker.rows(), 0);
        worker.endless(3, "eof");
        ends_at_eof(worker, true);
    }

    #[test]
    fn many_long_reads_of_one_service_leave_a_reader_for_another() {
        let mut worker = Worker::open();
        write(
            &worker.control,
            &worker::Request::Enroll {
                sequence: number(2),
                name: "other".to_owned().try_into().unwrap(),
                secret: "2".repeat(64).try_into().unwrap(),
                title: None,
                description: None,
            },
        );
        let worker::Reply::Accepted { service, .. } = read(&mut worker.control) else {
            panic!("expected acceptance")
        };
        for peer in 1..=100 {
            let sql = format!("{ENDLESS} /* many {peer} */");
            worker.run(peer, statement(&sql));
        }
        let first = std::mem::replace(&mut worker.actor, service);
        let job = worker.run(200, statement("SELECT 1"));
        assert!(worker.result(job).is_ok());
        worker.actor = first;
        ends_at_eof(worker, true);
    }

    /// Counts to `$1`: one text for a short read and for one that only a cancel ends.
    fn counting(name: &str, to: i64) -> Operation {
        Operation::Execute {
            statement: Statement {
                sql: counting_sql(name),
                params: vec![Cell::Integer {
                    value: to.to_string().try_into().unwrap(),
                }],
            },
        }
    }

    fn counting_sql(name: &str) -> String {
        format!(
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < $1) SELECT count(*) AS n FROM c /* {name} */"
        )
    }

    impl Worker {
        /// Runs the short form once, so that the link knows that the text reads.
        fn learn(&mut self, name: &str) {
            let job = self.run(1, counting(name, 1));
            assert!(self.result(job).is_ok());
            super::super::probe::wait(&counting_sql(name));
        }
    }

    #[test]
    fn known_reads_of_one_connection_run_at_the_same_time() {
        let mut worker = Worker::open();
        worker.learn("together");
        // The last reader is for another service.
        let readers = std::thread::available_parallelism().map_or(6, |count| count.get().max(6));
        let together = 8.min(readers - 1);
        let jobs: Vec<_> = (0..8)
            .map(|_| worker.run(1, counting("together", i64::MAX)))
            .collect();
        super::super::probe::wait_for(&counting_sql("together"), together);
        for job in &jobs {
            worker.send(&Request::Cancel { target: *job });
        }
        let replies = worker.replies(8);
        assert!(
            jobs.iter()
                .all(|job| replies[job] == Err(Failure::Cancelled))
        );
        worker.close();
    }

    #[test]
    fn a_long_known_read_holds_back_nothing_on_its_connection() {
        let mut worker = Worker::open();
        worker.learn("alone");
        let long = worker.run(1, counting("alone", i64::MAX));
        super::super::probe::wait(&counting_sql("alone"));
        let short = worker.run(1, counting("alone", 1));
        assert!(worker.result(short).is_ok());
        let write = worker.run(1, insert(1));
        assert!(worker.result(write).is_ok());
        let read = worker.run(1, statement(ITEMS));
        assert_eq!(rows_of(worker.result(read)), 1);
        worker.send(&Request::Cancel { target: long });
        assert_eq!(worker.result(long), Err(Failure::Cancelled));
        worker.close();
    }

    #[test]
    fn the_first_run_of_a_long_read_holds_back_nothing_on_its_connection() {
        let mut worker = Worker::open();
        let long = worker.run(1, counting("unknown", i64::MAX));
        super::super::probe::wait(&counting_sql("unknown"));
        let short = worker.run(1, statement(ITEMS));
        assert_eq!(rows_of(worker.result(short)), 0);
        let write = worker.run(1, insert(1));
        assert!(worker.result(write).is_ok());
        let batched = worker.run(1, batch(&[ITEMS, ITEMS]));
        assert!(worker.result(batched).is_ok());
        worker.send(&Request::Cancel { target: long });
        assert_eq!(worker.result(long), Err(Failure::Cancelled));
        worker.close();
    }

    #[test]
    fn a_failed_unknown_statement_releases_the_requests_behind_it() {
        let mut worker = Worker::open();
        // The first one fails in the prepare. The check of the tables refuses the second
        // one, after the report that it only reads.
        for failing in [
            r#"SELECT nope FROM "example.item""#,
            "SELECT 'koapp_private' FROM json_each('[]')",
        ] {
            let failed = worker.run(1, statement(failing));
            let read = worker.run(1, statement(ITEMS));
            let write = worker.run(1, batch(&[ITEMS, "DELETE FROM \"example.item\""]));
            let replies = worker.replies(3);
            assert!(replies[&failed].is_err(), "{failing}");
            assert!(
                replies[&read].is_ok() && replies[&write].is_ok(),
                "{failing}"
            );
        }
        worker.close();
    }

    /// What the three functions of the connection give between the writes of a batch.
    fn counted(table: &str) -> Vec<String> {
        const COUNTERS: &str = "SELECT CAST(changes() AS TEXT) AS c, \
            CAST(last_insert_rowid() AS TEXT) AS r, CAST(total_changes() AS TEXT) AS t";
        let row = |n: u32| format!("INSERT INTO {table} VALUES ('{}')", id_of(n));
        vec![
            row(1),
            COUNTERS.to_owned(),
            row(2),
            row(3),
            format!("UPDATE {table} SET id = id WHERE id = 'none'"),
            COUNTERS.to_owned(),
            format!("SELECT id FROM {table}"),
            format!("DELETE FROM {table} WHERE id <> '{}'", id_of(1)),
            COUNTERS.to_owned(),
        ]
    }

    #[test]
    fn a_batch_counts_like_a_plain_connection_with_and_without_a_watch() {
        let plain = rusqlite::Connection::open_in_memory().unwrap();
        plain
            .execute_batch("CREATE TABLE item (id TEXT PRIMARY KEY)")
            .unwrap();
        let mut expected = Vec::new();
        for sql in counted("item") {
            let mut prepared = plain.prepare(&sql).unwrap();
            if prepared.column_count() == 3 {
                let row = |row: &rusqlite::Row<'_>| {
                    let number = |at| row.get::<_, String>(at).map(|n| n.parse::<i64>().unwrap());
                    Ok([number(0)?, number(1)?, number(2)?])
                };
                expected.push(prepared.query_row([], row).unwrap());
            } else {
                let mut rows = prepared.raw_query();
                while rows.next().unwrap().is_some() {}
            }
        }
        for watched in [false, true] {
            let mut worker = Worker::open();
            if watched {
                worker.watch(9);
            }
            let sql = counted(r#""example.item""#);
            let sql: Vec<_> = sql.iter().map(String::as_str).collect();
            let job = worker.run(1, batch(&sql));
            let outcome = worker.result(job);
            let Ok(Outcome::Batch { results }) = outcome else {
                panic!("{outcome:?}")
            };
            let found: Vec<[i64; 3]> = results
                .iter()
                .filter(|result| result.columns.len() == 3)
                .map(|result| {
                    std::array::from_fn(|at| match &result.rows[0].0[at] {
                        Cell::Text { value } => value.parse().unwrap(),
                        cell => panic!("{cell:?}"),
                    })
                })
                .collect();
            // total_changes() counts from the start of the connection.
            let difference = |all: &[[i64; 3]]| -> Vec<[i64; 3]> {
                all.iter()
                    .map(|[c, r, t]| [*c, *r, t.saturating_sub(all[0][2])])
                    .collect()
            };
            assert_eq!(
                difference(&found),
                difference(&expected),
                "watch: {watched}"
            );
            worker.close();
        }
    }

    #[test]
    fn counters_outside_their_scope_are_refused_wherever_the_job_runs() {
        let mut worker = Worker::open();
        for single in ["changes", "total_changes", "last_insert_rowid"] {
            let job = worker.run(1, statement(&format!("SELECT {single}()")));
            assert!(worker.result(job).is_err(), "{single}");
        }
        // Before a write, on a reader and then on the storage thread.
        let write = format!(r#"INSERT INTO "example.item" VALUES ('{}')"#, id_of(1));
        let job = worker.run(1, batch(&["SELECT changes()", &write]));
        assert!(worker.result(job).is_err());
        assert_eq!(worker.rows(), 0);
        let job = worker.run(1, statement(&write));
        assert!(worker.result(job).is_ok());
        let job = worker.run(1, batch(&["SELECT last_insert_rowid()", &write]));
        assert!(worker.result(job).is_err());
        let job = worker.run(1, batch(&["SELECT total_changes()"]));
        assert!(worker.result(job).is_ok());
        worker.close();
    }

    #[test]
    fn writes_with_reads_beside_them_keep_the_wal_small() {
        let project = Project::new();
        let limits = checkpoint::Limits {
            due: 32,
            urgent: 64,
            force: 256,
            ..checkpoint::Limits::default()
        };
        checkpoint::injected::set(project.state(), limits);
        let mut worker = Worker::start(project);
        worker.learn("beside");
        for n in 0..300 {
            let read = worker.run(2, counting("beside", 1000));
            let write = worker.run(1, insert(n));
            let replies = worker.replies(2);
            assert!(replies[&read].is_ok() && replies[&write].is_ok());
        }
        let size = std::fs::metadata(worker.project.state().join("db-wal"))
            .unwrap()
            .len();
        // Each insert writes at least two pages, so without a restart it has 600.
        assert!(size < 200 * 4120, "{size}");
        worker.close();
    }

    #[test]
    fn a_reader_without_descriptors_gives_busy_and_the_worker_continues() {
        let mut worker = Worker::open();
        super::super::read::injected::fail_open(worker.project.state(), libc::EMFILE);
        let job = worker.run(1, statement(ITEMS));
        assert_eq!(worker.result(job), Err(Failure::Busy));
        assert_eq!(worker.rows(), 0);
        worker.close();
    }

    #[test]
    fn a_queued_read_is_cancelled_while_the_others_run() {
        let mut worker = Worker::open();
        worker.learn("queued");
        // One service takes all readers but the last.
        let readers = std::thread::available_parallelism().map_or(6, |count| count.get().max(6));
        let running: Vec<_> = (1..readers)
            .map(|peer| worker.run(peer as u64, counting("queued", i64::MAX)))
            .collect();
        super::super::probe::wait_for(&counting_sql("queued"), readers - 1);
        let queued = worker.run(500, counting("queued", 1));
        worker.send(&Request::Cancel { target: queued });
        assert_eq!(worker.result(queued), Err(Failure::Cancelled));
        for job in &running {
            worker.send(&Request::Cancel { target: *job });
        }
        worker.replies(running.len());
        worker.close();
    }

    /// Runs `test` of this module alone in a new process of the test program.
    fn alone(test: &str) {
        use std::io::Read as _;
        use std::os::unix::ffi::OsStrExt;

        use ko_sys::pid::{Exit, Waited};

        let program = std::env::current_exe().unwrap();
        let module = module_path!().split_once("::").unwrap().1;
        let name = format!("{module}::{test}");
        let env: Vec<Vec<u8>> = std::env::vars_os()
            .chain([(ALONE.into(), test.into())])
            .map(|(key, value)| [key.as_bytes(), b"=", value.as_bytes()].concat())
            .collect();
        let (mut output, input) = std::io::pipe().unwrap();
        let child = ko_sys::spawn::program(
            &program,
            &[&name, "--exact", "--nocapture"],
            &[(input.as_fd(), 1)],
            ko_sys::spawn::Env::Only(&env),
            None,
        )
        .unwrap();
        drop(input);
        let (done, text) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut text = String::new();
            output.read_to_string(&mut text).map(|_| done.send(text))
        });
        let deadline = Duration::from_secs(60);
        let text = text.recv_timeout(deadline).unwrap();
        let start = std::time::Instant::now();
        let status = loop {
            match child.try_wait().unwrap() {
                Waited::Running if start.elapsed() < deadline => std::thread::yield_now(),
                status => break status,
            }
        };
        assert_eq!(status, Waited::Ended(Exit::Exited(0)), "{text}");
        assert!(text.contains("1 passed"), "{text}");
    }

    const ALONE: &str = "KOAPP_TEST_ALONE";

    fn descriptors() -> usize {
        std::fs::read_dir("/dev/fd").unwrap().count()
    }

    #[test]
    fn no_read_thread_connection_or_descriptor_is_left_after_close() {
        const NAME: &str = "no_read_thread_connection_or_descriptor_is_left_after_close";
        // Other tests of this process open and close descriptors at any time.
        if std::env::var(ALONE).as_deref() != Ok(NAME) {
            return alone(NAME);
        }
        let run = || {
            let project = Project::new();
            let state = project.state();
            let before = descriptors();
            let mut worker = Worker::start(project);
            worker.learn("left");
            let jobs: Vec<_> = (1..=8)
                .map(|peer| worker.run(peer, counting("left", 10_000)))
                .collect();
            worker.replies(jobs.len());
            assert!(super::super::read::injected::holds_files(&state));
            assert!(descriptors() > before);
            write(&worker.control, &worker::Request::Close {});
            // A read connection that is still open would make the close of the database fail.
            assert_eq!(
                read::<worker::Reply>(&mut worker.control),
                worker::Reply::Closed {}
            );
            worker.thread.take().unwrap().join().unwrap().unwrap();
            assert!(!super::super::read::injected::holds_files(&state));
            let Worker {
                project,
                control,
                data,
                ..
            } = worker;
            drop((control, data));
            let after = descriptors();
            drop(project);
            (before, after)
        };
        // The first run opens what the process keeps.
        run();
        let (before, after) = run();
        assert_eq!(after, before);
    }

    #[test]
    fn close_rolls_back_an_active_transaction() {
        let mut worker = Worker::open();
        let key = NonZeroU64::MIN;
        let actor = worker.actor.clone();
        let Operation::Execute { statement } = insert(1) else {
            panic!("expected a statement")
        };
        for op in [
            TxOp::Begin { read_only: false },
            TxOp::Execute {
                actor,
                command: crate::storage::worker::data::Command::Statement(statement),
            },
        ] {
            worker.sequence += 1;
            let sequence = number(worker.sequence);
            worker.send(&Request::PrepareTx { sequence, key, op });
            worker.send(&Request::Go { sequence });
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::TxResult { .. }
            ));
        }
        write(&worker.control, &worker::Request::Close {});
        assert_eq!(
            read::<worker::Reply>(&mut worker.control),
            worker::Reply::Closed {}
        );
        worker.thread.take().unwrap().join().unwrap().unwrap();
        let db = rusqlite::Connection::open(worker.project.state().join("db")).unwrap();
        let rows: i64 = db
            .query_row(r#"SELECT count(*) FROM "example.item""#, [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn a_fatal_sql_error_ends_the_worker() {
        let mut worker = Worker::open();
        let db = rusqlite::Connection::open(worker.project.state().join("db")).unwrap();
        db.execute_batch("DELETE FROM koapp_database").unwrap();
        drop(db);
        worker.run(1, statement("SELECT 1"));
        let error = worker.thread.take().unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn a_damaged_page_opens_and_ends_the_worker_at_the_read() {
        let mut worker = Worker::open();
        worker.run(1, insert(1));
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Result { .. }
        ));
        let project = worker.close();
        let path = project.state().join("db");
        let db = rusqlite::Connection::open(&path).unwrap();
        let (page, size): (usize, usize) = db
            .query_row(
                "SELECT rootpage, page_size FROM sqlite_schema, pragma_page_size
                 WHERE name = 'example.Item'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        drop(db);
        let mut bytes = std::fs::read(&path).unwrap();
        bytes[(page - 1) * size..page * size].fill(0xff);
        std::fs::write(&path, &bytes).unwrap();

        let mut worker = Worker::start(project);
        worker.run(1, statement(r#"SELECT * FROM "example.item""#));
        let error = worker.thread.take().unwrap().join().unwrap().unwrap_err();
        assert_eq!(
            error.to_string(),
            "database operation failed: DatabaseCorrupt"
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn a_panic_of_the_reader_of_a_run_ends_the_worker() {
        let mut worker = Worker::open();
        let sql = r#"SELECT id FROM "example.item" /* the reader panics */"#;
        hook::set(sql, |phase| {
            assert!(phase != hook::Phase::Answer, "the test panics");
        });
        worker.run(1, watched(sql));
        // The process ends, so no client waits for a live one.
        let error = worker.thread.take().unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.to_string(), "a read thread panicked");
    }

    #[test]
    fn a_panic_of_a_read_thread_ends_the_worker() {
        let mut worker = Worker::open();
        worker.run(1, statement(super::super::child::READ_PANIC));
        let error = worker.thread.take().unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.to_string(), "a read thread panicked");
    }

    #[test]
    fn a_sequence_cannot_be_used_again() {
        let mut worker = Worker::open();
        let sequence = worker.prepare(1, insert(1));
        worker.sequence -= 1;
        assert_eq!(worker.prepare(1, insert(2)), sequence);
        let error = worker.thread.take().unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    mod held {
        use ko_wire::protocol::tools::data::TableChange;

        use super::*;
        use crate::storage::injected::{self, Commit};
        use crate::storage::worker::data::Refused;

        const NOTE: &str = r#"INSERT INTO "example.note" VALUES ('a')"#;
        const NOTES: &str = r#"SELECT id FROM "example.note""#;

        fn with_source(mut worker: Worker) -> Worker {
            let definition = protocol::decode(br#"{"name":"Note","source":true,"schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"}},"required":["id"]}}"#).unwrap();
            let define = worker.run(1, Operation::Define { definition });
            assert!(worker.result(define).is_ok());
            worker
        }

        /// Reads the `Write` of the job, which then holds the lock.
        fn asked(worker: &mut Worker, job: NonZeroU64) -> TableChange {
            match read::<Reply>(&mut worker.data) {
                Reply::Write {
                    sequence, change, ..
                } if sequence == job => change,
                reply => panic!("{reply:?}"),
            }
        }

        fn held(worker: &mut Worker, peer: u64) -> NonZeroU64 {
            let job = worker.run(peer, statement(NOTE));
            assert_eq!(asked(worker, job).table, "Note");
            job
        }

        fn settle(worker: &Worker, sequence: NonZeroU64, refused: bool) {
            let refused = refused.then(|| Refused {
                kind: Failure::Refused,
                message: "no".to_owned().try_into().ok(),
            });
            worker.send(&Request::Settle { sequence, refused });
        }

        fn count(worker: &mut Worker, peer: u64) -> usize {
            let job = worker.run(peer, statement(NOTES));
            let Ok(Outcome::Executed { result }) = worker.result(job) else {
                panic!("expected rows")
            };
            result.rows.len()
        }

        #[test]
        fn reads_run_while_a_write_is_held_and_a_refusal_saves_nothing() {
            let mut worker = with_source(Worker::open());
            let watched = Statement {
                sql: NOTES.to_owned(),
                params: Vec::new(),
            };
            worker.run(3, Operation::Watch { statement: watched });
            let watch = worker.opened();
            let parked = worker.park(3, watch);
            let job = held(&mut worker, 1);
            assert_eq!(count(&mut worker, 1), 0);
            assert_eq!(count(&mut worker, 1), 0);
            let second = worker.run(2, insert(1));
            worker.ping();
            settle(&worker, job, true);
            let replies = worker.replies(2);
            assert_eq!(replies[&job], Err(Failure::Refused));
            assert!(replies[&second].is_ok(), "{replies:?}");
            // No watch event: the next reply is the pong.
            worker.ping();
            assert_eq!(count(&mut worker, 1), 0);
            let job = held(&mut worker, 1);
            settle(&worker, job, false);
            let replies = worker.replies(2);
            assert!(replies[&job].is_ok(), "{replies:?}");
            assert!(replies[&parked].is_ok(), "{replies:?}");
            worker.close();
        }

        #[test]
        fn a_cancel_and_a_retire_do_nothing_to_a_held_write() {
            let mut worker = with_source(Worker::open());
            let job = held(&mut worker, 1);
            worker.send(&Request::Cancel { target: job });
            worker.send(&Request::Retire { peer: number(1) });
            worker.ping();
            settle(&worker, job, false);
            assert!(worker.result(job).is_ok());
            assert_eq!(count(&mut worker, 2), 1);
            worker.close();
        }

        #[test]
        fn a_held_write_expires_only_when_another_job_waits() {
            let mut worker = with_source(Worker::impatient());
            let job = held(&mut worker, 1);
            worker.ping();
            settle(&worker, job, false);
            assert!(worker.result(job).is_ok());
            worker.run(1, statement(r#"DELETE FROM "example.note""#));
            let job = number(worker.sequence);
            asked(&mut worker, job);
            let waiter = worker.run(2, insert(1));
            let mut expired = false;
            for _ in 0..2 {
                match read::<Reply>(&mut worker.data) {
                    Reply::Error {
                        sequence,
                        kind,
                        message: Some(message),
                    } => {
                        assert_eq!((sequence, kind), (job, Failure::Expired));
                        assert_eq!(
                            message.as_ref(),
                            "the write took more than 10 seconds while other work waited; \
                             nothing is saved in the table"
                        );
                        expired = true;
                    }
                    Reply::Result { sequence, .. } => assert_eq!(sequence, waiter),
                    reply => panic!("{reply:?}"),
                }
            }
            assert!(expired);
            // The late answer is dropped.
            settle(&worker, job, false);
            worker.ping();
            assert_eq!(count(&mut worker, 2), 1);
            worker.close();
        }

        #[test]
        fn a_commit_which_is_busy_after_the_write_saves_nothing() {
            let mut worker = with_source(Worker::open());
            let job = held(&mut worker, 1);
            injected::set(&worker.project.state(), Commit::FullOpen);
            settle(&worker, job, false);
            assert_eq!(worker.result(job), Err(Failure::Busy));
            assert_eq!(count(&mut worker, 2), 0);
            worker.close();
        }

        #[test]
        fn a_commit_of_a_transaction_waits_for_the_source() {
            for refused in [false, true] {
                let mut worker = with_source(Worker::open());
                worker.tx(1, BEGIN).unwrap();
                worker.tx(1, worker.sql(NOTE)).unwrap();
                let commit = worker.send_tx(1, TxOp::Commit);
                asked(&mut worker, commit);
                assert_eq!(count(&mut worker, 2), 0);
                // The caller goes away: the write settles all the same.
                worker.send(&Request::Cancel { target: commit });
                worker.send(&Request::Retire { peer: number(1) });
                settle(&worker, commit, refused);
                let expected = if refused {
                    Err(Failure::Refused)
                } else {
                    Ok(None)
                };
                assert_eq!(worker.expect(commit), expected);
                assert_eq!(count(&mut worker, 2), usize::from(!refused));
                worker.close();
            }
        }
    }

    mod calls {
        use ko_wire::protocol::tools::data::{FunctionRows, Row};

        use super::*;
        use crate::storage::worker::data::Refused;

        const ITEM: &str = "item_00000000000000000001";

        /// The functions `names`, each with the column `id` and the `more` properties.
        fn functions(names: &[&str], more: &str) -> Operation {
            let functions = names
                .iter()
                .map(|name| {
                    let json = format!(
                        r#"{{"name":"{name}","args":[],"schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string"}}{more}}},"required":["id"]}}}}"#
                    );
                    protocol::decode(json.as_bytes()).unwrap()
                })
                .collect();
            Operation::Functions { functions }
        }

        /// The functions `example.ids()` and `example.more()`, and a source table `example.note`.
        fn with_function(mut worker: Worker) -> Worker {
            let note = br#"{"name":"Note","source":true,"schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"}},"required":["id"]}}"#;
            for op in [
                Operation::Define {
                    definition: protocol::decode(note).unwrap(),
                },
                functions(&["ids", "more"], ""),
            ] {
                let job = worker.run(1, op);
                assert!(worker.result(job).is_ok());
            }
            worker
        }

        fn insert(table: &str) -> Operation {
            statement(&format!(
                r#"INSERT INTO "{table}" SELECT id FROM "example.ids"()"#
            ))
        }

        fn select() -> Operation {
            statement(r#"SELECT id FROM "example.ids"()"#)
        }

        fn missed(worker: &mut Worker, job: NonZeroU64) {
            missed_of(worker, job, "ids");
        }

        fn missed_of(worker: &mut Worker, job: NonZeroU64, name: &str) {
            match read::<Reply>(&mut worker.data) {
                Reply::Call {
                    sequence, function, ..
                } if sequence == job => assert_eq!(function, name),
                reply => panic!("{reply:?}"),
            }
        }

        fn called(worker: &Worker, sequence: NonZeroU64, column: &str) {
            answer(worker, sequence, column, ITEM.to_owned());
        }

        fn answer(worker: &Worker, sequence: NonZeroU64, column: &str, value: String) {
            let rows = FunctionRows {
                columns: vec![column.to_owned()],
                rows: vec![Row(vec![Cell::Text { value }])],
            };
            worker.send(&Request::Called {
                sequence,
                answer: Ok(rows),
            });
        }

        fn count(worker: &mut Worker, table: &str) -> usize {
            let sql = format!(r#"SELECT id FROM "{table}""#);
            let job = worker.run(9, statement(&sql));
            let Ok(Outcome::Executed { result }) = worker.result(job) else {
                panic!("expected rows")
            };
            result.rows.len()
        }

        fn rows(result: Result<Outcome, Failure>) -> usize {
            let Ok(Outcome::Executed { result }) = result else {
                panic!("{result:?}")
            };
            result.rows.len()
        }

        const IDS: &str =
            r#"SELECT id FROM "example.ids"() UNION ALL SELECT id FROM "example.item""#;

        fn watched(sql: &str) -> Operation {
            let statement = Statement {
                sql: sql.to_owned(),
                params: Vec::new(),
            };
            Operation::Watch { statement }
        }

        /// The number of the call of a view, which the worker asks for in the name of the service.
        fn asked(worker: &mut Worker) -> NonZeroU64 {
            loop {
                match read::<Reply>(&mut worker.data) {
                    Reply::Parked { .. } => (),
                    Reply::Call {
                        sequence, caller, ..
                    } => {
                        assert_ne!(sequence.get() & WATCH_CALL, 0);
                        assert_eq!(caller, worker.actor);
                        break sequence;
                    }
                    reply => panic!("expected a call: {reply:?}"),
                }
            }
        }

        fn open_watch(worker: &mut Worker, peer: u64, sql: &str) -> (Watch, Version) {
            worker.run(peer, watched(sql));
            let call = asked(worker);
            called(worker, call, "id");
            worker.opened()
        }

        fn changed(worker: &mut Worker, peer: u64) {
            let functions = vec!["ids".to_owned()];
            let job = worker.run(peer, Operation::Changed { functions });
            assert!(matches!(worker.result(job), Ok(Outcome::Changed {})));
        }

        /// The number of the call which the worker stops, and the job which ends with that.
        fn stopped(worker: &mut Worker) -> (NonZeroU64, Option<(NonZeroU64, Failure)>) {
            let mut stopped = None;
            let mut ended = None;
            while stopped.is_none() {
                match read::<Reply>(&mut worker.data) {
                    Reply::StopCall { sequence } => stopped = Some(sequence),
                    Reply::Error { sequence, kind, .. } => ended = Some((sequence, kind)),
                    Reply::Result { .. } => (),
                    reply => panic!("{reply:?}"),
                }
            }
            (stopped.unwrap(), ended)
        }

        #[test]
        fn a_watch_asks_once_and_a_change_of_a_table_runs_it_with_the_kept_rows() {
            let mut worker = with_function(Worker::open());
            let opened = open_watch(&mut worker, 1, IDS);
            let next = worker.park(1, opened);
            let write = worker.run(2, super::insert(1));
            let replies = worker.replies(2);
            assert!(replies[&write].is_ok(), "{replies:?}");
            assert!(
                matches!(
                    replies[&next],
                    Ok(Outcome::Patch { .. } | Outcome::Reset { .. })
                ),
                "{replies:?}"
            );
            worker.ping();
            worker.close();
        }

        /// The text with which the job `sequence` fails, and whether the worker stops a call.
        fn ended(worker: &mut Worker, sequence: NonZeroU64, fetching: bool) -> String {
            let (mut text, mut stops) = (None, !fetching);
            while text.is_none() || !stops {
                match read::<Reply>(&mut worker.data) {
                    Reply::StopCall { .. } => stops = true,
                    Reply::Error {
                        sequence: failed,
                        message: Some(message),
                        ..
                    } if failed == sequence => text = Some(message.as_ref().to_owned()),
                    Reply::Result { .. } | Reply::Parked { .. } => (),
                    reply => panic!("{reply:?}"),
                }
            }
            text.unwrap()
        }

        /// `example.ids(of?)`, and then `to` in its place.
        fn watch_ends(to: Operation, fetching: bool, expected: &str) {
            let mut worker = with_function(Worker::open());
            let ids = br#"{"name":"ids","args":[{"name":"of","schema":{"type":"string"},"optional":true}],"schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"}},"required":["id"]}}"#;
            let functions = vec![protocol::decode(ids).unwrap()];
            let define = worker.run(1, Operation::Functions { functions });
            assert!(worker.result(define).is_ok());
            let sql = r#"SELECT id FROM "example.ids"('x')"#;
            let job = if fetching {
                let job = worker.run(1, watched(sql));
                asked(&mut worker);
                worker.run(2, to);
                job
            } else {
                let opened = open_watch(&mut worker, 1, sql);
                let job = worker.park(1, opened);
                worker.run(2, to);
                job
            };
            let text = ended(&mut worker, job, fetching);
            assert!(text.contains(expected), "{text}");
            worker.close();
        }

        #[test]
        fn a_watch_ends_when_its_function_or_an_argument_goes() {
            for fetching in [false, true] {
                watch_ends(functions(&[], ""), fetching, "no such table: example.ids");
                watch_ends(functions(&["ids"], ""), fetching, "too many arguments");
            }
        }

        #[test]
        fn equal_rows_send_nothing() {
            let mut worker = with_function(Worker::open());
            let opened = open_watch(&mut worker, 1, IDS);
            worker.park(1, opened);
            changed(&mut worker, 2);
            let call = asked(&mut worker);
            called(&worker, call, "id");
            worker.dispatched(IDS);
            worker.ping();
            worker.close();
        }

        #[test]
        fn while_a_call_waits_other_work_runs_and_each_end_of_the_view_stops_it() {
            let mut worker = with_function(Worker::open());
            for retire in [false, true] {
                let job = worker.run(1, watched(IDS));
                let call = asked(&mut worker);
                let write = worker.run(2, super::insert(u32::from(retire) + 1));
                assert!(worker.result(write).is_ok());
                assert_eq!(count(&mut worker, "example.item"), usize::from(retire) + 1);
                let db = rusqlite::Connection::open(worker.project.state().join("db")).unwrap();
                let busy: i64 = db
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                    .unwrap();
                assert_eq!(busy, 0);
                drop(db);
                worker.send(&if retire {
                    Request::Retire { peer: number(1) }
                } else {
                    Request::Cancel { target: job }
                });
                assert_eq!(
                    stopped(&mut worker),
                    (call, Some((job, Failure::Cancelled)))
                );
                // The late answer is dropped.
                called(&worker, call, "id");
                worker.ping();
            }
            let (watch, version) = open_watch(&mut worker, 3, IDS);
            changed(&mut worker, 4);
            worker.park(3, (watch, version));
            let call = asked(&mut worker);
            worker.run(3, Operation::Unwatch { watch });
            assert_eq!(stopped(&mut worker).0, call);
            called(&worker, call, "id");
            // The replies of the parked `Next` and of the `Unwatch` can still be there.
            worker.send(&Request::Ping {
                sequence: number(500),
            });
            loop {
                match read::<Reply>(&mut worker.data) {
                    Reply::Pong { .. } => break,
                    Reply::Result { .. } | Reply::Error { .. } => (),
                    reply => panic!("{reply:?}"),
                }
            }
            worker.close();
        }

        #[test]
        fn changed_passes_a_write_of_its_connection_which_waits_for_the_lock() {
            let mut worker = with_function(Worker::open());
            worker.tx(1, BEGIN).unwrap();
            let insert =
                worker.sql(r#"INSERT INTO "example.item" VALUES ('item_00000000000000000009')"#);
            worker.tx(1, insert).unwrap();
            let waits = worker.run(2, super::insert(1));
            changed(&mut worker, 2);
            worker.tx(1, TxOp::Commit).unwrap();
            assert!(worker.result(waits).is_ok());
            worker.close();
        }

        #[test]
        fn arguments_above_one_frame_fail_only_the_watch() {
            let mut worker = with_function(Worker::open());
            let big = br#"{"name":"big","args":[{"name":"a","schema":{"type":"string"},"optional":false},{"name":"b","schema":{"type":"string"},"optional":false},{"name":"c","schema":{"type":"string"},"optional":false}],"schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"}},"required":["id"]}}"#;
            let functions = vec![protocol::decode(big).unwrap()];
            let define = worker.run(1, Operation::Functions { functions });
            assert!(worker.result(define).is_ok());
            let statement = Statement {
                sql: r#"SELECT id FROM "example.big"($1, $1, $1)"#.to_owned(),
                params: vec![Cell::Text {
                    value: "\u{1}".repeat(950_000),
                }],
            };
            let job = worker.run(1, Operation::Watch { statement });
            loop {
                match read::<Reply>(&mut worker.data) {
                    Reply::Parked { .. } => (),
                    Reply::Error {
                        sequence,
                        kind: Failure::Refused,
                        message: Some(message),
                    } => {
                        assert_eq!(sequence, job);
                        assert!(message.as_ref().contains("larger than 15.9 MiB"));
                        break;
                    }
                    reply => panic!("{reply:?}"),
                }
            }
            worker.ping();
            worker.close();
        }

        #[test]
        fn the_kept_rows_of_watches_do_not_count_in_the_rows_of_jobs() {
            let mut worker = with_function(Worker::open());
            for peer in 1..=5 {
                let sql = format!(r#"SELECT count(*) FROM "example.ids"() /* {peer} */"#);
                worker.run(peer, watched(&sql));
                let call = asked(&mut worker);
                answer(&worker, call, "id", "x".repeat(15 << 20));
                worker.opened();
            }
            let job = worker.run(9, statement(r#"SELECT count(*) FROM "example.ids"()"#));
            missed(&mut worker, job);
            answer(&worker, job, "id", "x".repeat(15 << 20));
            assert_eq!(rows(worker.result(job)), 1);
            worker.close();
        }

        #[test]
        fn a_read_runs_again_with_its_rows_which_no_other_job_gets() {
            let mut worker = with_function(Worker::open());
            for _ in 0..2 {
                let job = worker.run(1, select());
                missed(&mut worker, job);
                let other = worker.run(2, select());
                missed(&mut worker, other);
                called(&worker, job, "id");
                assert_eq!(rows(worker.result(job)), 1);
                // The other job waits for its own answer.
                worker.ping();
                called(&worker, other, "id");
                assert_eq!(rows(worker.result(other)), 1);
            }
            worker.close();
        }

        #[test]
        fn a_write_runs_again_with_its_rows_and_replies_once() {
            let mut worker = with_function(Worker::open());
            let job = worker.run(1, insert("example.item"));
            missed(&mut worker, job);
            assert_eq!(count(&mut worker, "example.item"), 0);
            called(&worker, job, "id");
            assert!(worker.result(job).is_ok());
            worker.ping();
            assert_eq!(count(&mut worker, "example.item"), 1);
            worker.close();
        }

        #[test]
        fn a_source_write_holds_no_lock_while_it_waits_for_rows() {
            let mut worker = with_function(Worker::open());
            let job = worker.run(1, insert("example.note"));
            missed(&mut worker, job);
            let other = worker.run(2, super::insert(1));
            assert!(worker.result(other).is_ok());
            called(&worker, job, "id");
            assert!(matches!(
                read::<Reply>(&mut worker.data),
                Reply::Write { sequence, .. } if sequence == job
            ));
            worker.send(&Request::Settle {
                sequence: job,
                refused: None,
            });
            assert!(worker.result(job).is_ok());
            worker.ping();
            assert_eq!(count(&mut worker, "example.note"), 1);
            worker.close();
        }

        #[test]
        fn a_cancel_and_a_retire_end_a_job_which_waits_for_rows() {
            let mut worker = with_function(Worker::open());
            for retire in [false, true] {
                let job = worker.run(1, insert("example.item"));
                missed(&mut worker, job);
                worker.send(&if retire {
                    Request::Retire { peer: number(1) }
                } else {
                    Request::Cancel { target: job }
                });
                assert_eq!(worker.result(job), Err(Failure::Cancelled));
                // The late answer is dropped.
                called(&worker, job, "id");
                worker.ping();
                assert_eq!(count(&mut worker, "example.item"), 0);
            }
            worker.close();
        }

        #[test]
        fn a_refused_answer_and_rows_of_another_form_end_the_job_with_their_text() {
            let mut worker = with_function(Worker::open());
            let refused = |worker: &mut Worker, job, expected: &str| {
                let reply = read::<Reply>(&mut worker.data);
                let Reply::Error {
                    sequence,
                    kind: Failure::Refused,
                    message: Some(message),
                } = reply
                else {
                    panic!("{reply:?}")
                };
                assert_eq!((sequence, message.as_ref().as_str()), (job, expected));
            };
            let job = worker.run(1, select());
            missed(&mut worker, job);
            called(&worker, job, "other");
            let text = r#""example.ids" gave rows of another form than its output"#;
            refused(&mut worker, job, text);
            let job = worker.run(1, select());
            missed(&mut worker, job);
            worker.send(&Request::Called {
                sequence: job,
                answer: Err(Refused {
                    kind: Failure::Refused,
                    message: "no".to_owned().try_into().ok(),
                }),
            });
            refused(&mut worker, job, "no");
            worker.tx(1, BEGIN).unwrap();
            let Operation::Execute { statement } = select() else {
                panic!("expected a statement")
            };
            let op = TxOp::Execute {
                actor: worker.actor.clone(),
                command: crate::storage::worker::data::Command::Statement(statement),
            };
            let job = worker.send_tx(1, op);
            let text = r#""example.ids" cannot run in a transaction; read it before transact()"#;
            refused(&mut worker, job, text);
            worker.close();
        }

        const BOTH: &str = r#"SELECT count(*) FROM (SELECT id FROM "example.ids"() UNION ALL SELECT id FROM "example.more"())"#;

        #[test]
        fn a_job_asks_for_one_call_after_the_other_also_in_a_batch() {
            let mut worker = with_function(Worker::open());
            let job = worker.run(1, statement(BOTH));
            missed(&mut worker, job);
            called(&worker, job, "id");
            missed_of(&mut worker, job, "more");
            called(&worker, job, "id");
            assert_eq!(rows(worker.result(job)), 1);
            let batched = batch(&[
                r#"SELECT id FROM "example.item""#,
                r#"SELECT id FROM "example.ids"()"#,
            ]);
            let job = worker.run(1, batched);
            missed(&mut worker, job);
            called(&worker, job, "id");
            let Ok(Outcome::Batch { results }) = worker.result(job) else {
                panic!("expected a batch")
            };
            assert_eq!(results[1].rows.len(), 1);
            worker.close();
        }

        #[test]
        fn other_work_runs_to_its_end_while_a_job_waits_for_rows() {
            let mut worker = with_function(Worker::open());
            let job = worker.run(1, insert("example.item"));
            missed(&mut worker, job);
            assert_eq!(count(&mut worker, "example.item"), 0);
            let other = worker.run(2, super::insert(2));
            assert!(worker.result(other).is_ok());
            let later = worker.run(1, super::insert(3));
            assert!(worker.result(later).is_ok());
            // No snapshot and no lock of the waiting job holds the checkpoint back.
            let db = rusqlite::Connection::open(worker.project.state().join("db")).unwrap();
            let busy: i64 = db
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                .unwrap();
            assert_eq!(busy, 0);
            drop(db);
            called(&worker, job, "id");
            assert!(worker.result(job).is_ok());
            assert_eq!(count(&mut worker, "example.item"), 3);
            worker.close();
        }

        #[test]
        fn rows_of_an_old_definition_cause_a_new_call_and_a_removed_function_is_gone() {
            let mut worker = with_function(Worker::open());
            let job = worker.run(1, select());
            missed(&mut worker, job);
            let more = r#","n":{"type":"integer"}"#;
            let define = worker.run(2, functions(&["ids"], more));
            assert!(worker.result(define).is_ok());
            called(&worker, job, "id");
            missed(&mut worker, job);
            let define = worker.run(2, functions(&[], ""));
            assert!(worker.result(define).is_ok());
            worker.send(&Request::Called {
                sequence: job,
                answer: Ok(FunctionRows {
                    columns: vec!["id".to_owned(), "n".to_owned()],
                    rows: Vec::new(),
                }),
            });
            let reply = read::<Reply>(&mut worker.data);
            let Reply::Error {
                sequence,
                message: Some(message),
                ..
            } = reply
            else {
                panic!("{reply:?}")
            };
            assert_eq!(sequence, job);
            assert!(
                message.as_ref().contains("no such table: example.ids"),
                "{message:?}"
            );
            worker.close();
        }

        /// Four jobs which hold 15 MiB each and wait for their second call.
        fn fill(worker: &mut Worker) -> Vec<(u64, NonZeroU64)> {
            (1..=4)
                .map(|peer| {
                    let job = worker.run(peer, statement(BOTH));
                    missed(worker, job);
                    answer(worker, job, "id", "x".repeat(15 << 20));
                    missed_of(worker, job, "more");
                    (peer, job)
                })
                .collect()
        }

        #[test]
        fn rows_above_64_mib_are_busy_and_each_end_of_a_job_frees_them() {
            let mut worker = with_function(Worker::open());
            for _ in 0..2 {
                // A job which did not free its rows would make the fourth busy.
                let jobs = fill(&mut worker);
                let fifth = worker.run(5, select());
                missed(&mut worker, fifth);
                answer(&worker, fifth, "id", "x".repeat(15 << 20));
                assert_eq!(worker.result(fifth), Err(Failure::Busy));
                let [(_, done), (_, failed), (_, cancelled), (peer, retired)] = jobs[..] else {
                    panic!("four jobs")
                };
                called(&worker, done, "id");
                assert_eq!(rows(worker.result(done)), 1);
                worker.send(&Request::Called {
                    sequence: failed,
                    answer: Err(Refused {
                        kind: Failure::Refused,
                        message: None,
                    }),
                });
                assert_eq!(worker.result(failed), Err(Failure::Refused));
                worker.send(&Request::Cancel { target: cancelled });
                assert_eq!(worker.result(cancelled), Err(Failure::Cancelled));
                worker.send(&Request::Retire { peer: number(peer) });
                assert_eq!(worker.result(retired), Err(Failure::Cancelled));
            }
            worker.close();
        }

        #[test]
        fn arguments_above_one_frame_refuse_the_job_and_end_nothing() {
            let mut worker = with_function(Worker::open());
            let args = ["a", "b", "c", "d"]
                .map(|name| {
                    format!(r#"{{"name":"{name}","schema":{{"type":"string"}},"optional":false}}"#)
                })
                .join(",");
            let big = format!(
                r#"{{"name":"big","args":[{args}],"schema":{{"type":"object","additionalProperties":false,"properties":{{"id":{{"type":"string"}}}},"required":["id"]}}}}"#
            );
            let functions = vec![protocol::decode(big.as_bytes()).unwrap()];
            let define = worker.run(1, Operation::Functions { functions });
            assert!(worker.result(define).is_ok());
            // The JSON of the arguments is 109 bytes and that of the four texts.
            let limit = 16 * 1024 * 1024 - 64 * 1024;
            let first = "\u{1}".repeat(900_000);
            let rest = limit - 109 - 3 * 6 * 900_000;
            for over in [0, 1] {
                let second = "\u{1}".repeat(rest / 6) + &"x".repeat(rest % 6 + over);
                let params = [&first, &second]
                    .map(|text| Cell::Text {
                        value: text.clone(),
                    })
                    .to_vec();
                let job = worker.run(
                    1,
                    Operation::Execute {
                        statement: Statement {
                            sql: r#"SELECT id FROM "example.big"($1, $1, $1, $2)"#.to_owned(),
                            params,
                        },
                    },
                );
                let reply = read::<Reply>(&mut worker.data);
                if over == 0 {
                    assert!(
                        matches!(&reply, Reply::Call { sequence, args, .. }
                            if *sequence == job && protocol::json(args).len() == limit),
                        "no call"
                    );
                    worker.send(&Request::Cancel { target: job });
                    assert_eq!(worker.result(job), Err(Failure::Cancelled));
                } else {
                    let Reply::Error {
                        sequence,
                        kind: Failure::Refused,
                        message: Some(message),
                    } = reply
                    else {
                        panic!("expected a refusal")
                    };
                    assert_eq!(sequence, job);
                    assert_eq!(
                        message.as_ref(),
                        r#"the arguments of "example.big" are larger than 15.9 MiB"#
                    );
                }
            }
            // Above the limit of a record: 18 MiB of arguments from less than 1 MiB.
            let params = vec![Cell::Text {
                value: "\u{1}".repeat(1_000_000),
            }];
            let sql = r#"SELECT id FROM "example.big"($1, $1, $1, '')"#.to_owned();
            let job = worker.run(
                1,
                Operation::Execute {
                    statement: Statement { sql, params },
                },
            );
            assert_eq!(worker.result(job), Err(Failure::Refused));
            assert_eq!(count(&mut worker, "example.item"), 0);
            worker.close();
        }
    }
}
