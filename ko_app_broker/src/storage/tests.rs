#![allow(clippy::unwrap_used)]

use super::*;
use crate::admission::tests::wait_for_session_lock;
use std::fs;
use std::os::unix::fs::{FileTypeExt, PermissionsExt, symlink};
use std::os::unix::net::UnixStream;
use std::thread::{self, JoinHandle};

mod random;
#[path = "../../tests/sales/mod.rs"]
#[allow(
    dead_code,
    reason = "The standalone SQLite integration test uses the bare schema and edge fixtures"
)]
#[allow(clippy::arithmetic_side_effects)]
pub(super) mod sales;
pub(super) mod workloads;

#[derive(Debug)]
pub(super) struct Project(PathBuf);

impl Project {
    pub(super) fn new() -> Self {
        Self::new_in(Path::new("/tmp"))
    }

    pub(super) fn new_in(parent: &Path) -> Self {
        let path = parent.canonicalize().unwrap().join(
            random_id(&File::open("/dev/urandom").unwrap())
                .unwrap()
                .simple()
                .to_string(),
        );
        DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }

    pub(super) fn target(&self) -> Target {
        let metadata = self.0.metadata().unwrap();
        Target {
            root: self.0.clone(),
            device: metadata.dev().to_string(),
            inode: metadata.ino().to_string(),
        }
    }

    pub(super) fn state(&self) -> PathBuf {
        self.0.join(".koapp")
    }

    pub(super) fn session_lock(&self) -> File {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(self.0.join("session.lock"))
            .unwrap();
        wait_for_session_lock(|| file.try_lock().map_err(io::Error::from));
        file
    }

    pub(super) fn open(&self) -> Database {
        Database::open(&self.target()).unwrap()
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

pub(super) fn start_worker(
    session_lock: File,
    record_timeout: Duration,
) -> (UnixStream, UnixStream, JoinHandle<io::Result<()>>) {
    let (client, stream) = UnixStream::pair().unwrap();
    let (data, worker_data) = UnixStream::pair().unwrap();
    data.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let startup = Duration::from_secs(2);
    client
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    client.set_write_timeout(Some(startup)).unwrap();
    let worker = thread::spawn(move || {
        worker::run(stream, session_lock, worker_data, startup, record_timeout)
    });
    (client, data, worker)
}

fn private_file(path: &Path, bytes: &[u8]) {
    use std::io::Write;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .unwrap()
        .write_all(bytes)
        .unwrap();
}

#[test]
fn directory_lock_releases_with_a_duplicate_descriptor_open() {
    let project = Project::new();
    let db = project.open();
    let duplicate = db.store.files.directory.0.try_clone().unwrap();
    assert_eq!(
        Database::open(&project.target()).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    db.close().unwrap();
    project.open().close().unwrap();
    drop(duplicate);

    let db = project.open();
    let duplicate = db.store.files.directory.0.try_clone().unwrap();
    let journal = project.state().join(JOURNAL);
    private_file(&journal, b"unexpected journal");
    assert_eq!(db.close().unwrap_err().kind(), io::ErrorKind::InvalidData);
    File::open(project.state()).unwrap().try_lock().unwrap();
    drop(duplicate);
}

#[test]
fn worker_closes_before_ack_and_on_parent_eof_or_path_replacement() {
    use std::io::{BufRead, BufReader, Write};
    use std::net::Shutdown;

    let project = Project::new();
    let open = format!(
        "{{\"type\":\"open\",\"project\":{}}}\n",
        ko_wire::protocol::json(&project.target())
    );
    let mut previous = None;
    for action in ["close", "eof", "partial", "replace"] {
        let parent_lock = project.session_lock();
        let inherited = parent_lock.try_clone().unwrap();
        let (mut client, mut data, worker) = start_worker(inherited, Duration::from_millis(40));
        client.write_all(open.as_bytes()).unwrap();
        let mut reader = BufReader::new(client.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let worker::Reply::Ready { database } = ko_wire::protocol::decode(line.as_bytes()).unwrap()
        else {
            panic!("expected Ready")
        };
        assert_eq!(previous.get_or_insert_with(|| database.clone()), &database);
        drop(parent_lock);
        let session = File::open(project.0.join("session.lock")).unwrap();
        assert!(matches!(
            session.try_lock(),
            Err(fs::TryLockError::WouldBlock)
        ));
        let state = project.state();
        let held = File::open(&state).unwrap();
        assert!(matches!(held.try_lock(), Err(fs::TryLockError::WouldBlock)));
        if action == "replace" {
            fs::rename(&state, project.0.join("original")).unwrap();
            fs::create_dir(&state).unwrap();
            private_file(&state.join("db"), b"replacement");
        }
        if action == "eof" {
            client.shutdown(Shutdown::Write).unwrap();
        } else if action == "partial" {
            client.write_all(b"{").unwrap();
        } else {
            client.write_all(b"{\"type\":\"close\"}\n").unwrap();
        }
        line.clear();
        reader.read_line(&mut line).unwrap();
        if action == "close" {
            assert!(matches!(
                ko_wire::protocol::decode(line.as_bytes()).unwrap(),
                worker::Reply::Closed {}
            ));
            held.try_lock().unwrap();
            line.clear();
            assert_eq!(reader.read_line(&mut line).unwrap(), 0);
        } else {
            assert!(line.is_empty());
            held.try_lock().unwrap();
        }
        assert_eq!(data.read(&mut [0]).unwrap(), 0);
        assert_eq!(
            worker.join().unwrap().err().map(|error| error.kind()),
            match action {
                "replace" => Some(io::ErrorKind::InvalidData),
                "partial" => Some(io::ErrorKind::TimedOut),
                _ => None,
            }
        );
        wait_for_session_lock(|| session.try_lock().map_err(io::Error::from));
        if action == "replace" {
            assert_eq!(fs::read(state.join("db")).unwrap(), b"replacement");
        }
    }
}

#[test]
fn worker_rejects_invalid_bootstrap_without_opening_storage() {
    use std::io::Write;
    use std::net::Shutdown;

    let project = Project::new();
    let open = format!(
        "{{\"type\":\"open\",\"project\":{}}}",
        ko_wire::protocol::json(&project.target())
    );
    for (record, error) in [
        (
            "{\"type\":\"close\"}\n".to_owned(),
            io::ErrorKind::InvalidData,
        ),
        (
            format!(
                "{{\"type\":\"enroll\",\"sequence\":1,\"name\":\"example\",\"secret\":\"{:064}\"}}\n",
                1
            ),
            io::ErrorKind::InvalidData,
        ),
        (format!("{open}\n{open}\n"), io::ErrorKind::InvalidData),
        (format!("{open}extra\n"), io::ErrorKind::InvalidData),
        (open.clone(), io::ErrorKind::UnexpectedEof),
    ] {
        let (mut client, stream) = UnixStream::pair().unwrap();
        client
            .set_write_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        client.write_all(record.as_bytes()).unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        let (_data, worker_data) = UnixStream::pair().unwrap();
        assert_eq!(
            worker::run(
                stream,
                project.session_lock(),
                worker_data,
                Duration::from_secs(2),
                Duration::from_secs(2)
            )
            .unwrap_err()
            .kind(),
            error
        );
        assert!(!project.state().exists());
    }
    let (_client, stream) = UnixStream::pair().unwrap();
    let (_data, worker_data) = UnixStream::pair().unwrap();
    assert_eq!(
        worker::run(
            stream,
            project.session_lock(),
            worker_data,
            Duration::from_millis(25),
            Duration::from_millis(25)
        )
        .unwrap_err()
        .kind(),
        io::ErrorKind::TimedOut
    );
    assert!(!project.state().exists());
}

#[test]
fn creation_reopen_and_intentional_removal() {
    let project = Project::new();
    let db = project.open();
    let state = project.state();
    assert_eq!(state.metadata().unwrap().mode() & 0o777, 0o700);
    for name in ["db", "db-wal", "db-shm"] {
        assert!(is_private(&state.join(name).metadata().unwrap()));
    }
    let id = db.id();
    db.close().unwrap();
    assert_eq!(state.join("db-wal").metadata().unwrap().len(), 0);
    let db = project.open();
    assert_eq!(db.id(), id);
    db.close().unwrap();
    for name in ["db", "db-wal", "db-shm"] {
        fs::remove_file(state.join(name)).unwrap();
    }
    let db = project.open();
    assert!(db.id() != id);
    db.close().unwrap();
}

#[test]
fn rejects_unrelated_sqlite_corruption_and_bad_metadata() {
    let project = Project::new();
    let path = project.state().join("db");
    fs::create_dir(project.state()).unwrap();
    private_file(&path, &[b'x'; 128]);
    let before = fs::read(&path).unwrap();
    assert!(Database::open(&project.target()).is_err());
    assert_eq!(fs::read(&path).unwrap(), before);

    fs::remove_file(&path).unwrap();
    private_file(&path, b"");
    let unrelated = Connection::open(&path).unwrap();
    unrelated
        .execute_batch("CREATE TABLE unrelated (id INTEGER)")
        .unwrap();
    unrelated.close().unwrap();
    let before = fs::read(&path).unwrap();
    assert_eq!(
        Database::open(&project.target()).unwrap_err().to_string(),
        "unknown database format"
    );
    assert_eq!(fs::read(&path).unwrap(), before);
    fs::remove_file(&path).unwrap();

    for corruption in [
        &format!("PRAGMA user_version={}", FORMAT + 1),
        "UPDATE koapp_database SET id='not-a-uuid'",
        "DELETE FROM koapp_database",
        "ALTER TABLE koapp_database RENAME TO old; CREATE TABLE koapp_database AS SELECT * FROM old UNION ALL SELECT * FROM old",
    ] {
        let fixture = Project::new();
        let db = fixture.open();
        db.store.connection.execute_batch(corruption).unwrap();
        db.close().unwrap();
        let path = fixture.state().join("db");
        let before = fs::read(&path).unwrap();
        assert!(Database::open(&fixture.target()).is_err(), "{corruption}");
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    private_file(&path, b"");
    project.open().close().unwrap();
}

#[test]
fn refuses_project_and_state_aliases_replacements_and_unsafe_directories() {
    let scratch = Project::new();
    let original = Project::new();
    let target = original.target();
    let alias = scratch.0.join("alias");
    symlink(&original.0, &alias).unwrap();
    assert!(
        Database::open(&Target {
            root: alias,
            ..target.clone()
        })
        .is_err()
    );
    let moved = scratch.0.join("moved");
    fs::rename(&original.0, &moved).unwrap();
    fs::create_dir(&original.0).unwrap();
    assert!(Database::open(&target).is_err());
    assert!(!original.state().exists());

    symlink(&moved, original.state()).unwrap();
    assert!(Database::open(&original.target()).is_err());
    fs::remove_file(original.state()).unwrap();
    fs::create_dir(original.state()).unwrap();
    fs::set_permissions(original.state(), fs::Permissions::from_mode(0o775)).unwrap();
    assert_eq!(
        Database::open(&original.target()).unwrap_err().to_string(),
        "invalid .koapp directory"
    );
    fs::set_permissions(original.state(), fs::Permissions::from_mode(0o755)).unwrap();
    original.open().close().unwrap();
}

#[test]
fn refuses_unsafe_main_file_and_each_sidecar() {
    use ko_sys::pid::{Exit, Waited};
    use ko_sys::spawn::{self, Env};

    let project = Project::new();
    let state = project.state();
    fs::create_dir(&state).unwrap();
    let source = project.0.join("other");
    private_file(&source, b"preserve");
    let fifo = project.0.join("fifo");
    let child = spawn::program(
        Path::new("/usr/bin/mkfifo"),
        &["-m", "600", fifo.to_str().unwrap()],
        &[],
        Env::Only(&[]),
        None,
    )
    .unwrap();
    let start = Instant::now();
    loop {
        match child.try_wait().unwrap() {
            Waited::Running if start.elapsed() < Duration::from_secs(5) => std::thread::yield_now(),
            done => {
                assert_eq!(done, Waited::Ended(Exit::Exited(0)));
                break;
            }
        }
    }
    assert!(fifo.symlink_metadata().unwrap().file_type().is_fifo());
    for name in ["db"].into_iter().chain(WAL_FILES).chain([JOURNAL]) {
        let path = state.join(name);
        symlink(&source, &path).unwrap();
        assert_eq!(
            Database::open(&project.target()).unwrap_err().to_string(),
            "unsafe database file",
            "{name}"
        );
        assert_eq!(fs::read_link(&path).unwrap(), source);
        fs::remove_file(&path).unwrap();
        fs::hard_link(&source, &path).unwrap();
        assert_eq!(
            Database::open(&project.target()).unwrap_err().to_string(),
            "unsafe database file",
            "{name}"
        );
        fs::remove_file(&path).unwrap();
        fs::rename(&fifo, &path).unwrap();
        assert_eq!(
            Database::open(&project.target()).unwrap_err().to_string(),
            "unsafe database file",
            "{name}"
        );
        fs::rename(&path, &fifo).unwrap();
        private_file(&path, b"");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            Database::open(&project.target()).unwrap_err().to_string(),
            "unsafe database file",
            "{name}"
        );
        fs::remove_file(&path).unwrap();
    }
    assert_eq!(fs::read(&source).unwrap(), b"preserve");
    project.open().close().unwrap();
}

#[test]
fn refuses_truncated_database_without_removing_wal() {
    let project = Project::new();
    let state = project.state();
    fs::create_dir(&state).unwrap();
    let db = state.join("db");
    let wal = state.join("db-wal");
    private_file(&db, b"x");
    private_file(&wal, b"preserve WAL");
    let before = (fs::read(&db).unwrap(), fs::read(&wal).unwrap());
    assert!(Database::open(&project.target()).is_err());
    assert_eq!((fs::read(db).unwrap(), fs::read(wal).unwrap()), before);
}

#[test]
fn refuses_orphans_and_nonempty_rollback_journal_without_repair() {
    let project = Project::new();
    let state = project.state();
    fs::create_dir(&state).unwrap();
    for name in WAL_FILES.into_iter().chain([JOURNAL]) {
        let path = state.join(name);
        private_file(&path, b"");
        assert!(Database::open(&project.target()).is_err(), "{name}");
        assert!(!state.join("db").exists());
        assert!(path.exists());
        fs::remove_file(&path).unwrap();
    }
    project.open().close().unwrap();
    let journal = state.join("db-journal");
    private_file(&journal, b"preserve");
    assert_eq!(
        Database::open(&project.target()).unwrap_err().to_string(),
        "database has a nonempty rollback journal"
    );
    assert_eq!(fs::read(&journal).unwrap(), b"preserve");
    fs::remove_file(journal).unwrap();
    project.open().close().unwrap();
}

#[test]
fn locks_one_project_until_close_or_drop() {
    let project = Project::new();
    let other = Project::new();
    let first = project.open();
    let same = project.target();
    let different = other.target();
    let (send, receive) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        send.send((
            Database::open(&same).unwrap_err().kind(),
            Database::open(&different).unwrap().id(),
        ))
        .unwrap();
    });
    let (error, other_id) = receive.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(error, io::ErrorKind::WouldBlock);
    assert!(first.id() != other_id);
    worker.join().unwrap();
    first.close().unwrap();
    drop(project.open());
    project.open().close().unwrap();
    other.open().close().unwrap();
}

#[test]
fn transactions_rollback_timeout_and_recover_committed_wal() {
    let project = Project::new();
    let mut db = project.open();
    let id = db.id();
    let run = |db: &mut Database, sql| {
        db.store
            .transaction(Duration::from_secs(8), |tx| tx.execute_batch(sql))
    };
    run(
        &mut db,
        "CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1)",
    )
    .unwrap();
    assert!(
        run(
            &mut db,
            "INSERT INTO items VALUES (2); INSERT INTO items VALUES (1)"
        )
        .is_err()
    );
    assert_eq!(
        db.store
            .transaction(Duration::from_secs(8), |tx| {
                tx.execute_batch("INSERT INTO items VALUES (4)")?;
                Err::<(), _>(rusqlite::Error::InvalidQuery)
            })
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(db.store.transaction(Duration::ZERO, |tx| {
        tx.execute_batch("INSERT INTO items VALUES (3); WITH RECURSIVE n(i) AS (VALUES(4) UNION ALL SELECT i+1 FROM n WHERE i<1000000) INSERT INTO items SELECT i FROM n")
    }).unwrap_err().kind(), io::ErrorKind::TimedOut);
    run(&mut db, "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000) INSERT INTO items SELECT i+3 FROM n WHERE i=20000").unwrap();
    db.store
        .connection
        .execute_batch("BEGIN IMMEDIATE; INSERT INTO items VALUES (5)")
        .unwrap();
    let bytes = project.state().join("db-wal").metadata().unwrap().len();
    drop(db);
    assert!(bytes > 0);
    assert_eq!(
        project.state().join("db-wal").metadata().unwrap().len(),
        bytes
    );
    fs::remove_file(project.state().join("db-shm")).unwrap();
    let db = project.open();
    assert_eq!(db.id(), id);
    let rows = db
        .store
        .connection
        .prepare("SELECT id FROM items ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get::<_, i64>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(rows, [1, 20003]);
    db.close().unwrap();
    assert_eq!(project.state().join("db-wal").metadata().unwrap().len(), 0);
}

#[test]
fn changes_during_transaction_roll_back_and_stop_work() {
    let project = Project::new();
    let mut db = project.open();
    let path = project.state().join("db-journal");
    let result = db.store.transaction(Duration::from_secs(8), |tx| {
        tx.execute_batch("CREATE TABLE unwanted (id INTEGER)")?;
        private_file(&path, b"replacement");
        Ok(())
    });
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
    assert_eq!(fs::read(&path).unwrap(), b"replacement");
    fs::remove_file(path).unwrap();
    assert_eq!(
        db.close().unwrap_err().to_string(),
        "database paths changed"
    );
    let db = project.open();
    assert_eq!(
        db.store
            .connection
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name='unwanted'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    db.close().unwrap();
}

#[test]
fn close_preserves_replaced_paths() {
    for name in ["db", "db-journal", "db-wal", "db-shm", ".koapp", "project"] {
        for link in [false, true] {
            let scratch = Project::new();
            let project = Project::new();
            let state = project.state();
            let db = project.open();
            let safe = scratch.0.join("untouched");
            let moved = scratch.0.join("moved");
            let path = match name {
                "project" => project.0.clone(),
                ".koapp" => state.clone(),
                _ => state.join(name),
            };
            if path.exists() {
                fs::rename(&path, moved).unwrap();
            }
            if link {
                private_file(&safe, b"substitute");
                symlink(&safe, &path).unwrap();
            } else {
                private_file(&path, b"substitute");
            }
            assert!(db.close().is_err(), "{name} link={link}");
            assert_eq!(fs::read(&path).unwrap(), b"substitute");
            if link {
                assert_eq!(fs::read_link(&path).unwrap(), safe);
            }
            if name == "project" {
                fs::remove_file(&path).unwrap();
                fs::create_dir(path).unwrap();
            }
        }
    }
}

#[test]
fn connection_settings_and_scalar_functions() {
    let project = Project::new();
    let db = project.open();
    let c = &db.store.connection;
    let journal: String = c
        .pragma_query_value(None, "journal_mode", |r| r.get(0))
        .unwrap();
    assert_eq!(journal, "wal");
    for (name, value) in [
        ("foreign_keys", 1),
        ("synchronous", 2),
        ("trusted_schema", 0),
        ("busy_timeout", 0),
    ] {
        assert_eq!(
            c.pragma_query_value(None, name, |r| r.get::<_, i64>(0))
                .unwrap(),
            value,
            "{name}"
        );
    }
    assert!(!c.db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML).unwrap());
    assert!(
        c.db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE)
            .unwrap()
    );
    assert_eq!(c.limit(Limit::SQLITE_LIMIT_ATTACHED).unwrap(), 0);
    assert_eq!(
        c.limit(Limit::SQLITE_LIMIT_LENGTH).unwrap(),
        16 * 1024 * 1024
    );
    let (uuid, timestamp, nullable): (String, String, i64) = c.query_row(
        "SELECT kodb_uuid(gen_random_uuid()), kodb_timestamp('2025-01-02T03:04:05.123456789+02:30'), kodb_uuid(NULL) IS NULL AND kodb_timestamp(NULL) IS NULL",
        [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).unwrap();
    assert_eq!(
        Uuid::parse_str(&uuid).unwrap().get_version(),
        Some(Version::Random)
    );
    assert_eq!(timestamp, "2025-01-02T00:34:05.123456Z");
    assert_eq!(nullable, 1);
    for (name, value) in [
        ("kodb_uuid", "invalid"),
        ("kodb_timestamp", "0001-01-01T00:00:00+01:00"),
        ("kodb_timestamp", "2025-01-01t00:00:00z"),
    ] {
        assert!(
            c.query_row(&format!("SELECT {name}(?1)"), [value], |row| row
                .get::<_, String>(0))
                .is_err()
        );
    }
    let flags: Vec<(String, bool, bool)> = c.prepare(
        "SELECT name, flags & 2097152 != 0, flags & 2048 != 0 FROM pragma_function_list WHERE name IN ('gen_random_uuid', 'kodb_timestamp', 'kodb_uuid') ORDER BY name",
    ).unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap();
    assert_eq!(
        flags,
        [
            ("gen_random_uuid".into(), true, false),
            ("kodb_timestamp".into(), true, true),
            ("kodb_uuid".into(), true, true)
        ]
    );
    db.close().unwrap();
}
