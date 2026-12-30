//! Row ids: `<table>_` and 100 bits as 20 characters of Crockford base32. The bits are 48 of
//! Unix milliseconds and 52 random ones. `webview/app/row-id.ts` is the same generator.

use crate::table_name::row_prefix;
use std::{
    fs::File,
    io::Read,
    sync::{Arc, Mutex, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, functions::FunctionFlags, types::ValueRef};

use super::super::function_error;
use super::schema::identifier;

const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
const PATTERN_TAIL: &str = "_[0-9a-hjkmnp-tv-z]{20}$";

/// The last id of the process, for all tables and connections.
static LAST: Mutex<u128> = Mutex::new(0);

/// The bits that follow `previous`, or `None` above 100 bits.
fn next(previous: u128, milliseconds: u64, random: u64) -> Option<u128> {
    let time = u128::from(milliseconds);
    let bits = if time > previous >> 52 {
        (time << 52) | u128::from(random & ((1 << 52) - 1))
    } else {
        // The same millisecond, or the clock went back.
        previous.checked_add(u128::from(random & u64::from(u32::MAX)).saturating_add(1))?
    };
    (bits >> 100 == 0).then_some(bits)
}

fn generate(last: &Mutex<u128>, milliseconds: u64, random: u64) -> Option<u128> {
    // No panic can leave the number half written.
    let mut last = last.lock().unwrap_or_else(PoisonError::into_inner);
    let bits = next(*last, milliseconds, random)?;
    *last = bits;
    Some(bits)
}

fn text(bits: u128) -> String {
    (0..100u32)
        .step_by(5)
        .rev()
        .filter_map(|shift| ALPHABET.get(usize::try_from((bits >> shift) & 31).ok()?))
        .map(|&byte| char::from(byte))
        .collect()
}

/// The table whose row id `pattern` is.
pub(in crate::storage) fn table(pattern: &str) -> Option<&str> {
    let name = pattern.strip_prefix('^')?.strip_suffix(PATTERN_TAIL)?;
    (identifier(name) && !name.bytes().any(|b| b.is_ascii_uppercase())).then_some(name)
}

/// The verdict of JavaScript for the row id pattern of `table`.
pub(super) fn matches(table: &str, value: &str) -> bool {
    value
        .strip_prefix(table)
        .and_then(|rest| rest.strip_prefix('_'))
        .is_some_and(|rest| rest.len() == 20 && rest.bytes().all(|b| ALPHABET.contains(&b)))
}

/// `new_id(table)`. It stands in a `DEFAULT`, so it must be innocuous.
pub(in crate::storage) fn register(db: &Connection, entropy: Arc<File>) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_INNOCUOUS;
    db.create_scalar_function("new_id", 1, flags, move |ctx| {
        let name = match ctx.get_raw(0) {
            ValueRef::Text(bytes) => std::str::from_utf8(bytes).ok(),
            _ => None,
        }
        .filter(|name| identifier(name))
        .ok_or_else(|| function_error("new_id() takes a table name"))?;
        let failed = || function_error("cannot generate an id");
        let mut random = [0; 8];
        (&*entropy).read_exact(&mut random).map_err(|_| failed())?;
        // A clock before 1970 counts as one that went back.
        let milliseconds = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|time| u64::try_from(time.as_millis()).ok())
            .unwrap_or(0);
        let bits = generate(&LAST, milliseconds, u64::from_le_bytes(random)).ok_or_else(failed)?;
        Ok(format!("{}_{}", row_prefix(name), text(bits)))
    })
}

#[cfg(test)]
mod tests {
    use std::thread;

    use ko_wire::protocol::decode;
    use serde::{Deserialize, Serialize};

    use super::*;

    #[derive(Serialize, Deserialize)]
    struct Case {
        label: String,
        previous: String,
        milliseconds: u64,
        random: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        bits: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    }

    #[test]
    fn follows_the_shared_vectors() {
        let cases: Vec<Case> =
            decode(include_str!("../../../../webview/app/tools/row-id-cases.json").as_bytes())
                .unwrap();
        for case in cases {
            let bits = next(
                case.previous.parse().unwrap(),
                case.milliseconds,
                case.random.parse().unwrap(),
            );
            assert_eq!(bits.map(|b| b.to_string()), case.bits, "{}", case.label);
            assert_eq!(bits.map(text), case.text, "{}", case.label);
        }
    }

    #[test]
    fn increases_across_threads_with_a_stopped_clock_and_one_that_goes_back() {
        let last = Mutex::new(0);
        for milliseconds in [1_000_000, 999] {
            let ids = thread::scope(|scope| {
                let threads: Vec<_> = (0..4)
                    .map(|thread| {
                        let last = &last;
                        scope.spawn(move || {
                            (0..25_000u64)
                                .map(|n| {
                                    let random = n.wrapping_mul(0x9e37_79b9).wrapping_add(thread);
                                    text(generate(last, milliseconds, random).unwrap())
                                })
                                .collect::<Vec<_>>()
                        })
                    })
                    .collect();
                threads
                    .into_iter()
                    .map(|thread| thread.join().unwrap())
                    .collect::<Vec<_>>()
            });
            for of_thread in &ids {
                assert!(of_thread.is_sorted_by(|a, b| a < b));
            }
            let mut all = ids.concat();
            all.sort_unstable();
            all.dedup();
            assert_eq!(all.len(), 100_000);
            // Each batch is later than all before it.
            assert!(all.last().unwrap() <= &text(*last.lock().unwrap()));
        }
    }

    #[test]
    fn the_connections_of_a_process_share_one_order() {
        let ids = thread::scope(|scope| {
            let threads: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        let db = Connection::open_in_memory().unwrap();
                        let entropy = Arc::new(File::open("/dev/urandom").unwrap());
                        register(&db, entropy).unwrap();
                        let mut statement = db.prepare("SELECT new_id('Todo')").unwrap();
                        (0..25_000)
                            .map(|_| statement.query_one([], |row| row.get::<_, String>(0)))
                            .collect::<Result<Vec<_>, _>>()
                            .unwrap()
                    })
                })
                .collect();
            threads
                .into_iter()
                .map(|thread| thread.join().unwrap())
                .collect::<Vec<_>>()
        });
        for of_thread in &ids {
            assert!(of_thread.is_sorted_by(|a, b| a < b));
        }
        let mut all = ids.concat();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), 100_000);
    }

    #[test]
    fn refuses_what_javascript_refuses() {
        let id = "todo_01jgc3k9x2v7m4q8t5wz";
        assert!(matches("todo", id));
        for other in [
            format!("{id}\n"),
            format!("{id}\0"),
            format!(" {id}"),
            id.to_ascii_uppercase(),
            id.replace('0', "o"),
            id.replace('1', "i"),
            id.replace('1', "l"),
            id.replace('w', "u"),
            id[..id.len() - 1].to_owned(),
            format!("{id}0"),
            id.replace('_', "-"),
        ] {
            assert!(!matches("todo", &other), "{other:?}");
        }
        assert_eq!(table(&format!("^a_b{PATTERN_TAIL}")), Some("a_b"));
        for name in ["A", "1a", "", &"a".repeat(64)] {
            assert_eq!(table(&format!("^{name}{PATTERN_TAIL}")), None);
        }
    }
}
