//! Views whose query reads a table function.

use std::num::NonZeroU64;
use std::sync::Arc;

use ko_wire::protocol::tools::Message;
use ko_wire::protocol::tools::data::{Cell, Definition, FunctionRows, Row};

use super::*;
use crate::storage::data::Failure;
use crate::storage::sql::{Allowance, Call, Memory, Rows, SchemaStore};

const RATES: &str = r#"SELECT code, rate FROM "sales.rates"('a') ORDER BY code"#;
const JOINED: &str = r#"SELECT c.name, r.rate FROM "sales.customer" c CROSS JOIN "sales.rates"('b') r
    UNION ALL SELECT code, rate FROM "sales.rates"('a')"#;

fn rates(output: &str) -> Definition {
    let json = format!(
        r#"{{"name":"rates","schema":{{"type":"object","additionalProperties":false,
        "properties":{{"code":{{"type":"string"}},"{output}":{{"type":"integer"}}}},
        "required":["code","{output}"]}},
        "args":[{{"name":"of","schema":{{"type":"string"}},"optional":false}}]}}"#
    );
    decode(json.as_bytes()).unwrap()
}

fn define(f: &mut Fixture, definitions: &[Definition]) {
    let service = f.service.clone();
    f.db.store
        .transaction(WAIT, |tx| {
            let schema = SchemaStore::default().transaction();
            sql::define_functions(&schema, tx, &service, definitions)
        })
        .unwrap();
    f.registry.invalidate();
}

fn fixture() -> Fixture {
    let mut f = Fixture::new();
    define(&mut f, &[rates("rate")]);
    f
}

fn rows(call: &Call, codes: &[&str]) -> Rows {
    let rows = FunctionRows {
        columns: vec!["code".to_owned(), "rate".to_owned()],
        rows: codes
            .iter()
            .map(|code| {
                Row(vec![
                    Cell::Text {
                        value: (*code).to_owned(),
                    },
                    Cell::try_from(&Scalar::Integer(1)).unwrap(),
                ])
            })
            .collect(),
    };
    let memory = Memory::new(&rows, &Arc::default()).unwrap();
    Rows::new(call.clone(), rows, memory).unwrap()
}

/// The snapshot and the query of a reader. `None` if the run answered.
fn reader(f: &mut Fixture, read: &Read) -> Option<Call> {
    assert_eq!(f.registry.acknowledged(read.run), Progress::Continue);
    let loaded = f.reader.functions().load(read.rows.clone());
    let compiled = f.compiled();
    let tx = f.reader.transaction().unwrap();
    let answer = QueryContext::reading(&tx, &compiled)
        .unwrap()
        .watch(&read.statement);
    drop(tx);
    match answer {
        Ok(answer) => {
            f.answer(read, answer);
            None
        }
        Err(_) => Some(loaded.take_missing().expect("a missing call")),
    }
}

fn miss(f: &mut Fixture, read: &Read) {
    let call = reader(f, read).expect("a missing call");
    assert!(f.registry.missing(read.run, call).is_none());
}

/// The calls to send, which all have the service of the view as their caller.
fn asked(f: &mut Fixture) -> Vec<(NonZeroU64, Call)> {
    let asked = f.registry.take_asked();
    asked
        .into_iter()
        .map(|(number, caller, call)| {
            assert_eq!(caller, f.service);
            (number, call)
        })
        .collect()
}

fn one(f: &mut Fixture) -> (NonZeroU64, Call) {
    let mut asked = asked(f);
    assert_eq!(asked.len(), 1, "{asked:?}");
    asked.remove(0)
}

fn answer(f: &mut Fixture, number: NonZeroU64, call: &Call, codes: &[&str]) -> Vec<(Peer, Watch)> {
    assert!(f.registry.fetched(number, Ok(rows(call, codes))).is_none());
    f.registry.take_changed()
}

fn failed(f: &mut Fixture, number: NonZeroU64, kind: Failure) -> Vec<(Peer, Watch)> {
    let refusal = (kind, Message::try_from("no".to_owned()).ok());
    let error = f.registry.fetched(number, Err(refusal));
    error.map_or_else(Vec::new, |((found, _), subscribers)| {
        assert_eq!(found, kind);
        subscribers
    })
}

fn call(opened: &Opened) {
    assert!(matches!(opened, Opened::Call), "{opened:?}");
}

/// Whether the client, which has the last rows, has something to do.
fn due(f: &Fixture, watch: Watch) -> bool {
    let version = f.registry.view(watch).unwrap().version.into();
    f.registry
        .needs_refresh(peer(1), watch, Some(version))
        .unwrap()
}

/// A view with the rows `codes` of the one call of `sql`.
fn filled(f: &mut Fixture, sql: &str, codes: &[&str]) -> (Watch, Call) {
    let (watch, opened) = f.open(1, sql);
    miss(f, &read(opened));
    call(&f.refresh(1, watch));
    let (number, made) = one(f);
    assert_eq!(answer(f, number, &made, codes), [(peer(1), watch)]);
    let next = read(f.refresh(1, watch));
    assert!(reader(f, &next).is_none());
    (watch, made)
}

#[test]
fn a_missing_call_is_asked_once_and_the_query_runs_with_its_rows() {
    let mut f = fixture();
    let (watch, opened) = f.open(1, RATES);
    let first = read(opened);
    assert!(first.rows.is_empty());
    assert!(asked(&mut f).is_empty());
    miss(&mut f, &first);
    call(&f.refresh(1, watch));
    let (number, made) = one(&mut f);
    assert_eq!(made.function(), "rates");
    call(&f.refresh(1, watch));
    assert!(asked(&mut f).is_empty());
    assert!(!due(&f, watch));
    assert_eq!(
        answer(&mut f, number, &made, &["x", "y"]),
        [(peer(1), watch)]
    );
    let next = read(f.refresh(1, watch));
    assert_eq!(next.rows.len(), 1);
    assert!(reader(&mut f, &next).is_none());
    assert_eq!(f.rows(1, watch), (2, 1));
    assert!(!due(&f, watch));
}

#[test]
fn a_commit_runs_the_query_with_the_kept_rows_and_asks_nothing() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, JOINED, &["x"]);
    // The empty table keeps the query from the second call.
    f.insert(0);
    let next = read(f.refresh(1, watch));
    assert_eq!(next.rows.len(), 1);
    miss(&mut f, &next);
    assert!(due(&f, watch));
}

#[test]
fn changed_during_a_fetch_asks_once_more() {
    let mut f = fixture();
    let (watch, opened) = f.open(1, RATES);
    miss(&mut f, &read(opened));
    call(&f.refresh(1, watch));
    let (number, made) = one(&mut f);
    let service = f.service.clone();
    f.registry.changed(&service, &["other".to_owned()]);
    assert!(!due(&f, watch));
    f.registry.changed(&service, &["rates".to_owned()]);
    f.registry.changed(&service, &["rates".to_owned()]);
    assert!(asked(&mut f).is_empty());
    assert!(!due(&f, watch), "a fetch is running");
    answer(&mut f, number, &made, &["x"]);
    let next = read(f.refresh(1, watch));
    let (again, _) = one(&mut f);
    assert!(again > number);
    assert!(reader(&mut f, &next).is_none());
    assert_eq!(f.rows(1, watch).0, 1);
    answer(&mut f, again, &made, &["x", "y"]);
    let last = read(f.refresh(1, watch));
    assert!(reader(&mut f, &last).is_none());
    assert_eq!(f.rows(1, watch).0, 2);
    assert!(asked(&mut f).is_empty() && !due(&f, watch));
}

#[test]
fn changed_marks_the_kept_rows_and_the_next_client_asks() {
    let mut f = fixture();
    let (watch, made) = filled(&mut f, RATES, &["x"]);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    assert_eq!(f.registry.take_changed(), [(peer(1), watch)]);
    assert!(due(&f, watch));
    assert!(asked(&mut f).is_empty());
    // Until then the old rows stay.
    assert!(matches!(f.refresh(1, watch), Opened::Ready));
    let (number, _) = one(&mut f);
    assert!(!due(&f, watch));
    answer(&mut f, number, &made, &["y", "z"]);
    let next = read(f.refresh(1, watch));
    assert!(reader(&mut f, &next).is_none());
    assert_eq!(f.rows(1, watch), (2, 2));
}

#[test]
fn an_answer_during_a_run_with_the_old_rows_runs_again() {
    let mut f = fixture();
    let (watch, made) = filled(&mut f, RATES, &["x"]);
    f.insert(0);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    // `RATES` reads no table: the run is the one of the due call.
    assert!(matches!(f.refresh(1, watch), Opened::Ready));
    let (number, _) = one(&mut f);
    answer(&mut f, number, &made, &["y"]);
    let old = read(f.refresh(1, watch));
    f.registry.changed(&service, &["rates".to_owned()]);
    let second = f.refresh(1, watch);
    assert!(
        matches!(second, Opened::Wait(run) if run == old.run),
        "{second:?}"
    );
    let (number, _) = one(&mut f);
    // The answer comes while the run with the rows before it works.
    answer(&mut f, number, &made, &["y", "z"]);
    assert!(matches!(f.refresh(1, watch), Opened::Later(run) if run == old.run));
    assert!(reader(&mut f, &old).is_none());
    assert_eq!(f.rows(1, watch).0, 1);
    assert!(due(&f, watch));
    let last = read(f.refresh(1, watch));
    assert!(reader(&mut f, &last).is_none());
    assert_eq!(f.rows(1, watch).0, 2);
    assert!(!due(&f, watch));
}

#[test]
fn an_answer_between_the_run_and_its_missing_call_runs_again() {
    let mut f = fixture();
    let (watch, opened) = f.open(1, JOINED);
    let first = read(opened);
    miss(&mut f, &first);
    call(&f.refresh(1, watch));
    let (number, made) = one(&mut f);
    answer(&mut f, number, &made, &["x"]);
    let second = read(f.refresh(1, watch));
    f.registry.missing(second.run, made.clone());
    assert!(due(&f, watch));
    assert!(asked(&mut f).is_empty());
    let third = read(f.refresh(1, watch));
    assert!(reader(&mut f, &third).is_none());
}

#[test]
fn a_failed_new_call_keeps_the_rows_until_changed() {
    let mut f = fixture();
    let (watch, made) = filled(&mut f, JOINED, &["x"]);
    assert_eq!(f.rows(1, watch).0, 1);
    f.insert(0);
    let next = read(f.refresh(1, watch));
    miss(&mut f, &next);
    // The last rows stay.
    assert!(matches!(f.refresh(1, watch), Opened::Ready));
    let (number, other) = one(&mut f);
    assert_ne!(other, made);
    assert!(failed(&mut f, number, Failure::Refused).is_empty());
    assert!(!due(&f, watch));
    assert_eq!(f.rows(1, watch).0, 1);
    f.insert(0);
    let run = read(f.refresh(1, watch));
    miss(&mut f, &run);
    assert!(asked(&mut f).is_empty() && !due(&f, watch));
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    assert!(due(&f, watch));
    f.refresh(1, watch);
    assert_eq!(asked(&mut f).len(), 2);
}

#[test]
fn a_commit_which_makes_the_failed_call_unnecessary_runs() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, JOINED, &["x"]);
    f.insert(0);
    let next = read(f.refresh(1, watch));
    miss(&mut f, &next);
    assert!(matches!(f.refresh(1, watch), Opened::Ready));
    let (number, _) = one(&mut f);
    failed(&mut f, number, Failure::Refused);
    f.write(r#"DELETE FROM "sales.customer""#);
    let next = read(f.refresh(1, watch));
    assert!(reader(&mut f, &next).is_none());
    assert_eq!(f.rows(1, watch).0, 1);
}

#[test]
fn a_service_which_is_not_ready_fails_no_watch_and_a_throw_does() {
    let mut f = fixture();
    for (kind, error) in [(Failure::Unavailable, false), (Failure::Refused, true)] {
        let (watch, opened) = f.open(1, RATES);
        miss(&mut f, &read(opened));
        call(&f.refresh(1, watch));
        let (number, _) = one(&mut f);
        let subscribers = failed(&mut f, number, kind);
        assert_eq!(subscribers == [(peer(1), watch)], error, "{kind:?}");
        assert!(!due(&f, watch));
        assert!(asked(&mut f).is_empty());
        f.registry.unwatch(peer(1), watch);
    }
}

#[test]
fn a_new_client_of_a_view_without_rows_asks_again() {
    let mut f = fixture();
    let (watch, opened) = f.open(1, RATES);
    miss(&mut f, &read(opened));
    call(&f.refresh(1, watch));
    let (number, _) = one(&mut f);
    failed(&mut f, number, Failure::Unavailable);
    let (_, opened) = f.open(2, RATES);
    call(&opened);
    one(&mut f);
}

#[test]
fn a_view_which_goes_stops_its_fetches() {
    let mut f = fixture();
    for end in 0..3 {
        let (watch, opened) = f.open(1, RATES);
        miss(&mut f, &read(opened));
        call(&f.refresh(1, watch));
        let (number, made) = one(&mut f);
        assert!(f.registry.take_stopped().is_empty());
        match end {
            0 => assert!(f.registry.unwatch(peer(1), watch)),
            1 => f.registry.retire_peer(peer(1)),
            _ => {
                let service = f.service.clone();
                f.registry.changed(&service, &["rates".to_owned()]);
                answer(&mut f, number, &made, &["x"]);
                let run = read(f.refresh(1, watch));
                let (again, _) = one(&mut f);
                f.registry.cancel(run.run);
                assert_eq!(f.registry.take_stopped(), [again]);
                assert!(!f.registry.has_watches());
                continue;
            }
        }
        assert_eq!(f.registry.take_stopped(), [number], "{end}");
        assert!(!f.registry.has_watches());
        // A late answer changes nothing.
        assert!(
            f.registry
                .fetched(number, Ok(rows(&made, &["x"])))
                .is_none()
        );
        assert!(f.registry.take_changed().is_empty());
    }
}

#[test]
fn another_definition_drops_the_rows_and_a_table_of_another_keeps_them() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, RATES, &["x"]);
    define(
        &mut f,
        &[rates("rate"), {
            let mut other = rates("rate");
            other.name = "more".to_owned();
            other
        }],
    );
    let next = read(f.refresh(1, watch));
    assert_eq!(next.rows.len(), 1);
    assert!(reader(&mut f, &next).is_none());
    assert!(asked(&mut f).is_empty());
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    let (number, _) = one(&mut f);
    define(&mut f, &[rates("price")]);
    let next = read(f.refresh(1, watch));
    assert!(next.rows.is_empty());
    assert_eq!(f.registry.take_stopped(), [number]);
}

#[test]
fn the_rows_count_in_the_memory_of_the_watches() {
    let mut f = fixture();
    let limit = 256 * 1024;
    f.registry = Registry::with_allowance(f.db.id(), Allowance::with_reserve(limit, 0));
    f.registry.sqlite_only = true;
    let before = f.registry.retained();
    let (watch, made) = filled(&mut f, RATES, &["x"]);
    let small = f.registry.retained();
    assert!(small > before);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    let (number, _) = one(&mut f);
    let big = "a".repeat(limit);
    // A view with rows keeps them.
    assert!(
        f.registry
            .fetched(number, Ok(rows(&made, &[&big])))
            .is_none()
    );
    assert_eq!(f.registry.retained(), small);
    assert!(!due(&f, watch));
    f.registry.unwatch(peer(1), watch);
    assert_eq!(f.registry.retained(), before);
    let (watch, opened) = f.open(1, RATES);
    miss(&mut f, &read(opened));
    call(&f.refresh(1, watch));
    let (number, made) = one(&mut f);
    let ((kind, text), subscribers) = f
        .registry
        .fetched(number, Ok(rows(&made, &[&big])))
        .unwrap();
    assert_eq!(kind, Failure::Busy);
    assert_eq!(
        text.unwrap().as_ref(),
        "The live queries have no memory for the rows of \"sales.rates\". Ask for fewer rows."
    );
    assert_eq!(subscribers, [(peer(1), watch)]);
}

#[test]
fn a_new_client_of_a_view_with_rows_gets_them_and_asks_nothing() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, RATES, &["x"]);
    let (_, opened) = f.open(2, RATES);
    assert!(matches!(opened, Opened::Ready), "{opened:?}");
    assert!(asked(&mut f).is_empty());
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    one(&mut f);
    let (_, opened) = f.open(3, RATES);
    assert!(
        matches!(opened, Opened::Ready | Opened::Wait(_)),
        "{opened:?}"
    );
    assert!(asked(&mut f).is_empty());
}

#[test]
fn a_service_lost_during_a_fetch_is_asked_again_after_its_start() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, RATES, &["x"]);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    let (number, _) = one(&mut f);
    assert!(failed(&mut f, number, Failure::Unavailable).is_empty());
    assert!(!due(&f, watch));
    assert!(asked(&mut f).is_empty());
    // The SDK says this after the start.
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    one(&mut f);
}

#[test]
fn a_new_call_is_asked_while_another_is_fetched_again() {
    let mut f = fixture();
    let (watch, first) = filled(&mut f, JOINED, &["x"]);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    let (again, _) = one(&mut f);
    f.insert(0);
    let run = read(f.refresh(1, watch));
    miss(&mut f, &run);
    call_or_ready(&f.refresh(1, watch));
    let (number, second) = one(&mut f);
    assert!(second != first);
    assert!(f.registry.take_stopped().is_empty());
    answer(&mut f, again, &first, &["y"]);
    answer(&mut f, number, &second, &["z"]);
    let run = read(f.refresh(1, watch));
    assert_eq!(run.rows.len(), 2);
    assert!(reader(&mut f, &run).is_none());
    assert!(asked(&mut f).is_empty());
}

/// A view with old rows shows them while it waits.
fn call_or_ready(opened: &Opened) {
    assert!(matches!(opened, Opened::Call | Opened::Ready), "{opened:?}");
}

#[test]
fn a_view_which_gives_its_state_back_keeps_its_rows_and_its_fetch() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, RATES, &["x"]);
    let held = f.registry.retained();
    f.registry.allowance = Allowance::with_reserve(held - 1, 0);
    f.registry.make_room();
    // Only a seed can be taken from a view.
    assert_eq!(f.registry.retained(), held);
    f.registry.allowance = Allowance::with_reserve(1 << 20, 0);
    f.registry.invalidate();
    let run = read(f.refresh(1, watch));
    assert_eq!(run.rows.len(), 1);
    assert!(reader(&mut f, &run).is_none());
    assert!(asked(&mut f).is_empty());

    f.registry.unwatch(peer(1), watch);
    let (watch, opened) = f.open(1, RATES);
    miss(&mut f, &read(opened));
    call(&f.refresh(1, watch));
    one(&mut f);
    f.registry.invalidate();
    let run = read(f.refresh(1, watch));
    miss(&mut f, &run);
    call(&f.refresh(1, watch));
    assert!(asked(&mut f).is_empty());
    assert!(f.registry.take_stopped().is_empty());
}

fn throws(f: &mut Fixture, number: NonZeroU64) -> Vec<(Peer, Watch)> {
    failed(f, number, Failure::Refused)
}

/// A run of an answered view of `JOINED`, which has missed its second call but not said so.
fn missed(f: &mut Fixture, watch: Watch) -> (Run, Call) {
    f.insert(0);
    let run = read(f.refresh(1, watch));
    let call = reader(f, &run).expect("a second call");
    (run.run, call)
}

#[test]
fn a_commit_before_the_report_of_a_missing_call_is_not_lost() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, JOINED, &["x"]);
    let (run, second) = missed(&mut f, watch);
    f.insert(0);
    assert!(f.registry.missing(run, second).is_none());
    // The query runs again at once, and asks for the second call.
    read(f.refresh(1, watch));
    let (number, _) = one(&mut f);
    assert!(throws(&mut f, number).is_empty());
}

#[test]
fn new_rows_before_the_report_of_a_missing_call_are_not_lost() {
    let mut f = fixture();
    let (watch, first) = filled(&mut f, JOINED, &["x"]);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    let (again, _) = one(&mut f);
    let (run, second) = missed(&mut f, watch);
    answer(&mut f, again, &first, &["y"]);
    assert!(f.registry.missing(run, second).is_none());
    // The query runs again at once, and asks for the second call.
    read(f.refresh(1, watch));
    let (number, _) = one(&mut f);
    assert!(throws(&mut f, number).is_empty());
}

#[test]
fn a_throw_of_a_call_which_has_rows_ends_no_opening_watch() {
    let mut f = fixture();
    f.insert(0);
    let (watch, opened) = f.open(1, JOINED);
    miss(&mut f, &read(opened));
    call(&f.refresh(1, watch));
    let (number, first) = one(&mut f);
    answer(&mut f, number, &first, &["x"]);
    let run = read(f.refresh(1, watch));
    miss(&mut f, &run);
    call(&f.refresh(1, watch));
    one(&mut f);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    let (again, _) = one(&mut f);
    assert!(throws(&mut f, again).is_empty());
}

#[test]
fn a_throw_after_invalidate_ends_no_new_client_of_an_answered_view() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, RATES, &["x"]);
    let service = f.service.clone();
    f.registry.changed(&service, &["rates".to_owned()]);
    f.refresh(1, watch);
    let (number, _) = one(&mut f);
    f.registry.invalidate();
    f.open(2, RATES);
    assert!(throws(&mut f, number).is_empty());
}

#[test]
fn a_commit_runs_an_invalidated_view_which_waits_once() {
    let mut f = fixture();
    let (watch, _) = filled(&mut f, JOINED, &["x"]);
    let (run, second) = missed(&mut f, watch);
    assert!(f.registry.missing(run, second).is_none());
    f.refresh(1, watch);
    let (number, _) = one(&mut f);
    throws(&mut f, number);
    f.registry.invalidate();
    let run = read(f.refresh(1, watch));
    miss(&mut f, &run);
    call(&f.refresh(1, watch));
    f.registry.take_changed();
    for _ in 0..2 {
        f.insert(0);
        assert_eq!(f.registry.take_changed(), [(peer(1), watch)]);
        let run = read(f.refresh(1, watch));
        miss(&mut f, &run);
        call(&f.refresh(1, watch));
        assert!(f.registry.take_changed().is_empty());
        assert!(asked(&mut f).is_empty());
    }
}

#[test]
fn arguments_without_room_refuse_the_run_and_stay_out_of_the_view() {
    let big = r#"{"name":"big","schema":{"type":"object","additionalProperties":false,
        "properties":{"code":{"type":"string"}},"required":["code"]},"args":[
        {"name":"a","schema":{"type":"string"},"optional":false},
        {"name":"b","schema":{"type":"string"},"optional":false},
        {"name":"c","schema":{"type":"string"},"optional":false}]}"#;
    for (param, kind, says) in [
        (
            "a".repeat(4096),
            Failure::Busy,
            r#"The live queries have no memory for the arguments of "sales.big". Ask for fewer arguments."#,
        ),
        (
            "\u{1}".repeat(950_000),
            Failure::Refused,
            r#"the arguments of "sales.big" are larger than 15.9 MiB"#,
        ),
    ] {
        let mut f = fixture();
        define(&mut f, &[decode(big.as_bytes()).unwrap()]);
        f.registry = Registry::with_allowance(f.db.id(), Allowance::with_reserve(1 << 30, 0));
        f.registry.sqlite_only = true;
        let sql = r#"SELECT code FROM "sales.big"($1, $1, $1)"#;
        let (_, opened) = f.open_with(1, sql, vec![Scalar::Text(param)]);
        let run = read(opened);
        let missing = reader(&mut f, &run).expect("a missing call");
        let held = f.registry.retained();
        if kind == Failure::Busy {
            f.registry.allowance = Allowance::with_reserve(held + 100, 0);
        }
        let (found, message) = f.registry.missing(run.run, missing).expect("a refusal");
        assert_eq!(found, kind);
        assert_eq!(message.unwrap().as_ref().as_str(), says);
        assert_eq!(f.registry.retained(), held);
        assert!(asked(&mut f).is_empty());
    }
}
