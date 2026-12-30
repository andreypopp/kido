//! Release benchmark of inserts with and without an index on the written table.
//! KO_IVM_SIDES_SIZE is the number of orders.

#![allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::fs::File;
use std::io::{self, Write as _};
use std::os::unix::fs::FileExt as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, params};

use super::bench::{Random, Stats, Time, size, timed};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Index {
    None,
    Customer,
    Covering,
}

#[derive(Debug, Clone, Copy)]
struct Setting {
    name: &'static str,
    cache_kib: i64,
    full: bool,
    autocheckpoint: u32,
    cold: bool,
    sequential_customer: bool,
    sequential_id: bool,
    /// Commits for each explicit checkpoint, if `autocheckpoint` is 0.
    checkpoint_every: usize,
}

const PRODUCTION: Setting = Setting {
    name: "production",
    cache_kib: 2000,
    full: true,
    autocheckpoint: 1000,
    cold: false,
    sequential_customer: false,
    sequential_id: false,
    checkpoint_every: 1,
};

const PLANNED: Setting = Setting {
    name: "planned",
    cache_kib: 256 * 1024,
    autocheckpoint: 0,
    ..PRODUCTION
};

fn say(line: std::fmt::Arguments<'_>) {
    let mut out = io::stdout().lock();
    writeln!(out, "{line}").unwrap();
    out.flush().unwrap();
}

struct Directory(PathBuf);

impl Drop for Directory {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.0));
    }
}

/// (salt, committed frames, written frames) of the current WAL.
fn wal(database: &Path) -> (u64, u64, u64) {
    let mut name = database.as_os_str().to_owned();
    name.push("-wal");
    let Ok(file) = File::open(PathBuf::from(name)) else {
        return (0, 0, 0);
    };
    let mut header = [0; 32];
    if file.read_exact_at(&mut header, 0).is_err() {
        return (0, 0, 0);
    }
    let word = |bytes: &[u8]| u32::from_be_bytes(bytes.try_into().unwrap());
    let page = u64::from(word(&header[8..12]));
    let salt = u64::from_be_bytes(header[16..24].try_into().unwrap());
    let (mut committed, mut written) = (0, 0);
    let mut frame = [0; 24];
    while file
        .read_exact_at(&mut frame, 32 + written * (24 + page))
        .is_ok()
        && u64::from_be_bytes(frame[8..16].try_into().unwrap()) == salt
    {
        written += 1;
        if word(&frame[4..8]) != 0 {
            committed = written;
        }
    }
    (salt, committed, written)
}

fn open(path: &Path, setting: Setting) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch(&format!(
        "PRAGMA cache_size = -{}; PRAGMA synchronous = {}; PRAGMA wal_autocheckpoint = {}; \
         PRAGMA fullfsync = 0; PRAGMA mmap_size = 0",
        setting.cache_kib,
        if setting.full { "FULL" } else { "OFF" },
        setting.autocheckpoint,
    ))
    .unwrap();
    db
}

fn checkpoint(db: &Connection, mode: &str) {
    let (busy, log, done): (i64, i64, i64) = db
        .query_row(&format!("PRAGMA wal_checkpoint({mode})"), [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap();
    assert_eq!((busy, log), (0, done));
}

/// Reads the table and each index once.
fn warm(db: &Connection) {
    let names: Vec<String> = db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'order'")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let count = |sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
    count(
        r#"SELECT SUM(length(id) + length(customerId) + amountCents + length(status)) FROM "order" NOT INDEXED"#,
    );
    for name in names {
        count(&format!(
            r#"SELECT COUNT(*) FROM "order" INDEXED BY {name}"#
        ));
    }
}

struct Database {
    index: Index,
    page: u32,
    path: PathBuf,
    /// Stays open, so that the close of another connection is not the last.
    holder: Connection,
}

const INSERT: &str = r#"INSERT INTO "order" VALUES (?1, ?2, ?3, ?4)"#;

fn databases(directory: &Path, orders: usize, customers: &[String]) -> Vec<Database> {
    let base = directory.join("base");
    let db = Connection::open(&base).unwrap();
    db.execute_batch(
        r#"PRAGMA cache_size = -262144;
           CREATE TABLE "order"(id TEXT PRIMARY KEY, customerId TEXT NOT NULL, amountCents INTEGER NOT NULL, status TEXT NOT NULL) STRICT;
           BEGIN"#,
    )
    .unwrap();
    let mut random = Random(11);
    let mut insert = db.prepare(INSERT).unwrap();
    for n in 0..orders {
        let customer = &customers[n % customers.len()];
        insert
            .execute(params![random.uuid().as_ref(), customer, 500, "open"])
            .unwrap();
        if n % 100_000 == 0 {
            say(format_args!("# inserted {n}"));
        }
    }
    drop(insert);
    db.execute_batch("COMMIT").unwrap();
    drop(db);
    let variants = [
        (Index::None, 4096, None),
        (
            Index::Customer,
            4096,
            Some(r#"CREATE INDEX order_customer ON "order"(customerId)"#),
        ),
        (
            Index::Covering,
            4096,
            Some(r#"CREATE INDEX order_covering ON "order"(customerId, amountCents, status, id)"#),
        ),
        (
            Index::Customer,
            8192,
            Some(r#"CREATE INDEX order_customer ON "order"(customerId)"#),
        ),
    ];
    variants
        .into_iter()
        .map(|(index, page, create)| {
            let path = directory.join(format!("{index:?}-{page}"));
            std::fs::copy(&base, &path).unwrap();
            let holder = Connection::open(&path).unwrap();
            if let Some(create) = create {
                holder.execute_batch(create).unwrap();
            }
            holder
                .execute_batch(&format!("PRAGMA page_size = {page}; VACUUM"))
                .unwrap();
            holder
                .query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))
                .unwrap();
            checkpoint(&holder, "TRUNCATE");
            let bytes = std::fs::metadata(&path).unwrap().len();
            let found: u32 = holder
                .query_row("PRAGMA page_size", [], |row| row.get(0))
                .unwrap();
            assert_eq!(found, page);
            say(format_args!(
                "database index={index:?} page={page} bytes={bytes}"
            ));
            Database {
                index,
                page,
                path,
                holder,
            }
        })
        .collect()
}

#[derive(Default)]
struct Series {
    statements: Vec<Time>,
    commit: Vec<Time>,
    total: Vec<Time>,
    checkpoint: Vec<Time>,
    /// Committed frames of each commit.
    frames: Vec<u64>,
    /// Frames that the statements wrote before the commit.
    spilled: Vec<u64>,
    /// Commits that ran the automatic checkpoint, with their wall time.
    automatic: Vec<Duration>,
    other: Vec<Duration>,
}

fn median<T: Copy + Ord + Default>(values: &[T]) -> T {
    let mut values = values.to_vec();
    values.sort_unstable();
    values.get(values.len() / 2).copied().unwrap_or_default()
}

fn mean(times: &[Time]) -> f64 {
    let sum: Duration = times.iter().map(|time| time.wall).sum();
    sum.as_secs_f64() * 1e6 / times.len().max(1) as f64
}

type Order = (String, String);

fn run(
    databases: &[&Database],
    setting: Setting,
    rows: usize,
    samples: usize,
    customers: &[String],
    random: &mut Random,
    next: &mut u64,
) {
    for database in databases {
        checkpoint(&database.holder, "TRUNCATE");
    }
    let connect = |database: &&Database| {
        let db = open(&database.path, setting);
        if !setting.cold {
            warm(&db);
        }
        db
    };
    let kept: Vec<Connection> = if setting.cold {
        Vec::new()
    } else {
        databases.iter().map(connect).collect()
    };
    let mut series: Vec<Series> = databases.iter().map(|_| Series::default()).collect();
    // The first two samples are the warm-up.
    for sample in 0..samples + 2 {
        let orders: Vec<Order> = (0..rows)
            .map(|_| {
                *next += 1;
                // "z" is above each UUID, so these keys append.
                let id = if setting.sequential_id {
                    format!("z{next:035}")
                } else {
                    random.uuid().to_string()
                };
                let customer = if setting.sequential_customer {
                    format!("z{next:035}")
                } else {
                    let at = random.next() % customers.len() as u64;
                    customers[usize::try_from(at).unwrap()].clone()
                };
                (id, customer)
            })
            .collect();
        for turn in 0..databases.len() {
            let at = (sample + turn) % databases.len();
            let database = databases[at];
            let cold;
            let db = if setting.cold {
                cold = connect(&database);
                &cold
            } else {
                &kept[at]
            };
            let mut insert = db.prepare_cached(INSERT).unwrap();
            let before = wal(&database.path);
            let ((), statements) = timed(|| {
                db.execute_batch("BEGIN").unwrap();
                for (id, customer) in &orders {
                    insert.execute(params![id, customer, 500, "open"]).unwrap();
                }
            });
            let middle = wal(&database.path);
            let ((), commit) = timed(|| db.execute_batch("COMMIT").unwrap());
            let after = wal(&database.path);
            let explicit = (setting.autocheckpoint == 0
                && (sample + 1) % setting.checkpoint_every == 0)
                .then(|| timed(|| checkpoint(db, "PASSIVE")).1);
            if sample < 2 {
                continue;
            }
            let series = &mut series[at];
            let old = |salt| if salt == before.0 { before.1 } else { 0 };
            let frames = after.1 - old(after.0);
            series.statements.push(statements);
            series.commit.push(commit);
            series.total.push(Time {
                wall: statements.wall + commit.wall,
                cpu: statements.cpu + commit.cpu,
            });
            series.checkpoint.extend(explicit);
            series.frames.push(frames);
            series.spilled.push(middle.2.saturating_sub(old(middle.0)));
            if setting.autocheckpoint > 0 && after.1 >= u64::from(setting.autocheckpoint) {
                series.automatic.push(commit.wall);
            } else {
                series.other.push(commit.wall);
            }
        }
    }
    for (database, series) in databases.iter().zip(&series) {
        let label = format!(
            "setting={} rows={rows} index={:?} page={}",
            setting.name, database.index, database.page
        );
        say(format_args!(
            "{label} part=statements {}",
            Stats::of(&series.statements)
        ));
        say(format_args!(
            "{label} part=commit {}",
            Stats::of(&series.commit)
        ));
        say(format_args!(
            "{label} part=total {} mean_wall_us={:.1}",
            Stats::of(&series.total),
            mean(&series.total)
        ));
        if !series.checkpoint.is_empty() {
            say(format_args!(
                "{label} part=checkpoint {}",
                Stats::of(&series.checkpoint)
            ));
        }
        let frames = median(&series.frames);
        say(format_args!(
            "{label} frames={frames} wal_bytes={} spilled_frames={} auto={}/{} commit_wall_us auto={:.0} without={:.0}",
            frames * u64::from(database.page + 24),
            median(&series.spilled),
            series.automatic.len(),
            series.commit.len(),
            median(&series.automatic).as_secs_f64() * 1e6,
            median(&series.other).as_secs_f64() * 1e6,
        ));
    }
}

#[test]
#[ignore = "release benchmark"]
fn release_index_writes_benchmark() {
    let orders = size(1_000_000);
    let directory = Directory(PathBuf::from(format!(
        "/tmp/ko-ivm-index-{}",
        ko_sys::entropy::hex(8).unwrap()
    )));
    std::fs::create_dir(&directory.0).unwrap();
    let mut random = Random(12);
    let customers: Vec<String> = (0..orders / 5).map(|_| random.uuid().to_string()).collect();
    let all = databases(&directory.0, orders, &customers);
    let indexes: Vec<&Database> = all.iter().filter(|db| db.page == 4096).collect();
    let pages: Vec<&Database> = all
        .iter()
        .filter(|db| db.index == Index::Customer)
        .collect();
    let settings = [
        PRODUCTION,
        Setting {
            name: "sequential-customer",
            sequential_customer: true,
            ..PRODUCTION
        },
        Setting {
            name: "sequential-id",
            sequential_id: true,
            ..PRODUCTION
        },
        Setting {
            name: "sequential-both",
            sequential_customer: true,
            sequential_id: true,
            ..PRODUCTION
        },
        Setting {
            name: "cache-16m",
            cache_kib: 16 * 1024,
            ..PRODUCTION
        },
        Setting {
            name: "cache-256m",
            cache_kib: 256 * 1024,
            ..PRODUCTION
        },
        Setting {
            name: "cold",
            cold: true,
            ..PRODUCTION
        },
        Setting {
            name: "cold-256m",
            cache_kib: 256 * 1024,
            cold: true,
            ..PRODUCTION
        },
        Setting {
            name: "autocheckpoint-0",
            autocheckpoint: 0,
            ..PRODUCTION
        },
        Setting {
            name: "sync-off",
            full: false,
            ..PRODUCTION
        },
        PLANNED,
        Setting {
            name: "planned-cold",
            cold: true,
            ..PLANNED
        },
        Setting {
            name: "planned-16m",
            cache_kib: 16 * 1024,
            ..PLANNED
        },
        Setting {
            name: "planned-every-10",
            checkpoint_every: 10,
            ..PLANNED
        },
        Setting {
            name: "planned-sync-off",
            full: false,
            ..PLANNED
        },
    ];
    let mut next = 0;
    for setting in settings {
        for (rows, samples) in [(512, 30), (1, 200)] {
            run(
                &indexes,
                setting,
                rows,
                samples,
                &customers,
                &mut random,
                &mut next,
            );
        }
    }
    for setting in [PRODUCTION, PLANNED] {
        for (rows, samples) in [(512, 30), (1, 200)] {
            run(
                &pages,
                setting,
                rows,
                samples,
                &customers,
                &mut random,
                &mut next,
            );
        }
    }
}
