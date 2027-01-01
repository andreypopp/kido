#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use crate::TableName;
use std::collections::BTreeMap;

use rusqlite::hooks::AuthAction;
use rusqlite::{Error, ErrorCode, ffi};

use super::{check, schema};

/// The limit of the wire type `Message`.
pub(super) const BYTES: usize = 1_024;
const TOKEN_CHARS: usize = 64;

/// `error` with the text for the app as its message, and with a code which keeps its kind.
/// An error which is not of the statement stays as it is: its text can contain a path.
pub(in crate::storage) fn explained(error: Error, sql: &str, denied: Option<&str>) -> Error {
    use ErrorCode::*;
    let (code, denied) = match &error {
        Error::SqliteFailure(code, _) | Error::SqlInputError { error: code, .. } => {
            match code.code {
                // A refusal of the authorizer. A fault after it keeps its own code.
                AuthorizationForStatementDenied | Unknown if denied.is_some() => {
                    (ffi::SQLITE_AUTH, denied)
                }
                ConstraintViolation
                | Unknown
                | TypeMismatch
                | TooBig
                | AuthorizationForStatementDenied => (code.extended_code.get(), None),
                _ => return error,
            }
        }
        // A `UserFunctionError` stays: it has a text of its own, and a reader of the error
        // knows stored data which is not valid by its variant.
        Error::MultipleStatement => (ffi::SQLITE_ERROR, None),
        _ => return error,
    };
    let text = statement(&error, sql, denied);
    Error::SqliteFailure(ffi::Error::new(code), Some(text))
}

/// `function_error` for a text which has values of the statement.
pub(in crate::storage) fn refused(text: String) -> Error {
    let source = std::io::Error::new(std::io::ErrorKind::InvalidData, clip(&text, BYTES));
    Error::UserFunctionError(Box::new(source))
}

/// The text of an error of a statement of a batch. `number` starts at 1.
pub(in crate::storage) fn numbered(error: Error, number: usize) -> Error {
    match error {
        Error::SqliteFailure(code, Some(text)) => Error::SqliteFailure(
            code,
            Some(clip(&format!("statement {number}: {text}"), BYTES)),
        ),
        Error::UserFunctionError(error) => Error::SqliteFailure(
            ffi::Error::new(ffi::SQLITE_ERROR),
            Some(clip(&format!("statement {number}: {error}"), BYTES)),
        ),
        error => error,
    }
}

/// `error` with the text of [`check::refusal`] if it is a `CHECK` which refused a row id.
/// Call it before anything else runs on the thread of the statement.
pub(super) fn refused_id(error: Error, tables: &BTreeMap<TableName, schema::Table>) -> Error {
    match error {
        Error::SqliteFailure(code, Some(message))
            if code.extended_code.get() == ffi::SQLITE_CONSTRAINT_CHECK =>
        {
            let text = constraint(&message).and_then(|name| check::refusal(tables, name));
            Error::SqliteFailure(code, Some(text.unwrap_or(message)))
        }
        error => error,
    }
}

/// The name of the constraint of a failed `CHECK`.
fn constraint(message: &str) -> Option<&str> {
    message.strip_prefix("CHECK constraint failed: ")
}

/// The text of a `CHECK`. SQLite gives the name of the constraint, `service.table.field`.
/// A table name contains a dot.
fn check_text(message: &str) -> Option<String> {
    let (table, field) = constraint(message)?.rsplit_once('.')?;
    table
        .contains('.')
        .then(|| format!("CHECK constraint failed: field \"{field}\" of table \"{table}\""))
}

/// The text of an error of `sql` for the app that wrote it.
fn statement(error: &Error, sql: &str, denied: Option<&str>) -> String {
    let mut position = String::new();
    let message = match error {
        Error::SqlInputError {
            msg,
            sql: tail,
            offset,
            ..
        } => {
            let message = denied.unwrap_or(msg);
            // The offset is in the statement which SQLite prepared, a tail of `sql`.
            let before = if sql.ends_with(tail.as_str()) {
                sql.len().saturating_sub(tail.len())
            } else {
                0
            };
            position = usize::try_from(*offset)
                .ok()
                .and_then(|offset| locate(sql, offset.checked_add(before)?, message))
                .unwrap_or_default();
            message.to_owned()
        }
        _ if denied.is_some() => denied.unwrap_or_default().to_owned(),
        Error::SqliteFailure(_, Some(message)) => check_text(message).unwrap_or(message.clone()),
        Error::SqliteFailure(code, None) => ffi::code_to_str(code.extended_code.get()).to_owned(),
        // `MultipleStatement`: the only other error which `explained` passes.
        _ => "only one statement is allowed; use executeBatch for several".to_owned(),
    };
    // A batch adds its number in front, and the position must stay.
    let room = BYTES.saturating_sub(NUMBER).saturating_sub(position.len());
    let mut text = clip(&message, room);
    text.push_str(&position);
    text
}

/// The bytes of the longest number of a statement, `statement 18446744073709551615: `.
const NUMBER: usize = 32;

/// The text for a table which an app cannot use.
pub(in crate::storage) fn unavailable(table: &str) -> String {
    clip(
        &format!("table \"{table}\" is not available to apps"),
        BYTES,
    )
}

pub(in crate::storage) fn source_write(table: &str) -> String {
    format!("\"{table}\" gets its rows from its service, so SQL cannot write it")
}

pub(in crate::storage) fn denial(action: &AuthAction<'_>) -> String {
    use AuthAction::*;
    let text = match *action {
        // SQLite writes its schema table first for each DDL statement.
        Insert { table_name } | Delete { table_name } | Update { table_name, .. }
            if table_name.starts_with("sqlite_") =>
        {
            "DDL is not allowed; use define()".to_owned()
        }
        Function { function_name } => format!("function {function_name} is not available"),
        Read { table_name, .. }
        | Insert { table_name }
        | Delete { table_name }
        | Update { table_name, .. } => unavailable(table_name),
        Pragma { .. } => "PRAGMA is not allowed".to_owned(),
        Attach { .. } | Detach { .. } => "ATTACH is not allowed".to_owned(),
        Transaction { .. } | Savepoint { .. } => {
            "transaction control is not allowed; use transact()".to_owned()
        }
        CreateIndex { .. }
        | CreateTable { .. }
        | CreateTempIndex { .. }
        | CreateTempTable { .. }
        | CreateTempTrigger { .. }
        | CreateTempView { .. }
        | CreateTrigger { .. }
        | CreateView { .. }
        | CreateVtable { .. }
        | DropIndex { .. }
        | DropTable { .. }
        | DropTempIndex { .. }
        | DropTempTable { .. }
        | DropTempTrigger { .. }
        | DropTempView { .. }
        | DropTrigger { .. }
        | DropView { .. }
        | DropVtable { .. }
        | AlterTable { .. } => "DDL is not allowed; use define()".to_owned(),
        Select => "SELECT is not allowed".to_owned(),
        Recursive => "a recursive query is not allowed".to_owned(),
        Reindex { .. } => "REINDEX is not allowed".to_owned(),
        Analyze { .. } => "ANALYZE is not allowed".to_owned(),
        Unknown { code, .. } => format!("SQL operation {code} is not allowed"),
        _ => "this SQL operation is not allowed".to_owned(),
    };
    clip(&text, BYTES)
}

fn locate(sql: &str, offset: usize, message: &str) -> Option<String> {
    let before = sql.get(..offset)?;
    let line = before.matches('\n').count().saturating_add(1);
    let column = before
        .rsplit('\n')
        .next()?
        .chars()
        .count()
        .saturating_add(1);
    let token = token(sql.get(offset..)?);
    let near = if token.is_empty() || message.contains(&format!("near \"{token}\"")) {
        String::new()
    } else {
        format!(", near \"{token}\"")
    };
    Some(clip(
        &format!(" (line {line}, column {column}{near})"),
        BYTES / 2,
    ))
}

/// The word, the quoted name or the symbol at the start of `rest`.
fn token(rest: &str) -> String {
    let word = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    let mut chars = rest.chars();
    let Some(first) = chars.next().filter(|c| !c.is_whitespace()) else {
        return String::new();
    };
    let mut token = String::from(first);
    let close = match first {
        '\'' | '"' | '`' => Some(first),
        '[' => Some(']'),
        _ => None,
    };
    if let Some(close) = close {
        let mut chars = chars.peekable();
        while let Some(c) = chars.next() {
            token.push(c);
            if c == close {
                // A doubled quote is a part of the name.
                match chars.next_if_eq(&close) {
                    Some(quote) if close != ']' => token.push(quote),
                    _ => break,
                }
            }
        }
    } else if word(first) {
        token.extend(chars.take_while(|c| word(*c)));
    }
    token.chars().take(TOKEN_CHARS).collect()
}

pub(super) fn clip(text: &str, bytes: usize) -> String {
    let mut clipped = String::new();
    for c in text.chars() {
        let c = if c.is_control() { ' ' } else { c };
        if clipped.len().saturating_add(c.len_utf8()) > bytes {
            break;
        }
        clipped.push(c);
    }
    if clipped.is_empty() {
        clipped.push_str("SQL error");
    }
    clipped
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::sync::{Arc, Mutex};

    use rusqlite::Connection;
    use rusqlite::hooks::{AuthContext, Authorization};

    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE \"sales.item\" (
                sku TEXT UNIQUE,
                name TEXT NOT NULL,
                price INTEGER CONSTRAINT \"sales.item.price\" CHECK (price > 0)
             ) STRICT;
             INSERT INTO \"sales.item\" VALUES ('a', 'A', 1);",
        )
        .unwrap();
        db
    }

    fn explain(db: &Connection, sql: &str) -> String {
        let error = db.prepare(sql).map(|mut s| s.raw_execute()).and_then(|r| r);
        statement(&error.unwrap_err(), sql, None)
    }

    #[test]
    fn input_errors_have_a_position() {
        let db = database();
        for (sql, expected) in [
            (
                "SELECT 'é',\n 'ü', nope FROM \"sales.item\"",
                "no such column: nope (line 2, column 7, near \"nope\")",
            ),
            ("SELECT * FROM missing", "no such table: missing"),
            ("SELEC 1", "near \"SELEC\": syntax error (line 1, column 1)"),
            ("SELECT (", "incomplete input"),
        ] {
            assert_eq!(explain(&db, sql), expected, "{sql}");
        }
    }

    #[test]
    fn constraint_and_type_errors_name_their_column() {
        let db = database();
        for (values, expected) in [
            ("('a', 'B', 1)", "UNIQUE constraint failed: sales.item.sku"),
            (
                "('b', NULL, 1)",
                "NOT NULL constraint failed: sales.item.name",
            ),
            (
                "('b', 'B', 0)",
                r#"CHECK constraint failed: field "price" of table "sales.item""#,
            ),
            (
                "('b', 'B', 'x')",
                "cannot store TEXT value in INTEGER column sales.item.price",
            ),
        ] {
            let sql = format!("INSERT INTO \"sales.item\" VALUES {values}");
            assert_eq!(explain(&db, &sql), expected);
        }
    }

    #[test]
    fn a_storage_fault_keeps_no_text_for_the_app() {
        for code in [ffi::SQLITE_IOERR, ffi::SQLITE_CORRUPT, ffi::SQLITE_FULL] {
            let fault = || {
                let text = "disk I/O error at /private/path".to_owned();
                Error::SqliteFailure(ffi::Error::new(code), Some(text))
            };
            // The error stays as it is, so the storage process sees a fault and gives no text.
            assert_eq!(explained(fault(), "SELECT 1", None), fault());
        }
    }

    #[test]
    fn the_position_is_in_the_whole_text_for_a_later_statement() {
        let db = database();
        let sql = "SELECT 1;\nSELECT nope";
        use rusqlite::fallible_iterator::FallibleIterator;
        let mut batch = rusqlite::Batch::new(&db, sql);
        batch.next().unwrap();
        let error = batch.next().map(drop).unwrap_err();
        let text = explained(error, sql, None).to_string();
        assert_eq!(
            text,
            "no such column: nope (line 2, column 8, near \"nope\")"
        );
    }

    #[test]
    fn a_fault_keeps_its_code_after_a_refusal() {
        for code in [ffi::SQLITE_NOMEM, ffi::SQLITE_IOERR] {
            let fault = || Error::SqliteFailure(ffi::Error::new(code), None);
            assert_eq!(explained(fault(), "SELECT 1", Some("refused")), fault());
        }
    }

    #[test]
    fn a_long_text_keeps_its_position_in_a_batch() {
        let db = database();
        let sql = format!("SELECT `{}` FROM \"sales.item\"", "é".repeat(2_000));
        let error = db.prepare(&sql).map(drop).unwrap_err();
        let text = numbered(explained(error, &sql, None), usize::MAX).to_string();
        assert!(text.len() <= BYTES, "{}", text.len());
        assert!(text.ends_with("éé\")"), "{text}");
    }

    #[test]
    fn a_text_with_values_has_no_control_character() {
        let text = refused("name \"a\u{1}\"".to_owned()).to_string();
        assert_eq!(text, "name \"a \"");
    }

    #[test]
    fn a_denial_says_what_is_not_permitted() {
        let mut db = database();
        let denied = Arc::new(Mutex::new(None));
        let seen = Arc::clone(&denied);
        db.authorizer(Some(move |context: AuthContext<'_>| {
            let refused = match context.action {
                AuthAction::Function { function_name } => function_name == "load_extension",
                AuthAction::Read { column_name, .. } => column_name == "price",
                AuthAction::Pragma { .. } | AuthAction::CreateTable { .. } => true,
                _ => false,
            };
            if refused {
                *seen.lock().unwrap() = Some(denial(&context.action));
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }))
        .unwrap();
        for (sql, expected) in [
            (
                "SELECT load_extension('x')",
                "function load_extension is not available",
            ),
            (
                "SELECT price FROM \"sales.item\"",
                "table \"sales.item\" is not available to apps",
            ),
            ("PRAGMA user_version", "PRAGMA is not allowed"),
            ("CREATE TABLE t (n)", "DDL is not allowed; use define()"),
        ] {
            let error = db.prepare(sql).unwrap_err();
            let text = statement(&error, sql, denied.lock().unwrap().take().as_deref());
            assert!(text.starts_with(expected), "{sql}: {text}");
            assert!(!text.contains("authorized") && !text.contains("prohibited"));
        }
    }

    #[test]
    fn a_long_message_is_cut_and_keeps_its_position() {
        let db = database();
        let sql = format!("SELECT `{}\nx` FROM \"sales.item\"", "é".repeat(2_000));
        let error = db.prepare(&sql).unwrap_err();
        let text = statement(&error, &sql, None);
        assert!(
            text.len() <= BYTES && text.len() > BYTES - NUMBER - 4,
            "{}",
            text.len()
        );
        assert!(!text.chars().any(char::is_control));
        assert!(text.contains(" (line 1, column 8, near \"`é"), "{text}");
        assert!(!text.contains("sales.item"));
    }
}
