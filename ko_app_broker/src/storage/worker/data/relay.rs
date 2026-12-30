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
use super::{Failure, Reply, Request, TxOp, invalid};
use crate::ipc::record;
use crate::storage::cancel::Cancel;
use crate::storage::worker::{self, schedule};
use schedule::{Cancelled, Kind, Lane, Owner, Schedule};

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
    schedule: Schedule<(), Work>,
    order: u64,
    queued: BTreeMap<NonZeroU64, Queued>,
    running: Option<Running>,
    /// Unfinished transaction jobs of each key that are in the schedule.
    keys: BTreeMap<NonZeroU64, usize>,
    rollbacks: BTreeSet<NonZeroU64>,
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
        wake: Arc<Wake>,
        unsent: Arc<AtomicUsize>,
        stop: Cancel,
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
            schedule: Schedule::new(0),
            order: 0,
            queued: BTreeMap::new(),
            running: None,
            keys: BTreeMap::new(),
            rollbacks: BTreeSet::new(),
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
        result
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

    fn submit(&mut self, peer: NonZeroU64, work: Work) -> io::Result<()> {
        let order = self
            .order
            .checked_add(1)
            .and_then(NonZeroU64::new)
            .ok_or_else(invalid)?;
        self.order = order.get();
        let owner = Owner { peer, service: () };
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
                self.rollbacks.insert(order);
            }
        }
        self.schedule
            .submit(order, owner, Kind::Write, work)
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
        if self.running.is_some()
            || (self.unsent.load(Ordering::SeqCst) > self.limit && self.rollbacks.is_empty())
        {
            return Ok(());
        }
        let Some(start) = self.schedule.next(Lane::Storage) else {
            return Ok(());
        };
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
        self.tell(ToStorage::Queued(start.payload, start.cancel))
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
            data::{Outcome, Statement, Version},
        },
    };
    use serde::{Serialize, de::DeserializeOwned};

    use super::*;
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

    fn insert(n: u32) -> Operation {
        statement(&format!(
            r#"INSERT INTO "example.item" VALUES ('00000000-0000-4000-8000-{n:012}')"#
        ))
    }

    impl Worker {
        fn open() -> Self {
            let project = Project::new();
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

        fn close(mut self) {
            write(&self.control, &worker::Request::Close {});
            assert_eq!(
                read::<worker::Reply>(&mut self.control),
                worker::Reply::Closed {}
            );
            self.thread.take().unwrap().join().unwrap().unwrap();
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
            Arc::clone(&wake),
            Arc::clone(&unsent),
            Cancel::new(),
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
                        op: statement("SELECT 1"),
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

    #[test]
    fn an_unwatch_refuses_the_queued_next_of_its_watch() {
        let mut worker = Worker::open();
        let (watch, version) = worker.watch(1);
        let endless = format!("{ENDLESS} /* unwatch */");
        let running = worker.run(2, statement(&endless));
        worker.dispatched(&endless);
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
    fn a_sequence_cannot_be_used_again() {
        let mut worker = Worker::open();
        let sequence = worker.prepare(1, insert(1));
        worker.sequence -= 1;
        assert_eq!(worker.prepare(1, insert(2)), sequence);
        let error = worker.thread.take().unwrap().join().unwrap().unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }
}
