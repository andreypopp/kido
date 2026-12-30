#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::Connection;

#[cfg_attr(not(test), expect(dead_code, reason = "used by step 1c"))]
const STEPS: i32 = 1_000;

#[derive(Debug, Clone, Default)]
pub(in crate::storage) struct Cancel {
    set: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
}

impl Cancel {
    pub(in crate::storage) fn new() -> Self {
        Self::default()
    }

    pub(in crate::storage) fn cancel(&self) {
        self.set.store(true, Ordering::SeqCst);
    }

    pub(in crate::storage) fn is_cancelled(&self) -> bool {
        self.set.load(Ordering::SeqCst)
    }

    /// For a progress handler: whether it stops SQL, which `interrupted` then reports.
    pub(in crate::storage) fn stops(&self) -> bool {
        let stops = self.is_cancelled();
        if stops {
            self.stopped.store(true, Ordering::SeqCst);
        }
        stops
    }

    /// Whether a statement was stopped for this flag.
    pub(in crate::storage) fn interrupted(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }
}

#[cfg_attr(not(test), expect(dead_code, reason = "used by step 1c"))]
struct Handler<'a>(&'a Connection);

impl Drop for Handler<'_> {
    fn drop(&mut self) {
        self.0.progress_handler(0, None::<fn() -> bool>);
    }
}

#[cfg_attr(not(test), expect(dead_code, reason = "used by step 1c"))]
/// Stops the statements of `work` on `db` when `cancel` is set.
///
/// Do not run `COMMIT` in `work`. Check the flag, call `COMMIT` outside, then report its real
/// result.
pub(in crate::storage) fn run<T>(db: &Connection, cancel: &Cancel, work: impl FnOnce() -> T) -> T {
    let flag = cancel.clone();
    db.progress_handler(STEPS, Some(move || flag.stops()));
    let _handler = Handler(db);
    work()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::arithmetic_side_effects)]

    use std::io::Write;
    use std::thread;
    use std::time::{Duration, Instant};

    use rusqlite::{ErrorCode, Transaction, TransactionBehavior};

    use super::*;
    use crate::storage::tests::Project;

    const ENDLESS: &str =
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";

    fn database(project: &Project, rows: u32) -> Connection {
        let db = Connection::open(project.target().root.join("db")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t (n INTEGER, s TEXT)")
            .unwrap();
        db.execute(
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?1)
             INSERT INTO t SELECT x, hex(randomblob(16)) FROM c WHERE ?1 > 0",
            [rows],
        )
        .unwrap();
        db
    }

    fn interrupted<T: std::fmt::Debug>(result: rusqlite::Result<T>) {
        assert_eq!(
            result.unwrap_err().sqlite_error_code(),
            Some(ErrorCode::OperationInterrupted)
        );
    }

    /// Cancels from another thread after `after`. Returns the delay from the cancel to the return.
    fn cancel_during<T>(
        db: &Connection,
        after: Duration,
        work: impl FnOnce() -> rusqlite::Result<T>,
    ) -> Duration
    where
        T: std::fmt::Debug,
    {
        let cancel = Cancel::new();
        let other = cancel.clone();
        let canceller = thread::spawn(move || {
            thread::park_timeout(after);
            let at = Instant::now();
            other.cancel();
            at
        });
        let result = run(db, &cancel, work);
        let end = Instant::now();
        let at = canceller.join().unwrap();
        interrupted(result);
        end.saturating_duration_since(at)
    }

    fn report(work: &str, delay: Duration) {
        writeln!(std::io::stderr().lock(), "cancel delay, {work}: {delay:?}").unwrap();
    }

    fn count(db: &Connection, sql: &str) -> i64 {
        db.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    #[test]
    fn a_cancel_before_the_start_stops_at_once() {
        let project = Project::new();
        let db = database(&project, 0);
        let cancel = Cancel::new();
        cancel.cancel();
        let start = Instant::now();
        interrupted(run(&db, &cancel, || {
            db.query_row(ENDLESS, [], |row| row.get::<_, i64>(0))
        }));
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(count(&db, "SELECT 7"), 7);
    }

    #[test]
    fn another_thread_stops_an_endless_query() {
        let project = Project::new();
        let db = database(&project, 0);
        let delay = cancel_during(&db, Duration::from_millis(50), || {
            db.query_row(ENDLESS, [], |row| row.get::<_, i64>(0))
        });
        report("recursive CTE", delay);
        assert!(delay < Duration::from_secs(1));
    }

    #[test]
    fn a_panic_removes_the_handler() {
        let project = Project::new();
        let db = database(&project, 0);
        let cancel = Cancel::new();
        cancel.cancel();
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run(&db, &cancel, || panic!("expected"))
        }));
        assert!(panicked.is_err());
        let sum = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000)
                   SELECT count(*) FROM c";
        assert_eq!(count(&db, sum), 10_000);
    }

    #[test]
    fn a_cancelled_update_rolls_back() {
        let project = Project::new();
        let db = database(&project, 300_000);
        let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate).unwrap();
        let delay = cancel_during(&db, Duration::from_millis(20), || {
            loop {
                tx.execute("UPDATE t SET n = -n, s = hex(randomblob(16))", [])?;
            }
            #[allow(unreachable_code)]
            Ok::<(), rusqlite::Error>(())
        });
        report("UPDATE", delay);
        // SQLite itself ends the transaction when it interrupts a write.
        drop(tx);
        assert!(db.is_autocommit());
        assert_eq!(count(&db, "SELECT count(*) FROM t WHERE n <= 0"), 0);
        db.execute("UPDATE t SET n = n WHERE n = 1", []).unwrap();
    }

    #[test]
    fn a_cancelled_index_rolls_back() {
        let project = Project::new();
        let db = database(&project, 300_000);
        let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate).unwrap();
        let delay = cancel_during(&db, Duration::from_millis(30), || {
            tx.execute_batch("CREATE INDEX i ON t(s)")?;
            // A fast host builds the index before the cancel.
            tx.query_row(ENDLESS, [], |row| row.get::<_, i64>(0))
        });
        report("CREATE INDEX", delay);
        drop(tx);
        assert!(db.is_autocommit());
        assert_eq!(
            count(&db, "SELECT count(*) FROM sqlite_schema WHERE name = 'i'"),
            0
        );
        assert_eq!(count(&db, "SELECT count(*) FROM t"), 300_000);
    }
}
