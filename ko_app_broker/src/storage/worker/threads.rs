#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::num::NonZeroU64;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use ko_sys::event::Wake;
use rusqlite::Connection;
use rusqlite::config::DbConfig;

use super::super::cancel::Cancel;

/// One job of a connection.
pub(in crate::storage::worker) type Task<R> = Box<dyn FnOnce(&mut Connection, &Cancel) -> R + Send>;

type Open = dyn Fn() -> io::Result<Connection> + Send + Sync;

enum Work<R> {
    Pooled(Task<R>),
    /// `None` opens the connection of the job.
    Owned(Option<Connection>, Task<R>),
}

#[derive(Debug)]
pub(in crate::storage::worker) enum Outcome<R> {
    Done(R),
    /// The result of `run_with`, with the connection of the job.
    Returned(R, Connection),
    Open(io::Error),
    /// No thread could start, and none runs.
    NoThread,
    Panicked,
}

struct Job<R> {
    id: NonZeroU64,
    cancel: Cancel,
    work: Work<R>,
}

struct State<R> {
    pending: VecDeque<Job<R>>,
    running: BTreeMap<NonZeroU64, Cancel>,
    results: VecDeque<(NonZeroU64, Outcome<R>)>,
    handles: Vec<JoinHandle<()>>,
    live: usize,
    idle: usize,
    stopping: bool,
    #[cfg(test)]
    fail_spawn: bool,
}

struct Shared<R> {
    open: Box<Open>,
    wake: Arc<Wake>,
    maximum: usize,
    timeout: Duration,
    state: Mutex<State<R>>,
    work: Condvar,
}

impl<R: Send + 'static> Shared<R> {
    fn lock(&self) -> MutexGuard<'_, State<R>> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn start(self: &Arc<Self>, state: &mut State<R>) {
        if state.stopping || state.pending.len() <= state.idle || state.live >= self.maximum {
            return;
        }
        state.handles.retain(|handle| !handle.is_finished());
        let shared = Arc::clone(self);
        let spawn = || {
            thread::Builder::new()
                .name("koapp-read".to_owned())
                .spawn(move || shared.serve())
        };
        #[cfg(test)]
        let spawn = || match state.fail_spawn {
            true => Err(io::ErrorKind::WouldBlock.into()),
            false => spawn(),
        };
        match spawn() {
            Ok(handle) => {
                state.live = state.live.saturating_add(1);
                state.handles.push(handle);
            }
            // With a live thread the job waits for it.
            Err(_) if state.live == 0 => {
                for job in std::mem::take(&mut state.pending) {
                    state.results.push_back((job.id, Outcome::NoThread));
                }
                self.wake.wake();
            }
            Err(_) => (),
        }
    }

    fn serve(self: Arc<Self>) {
        let mut db = None;
        let mut state = self.lock();
        while !state.stopping {
            let Some(job) = state.pending.pop_front() else {
                state.idle = state.idle.saturating_add(1);
                let (guard, wait) = self
                    .work
                    .wait_timeout_while(state, self.timeout, |state| {
                        state.pending.is_empty() && !state.stopping
                    })
                    .unwrap_or_else(PoisonError::into_inner);
                state = guard;
                state.idle = state.idle.saturating_sub(1);
                if wait.timed_out() && state.pending.is_empty() {
                    break;
                }
                continue;
            };
            state.running.insert(job.id, job.cancel.clone());
            drop(state);
            let outcome = self.perform(&mut db, job.work, &job.cancel);
            let panicked = matches!(outcome, Outcome::Panicked);
            if panicked {
                db = None;
            }
            state = self.lock();
            state.running.remove(&job.id);
            state.results.push_back((job.id, outcome));
            self.wake.wake();
            if panicked {
                break;
            }
        }
        // Close the connection before `live` allows another thread.
        drop(state);
        drop(db);
        let mut state = self.lock();
        state.live = state.live.saturating_sub(1);
        self.start(&mut state);
    }

    fn perform(&self, db: &mut Option<Connection>, work: Work<R>, cancel: &Cancel) -> Outcome<R> {
        catch_unwind(AssertUnwindSafe(|| match work {
            Work::Pooled(work) => {
                let db = match db {
                    Some(db) => db,
                    None => match self.connect() {
                        Ok(opened) => db.insert(opened),
                        Err(error) => return Outcome::Open(error),
                    },
                };
                Outcome::Done(work(db, cancel))
            }
            Work::Owned(own, work) => {
                let mut own = match own.map_or_else(|| self.connect(), Ok) {
                    Ok(own) => own,
                    Err(error) => return Outcome::Open(error),
                };
                let result = work(&mut own, cancel);
                Outcome::Returned(result, own)
            }
        }))
        .unwrap_or(Outcome::Panicked)
    }

    fn connect(&self) -> io::Result<Connection> {
        let db = (self.open)()?;
        // A checkpoint belongs to the storage thread.
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
            .map_err(io::Error::other)?;
        Ok(db)
    }
}

/// The pool of read connections. Each result calls `wake`.
pub(in crate::storage::worker) struct Threads<R: Send + 'static>(Arc<Shared<R>>);

impl<R: Send + 'static> std::fmt::Debug for Threads<R> {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Threads").finish_non_exhaustive()
    }
}

impl<R: Send + 'static> Threads<R> {
    pub(in crate::storage::worker) fn new(
        open: impl Fn() -> io::Result<Connection> + Send + Sync + 'static,
        wake: Arc<Wake>,
        maximum: usize,
        idle_timeout: Duration,
    ) -> Self {
        Self(Arc::new(Shared {
            open: Box::new(open),
            wake,
            maximum,
            timeout: idle_timeout,
            state: Mutex::new(State {
                pending: VecDeque::new(),
                running: BTreeMap::new(),
                results: VecDeque::new(),
                handles: Vec::new(),
                live: 0,
                idle: 0,
                stopping: false,
                #[cfg(test)]
                fail_spawn: false,
            }),
            work: Condvar::new(),
        }))
    }

    /// Runs `work` on a connection of the pool. `id` differs from the id of each unfinished job.
    pub(in crate::storage::worker) fn run(&self, id: NonZeroU64, cancel: Cancel, work: Task<R>) {
        self.submit(Job {
            id,
            cancel,
            work: Work::Pooled(work),
        });
    }

    /// Runs `work` on the connection of the job. A panic drops the connection.
    pub(super) fn run_with(
        &self,
        id: NonZeroU64,
        connection: Option<Connection>,
        cancel: Cancel,
        work: Task<R>,
    ) {
        self.submit(Job {
            id,
            cancel,
            work: Work::Owned(connection, work),
        });
    }

    pub(in crate::storage::worker) fn take(&self) -> Option<(NonZeroU64, Outcome<R>)> {
        self.0.lock().results.pop_front()
    }

    /// Cancels all jobs, joins all threads and closes all connections.
    pub(in crate::storage::worker) fn stop(self) -> io::Result<()> {
        self.halt()
    }

    fn halt(&self) -> io::Result<()> {
        let (pending, results, handles) = {
            let mut state = self.0.lock();
            state.stopping = true;
            state.running.values().for_each(Cancel::cancel);
            (
                std::mem::take(&mut state.pending),
                std::mem::take(&mut state.results),
                std::mem::take(&mut state.handles),
            )
        };
        self.0.work.notify_all();
        drop((pending, results));
        let mut joined = Ok(());
        for handle in handles {
            if handle.join().is_err() {
                joined = Err(io::Error::other("an SQL thread panicked"));
            }
        }
        // Jobs that ended after the flag can have returned a connection.
        self.0.lock().results.clear();
        joined
    }

    fn submit(&self, job: Job<R>) {
        let mut state = self.0.lock();
        state.pending.push_back(job);
        self.0.start(&mut state);
        drop(state);
        self.0.work.notify_one();
    }
}

impl<R: Send + 'static> Drop for Threads<R> {
    fn drop(&mut self) {
        let _ = self.halt();
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, clippy::panic)]

    use std::path::PathBuf;
    use std::sync::Barrier;
    use std::time::Instant;

    use ko_sys::event::{Events, Mode, Poll};

    use super::*;
    use crate::storage::cancel;
    use crate::storage::tests::Project;

    const WAIT: Duration = Duration::from_secs(5);

    struct Pool {
        threads: Threads<i64>,
        wake: Arc<Wake>,
    }

    fn id(n: u64) -> NonZeroU64 {
        NonZeroU64::new(n).unwrap()
    }

    fn path(project: &Project) -> PathBuf {
        project.target().root.join("db")
    }

    fn pool(path: PathBuf, idle: Duration) -> Pool {
        let wake = Arc::new(Wake::new().unwrap());
        let open = move || Connection::open(&path).map_err(io::Error::other);
        Pool {
            threads: Threads::new(open, Arc::clone(&wake), 2, idle),
            wake,
        }
    }

    impl Pool {
        fn result(&self) -> (NonZeroU64, Outcome<i64>) {
            let deadline = Instant::now() + WAIT;
            let mut poll = Poll::new();
            let mut events = Events::default();
            poll.watch(self.wake.fd(), ko_sys::event::Interest::Read);
            let timer = poll.timer();
            poll.start(timer, WAIT, None).unwrap();
            loop {
                self.wake.drain();
                if let Some(result) = self.threads.take() {
                    return result;
                }
                assert!(Instant::now() < deadline, "no result");
                poll.turn(Mode::Wait, &mut events).unwrap();
            }
        }

        fn done(&self) -> i64 {
            match self.result().1 {
                Outcome::Done(value) => value,
                other => panic!("{other:?}"),
            }
        }

        fn run(&self, n: u64, work: impl FnOnce(&mut Connection) -> i64 + Send + 'static) {
            self.threads
                .run(id(n), Cancel::new(), Box::new(move |db, _| work(db)));
        }
    }

    fn mark(db: &mut Connection) -> i64 {
        db.execute_batch("CREATE TEMP TABLE IF NOT EXISTS m (n); INSERT INTO m VALUES (1)")
            .unwrap();
        db.query_row("SELECT count(*) FROM m", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn two_long_works_run_at_the_same_time() {
        let project = Project::new();
        let pool = pool(path(&project), WAIT);
        let barrier = Arc::new(Barrier::new(3));
        for n in 1..=2 {
            let barrier = Arc::clone(&barrier);
            pool.run(n, move |_| {
                barrier.wait();
                1
            });
        }
        barrier.wait();
        assert_eq!(pool.done() + pool.done(), 2);
        pool.threads.stop().unwrap();
    }

    #[test]
    fn an_idle_thread_keeps_its_connection_until_its_end() {
        let project = Project::new();
        let pool = pool(path(&project), WAIT);
        pool.run(1, mark);
        assert_eq!(pool.done(), 1);
        pool.run(2, mark);
        assert_eq!(pool.done(), 2);
        assert_eq!(pool.threads.0.lock().handles.len(), 1);
        pool.threads.stop().unwrap();

        let short = self::pool(path(&project), Duration::from_millis(1));
        short.run(1, mark);
        assert_eq!(short.done(), 1);
        let deadline = Instant::now() + WAIT;
        while short.threads.0.lock().live != 0 {
            assert!(Instant::now() < deadline, "the thread does not end");
            thread::yield_now();
        }
        short.run(2, mark);
        assert_eq!(short.done(), 1);
        short.threads.stop().unwrap();
    }

    #[test]
    fn a_panic_drops_the_connection_and_the_pool_continues() {
        let project = Project::new();
        let pool = pool(path(&project), WAIT);
        pool.run(1, mark);
        assert_eq!(pool.done(), 1);
        pool.run(2, |_| panic!("expected"));
        assert!(matches!(pool.result(), (n, Outcome::Panicked) if n == id(2)));
        pool.run(3, mark);
        assert_eq!(pool.done(), 1);
        pool.threads.stop().unwrap();
    }

    #[test]
    fn a_failed_start_of_a_thread_is_the_result() {
        let project = Project::new();
        let pool = pool(path(&project), WAIT);
        pool.threads.0.lock().fail_spawn = true;
        pool.run(1, |_| 0);
        assert!(matches!(pool.result(), (n, Outcome::NoThread) if n == id(1)));
        pool.threads.0.lock().fail_spawn = false;
        pool.run(2, |_| 2);
        assert_eq!(pool.done(), 2);
        pool.threads.stop().unwrap();
    }

    #[test]
    fn an_open_failure_is_the_result() {
        let project = Project::new();
        let pool = pool(path(&project).join("absent/db"), WAIT);
        for n in 1..=3 {
            pool.run(n, |_| 0);
        }
        for _ in 1..=3 {
            assert!(matches!(
                pool.result().1,
                Outcome::Open(error) if error.kind() == io::ErrorKind::Other
            ));
        }
        pool.threads.stop().unwrap();
    }

    #[test]
    fn a_job_with_its_connection_gets_it_back() {
        let project = Project::new();
        let pool = pool(path(&project), WAIT);
        let mut db = Connection::open_in_memory().unwrap();
        for expected in 1..=2 {
            pool.threads
                .run_with(id(1), Some(db), Cancel::new(), Box::new(|db, _| mark(db)));
            db = match pool.result().1 {
                Outcome::Returned(value, db) => {
                    assert_eq!(value, expected);
                    db
                }
                other => panic!("{other:?}"),
            };
        }
        pool.threads.run_with(
            id(2),
            Some(db),
            Cancel::new(),
            Box::new(|_, _| panic!("expected")),
        );
        assert!(matches!(pool.result().1, Outcome::Panicked));
        pool.threads.stop().unwrap();
    }

    #[test]
    fn stop_ends_an_endless_query_and_does_not_checkpoint() {
        let project = Project::new();
        let file = path(&project);
        let writer = Connection::open(&file).unwrap();
        writer
            .set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
            .unwrap();
        writer
            .execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t (n); INSERT INTO t VALUES (1)")
            .unwrap();
        drop(writer);
        let wal = file.with_file_name("db-wal");
        let length = wal.metadata().unwrap().len();
        assert!(length > 0);

        let pool = pool(file, WAIT);
        let barrier = Arc::new(Barrier::new(2));
        let started = Arc::clone(&barrier);
        pool.threads.run(
            id(1),
            Cancel::new(),
            Box::new(move |db, flag| {
                let count: i64 = db
                    .query_row("SELECT count(*) FROM t", [], |row| row.get(0))
                    .unwrap();
                started.wait();
                cancel::run(db, flag, || {
                    let endless = "WITH RECURSIVE c(x) AS
                        (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";
                    db.query_row(endless, [], |row| row.get::<_, i64>(0))
                })
                .unwrap()
                .map_or(count, |_| -1)
            }),
        );
        barrier.wait();
        let start = Instant::now();
        pool.threads.stop().unwrap();
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(wal.metadata().unwrap().len(), length);
    }
}
