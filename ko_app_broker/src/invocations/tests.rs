use std::time::Duration;

use ko_wire::protocol::tools::{
    Description, ServiceId, ServiceName,
    invoke::{Definition, Definitions, Query, ResultText, SchemaText},
};

use super::*;

fn actor(name: &str, id: u8) -> Service {
    Service {
        id: ServiceId::try_from(format!("00000000-0000-4000-8000-{id:012}")).unwrap(),
        name: ServiceName::try_from(name.to_owned()).unwrap(),
    }
}

fn tool(name: &str) -> ToolName {
    ToolName::try_from(name.to_owned()).unwrap()
}

fn definition(name: &str, description: &str, schema: &str) -> Definition {
    Definition {
        name: LocalName::try_from(name.to_owned()).unwrap(),
        description: Description::try_from(description.to_owned()).unwrap(),
        input: SchemaText::try_from(schema.to_owned()).unwrap(),
        output: SchemaText::try_from("true".to_owned()).unwrap(),
    }
}

fn one(name: &str, description: &str, schema: &str) -> Definitions {
    Definitions::try_from(vec![definition(name, description, schema)]).unwrap()
}

fn id(digit: char) -> InvocationId {
    InvocationId::try_from(digit.to_string().repeat(32)).unwrap()
}

fn args() -> Args {
    Args::try_from(r#"{"n":1}"#.to_owned()).unwrap()
}

fn success() -> Completion {
    Completion::Success {
        result: ResultText::try_from("42".to_owned()).unwrap(),
    }
}

fn failed<P, T>(ticket: T, error: Error) -> Effect<P, T> {
    Effect::Caller {
        ticket,
        outcome: Err(error),
    }
}

fn interrupt<P, T>(peer: P, invocation: InvocationId) -> Effect<P, T> {
    Effect::Provider(Targeted {
        peer,
        event: Event::Interrupt { invocation },
    })
}

fn setup() -> Router<u8, u16> {
    let mut router = Router::new();
    router.mint = || Ok(id('a'));
    router.connect(1, actor("client", 1)).unwrap();
    for peer in [3, 2] {
        router.connect(peer, actor("tools:one.two", 2)).unwrap();
        router
            .register(peer, one("Run", "execute", "true"))
            .unwrap();
        router.ready(peer).unwrap();
    }
    router
}

#[test]
fn registration_is_atomic_and_discovery_is_live() {
    let mut router = Router::<u8, u8>::new();
    let service = actor("tools:one.two", 1);
    router.connect(2, service.clone()).unwrap();
    router.connect(1, service.clone()).unwrap();
    router.connect(3, actor("tools:one.two", 2)).unwrap();
    assert_eq!(router.connect(1, actor("other", 3)), Err(Error::Refused));
    let run = tool("tools:one.two.Run");
    let add = tool("tools:one.two.Add");
    router
        .register(2, one("Array", "", r#"{"enum":[1,2]}"#))
        .unwrap();
    assert_eq!(
        router.register(1, one("Array", "", r#"{"enum":[2,1]}"#)),
        Err(Error::Conflict)
    );
    router
        .register(2, one("Run", "Ångström", r#"{"b":2,"a":1}"#))
        .unwrap();
    let batch = Definitions::try_from(vec![
        definition("Add", "", "true"),
        definition("Run", "", "false"),
    ])
    .unwrap();
    assert_eq!(router.register(1, batch), Err(Error::Conflict));
    assert_eq!(router.names(1), Ok(vec![]));
    assert_eq!(
        router.register(3, one("Run", "", r#"{"a":1,"b":2}"#)),
        Err(Error::Conflict)
    );
    router
        .register(1, one("Run", "ÉDITION", r#"{"a":1,"b":2}"#))
        .unwrap();
    router.register(1, one("Add", "", "true")).unwrap();
    assert_eq!(
        router.register(1, one("Add", "", "true")),
        Err(Error::Conflict)
    );
    assert_eq!(router.names(1), Ok(vec![add.clone(), run.clone()]));
    let search = |router: &Router<u8, u8>, query: &str| {
        router
            .search(&Query::try_from(query.to_owned()).unwrap())
            .unwrap()
            .as_ref()
            .iter()
            .map(|summary| summary.name.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(search(&router, ""), vec![]);
    assert_eq!(router.describe(&run), Err(Error::Unavailable));
    router.ready(2).unwrap();
    assert_eq!(search(&router, "ångSTRÖM"), vec![run.clone()]);
    router.ready(1).unwrap();
    router.ready(3).unwrap();
    assert_eq!(router.ready(1), Err(Error::Refused));
    assert_eq!(
        router.register(1, one("New", "", "true")),
        Err(Error::Refused)
    );
    assert_eq!(search(&router, "ångström"), vec![]);
    assert_eq!(search(&router, "édition"), vec![run.clone()]);
    assert_eq!(
        search(&router, "ONE.TWO"),
        vec![add, tool("tools:one.two.Array"), run.clone()]
    );
    assert_eq!(
        router.describe(&run).unwrap().input.as_ref(),
        r#"{"a":1,"b":2}"#
    );
    assert_eq!(router.retire(1), vec![]);
    assert_eq!(
        router.describe(&run).unwrap().description.as_ref(),
        "Ångström"
    );
    assert_eq!(router.retire(2), vec![]);
    assert_eq!(router.describe(&run), Err(Error::Unavailable));
    router.connect(4, actor("tools:one.two", 2)).unwrap();
    router.register(4, one("Run", "", "false")).unwrap();
    router.ready(4).unwrap();
    assert_eq!(router.describe(&run).unwrap().input.as_ref(), "false");
}

#[test]
fn only_the_dispatched_generation_can_complete_the_call() {
    let mut router = setup();
    let now = Instant::now();
    let deadline = now.checked_add(Duration::from_secs(1)).unwrap();
    let run = tool("tools:one.two.Run");
    router.begin(1, 21, &run, args(), deadline).unwrap();
    assert_eq!(router.complete(2, &id('a'), success()), Err(Error::Refused));
    assert_eq!(
        router.begin(1, 22, &run, args(), deadline),
        Err(Error::Busy)
    );
    assert_eq!(
        router.dispatch(21, now),
        Ok(Targeted {
            peer: 2,
            event: Event::Invoke {
                invocation: id('a'),
                caller: actor("client", 1),
                name: LocalName::try_from("Run".to_owned()).unwrap(),
                args: args(),
            },
        })
    );
    assert_eq!(router.dispatch(21, now), Err(Error::Refused));
    assert_eq!(router.complete(3, &id('a'), success()), Err(Error::Refused));
    let Completion::Success { result } = success() else {
        unreachable!()
    };
    assert_eq!(
        router.complete(2, &id('a'), success()),
        Ok((
            Outcome::Returned {},
            Effect::Caller {
                ticket: 21,
                outcome: Ok(Outcome::Called { result })
            },
        ))
    );
    assert_eq!(router.complete(2, &id('a'), success()), Err(Error::Refused));
    assert_eq!(router.cancel(21), vec![]);
    router.mint = || Ok(id('b'));
    router.begin(2, 22, &run, args(), deadline).unwrap();
    assert_eq!(router.dispatch(22, now).unwrap().peer, 3);
    assert_eq!(
        router.complete(
            3,
            &id('b'),
            Completion::Failure {
                kind: FailureKind::Failed
            }
        ),
        Ok((
            Outcome::Returned {},
            failed(22, Error::Provider(FailureKind::Failed)),
        ))
    );
    router.mint = || Ok(id('c'));
    router.begin(2, 23, &run, args(), deadline).unwrap();
    assert_eq!(router.dispatch(23, now).unwrap().peer, 2);
    assert_eq!(router.next_deadline(), Some(deadline));
    assert_eq!(router.expire(now), vec![]);
    assert_eq!(
        router.expire(deadline),
        vec![interrupt(2, id('c')), failed(23, Error::UnknownOutcome)]
    );
    assert_eq!(router.next_deadline(), None);
    assert_eq!(router.complete(2, &id('c'), success()), Err(Error::Refused));
    assert_eq!(router.cancel(23), vec![]);
}

#[test]
fn rotation_continues_after_the_chosen_replica_leaves() {
    let mut router = setup();
    router.connect(4, actor("tools:one.two", 2)).unwrap();
    router.register(4, one("Run", "", "true")).unwrap();
    router.ready(4).unwrap();
    let deadline = Instant::now().checked_add(Duration::from_secs(1)).unwrap();
    let run = tool("tools:one.two.Run");
    assert_eq!(router.begin(1, 1, &run, args(), deadline), Ok(2));
    assert_eq!(router.cancel(1), vec![failed(1, Error::Cancelled)]);
    assert_eq!(router.begin(1, 2, &run, args(), deadline), Ok(3));
    assert_eq!(router.retire(3), vec![failed(2, Error::Unavailable)]);
    assert_eq!(router.begin(1, 3, &run, args(), deadline), Ok(4));
}

#[test]
fn same_peer_retirement_has_no_self_effects_and_leaves_sibling_live() {
    let mut router = setup();
    let now = Instant::now();
    let deadline = now.checked_add(Duration::from_secs(1)).unwrap();
    let run = tool("tools:one.two.Run");
    assert_eq!(router.begin(2, 1, &run, args(), deadline), Ok(2));
    assert_eq!(router.dispatch(1, now).unwrap().peer, 2);
    assert_eq!(router.retire(2), vec![]);
    assert_eq!(router.retire(2), vec![]);
    assert_eq!(router.cancel(1), vec![]);
    assert_eq!(router.complete(2, &id('a'), success()), Err(Error::Refused));
    router.mint = || Ok(id('b'));
    assert_eq!(router.begin(1, 2, &run, args(), deadline), Ok(3));
    assert_eq!(router.dispatch(2, now).unwrap().peer, 3);
}

#[test]
fn cancellation_and_departure_respect_dispatch_boundary() {
    let mut router = setup();
    let now = Instant::now();
    let deadline = now.checked_add(Duration::from_secs(1)).unwrap();
    let run = tool("tools:one.two.Run");
    router.begin(1, 1, &run, args(), deadline).unwrap();
    assert_eq!(router.cancel(1), vec![failed(1, Error::Cancelled)]);
    assert_eq!(router.dispatch(1, now), Err(Error::Refused));
    router.begin(1, 2, &run, args(), deadline).unwrap();
    assert_eq!(router.retire(3), vec![failed(2, Error::Unavailable)]);
    assert_eq!(router.dispatch(2, now), Err(Error::Refused));
    router.begin(1, 3, &run, args(), deadline).unwrap();
    assert_eq!(router.dispatch(3, deadline), Err(Error::Cancelled));
    assert_eq!(router.next_deadline(), None);
    assert_eq!(router.cancel(3), vec![]);
    assert_eq!(router.expire(deadline), vec![]);
    router.begin(1, 4, &run, args(), deadline).unwrap();
    router.dispatch(4, now).unwrap();
    assert_eq!(
        router.cancel(4),
        vec![interrupt(2, id('a')), failed(4, Error::UnknownOutcome)]
    );
    assert_eq!(router.cancel(4), vec![]);
    router.mint = || Ok(id('b'));
    router.begin(1, 5, &run, args(), deadline).unwrap();
    router.dispatch(5, now).unwrap();
    assert_eq!(router.retire(1), vec![interrupt(2, id('b'))]);
    assert_eq!(router.complete(2, &id('b'), success()), Err(Error::Refused));
    router.connect(4, actor("client", 1)).unwrap();
    router.begin(4, 6, &run, args(), deadline).unwrap();
    router.dispatch(6, now).unwrap();
    assert_eq!(router.retire(2), vec![failed(6, Error::UnknownOutcome)]);
    assert_eq!(
        router.begin(4, 7, &run, args(), deadline),
        Err(Error::Unavailable)
    );
}

#[test]
fn peer_and_registration_budgets_are_atomic() {
    let mut router = Router::<u8, u8>::new();
    for peer in 0..128 {
        router.connect(peer, actor("short", peer)).unwrap();
    }
    assert_eq!(
        router.connect(128, actor("replacement", 128)),
        Err(Error::Busy)
    );
    assert_eq!(router.retire(127), vec![]);
    let long = format!("a:{}", "x".repeat(254));
    router.connect(128, actor(&long, 128)).unwrap();
    let batch = |count| {
        Definitions::try_from(
            (0..count)
                .map(|n| definition(&format!("Tool{n:02}"), "", "true"))
                .collect::<Vec<_>>(),
        )
        .unwrap()
    };
    router.register(0, batch(64)).unwrap();
    assert_eq!(
        router.register(0, one("Other", "", "true")),
        Err(Error::Busy)
    );
    assert_eq!(router.names(0).unwrap().len(), 64);
    router.register(128, batch(15)).unwrap();
    assert_eq!(
        router.register(128, one("Other", "", "true")),
        Err(Error::Busy)
    );
    assert_eq!(router.names(128).unwrap().len(), 15);

    let schema = format!(r#"{{"pad":"{}"}}"#, "x".repeat(65_000));
    let heavy = |range: std::ops::Range<u8>| {
        Definitions::try_from(
            range
                .map(|n| definition(&format!("Big{n}"), "", &schema))
                .collect::<Vec<_>>(),
        )
        .unwrap()
    };
    router.register(1, heavy(0..9)).unwrap();
    assert_eq!(router.register(1, heavy(9..18)), Err(Error::Busy));
    assert_eq!(router.names(1).unwrap().len(), 9);
}

#[test]
fn aggregate_contract_budget_and_search_outcome_budget_are_separate() {
    let mut router = Router::<u8, u8>::new();
    let description = "\0".repeat(4096);
    let batch = Definitions::try_from(
        (0..40)
            .map(|n| definition(&format!("Tool_{n:02}"), &description, "true"))
            .collect::<Vec<_>>(),
    )
    .unwrap();
    for peer in 0..17 {
        router
            .connect(peer, actor(&format!("test_{peer:02}"), peer))
            .unwrap();
        router.register(peer, batch.clone()).unwrap();
        router.ready(peer).unwrap();
    }
    router.connect(17, actor("test_17", 17)).unwrap();
    assert_eq!(
        router.register(17, one("Tool_00", &description, "true")),
        Err(Error::Busy)
    );
    assert_eq!(router.names(17), Ok(vec![]));
    let query = Query::try_from(String::new()).unwrap();
    assert_eq!(router.search(&query), Err(Error::Busy));
    router.retire(0);
    router
        .register(17, one("Tool_00", &description, "true"))
        .unwrap();
    assert_eq!(router.search(&query).unwrap().as_ref().len(), 640);
}

#[test]
fn reservations_bound_peer_calls_session_jobs_and_held_arguments() {
    use std::cell::Cell;

    thread_local! { static SEQUENCE: Cell<u16> = const { Cell::new(0) }; }
    let mut router = setup();
    router.mint = || {
        SEQUENCE.with(|sequence| {
            let next = sequence.get().checked_add(1).unwrap();
            sequence.set(next);
            Ok(InvocationId::try_from(format!("{next:032x}")).unwrap())
        })
    };
    for peer in 4..=12 {
        router.connect(peer, actor("client", 1)).unwrap();
    }
    let now = Instant::now();
    let deadline = now.checked_add(Duration::from_secs(1)).unwrap();
    let run = tool("tools:one.two.Run");
    let large = Args::try_from(format!(r#"{{"x":"{}"}}"#, "x".repeat(1024 * 1024 - 8))).unwrap();
    for ticket in 0..8 {
        router
            .begin(1, ticket, &run, large.clone(), deadline)
            .unwrap();
    }
    assert_eq!(router.begin(1, 8, &run, args(), deadline), Err(Error::Busy));
    for ticket in 8..16 {
        router
            .begin(4, ticket, &run, large.clone(), deadline)
            .unwrap();
    }
    router.connect(20, actor("tools:one.two", 2)).unwrap();
    router.register(20, one("Run", "", "true")).unwrap();
    router.ready(20).unwrap();
    assert_eq!(
        router.begin(5, 16, &run, args(), deadline),
        Err(Error::Busy)
    );
    assert_eq!(router.dispatch(0, now).unwrap().peer, 2);
    router.begin(5, 16, &run, args(), deadline).unwrap();
    assert_eq!(router.dispatch(16, now).unwrap().peer, 20);
    for ticket in 17..24 {
        router.begin(5, ticket, &run, args(), deadline).unwrap();
    }
    assert_eq!(
        router.begin(6, 24, &run, args(), deadline),
        Err(Error::Busy)
    );
    for peer in 21..=25 {
        router.connect(peer, actor("tools:one.two", 2)).unwrap();
        router.register(peer, one("Run", "", "true")).unwrap();
        router.ready(peer).unwrap();
    }
    for (caller, ticket) in (6..=10)
        .flat_map(|peer| std::iter::repeat_n(peer, 8))
        .zip(24..64)
    {
        router
            .begin(caller, ticket, &run, args(), deadline)
            .unwrap();
    }
    router.connect(26, actor("tools:one.two", 2)).unwrap();
    router.register(26, one("Run", "", "true")).unwrap();
    router.ready(26).unwrap();
    assert_eq!(
        router.begin(11, 64, &run, args(), deadline),
        Err(Error::Busy)
    );
    router.connect(27, actor("cold", 27)).unwrap();
    router.register(27, one("Run", "", "true")).unwrap();
    assert_eq!(
        router.begin(11, 64, &tool("cold.Run"), args(), deadline),
        Err(Error::Unavailable)
    );
    assert_eq!(router.cancel(1), vec![failed(1, Error::Cancelled)]);
    router.begin(11, 64, &run, args(), deadline).unwrap();
}

#[test]
fn reciprocal_calls_keep_separate_immediate_callers_and_lifetimes() {
    let mut router = setup();
    router.register(1, one("Answer", "", "true")).unwrap();
    router.ready(1).unwrap();
    let now = Instant::now();
    let deadline = now.checked_add(Duration::from_secs(1)).unwrap();
    router
        .begin(1, 1, &tool("tools:one.two.Run"), args(), deadline)
        .unwrap();
    assert_eq!(router.dispatch(1, now).unwrap().peer, 2);
    router.mint = || Ok(id('b'));
    router
        .begin(2, 2, &tool("client.Answer"), args(), deadline)
        .unwrap();
    assert_eq!(
        router.dispatch(2, now),
        Ok(Targeted {
            peer: 1,
            event: Event::Invoke {
                invocation: id('b'),
                caller: actor("tools:one.two", 2),
                name: LocalName::try_from("Answer".to_owned()).unwrap(),
                args: args(),
            },
        })
    );
    assert_eq!(
        router.cancel(1),
        vec![interrupt(2, id('a')), failed(1, Error::UnknownOutcome)]
    );
    assert_eq!(
        router.complete(
            1,
            &id('b'),
            Completion::Failure {
                kind: FailureKind::Cancelled
            }
        ),
        Ok((
            Outcome::Returned {},
            failed(2, Error::Provider(FailureKind::Cancelled)),
        ))
    );
}
