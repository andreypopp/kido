use rusqlite::{Connection, OpenFlags, StatementStatus, params_from_iter};

use super::sales::{Rows, Statement};
use super::{Database, Project, bind, checked, scalar, sql};

#[derive(Debug)]
pub(super) struct Follower(Connection);

impl Follower {
    pub(super) fn open(project: &Project) -> Self {
        let conn = Connection::open_with_flags(
            project.state().join("db"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        conn.set_prepared_statement_cache_capacity(8);
        Self(conn)
    }

    pub(super) fn read(&mut self, query: &Statement) -> (Rows, i32) {
        let tx = self.0.transaction().unwrap();
        let mut statement = tx.prepare_cached(query.sql).unwrap();
        let width = statement.column_count();
        let rows = statement
            .query_map(params_from_iter(&query.args), |row| {
                (0..width).map(|column| row.get(column)).collect()
            })
            .unwrap()
            .collect::<rusqlite::Result<Rows>>()
            .unwrap();
        let reprepares = statement.reset_status(StatementStatus::RePrepare);
        drop(statement);
        tx.commit().unwrap();
        (rows, reprepares)
    }
}

pub(super) fn verify(db: &mut Database, query: &Statement, columns: &[&str], rows: &Rows) {
    checked(db, |tx| {
        let authorized = sql::execute(tx, &bind(query), sql::Mode::Watch)?;
        let cells: Vec<_> = rows
            .iter()
            .map(|row| row.iter().map(scalar).collect::<Vec<_>>())
            .collect();
        assert_eq!(authorized.columns, columns, "{}", query.sql);
        assert_eq!(authorized.rows, cells, "{}", query.sql);
        assert_eq!(authorized.row_count, rows.len(), "{}", query.sql);
        Ok(())
    })
    .unwrap();
}
