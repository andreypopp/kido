#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

//! Only the storage thread checkpoints, between its jobs.

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use rusqlite::{Connection, ErrorCode, hooks::Wal};

thread_local! {
    /// The pages in the WAL after the last commit of this thread, and the number of commits.
    static WAL: Cell<(u32, u64)> = const { Cell::new((0, 0)) };
}

/// For each connection that writes. It replaces the automatic checkpoint of SQLite.
pub(super) fn watch(db: &mut Connection) -> rusqlite::Result<()> {
    fn committed(_: &mut Wal, pages: std::ffi::c_int) -> rusqlite::Result<()> {
        let pages = u32::try_from(pages).unwrap_or(0);
        WAL.with(|wal| wal.set((pages, wal.get().1.wrapping_add(1))));
        Ok(())
    }
    db.wal_hook(Some(committed))
}

/// What the link thread and the storage thread both see of the read threads.
#[derive(Debug, Default)]
pub(super) struct Gauge {
    /// The reads that run.
    pub(super) running: AtomicUsize,
    /// A job waits for the storage thread.
    pub(super) queued: AtomicBool,
    /// A checkpoint waits for a read, so the storage thread wants to know when one ends.
    pub(super) wanted: AtomicBool,
    /// The read transactions that have a snapshot.
    pub(super) snapshots: AtomicUsize,
    /// The WAL is so large that an idle read transaction ends.
    pub(super) large: AtomicBool,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Limits {
    /// Above this number of pages a checkpoint runs when no job waits.
    pub(super) due: u32,
    /// Above this number it also runs between two jobs.
    pub(super) urgent: u32,
    /// New reads wait for a `RESTART` above this number of pages.
    pub(super) force: u32,
    /// Above this number of pages an idle read transaction ends.
    pub(super) expire: u32,
    /// Above this number of pages the reads that seed plans stop.
    pub(super) stop: u32,
    /// The silence after which a transaction can end: the holder of the write lock while
    /// another job waits for it, or a read transaction while the WAL is large.
    pub(super) silence: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            due: 1000,
            // 64 MiB.
            urgent: 16 * 1024,
            // 256 MiB in pages of 4 KiB.
            force: 64 * 1024,
            expire: 64 * 1024,
            // 4 GiB.
            stop: 1024 * 1024,
            silence: Duration::from_secs(10),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Step {
    Nothing,
    /// The WAL starts again at its head.
    Restarted,
    /// A reader or a transaction keeps the WAL.
    Kept,
    /// As `Kept`, and new reads must wait.
    Hold,
}

#[derive(Debug, Default)]
pub(super) struct Checkpoint {
    limits: Limits,
    /// The commit count of the last attempt that did not restart.
    kept: Option<u64>,
}

impl Checkpoint {
    pub(super) fn new(limits: Limits) -> Self {
        Self { limits, kept: None }
    }

    /// Whether an attempt did not restart, so the end of a read can matter.
    pub(super) fn waits(&self) -> bool {
        self.kept.is_some()
    }

    /// Whether the WAL is so large that the reads that seed plans stop.
    pub(super) fn past_stop(&self) -> bool {
        WAL.get().0 > self.limits.stop
    }

    /// The next `run` tries again, also without a commit.
    pub(super) fn retry(&mut self) {
        self.kept = None;
    }

    /// Runs between jobs. It never waits for a lock.
    pub(super) fn run(
        &mut self,
        db: &Connection,
        transaction: bool,
        gauge: &Gauge,
    ) -> rusqlite::Result<Step> {
        let (pages, commits) = WAL.get();
        gauge
            .large
            .store(pages > self.limits.expire, Ordering::SeqCst);
        let limit = if gauge.queued.load(Ordering::SeqCst) {
            self.limits.urgent
        } else {
            self.limits.due
        };
        if pages <= limit || self.kept == Some(commits) {
            return Ok(Step::Nothing);
        }
        let alone = !transaction
            && gauge.running.load(Ordering::SeqCst) == 0
            && gauge.snapshots.load(Ordering::SeqCst) == 0;
        let sql = if alone {
            "PRAGMA wal_checkpoint(RESTART)"
        } else {
            "PRAGMA wal_checkpoint(PASSIVE)"
        };
        #[cfg(test)]
        injected::count(db.path(), |counts| {
            counts.attempts = counts.attempts.saturating_add(1)
        });
        let busy: rusqlite::Result<bool> = db.query_row(sql, [], |row| row.get(0));
        // A lock of a reader or a full disk keeps the WAL; a later attempt can succeed.
        let busy = match busy {
            Ok(busy) => busy,
            Err(error)
                if matches!(
                    error.sqlite_error_code(),
                    Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked | ErrorCode::DiskFull)
                ) =>
            {
                true
            }
            Err(error) => return Err(error),
        };
        if alone && !busy {
            WAL.set((0, commits));
            self.kept = None;
            gauge.large.store(false, Ordering::SeqCst);
            return Ok(Step::Restarted);
        }
        self.kept = Some(commits);
        // With no reader of this process, the next commit is the next time to try.
        Ok(if pages > self.limits.force && !transaction && !alone {
            #[cfg(test)]
            injected::count(db.path(), |counts| {
                counts.holds = counts.holds.saturating_add(1)
            });
            Step::Hold
        } else {
            Step::Kept
        })
    }
}

/// The limits of one worker of a test, by the state directory of its project.
#[cfg(test)]
pub(super) mod injected {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use super::Limits;

    static LIMITS: Mutex<BTreeMap<PathBuf, Limits>> = Mutex::new(BTreeMap::new());

    #[derive(Clone, Copy, Debug, Default)]
    pub(in crate::storage) struct Counts {
        pub(in crate::storage) attempts: usize,
        pub(in crate::storage) holds: usize,
    }

    static COUNTS: Mutex<BTreeMap<PathBuf, Counts>> = Mutex::new(BTreeMap::new());

    #[allow(clippy::unwrap_used, clippy::arithmetic_side_effects)]
    pub(super) fn count(database: Option<&str>, add: impl FnOnce(&mut Counts)) {
        if let Some(database) = database {
            add(COUNTS.lock().unwrap().entry(database.into()).or_default());
        }
    }

    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn counts(database: &Path) -> Counts {
        COUNTS
            .lock()
            .unwrap()
            .get(database)
            .copied()
            .unwrap_or_default()
    }

    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn set(state: PathBuf, limits: Limits) {
        LIMITS.lock().unwrap().insert(state, limits);
    }

    #[allow(clippy::unwrap_used)]
    pub(in crate::storage) fn take(state: &Path) -> Option<Limits> {
        LIMITS.lock().unwrap().remove(state)
    }
}

/// How the link holds new reads back for a `RESTART`.
#[derive(Debug)]
pub(super) struct Gate {
    limit: Duration,
    until: Option<Instant>,
}

impl Default for Gate {
    fn default() -> Self {
        Self::new(Duration::from_secs(1))
    }
}

impl Gate {
    pub(super) fn new(limit: Duration) -> Self {
        Self { limit, until: None }
    }

    /// The storage thread asks for a moment without readers. `oldest` is the start of the oldest
    /// running read: a read that is older than the limit holds nobody back.
    pub(super) fn request(&mut self, now: Instant, oldest: Option<Instant>) {
        let young = oldest.is_none_or(|start| now.saturating_duration_since(start) < self.limit);
        if self.until.is_none() && young {
            self.until = now.checked_add(self.limit);
        }
    }

    pub(super) fn release(&mut self) {
        self.until = None;
    }

    /// Whether a new read can start. A hold that is over ends here.
    pub(super) fn open(&mut self, now: Instant) -> bool {
        if self.until.is_some_and(|end| end <= now) {
            self.until = None;
        }
        self.until.is_none()
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        self.until
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::arithmetic_side_effects)]

    use std::fs;
    use std::path::Path;

    use super::*;
    use crate::storage::tests::Project;

    const SMALL: Limits = Limits {
        due: 8,
        urgent: 32,
        force: 64,
        expire: 64,
        silence: Duration::from_secs(10),
        stop: u32::MAX,
    };

    fn open(path: &Path) -> Connection {
        let mut db = Connection::open(path).unwrap();
        db.busy_timeout(Duration::ZERO).unwrap();
        db.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get::<_, String>(0))
            .unwrap();
        watch(&mut db).unwrap();
        db
    }

    fn write(db: &Connection) {
        db.execute("INSERT INTO t VALUES (randomblob(2000))", [])
            .unwrap();
    }

    fn database() -> (Project, Connection, Connection) {
        let project = Project::new();
        let path = project.target().root.join("db");
        let writer = open(&path);
        writer.execute_batch("CREATE TABLE t(x)").unwrap();
        let reader = Connection::open(&path).unwrap();
        (project, writer, reader)
    }

    fn count(db: &Connection) -> i64 {
        db.query_row("SELECT count(*) FROM t", [], |row| row.get(0))
            .unwrap()
    }

    fn gauge(running: usize) -> Gauge {
        let gauge = Gauge::default();
        gauge.running.store(running, Ordering::SeqCst);
        gauge
    }

    #[test]
    fn waiting_jobs_delay_a_checkpoint_to_the_upper_limit() {
        let (_project, writer, _reader) = database();
        let waiting = gauge(0);
        waiting.queued.store(true, Ordering::SeqCst);
        let mut checkpoint = Checkpoint::new(SMALL);
        for _ in 0..8 {
            write(&writer);
        }
        assert!(WAL.get().0 > SMALL.due && WAL.get().0 <= SMALL.urgent);
        assert_eq!(
            checkpoint.run(&writer, false, &waiting).unwrap(),
            Step::Nothing
        );
        for _ in 0..40 {
            write(&writer);
        }
        assert_eq!(
            checkpoint.run(&writer, false, &waiting).unwrap(),
            Step::Restarted
        );
        for _ in 0..8 {
            write(&writer);
        }
        waiting.queued.store(false, Ordering::SeqCst);
        assert_eq!(
            checkpoint.run(&writer, false, &waiting).unwrap(),
            Step::Restarted
        );
    }

    #[test]
    fn an_open_read_keeps_the_wal_and_its_end_permits_a_restart() {
        let (_project, writer, reader) = database();
        let readers = gauge(1);
        let mut checkpoint = Checkpoint::new(SMALL);
        reader.execute_batch("BEGIN").unwrap();
        count(&reader);
        for _ in 0..20 {
            write(&writer);
        }
        let start = Instant::now();
        assert_eq!(
            checkpoint.run(&writer, false, &readers).unwrap(),
            Step::Kept
        );
        assert!(start.elapsed() < Duration::from_millis(500));
        // Without a commit it does not try again.
        assert_eq!(
            checkpoint.run(&writer, false, &readers).unwrap(),
            Step::Nothing
        );
        for _ in 0..40 {
            write(&writer);
        }
        assert_eq!(
            checkpoint.run(&writer, false, &readers).unwrap(),
            Step::Hold
        );
        reader.execute_batch("COMMIT").unwrap();
        readers.running.store(0, Ordering::SeqCst);
        checkpoint.retry();
        assert_eq!(
            checkpoint.run(&writer, false, &readers).unwrap(),
            Step::Restarted
        );
    }

    // A reader that the gauge does not count, such as one of another process.
    #[test]
    fn an_unknown_reader_holds_no_read_back_and_no_attempt_repeats() {
        let (_project, writer, reader) = database();
        let mut checkpoint = Checkpoint::new(SMALL);
        reader.execute_batch("BEGIN").unwrap();
        count(&reader);
        for _ in 0..80 {
            write(&writer);
        }
        let readers = gauge(0);
        assert_eq!(
            checkpoint.run(&writer, false, &readers).unwrap(),
            Step::Kept
        );
        assert_eq!(
            checkpoint.run(&writer, false, &readers).unwrap(),
            Step::Nothing
        );
    }

    #[test]
    fn a_restarted_wal_is_not_large() {
        let (_project, writer, _reader) = database();
        let mut checkpoint = Checkpoint::new(Limits {
            due: 0,
            expire: 0,
            ..SMALL
        });
        write(&writer);
        let readers = gauge(0);
        assert_eq!(
            checkpoint.run(&writer, false, &readers).unwrap(),
            Step::Restarted
        );
        assert!(!readers.large.load(Ordering::SeqCst));
    }

    #[test]
    fn a_transaction_keeps_the_wal_and_holds_no_read() {
        let (_project, writer, _reader) = database();
        let mut checkpoint = Checkpoint::new(SMALL);
        for _ in 0..80 {
            write(&writer);
        }
        let readers = gauge(0);
        assert_eq!(checkpoint.run(&writer, true, &readers).unwrap(), Step::Kept);
    }

    #[test]
    fn the_wal_stays_bounded_with_short_reads() {
        let (project, writer, reader) = database();
        let readers = gauge(0);
        let mut checkpoint = Checkpoint::new(Limits {
            urgent: 500,
            due: 100,
            force: 1000,
            ..Limits::default()
        });
        writer.pragma_update(None, "synchronous", "OFF").unwrap();
        for n in 0..10_000 {
            write(&writer);
            if n % 7 == 0 {
                count(&reader);
            }
            checkpoint.run(&writer, false, &readers).unwrap();
        }
        let size = fs::metadata(project.target().root.join("db-wal"))
            .unwrap()
            .len();
        assert!(size < 2 * 100 * 4120, "{size}");
    }

    #[test]
    fn a_hold_ends_after_its_limit_and_an_old_read_holds_nobody() {
        let now = Instant::now();
        let second = Duration::from_secs(1);
        let mut gate = Gate::new(second);
        gate.request(now, Some(now - 2 * second));
        assert!(gate.open(now));
        gate.request(now, Some(now));
        assert!(!gate.open(now));
        // A second request does not extend the hold.
        gate.request(now + second / 2, None);
        assert!(gate.open(now + second));
        assert_eq!(gate.deadline(), None);
        gate.request(now, None);
        gate.release();
        assert!(gate.open(now));
    }
}

/// A benchmark, run by hand in a release build. Production uses variant A. B, a checkpoint on a
/// second thread, is only here: with writes back to back it is slower and its WAL grows more, and
/// this SQLite version does not permit it.
#[cfg(test)]
mod benchmark {
    #![allow(clippy::unwrap_used, clippy::arithmetic_side_effects)]

    use std::collections::VecDeque;
    use std::io::Write;
    use std::sync::mpsc;
    use std::thread;

    use super::*;
    use crate::storage::tests::Project;

    const COMMITS: usize = 20;
    const INSERT: &str =
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?1)
        INSERT INTO t SELECT hex(randomblob(16)), random(), hex(randomblob(50)) FROM c";

    #[derive(Clone, Copy, PartialEq)]
    enum Pace {
        AtOnce,
        Pauses,
        /// Each write is sent when a checkpoint starts.
        DuringCheckpoint,
    }

    #[derive(Default)]
    struct Times {
        commit: Vec<Duration>,
        wait: Vec<Duration>,
        checkpoint: Vec<Duration>,
        commit_beside: Vec<Duration>,
        pages: u32,
    }

    fn open(path: &std::path::Path) -> Connection {
        let mut db = Connection::open(path).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        db.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get::<_, String>(0))
            .unwrap();
        db.pragma_update(None, "synchronous", "FULL").unwrap();
        db.pragma_update(None, "cache_size", -16 * 1024).unwrap();
        watch(&mut db).unwrap();
        db
    }

    fn line(name: &str, times: &mut [Duration]) {
        times.sort();
        let (middle, last) = (times.get(times.len() / 2), times.last());
        writeln!(
            std::io::stderr(),
            "MEASURE   {name}: n {}, p50 {middle:?}, max {last:?}",
            times.len()
        )
        .unwrap();
    }

    fn run(second_thread: bool, pace: Pace) -> Times {
        let project = Project::new();
        let path = project.target().root.join("db");
        let db = open(&path);
        db.execute_batch(
            "CREATE TABLE t(id TEXT PRIMARY KEY, n INTEGER, v TEXT) WITHOUT ROWID;
             CREATE INDEX i ON t(n);",
        )
        .unwrap();
        db.execute(INSERT, [200_000]).unwrap();
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .unwrap();
        WAL.set((0, 0));
        let (jobs, inbox) = mpsc::channel::<Instant>();
        let (started, starts) = mpsc::channel::<()>();
        let (request, requests) = mpsc::sync_channel::<()>(1);
        let running = AtomicBool::new(false);
        let mut times = Times::default();
        thread::scope(|scope| {
            let running = &running;
            let other = started.clone();
            let path = &path;
            let passive = scope.spawn(move || {
                let db = open(path);
                let mut times = Vec::new();
                while requests.recv().is_ok() {
                    running.store(true, Ordering::SeqCst);
                    let _ = other.send(());
                    let start = Instant::now();
                    db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))
                        .unwrap();
                    times.push(start.elapsed());
                    running.store(false, Ordering::SeqCst);
                }
                times
            });
            scope.spawn(move || {
                for n in 0..COMMITS {
                    jobs.send(Instant::now()).unwrap();
                    match pace {
                        Pace::AtOnce => (),
                        Pace::Pauses => thread::sleep(Duration::from_millis(100)),
                        Pace::DuringCheckpoint if n + 1 < COMMITS => {
                            starts.recv_timeout(Duration::from_secs(30)).unwrap();
                        }
                        Pace::DuringCheckpoint => (),
                    }
                }
            });
            let mut queue = VecDeque::new();
            let mut checkpoint = Checkpoint::default();
            let gauge = Gauge::default();
            for _ in 0..COMMITS {
                let sent = queue.pop_front().unwrap_or_else(|| inbox.recv().unwrap());
                times.wait.push(sent.elapsed());
                let before = running.load(Ordering::SeqCst);
                let start = Instant::now();
                db.execute(INSERT, [512]).unwrap();
                let elapsed = start.elapsed();
                if before || running.load(Ordering::SeqCst) {
                    times.commit_beside.push(elapsed);
                } else {
                    times.commit.push(elapsed);
                }
                times.pages = times.pages.max(WAL.get().0);
                queue.extend(inbox.try_iter());
                gauge.queued.store(!queue.is_empty(), Ordering::SeqCst);
                let (pages, _) = WAL.get();
                let limits = Limits::default();
                let limit = if queue.is_empty() {
                    limits.due
                } else {
                    limits.urgent
                };
                if second_thread {
                    if pages > limit {
                        let _ = request.try_send(());
                    }
                } else if pages > limit {
                    let _ = started.send(());
                    let start = Instant::now();
                    checkpoint.run(&db, false, &gauge).unwrap();
                    times.checkpoint.push(start.elapsed());
                }
            }
            drop(request);
            let others = passive.join().unwrap();
            if second_thread {
                times.checkpoint = others;
            }
        });
        times
    }

    #[test]
    #[ignore = "a benchmark, run by hand in a release build"]
    fn checkpoint_variants() {
        for (variant, second_thread) in [("A, storage thread", false), ("B, second thread", true)] {
            for (name, pace) in [
                ("at once", Pace::AtOnce),
                ("pauses of 100 ms", Pace::Pauses),
                ("sent as a checkpoint starts", Pace::DuringCheckpoint),
            ] {
                let mut times = run(second_thread, pace);
                writeln!(
                    std::io::stderr(),
                    "MEASURE {variant}, {name}, largest WAL {} pages",
                    times.pages
                )
                .unwrap();
                line("commit", &mut times.commit);
                line("commit beside a checkpoint", &mut times.commit_beside);
                line("wait of a write", &mut times.wait);
                line("checkpoint", &mut times.checkpoint);
            }
        }
    }
}
