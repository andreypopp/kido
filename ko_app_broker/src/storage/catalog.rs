#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::{fmt, io, time::Duration};

use ko_wire::protocol::tools::{
    Credential, Description, EnrollmentSecret, Service, ServiceId, ServiceName, Title,
};
use rusqlite::{
    Connection, OptionalExtension, Row, Transaction, TransactionBehavior,
    hooks::{AuthAction, AuthContext, Authorization},
    params,
    types::ValueRef,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{DATABASE_DDL, Database, Store, TxnFailure, function_error, read_id, sql_error};

pub(super) const SERVICES_DDL: &str = "CREATE TABLE koapp_services (
    name TEXT PRIMARY KEY NOT NULL,
    id TEXT NOT NULL UNIQUE,
    digest BLOB NOT NULL CHECK (length(digest) = 32),
    title TEXT NOT NULL,
    description TEXT NOT NULL
) STRICT";

mod tables;
mod tools;
pub(super) use tools::{TOOLS_DDL, tool_operation};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ServiceMetadata {
    pub(super) service: Service,
    pub(super) title: Title,
    pub(super) description: Description,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum CatalogRejection {
    Busy,
    Conflict,
    Credential,
}

impl fmt::Display for CatalogRejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Busy => "database is busy",
            Self::Conflict => "service name is already enrolled",
            Self::Credential => "invalid service credential",
        })
    }
}

impl Database {
    pub(super) fn enroll(
        &mut self,
        name: &ServiceName,
        secret: &EnrollmentSecret,
        title: Option<&Title>,
        description: Option<&Description>,
    ) -> io::Result<Result<ServiceMetadata, CatalogRejection>> {
        let digest = secret_digest(secret);
        let database = self.id;
        self.store.catalog_transaction(|tx| {
            if read_id(tx)? != Some(database) {
                return Err(function_error("database identity changed"));
            }
            if let Some((mut metadata, stored_digest)) = tx
                .query_one(
                    "SELECT name, id, digest, title, description FROM main.koapp_services
                     WHERE name = ?1",
                    [name.as_ref()],
                    read_service,
                )
                .optional()?
            {
                if stored_digest != digest {
                    return Ok(Err(CatalogRejection::Conflict));
                }
                update_metadata(tx, &mut metadata, title, description)?;
                return Ok(Ok(metadata));
            }

            let id = tx.query_one("SELECT gen_random_uuid()", [], |row| {
                ServiceId::try_from(bounded_text(row, 0, 36)?).map_err(function_error)
            })?;
            let title = title.cloned().map_or_else(
                || Title::try_from(name.as_ref().clone()).map_err(function_error),
                Ok,
            )?;
            let description = description.cloned().map_or_else(
                || Description::try_from(String::new()).map_err(function_error),
                Ok,
            )?;
            tx.execute(
                "INSERT INTO main.koapp_services (name, id, digest, title, description)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    name.as_ref(),
                    id.as_ref(),
                    digest,
                    title.as_ref(),
                    description.as_ref()
                ],
            )?;
            Ok(Ok(ServiceMetadata {
                service: Service {
                    id,
                    name: name.clone(),
                },
                title,
                description,
            }))
        })
    }

    pub(super) fn authenticate(
        &mut self,
        credential: &Credential,
        title: Option<&Title>,
        description: Option<&Description>,
    ) -> io::Result<Result<ServiceMetadata, CatalogRejection>> {
        let digest = secret_digest(&credential.secret);
        let database = self.id;
        self.store.catalog_transaction(|tx| {
            if read_id(tx)? != Some(database) {
                return Err(function_error("database identity changed"));
            }
            let mut matching = None;
            {
                let mut statement = tx.prepare(
                    "SELECT name, id, digest, title, description FROM main.koapp_services
                     WHERE id = ?1 OR name = ?2",
                )?;
                let mut rows = statement.query(params![
                    credential.service.id.as_ref(),
                    credential.service.name.as_ref(),
                ])?;
                while let Some(row) = rows.next()? {
                    let (metadata, stored_digest) = read_service(row)?;
                    if metadata.service == credential.service && stored_digest == digest {
                        matching = Some(metadata);
                    }
                }
            }
            let Some(mut metadata) = matching else {
                return Ok(Err(CatalogRejection::Credential));
            };
            update_metadata(tx, &mut metadata, title, description)?;
            Ok(Ok(metadata))
        })
    }
}

struct CatalogWrites<'a>(&'a Connection);

impl<'a> CatalogWrites<'a> {
    fn only(db: &'a Connection) -> rusqlite::Result<Self> {
        db.authorizer(Some(|context: AuthContext<'_>| {
            let table = |name: &str| {
                context.database_name == Some("main")
                    && matches!(name, "koapp_services" | "koapp_tools")
            };
            let allowed = match context.action {
                AuthAction::Select | AuthAction::Read { .. } | AuthAction::Function { .. } => true,
                AuthAction::Insert { table_name }
                | AuthAction::Delete { table_name }
                | AuthAction::Update { table_name, .. } => table(table_name),
                AuthAction::Pragma {
                    pragma_name,
                    pragma_value,
                } => match pragma_name {
                    "foreign_key_list" => true,
                    "database_list" | "user_version" | "schema_version" | "module_list" => {
                        pragma_value.is_none()
                    }
                    _ => false,
                },
                _ => false,
            };
            if allowed {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }))?;
        Ok(Self(db))
    }
}

impl Drop for CatalogWrites<'_> {
    fn drop(&mut self) {
        // It fails only for a connection that rusqlite does not own, and then the guard stays.
        let _ = self
            .0
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    }
}

impl Store {
    /// A transaction which can change only the catalog tables. Capture does not see it.
    pub(super) fn catalog_scoped<T, E>(
        &mut self,
        behavior: TransactionBehavior,
        budget: Duration,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, E>,
    ) -> Result<T, TxnFailure<E>> {
        // The outer error is that of the guard, the inner one that of `work`.
        self.checked_transaction(behavior, budget, |tx| {
            let _catalog = CatalogWrites::only(tx).map_err(Err)?;
            work(tx).map_err(Ok)
        })
        .map_err(|failure| match failure {
            TxnFailure::Busy => TxnFailure::Busy,
            TxnFailure::Cancelled => TxnFailure::Cancelled,
            TxnFailure::Rejected(Ok(error)) => TxnFailure::Rejected(error),
            TxnFailure::Rejected(Err(error)) => TxnFailure::Storage(sql_error(error)),
            TxnFailure::Commit(error) => TxnFailure::Commit(error),
            TxnFailure::Storage(error) => TxnFailure::Storage(error),
        })
    }

    fn catalog_transaction(
        &mut self,
        work: impl FnOnce(
            &Transaction<'_>,
        ) -> rusqlite::Result<Result<ServiceMetadata, CatalogRejection>>,
    ) -> io::Result<Result<ServiceMetadata, CatalogRejection>> {
        match self.catalog_scoped(TransactionBehavior::Immediate, Duration::from_secs(8), work) {
            Ok(value) => Ok(value),
            Err(TxnFailure::Busy) => Ok(Err(CatalogRejection::Busy)),
            Err(TxnFailure::Rejected(error)) => Err(sql_error(error)),
            Err(TxnFailure::Commit(error)) => Err(error),
            Err(TxnFailure::Cancelled) => Err(io::Error::other("catalog job was cancelled")),
            Err(TxnFailure::Storage(error)) => Err(error),
        }
    }
}

fn secret_digest(secret: &EnrollmentSecret) -> [u8; 32] {
    Sha256::digest(secret.as_ref().as_bytes()).into()
}

fn update_metadata(
    db: &Connection,
    metadata: &mut ServiceMetadata,
    title: Option<&Title>,
    description: Option<&Description>,
) -> rusqlite::Result<()> {
    let title = title.unwrap_or(&metadata.title);
    let description = description.unwrap_or(&metadata.description);
    if title == &metadata.title && description == &metadata.description {
        return Ok(());
    }
    db.execute(
        "UPDATE main.koapp_services
         SET title = ?1, description = ?2
         WHERE id = ?3",
        params![
            title.as_ref(),
            description.as_ref(),
            metadata.service.id.as_ref()
        ],
    )?;
    let (title, description) = (title.clone(), description.clone());
    metadata.title = title;
    metadata.description = description;
    Ok(())
}

pub(super) fn validate_schema(db: &Connection) -> rusqlite::Result<()> {
    db.query_one(
        "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM main.sqlite_schema
             WHERE instr(name, '.') = 0 AND lower(name) GLOB 'pragma_*')
         AND NOT EXISTS (SELECT 1 FROM temp.sqlite_schema
             WHERE instr(name, '.') = 0 AND lower(name) GLOB 'pragma_*')",
        [],
        |_| Ok(()),
    )?;
    db.query_one(
        "SELECT 1 WHERE NOT EXISTS (
             SELECT 1 FROM main.sqlite_schema WHERE
                 instr(name, char(0)) != 0 OR instr(tbl_name, char(0)) != 0
         ) AND
             (SELECT count(*) FROM main.sqlite_schema WHERE
                 lower(name) IN ('koapp_database', 'koapp_services', 'koapp_definitions', 'koapp_tools') OR
                 lower(tbl_name) IN ('koapp_database', 'koapp_services', 'koapp_definitions', 'koapp_tools')) = 8
         AND EXISTS (SELECT 1 FROM main.sqlite_schema WHERE
             name = 'koapp_database' AND tbl_name = name AND type = 'table' AND sql = ?1)
         AND EXISTS (SELECT 1 FROM main.sqlite_schema WHERE
             name = 'koapp_services' AND tbl_name = name AND type = 'table' AND sql = ?2)
         AND EXISTS (SELECT 1 FROM main.sqlite_schema WHERE
             name = 'koapp_definitions' AND tbl_name = name AND type = 'table' AND sql = ?3)
         AND EXISTS (SELECT 1 FROM main.sqlite_schema WHERE
             name = 'koapp_tools' AND tbl_name = name AND type = 'table' AND sql = ?4)
         AND EXISTS (SELECT 1 FROM main.sqlite_schema WHERE
             name = 'sqlite_autoindex_koapp_tools_1' AND type = 'index'
             AND tbl_name = 'koapp_tools' AND sql IS NULL)
         AND EXISTS (SELECT 1 FROM main.sqlite_schema WHERE
             name = 'sqlite_autoindex_koapp_definitions_1' AND type = 'index'
             AND tbl_name = 'koapp_definitions' AND sql IS NULL)
         AND (SELECT count(*) FROM main.sqlite_schema WHERE
             name IN ('sqlite_autoindex_koapp_services_1', 'sqlite_autoindex_koapp_services_2')
             AND type = 'index' AND tbl_name = 'koapp_services' AND sql IS NULL) = 2
         AND NOT EXISTS (
             SELECT rootpage FROM main.sqlite_schema WHERE rootpage > 0
             GROUP BY rootpage HAVING count(*) > 1
         )
         AND NOT EXISTS (
             SELECT 1 FROM main.sqlite_schema AS entry,
                 pragma_foreign_key_list(entry.name, 'main') AS fk
             WHERE entry.type = 'table' AND entry.name != 'koapp_tools' AND lower(fk.\"table\") IN
                 ('koapp_database', 'koapp_services', 'koapp_definitions', 'koapp_tools')
         )",
        [DATABASE_DDL, SERVICES_DDL, super::sql::DEFINITIONS_DDL, TOOLS_DDL],
        |_| Ok(()),
    )
}

pub(super) fn validate_contents(db: &Connection) -> rusqlite::Result<()> {
    // Authentication relies on the indexes. These tables do not grow with service rows.
    db.query_one(
        "SELECT 1 WHERE NOT EXISTS (
             SELECT 1 FROM (
                 SELECT * FROM pragma_integrity_check('koapp_database') UNION ALL
                 SELECT * FROM pragma_integrity_check('koapp_services') UNION ALL
                 SELECT * FROM pragma_integrity_check('koapp_definitions') UNION ALL
                 SELECT * FROM pragma_integrity_check('koapp_tools')
             ) WHERE integrity_check != 'ok'
         )",
        [],
        |_| Ok(()),
    )?;
    let mut statement = db.prepare(
        "SELECT name, id, digest, title, description FROM main.koapp_services NOT INDEXED",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        read_service(row)?;
    }
    tools::validate_contents(db)
}

fn read_service(row: &Row<'_>) -> rusqlite::Result<(ServiceMetadata, [u8; 32])> {
    let name = ServiceName::try_from(bounded_text(row, 0, 256)?).map_err(function_error)?;
    let id = ServiceId::try_from(bounded_text(row, 1, 36)?).map_err(function_error)?;
    let digest = row.get(2)?;
    let title = Title::try_from(bounded_text(row, 3, 256)?).map_err(function_error)?;
    let description = Description::try_from(bounded_text(row, 4, 4096)?).map_err(function_error)?;
    Ok((
        ServiceMetadata {
            service: Service { name, id },
            title,
            description,
        },
        digest,
    ))
}

pub(super) fn bounded_text(row: &Row<'_>, index: usize, max: usize) -> rusqlite::Result<String> {
    let invalid_text = || function_error("invalid database text");
    match row.get_ref(index)? {
        ValueRef::Text(bytes) if bytes.len() <= max => std::str::from_utf8(bytes)
            .map(str::to_owned)
            .map_err(|_| invalid_text()),
        _ => Err(invalid_text()),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::storage::INCOMPATIBLE;
    use crate::storage::tests::Project;
    use std::fs;

    const DIGEST_HEX: &str = "C386D8E8D07342F2E39E189C8E6C57BB205BB373FE4E3A6F69404A8BB767B417";

    fn secret(digit: u8) -> EnrollmentSecret {
        EnrollmentSecret::try_from(format!("{digit:064}")).unwrap()
    }

    fn enroll(db: &mut Database) -> Credential {
        let name = ServiceName::try_from("example:Team_1.prod-0".to_owned()).unwrap();
        let secret = secret(1);
        let metadata = db.enroll(&name, &secret, None, None).unwrap().unwrap();
        assert_eq!(metadata.service.name, name);
        assert_eq!(metadata.title.as_ref(), name.as_ref());
        assert_eq!(metadata.description.as_ref(), "");
        Credential {
            service: metadata.service,
            secret,
        }
    }

    #[test]
    fn retry_after_reopen_preserves_id_and_sticky_metadata() {
        let project = Project::new();
        let mut db = project.open();
        let database_id = db.id();
        let credential = enroll(&mut db);
        let digest: String = db
            .store
            .connection
            .query_one("SELECT hex(digest) FROM main.koapp_services", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(digest, DIGEST_HEX);
        for file in ["db", "db-wal"] {
            let bytes = fs::read(project.state().join(file)).unwrap();
            assert!(
                !bytes
                    .windows(64)
                    .any(|bytes| bytes == credential.secret.as_ref().as_bytes())
            );
        }
        db.close().unwrap();

        let mut db = project.open();
        assert_eq!(db.id(), database_id);
        let description = Description::try_from("a service description".to_owned()).unwrap();
        let retry = db
            .enroll(
                &credential.service.name,
                &credential.secret,
                None,
                Some(&description),
            )
            .unwrap()
            .unwrap();
        assert_eq!(retry.service, credential.service);
        assert_eq!(retry.title.as_ref(), credential.service.name.as_ref());
        assert_eq!(retry.description, description);
        let title = Title::try_from(String::new()).unwrap();
        let authenticated = db
            .authenticate(&credential, Some(&title), None)
            .unwrap()
            .unwrap();
        assert_eq!(authenticated.service, credential.service);
        assert_eq!(authenticated.title, title);
        assert_eq!(authenticated.description, description);
        let empty = Description::try_from(String::new()).unwrap();
        let updated = db
            .authenticate(&credential, None, Some(&empty))
            .unwrap()
            .unwrap();
        assert_eq!(updated.title, title);
        assert_eq!(updated.description, empty);
        let changes = db.store.connection.total_changes();
        assert_eq!(
            db.enroll(
                &credential.service.name,
                &credential.secret,
                Some(&title),
                Some(&empty)
            )
            .unwrap(),
            Ok(updated.clone())
        );
        assert_eq!(
            db.authenticate(&credential, Some(&title), Some(&empty))
                .unwrap(),
            Ok(updated)
        );
        assert_eq!(db.store.connection.total_changes(), changes);
        db.close().unwrap();
    }

    #[test]
    fn conflict_and_bad_credentials_do_not_write() {
        let project = Project::new();
        let mut db = project.open();
        let credential = enroll(&mut db);
        let title = Title::try_from("must not be applied".to_owned()).unwrap();
        let other_secret = secret(2);
        let other_name = ServiceName::try_from("example:team_1.prod-0".to_owned()).unwrap();
        let other = db
            .enroll(&other_name, &other_secret, None, None)
            .unwrap()
            .unwrap();
        let changes = db.store.connection.total_changes();
        let conflict = db
            .enroll(&credential.service.name, &other_secret, Some(&title), None)
            .unwrap()
            .unwrap_err();
        assert_eq!(conflict, CatalogRejection::Conflict);
        let mut bad = credential.clone();
        bad.service.id =
            ServiceId::try_from("00000000-0000-4000-8000-000000000000".to_owned()).unwrap();
        let mut wrong_name = credential.clone();
        wrong_name.service.name = other.service.name;
        let wrong_secret = Credential {
            secret: other_secret,
            service: credential.service.clone(),
        };
        for wrong in [bad, wrong_name, wrong_secret] {
            let rejection = db
                .authenticate(&wrong, Some(&title), None)
                .unwrap()
                .unwrap_err();
            assert_eq!(rejection, CatalogRejection::Credential);
            let diagnostic = format!("{wrong:?}: {rejection:?}: {rejection}");
            assert!(!diagnostic.contains(wrong.secret.as_ref()));
            assert!(!diagnostic.contains(DIGEST_HEX));
        }
        assert_eq!(db.store.connection.total_changes(), changes);
        let metadata = db.authenticate(&credential, None, None).unwrap().unwrap();
        assert_eq!(metadata.title.as_ref(), credential.service.name.as_ref());
        db.close().unwrap();
    }

    fn assert_reopen_refused(project: &Project, message: &str) {
        let path = project.state().join("db");
        let before = fs::read(&path).unwrap();
        let error = Database::open(&project.target()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(error.to_string(), message);
        assert_eq!(fs::read(path).unwrap(), before);
    }

    #[test]
    fn refuses_corrupt_tool_catalog_and_previous_format() {
        for (sql, error) in [
            ("DROP TABLE koapp_tools", "invalid database data"),
            (
                "CREATE INDEX rogue ON koapp_tools(description)",
                "invalid database data",
            ),
            (
                "UPDATE koapp_tools SET input = '[]'",
                "invalid database data",
            ),
            (
                "UPDATE koapp_tools SET name = 'other.Run'",
                "invalid database data",
            ),
            ("PRAGMA user_version=3", INCOMPATIBLE),
        ] {
            let project = Project::new();
            let mut db = project.open();
            let credential = enroll(&mut db);
            db.store
                .connection
                .execute(
                    "INSERT INTO main.koapp_tools VALUES (?1, ?2, '', 'true', 'true')",
                    params![
                        format!("{}.Run", credential.service.name.as_ref()),
                        credential.service.id.as_ref()
                    ],
                )
                .unwrap();
            db.store.connection.execute_batch(sql).unwrap();
            db.close().unwrap();
            let actual = Database::open(&project.target()).unwrap_err().to_string();
            assert!(actual.contains(error), "{sql}: {actual}");
        }
    }

    #[test]
    fn refuses_format_one_without_creating_a_catalog() {
        let project = Project::new();
        let db = project.open();
        db.store
            .connection
            .execute_batch("DROP TABLE koapp_services; PRAGMA user_version=1")
            .unwrap();
        db.close().unwrap();
        assert_reopen_refused(&project, INCOMPATIBLE);
    }

    #[test]
    fn refuses_format_four_and_leaves_the_files() {
        let project = Project::new();
        let db = project.open();
        db.store
            .connection
            .pragma_update(None, "user_version", 4)
            .unwrap();
        db.close().unwrap();
        assert_reopen_refused(&project, INCOMPATIBLE);
    }

    #[test]
    fn malformed_catalog_rows_are_not_credential_rejections() {
        for corruption in [
            "UPDATE koapp_services SET name='Example'",
            "UPDATE koapp_services SET id='00000000-0000-4000-A000-000000000000'",
            "PRAGMA ignore_check_constraints=ON; UPDATE koapp_services SET digest=x'01'",
            "UPDATE koapp_services SET title=CAST(x'ff' AS TEXT)",
            "UPDATE koapp_services SET description=printf('%4097s', '')",
        ] {
            let project = Project::new();
            let mut db = project.open();
            let credential = enroll(&mut db);
            db.store.connection.execute_batch(corruption).unwrap();
            let changes = db.store.connection.total_changes();
            let error = db.authenticate(&credential, None, None).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert_eq!(error.to_string(), "invalid database data");
            assert_eq!(db.store.connection.total_changes(), changes);
            db.close().unwrap();
            assert_reopen_refused(&project, "invalid database data");
        }
    }

    #[test]
    fn refuses_schema_changes_before_reading_or_enrolling() {
        for corruption in [
            "DROP TABLE koapp_services",
            "ALTER TABLE koapp_services RENAME TO saved; CREATE VIEW koapp_services AS SELECT * FROM saved",
            "ALTER TABLE koapp_services RENAME TO saved; CREATE TABLE koapp_services AS SELECT * FROM saved",
            "ALTER TABLE koapp_database RENAME TO saved; CREATE VIEW koapp_database AS SELECT * FROM saved",
            "CREATE INDEX extra ON koapp_database(id)",
            "CREATE INDEX extra ON koapp_services(title)",
            "CREATE TABLE dependent (name TEXT REFERENCES koapp_services(name) ON DELETE CASCADE)",
            "CREATE TRIGGER rogue AFTER INSERT ON koapp_services BEGIN INSERT INTO items VALUES (1); END",
            "CREATE TRIGGER rogue AFTER INSERT ON koapp_services BEGIN INSERT INTO items VALUES (1); END;
             PRAGMA writable_schema=ON;
             UPDATE main.sqlite_schema SET tbl_name = tbl_name || char(0) || 'x' WHERE name = 'rogue';
             PRAGMA writable_schema=OFF;",
        ] {
            let project = Project::new();
            let mut db = project.open();
            db.store
                .connection
                .execute_batch("CREATE TABLE items (id INTEGER)")
                .unwrap();
            let credential = enroll(&mut db);
            db.store.connection.execute_batch(corruption).unwrap();
            let name = ServiceName::try_from("other".to_owned()).unwrap();
            let changes = db.store.connection.total_changes();
            let error = db
                .enroll(&name, &credential.secret, None, None)
                .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData, "{corruption}");
            assert_eq!(db.store.connection.total_changes(), changes, "{corruption}");
            let items: i64 = db
                .store
                .connection
                .query_one("SELECT count(*) FROM items", [], |row| row.get(0))
                .unwrap();
            assert_eq!(items, 0);
            db.close().unwrap();
            assert_reopen_refused(&project, "invalid database data");
        }
    }

    #[test]
    fn database_identity_change_stops_catalog_operations() {
        for corruption in [
            "DELETE FROM koapp_database",
            "UPDATE koapp_database SET id='malformed'",
            "UPDATE koapp_database SET id='00000000-0000-4000-8000-000000000000'",
        ] {
            let project = Project::new();
            let mut db = project.open();
            let credential = enroll(&mut db);
            db.store.connection.execute_batch(corruption).unwrap();
            let changes = db.store.connection.total_changes();
            let title = Title::try_from("must not be applied".to_owned()).unwrap();
            for result in [
                db.enroll(
                    &credential.service.name,
                    &credential.secret,
                    Some(&title),
                    None,
                ),
                db.authenticate(&credential, Some(&title), None),
            ] {
                assert_eq!(
                    result.unwrap_err().kind(),
                    io::ErrorKind::InvalidData,
                    "{corruption}"
                );
            }
            assert_eq!(db.store.connection.total_changes(), changes);
            db.close().unwrap();
        }
    }

    #[test]
    fn reopen_refuses_swapped_catalog_indexes() {
        let project = Project::new();
        let mut db = project.open();
        enroll(&mut db);
        let conn = &db.store.connection;
        let first = "sqlite_autoindex_koapp_services_1";
        let second = "sqlite_autoindex_koapp_services_2";
        let root = |name| {
            conn.query_one(
                "SELECT rootpage FROM main.sqlite_schema WHERE name = ?1",
                [name],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
        };
        let first_page = root(first);
        let second_page = root(second);
        conn.execute_batch("PRAGMA writable_schema=ON").unwrap();
        assert_eq!(
            conn.execute(
                "UPDATE main.sqlite_schema SET rootpage = CASE name WHEN ?1 THEN ?4 ELSE ?3 END
             WHERE name IN (?1, ?2)",
                params![first, second, first_page, second_page],
            )
            .unwrap(),
            2
        );
        conn.execute_batch("PRAGMA writable_schema=OFF").unwrap();
        db.close().unwrap();
        assert_reopen_refused(&project, "invalid database data");
    }

    #[test]
    fn stale_wal_path_stops_catalog_operations() {
        let project = Project::new();
        let mut db = project.open();
        let credential = enroll(&mut db);
        let wal = project.state().join("db-wal");
        let saved = project.state().join("saved-wal");
        fs::rename(&wal, &saved).unwrap();
        let title = Title::try_from("must not be applied".to_owned()).unwrap();
        let error = db
            .authenticate(&credential, Some(&title), None)
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        fs::rename(saved, wal).unwrap();
        assert_eq!(
            db.close().unwrap_err().to_string(),
            "database paths changed"
        );
        let mut db = project.open();
        let metadata = db.authenticate(&credential, None, None).unwrap().unwrap();
        assert_eq!(metadata.title.as_ref(), credential.service.name.as_ref());
        db.close().unwrap();
    }
}
