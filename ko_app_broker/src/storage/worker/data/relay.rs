#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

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

use ko_wire::protocol::tools::data::{Operation, Watch};

use super::child::{FromStorage, ToStorage, UNSENT, Work, error};
use super::frame::{Input, Output};
use super::known::Known;
use super::read::{self, Read, Readers};
use super::{Failure, Reply, Request, ToolOp, TxOp, invalid};
use crate::ipc::record;
use crate::storage::cancel::Cancel;
use crate::storage::checkpoint::{Gate, Gauge};
use crate::storage::worker::{self, schedule, threads::Outcome};
use schedule::{Cancelled, Kind, Lane, Owner, Schedule, Start};

/// Records that one turn reads from the data socket.
const RECORDS: usize = 64;
/// A data peer counts up from 1, so it never has this bit.
const KEY_PEER: u64 = 1 << 63;
const CONTROL_PEER: NonZeroU64 = NonZeroU64::MAX;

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
    /// The statement texts of the job.
    texts: Vec<String>,
    start: Instant,
    sequence: NonZeroU64,
    cancel: Cancel,
}

#[derive(Debug)]
struct Queued {
    order: NonZeroU64,
    transaction: bool,
    /// The peer and the watch of a `Next`.
    next: Option<(NonZeroU64, Watch)>,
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
    /// The jobs on read threads, by their order.
    reading: BTreeMap<NonZeroU64, Reading>,
    gauge: Arc<Gauge>,
    gate: Gate,
    known: Known,
    /// Unfinished transaction jobs of each key that are in the schedule.
    keys: BTreeMap<NonZeroU64, usize>,
    /// The peer of each queued rollback, by its order.
    rollbacks: BTreeMap<NonZeroU64, NonZeroU64>,
    parked: BTreeSet<NonZeroU64>,
    /// Stops the SQL that does not have the flag of its job.
    stop: Cancel,
}

impl<'a> Relay<'a> {
    pub(in crate::storage::worker) fn new(
        (control, data): (&'a UnixStream, &'a UnixStream),
        record_timeout: Duration,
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
            reading: BTreeMap::new(),
            gauge,
            gate: Gate::default(),
            known: Known::default(),
            order: 0,
            queued: BTreeMap::new(),
            running: None,
            keys: BTreeMap::new(),
            rollbacks: BTreeMap::new(),
            parked: BTreeSet::new(),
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
            poll.interest(control, Interest::of(true, !self.control_output.is_empty()));
            poll.interest(data, Interest::of(true, !self.output.is_empty()));
            let buffered = self.input.buffered().then_some(now);
            match [
                self.output_end,
                self.control_end,
                self.input.deadline(),
                buffered,
                self.gate.deadline(),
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
            Work::Tx {
                key,
                op: TxOp::Rollback,
                ..
            } if !self.keys.contains_key(key) => self.tell(ToStorage::Direct(work)),
            Work::Job { peer, .. } | Work::Tool { peer, .. } => {
                let peer = *peer;
                self.submit(peer, work)
            }
            Work::Tx { key, .. } => {
                let peer = NonZeroU64::new(key.get() | KEY_PEER).ok_or_else(invalid)?;
                self.submit(peer, work)
            }
            Work::Catalog(_) => Err(invalid()),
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

    fn kind(&mut self, work: &Work) -> Kind {
        match work {
            Work::Job {
                op: Operation::Execute { .. } | Operation::ExecuteBatch { .. },
                ..
            } => {
                // `None`: at least one text is not known, and none is known to write.
                let mut writes = Some(false);
                for text in texts(work) {
                    match self.known.writes(text) {
                        Some(true) => return Kind::Write,
                        Some(false) => (),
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
                op: ToolOp::Search { .. } | ToolOp::Describe { .. },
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
            Work::Job { actor, .. } | Work::Tool { actor, .. } => actor.name.as_ref().to_owned(),
            // These run on the storage thread, which has no turns.
            Work::Tx { .. } | Work::Catalog(_) => String::new(),
        };
        let owner = Owner { peer, service };
        if let Some((sequence, transaction)) = identity(&work) {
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
        if let Work::Tx { key, op, .. } = &work {
            let jobs = self.keys.entry(*key).or_default();
            *jobs = jobs.saturating_add(1);
            if matches!(op, TxOp::Rollback) {
                self.rollbacks.insert(order, peer);
            }
        }
        let kind = self.kind(&work);
        self.schedule
            .submit(order, owner, kind, work)
            .map_err(|_| invalid())
    }

    /// A job without `go` ends here. A transaction job with `go` runs to its end.
    fn cancel(&mut self, target: NonZeroU64) -> io::Result<()> {
        if self.prepared.remove(&target).is_some() {
            return self.refuse(target);
        }
        // Before `queued`: a `Next` can be parked while its job has no `Done` yet.
        if self.parked.contains(&target) {
            return self.tell(ToStorage::Cancel(target));
        }
        if let Some(queued) = self.queued.get(&target)
            && !queued.transaction
            && matches!(self.schedule.cancel(queued.order), Cancelled::Queued(_))
        {
            self.queued.remove(&target);
            self.refuse(target)?;
        }
        Ok(())
    }

    fn retire(&mut self, peer: NonZeroU64) -> io::Result<()> {
        let gone: Vec<_> = self
            .prepared
            .iter()
            .filter(|(_, work)| {
                matches!(work, Work::Job { peer: owner, .. } | Work::Tool { peer: owner, .. } if *owner == peer)
            })
            .map(|(sequence, _)| *sequence)
            .collect();
        for sequence in gone {
            self.prepared.remove(&sequence);
            self.refuse(sequence)?;
        }
        for (_, work) in self.schedule.retire(peer) {
            if let Some((sequence, _)) = identity(&work) {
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
                sequence: identity(&start.payload).map(|(sequence, _)| sequence),
                key: match &start.payload {
                    Work::Tx { key, .. } => Some(*key),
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
            self.readers
                .start(start.sequence, start.cancel, start.payload);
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
        let (sequence, _) = identity(&start.payload).ok_or_else(invalid)?;
        let reading = Reading {
            texts: texts(&start.payload).map(str::to_owned).collect(),
            start: Instant::now(),
            sequence,
            cancel: start.cancel.clone(),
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
        let output = match outcome {
            Outcome::Done(Read::Rows(output)) => {
                for text in &job.texts {
                    self.known.record(text, false);
                }
                output
            }
            Outcome::Done(Read::Failed(output)) => output,
            Outcome::Done(Read::Classified { work, reads }) if !job.cancel.is_cancelled() => {
                if reads {
                    for text in &job.texts {
                        self.known.record(text, false);
                    }
                }
                self.schedule.classified_read(order, work);
                return Ok(());
            }
            Outcome::Done(Read::Writes(work)) if !job.cancel.is_cancelled() => {
                // Which statement of a batch wrote is not known.
                if let [text] = job.texts.as_slice() {
                    self.known.record(text, true);
                }
                self.schedule.move_to_storage(order, work);
                return Ok(());
            }
            Outcome::Done(Read::Writes(_) | Read::Classified { .. }) => {
                error(job.sequence, Failure::Cancelled)?
            }
            Outcome::Done(Read::Fatal(error)) => return Err(error),
            Outcome::Open(error) if read::can_retry(&error) => read::refused(job.sequence)?,
            Outcome::Open(error) => return Err(error),
            Outcome::NoThread => read::refused(job.sequence)?,
            Outcome::Panicked => return Err(io::Error::other("a read thread panicked")),
            Outcome::Returned(..) => return Err(invalid()),
        };
        self.unsent.fetch_add(output.len(), Ordering::SeqCst);
        self.output.push_back(output);
        self.schedule.finish(order);
        self.queued.remove(&job.sequence);
        Ok(())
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
            FromStorage::Hold => {
                let oldest = self.reading.values().map(|job| job.start).min();
                self.gate.request(Instant::now(), oldest);
                if self.reading.is_empty() {
                    self.tell(ToStorage::ReadEnded)?;
                }
            }
            FromStorage::Release => self.gate.release(),
            FromStorage::Done => {
                let job = self.running.take().ok_or_else(invalid)?;
                self.schedule.finish(job.order);
                if let Some(sequence) = job.sequence {
                    self.queued.remove(&sequence);
                }
                if let Some(key) = job.key
                    && let Some(jobs) = self.keys.get_mut(&key)
                {
                    *jobs = jobs.saturating_sub(1);
                    if *jobs == 0 {
                        self.keys.remove(&key);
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
        let output = error(sequence, Failure::Cancelled)?;
        self.unsent.fetch_add(output.len(), Ordering::SeqCst);
        self.output.push_back(output);
        Ok(())
    }

    fn tell(&self, message: ToStorage) -> io::Result<()> {
        // A storage thread that ended also closes `replies`, which ends the loop.
        let _ = self.storage.send(message);
        Ok(())
    }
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

/// The protocol sequence of a job of the data socket, and whether it is a transaction job.
fn identity(work: &Work) -> Option<(NonZeroU64, bool)> {
    match work {
        Work::Job { sequence, .. } | Work::Tool { sequence, .. } => Some((*sequence, false)),
        Work::Tx { sequence, .. } => Some((*sequence, true)),
        Work::Catalog(_) => None,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::panic, clippy::arithmetic_side_effects)]

    use std::io::{BufRead, BufReader, Write};
    use std::net::Shutdown;
    use std::thread::JoinHandle;

    use ko_wire::protocol::{
        self,
        tools::{
            Service,
            data::{Cell, Outcome, RowCount, Statement, Version},
        },
    };
    use serde::{Serialize, de::DeserializeOwned};

    use super::*;
    use crate::storage::checkpoint;
    use crate::storage::tests::{Project, start_worker};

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
        format!(r#"INSERT INTO "example.item" VALUES ('00000000-0000-4000-8000-{n:012}')"#)
    }

    fn insert(n: u32) -> Operation {
        statement(&insert_sql(n))
    }

    impl Worker {
        fn open() -> Self {
            Self::start(Project::new())
        }

        fn start(project: Project) -> Self {
            let (control, data, thread) =
                start_worker(project.session_lock(), Duration::from_secs(5));
            data.set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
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
            let definition = protocol::decode(br#"{"name":"Item","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","format":"uuid"}},"required":["id"]}}"#).unwrap();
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
            let Reply::Result {
                outcome: Outcome::Reset { watch, version, .. },
                ..
            } = read(&mut self.data)
            else {
                panic!("expected a watch")
            };
            (watch, version)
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
            assert!(matches!(
                read::<Reply>(&mut self.data),
                Reply::Pong { sequence } if sequence == number(500)
            ));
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
                    Reply::Error { sequence, kind } => (sequence, Err(kind)),
                    reply => panic!("{reply:?}"),
                })
                .collect()
        }

        fn result(&mut self, sequence: NonZeroU64) -> Result<Outcome, Failure> {
            self.replies(1).remove(&sequence).unwrap()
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
            Reply::Error { sequence, kind: Failure::Cancelled } if sequence == job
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
        // The registry permits 16 watches of a peer and 128 in all.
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
            Reply::Error { sequence, kind: Failure::Cancelled } if sequence == job
        ));
        assert_eq!(worker.rows(), 0);
        worker.close();
    }

    fn ends_fast_at_eof(mut worker: Worker, drop_data: bool) {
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
        assert!(start.elapsed() < Duration::from_millis(500));
    }

    #[test]
    fn eof_on_either_socket_stops_a_running_query() {
        for drop_data in [false, true] {
            let mut worker = Worker::open();
            worker.run(1, statement(ENDLESS));
            ends_fast_at_eof(worker, drop_data);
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
        for op in [TxOp::Begin, TxOp::Execute { actor, statement }] {
            worker.sequence += 1;
            let sequence = number(worker.sequence);
            worker.send(&Request::PrepareTx { sequence, key, op });
            worker.send(&Request::Go { sequence });
        }
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::TxResult { .. }
        ));
        ends_fast_at_eof(worker, true);
    }

    const SALES: &[u8] = br#"{"id":"00000000-0000-4000-8000-000000000001","name":"sales"}"#;

    #[test]
    fn a_job_starts_when_the_output_before_it_is_sent() {
        let (control, _control_peer) = UnixStream::pair().unwrap();
        let (data, peer) = UnixStream::pair().unwrap();
        control.set_nonblocking(true).unwrap();
        data.set_nonblocking(true).unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let (to_storage, inbox) = std::sync::mpsc::channel();
        let (to_link, replies) = std::sync::mpsc::channel();
        let wake = Arc::new(Wake::new().unwrap());
        let unsent = Arc::new(AtomicUsize::new(0));
        let mut relay = Relay::new(
            (&control, &data),
            Duration::from_secs(5),
            to_storage,
            replies,
            (Arc::clone(&wake), Arc::clone(&unsent)),
            Cancel::new(),
            (Readers::unused(Arc::clone(&wake)), Arc::default()),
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
            let ten = Duration::from_secs(10);
            assert!(matches!(
                inbox.recv_timeout(ten).unwrap(),
                ToStorage::Queued(..)
            ));
            let output = error(number(1), Failure::Cancelled).unwrap();
            unsent.fetch_add(output.len(), Ordering::SeqCst);
            to_link.send(FromStorage::Data(output)).unwrap();
            to_link.send(FromStorage::Done).unwrap();
            wake.wake();
            let started = std::iter::from_fn(|| inbox.recv_timeout(Duration::from_secs(1)).ok())
                .any(|message| matches!(message, ToStorage::Queued(..)));
            peer.get_ref().shutdown(Shutdown::Both).unwrap();
            let _ = link.join().unwrap();
            assert!(started);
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
        let reply = read::<Reply>(&mut worker.data);
        let Reply::Result {
            outcome: Outcome::Reset { watch, version, .. },
            ..
        } = reply
        else {
            panic!("expected a watch: {reply:?}")
        };
        worker.park(1, (watch, version));
        let write = worker.run(2, insert(1));
        assert!(matches!(
            read::<Reply>(&mut worker.data),
            Reply::Result { sequence, .. } if sequence == write
        ));
        ends_fast_at_eof(worker, true);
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
            Duration::from_secs(5),
            to_storage,
            replies,
            (Arc::clone(&wake), Arc::default()),
            Cancel::new(),
            (Readers::unused(Arc::clone(&wake)), Arc::default()),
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
                })
                .unwrap();
            let execute = TxOp::Execute {
                actor,
                statement: command,
            };
            for (sequence, op) in [(2, execute), (3, TxOp::Rollback)] {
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
            for _ in 0..3 {
                relay.dispatch().unwrap();
                if let Ok(ToStorage::Queued(work, _)) = inbox.try_recv() {
                    started.push(identity(&work).unwrap().0.get());
                    relay.reply(FromStorage::Done).unwrap();
                }
            }
            assert_eq!(started, [2, 3]);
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
        worker.ping();
        worker.send(&Request::Cancel { target: running });
        let mut cancelled = BTreeSet::new();
        let mut done = BTreeSet::new();
        for _ in 0..3 {
            match read::<Reply>(&mut worker.data) {
                Reply::Error {
                    sequence,
                    kind: Failure::Cancelled,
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
        let point =
            r#"SELECT id FROM "example.item" WHERE id = '00000000-0000-4000-8000-000000000001'"#;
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
        crate::storage::cancel::run(&plain, &Cancel::new(), || {
            time("one long read, plain connection with the handler");
        })
        .unwrap();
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

    const ITEMS: &str = r#"SELECT id FROM "example.item""#;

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
        format!("00000000-0000-4000-8000-{n:012}")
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
        let project = Project::new();
        // In place of the limit of 2 s that statements had. Only a watch has it now.
        super::super::job::injected::set(project.state(), Duration::from_millis(1));
        let mut worker = Worker::start(project);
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
        ends_fast_at_eof(worker, true);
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
        ends_fast_at_eof(worker, true);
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
        let readers = std::thread::available_parallelism().map_or(4, |count| count.get().max(4));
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
        let readers = std::thread::available_parallelism().map_or(4, |count| count.get().max(4));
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
        for op in [TxOp::Begin, TxOp::Execute { actor, statement }] {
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
                 WHERE name = 'example.item'",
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
}
