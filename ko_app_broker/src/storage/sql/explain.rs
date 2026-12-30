#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use rusqlite::hooks::AuthAction;
use rusqlite::{Error, ffi};

/// The limit of the wire type `Message`.
const BYTES: usize = 1_024;
const TOKEN_CHARS: usize = 64;

/// The text of an error of `sql` for the app that wrote it.
pub(in crate::storage) fn statement(error: &Error, sql: &str, denied: Option<&str>) -> String {
    let mut position = String::new();
    let message = match error {
        Error::SqlInputError { msg, offset, .. } => {
            let message = denied.unwrap_or(msg);
            position = usize::try_from(*offset)
                .ok()
                .and_then(|offset| locate(sql, offset, message))
                .unwrap_or_default();
            message.to_owned()
        }
        _ if denied.is_some() => denied.unwrap_or_default().to_owned(),
        Error::SqliteFailure(_, Some(message)) => message.clone(),
        Error::SqliteFailure(code, None) => ffi::code_to_str(code.extended_code).to_owned(),
        Error::InvalidParameterCount(given, expected) => {
            format!("the statement has {expected} parameters, but {given} values were given")
        }
        Error::MultipleStatement => {
            "only one statement is allowed; use executeBatch for several".to_owned()
        }
        Error::UserFunctionError(error) => error.to_string(),
        Error::NulError(_) | Error::Utf8Error(..) => error.to_string(),
        _ => storage(),
    };
    let mut text = clip(&message, BYTES.saturating_sub(position.len()));
    text.push_str(&position);
    text
}

pub(in crate::storage) fn denial(action: &AuthAction<'_>) -> String {
    use AuthAction::*;
    let text = match *action {
        Function { function_name } => format!("function {function_name} is not available"),
        Read { table_name, .. }
        | Insert { table_name }
        | Delete { table_name }
        | Update { table_name, .. } => {
            format!("table \"{table_name}\" does not exist or is private to koapp")
        }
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

/// An error that is not from the statement. Its own text can contain a path.
pub(in crate::storage) fn storage() -> String {
    "the database of the app failed".to_owned()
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

fn clip(text: &str, bytes: usize) -> String {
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
            ("('b', 'B', 0)", "CHECK constraint failed: sales.item.price"),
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
    fn errors_of_the_interface() {
        let db = database();
        let error = db.execute("SELECT ?1, ?2", [1]).unwrap_err();
        assert_eq!(
            statement(&error, "", None),
            "the statement has 2 parameters, but 1 values were given"
        );
        assert_eq!(
            statement(&Error::MultipleStatement, "", None),
            "only one statement is allowed; use executeBatch for several"
        );
        assert_eq!(
            statement(&Error::InvalidPath("/secret".into()), "", None),
            storage()
        );
    }

    #[test]
    fn a_denial_says_what_is_not_permitted() {
        let db = database();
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
                "table \"sales.item\" does not exist or is private to koapp",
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
            text.len() <= BYTES && text.len() > BYTES - 4,
            "{}",
            text.len()
        );
        assert!(!text.chars().any(char::is_control));
        assert!(text.contains(" (line 1, column 8, near \"`é"), "{text}");
        assert!(!text.contains("sales.item"));
    }
}
