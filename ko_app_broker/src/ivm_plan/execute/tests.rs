mod bench;
mod sqlite;

use super::*;
use crate::ivm_plan::{ColumnSpec, SourceSpec};

fn text(value: &str) -> Value {
    Value::Text(value.into())
}

fn source(name: &str, columns: &[(&str, Kind, bool)], primary_key: usize) -> SourceSpec {
    SourceSpec {
        name: name.into(),
        primary_key,
        columns: columns
            .iter()
            .map(|&(name, kind, nullable)| ColumnSpec {
                name: name.into(),
                kind,
                nullable,
            })
            .collect(),
    }
}

fn sales() -> [SourceSpec; 2] {
    use Kind::*;
    [
        source(
            "sales.order",
            &[
                ("id", Text, false),
                ("customerId", Text, false),
                ("amountCents", Integer, true),
                ("status", Text, false),
                ("dueAt", Text, true),
            ],
            0,
        ),
        source(
            "sales.customer",
            &[("id", Text, false), ("region", Text, true)],
            0,
        ),
    ]
}

fn change(source: usize, id: &str, current: Option<&[Value]>) -> Result<Change, Error> {
    Ok(Change {
        source,
        id: id.into(),
        current: current.map(Rc::from),
    })
}

fn values(live: &Live) -> Vec<Vec<Value>> {
    live.rows().map(|(_, row)| row.to_vec()).collect()
}

#[test]
fn rejected_row_charges_filter_and_seen_work_together() {
    let specs = [source(
        "items",
        &[("id", Kind::Text, false), ("flag", Kind::Bool, false)],
        0,
    )];
    let query = "SELECT id FROM items WHERE flag=FALSE ORDER BY id";
    let limits = Limits {
        scratch_bytes: 400,
        ..Limits::default()
    };
    let compile = || Executable::compile(query, &[], &specs, limits).unwrap();
    let row = [text("a"), Value::Bool(true)];
    assert!(matches!(
        compile().seed([change(0, "a", Some(&row))]),
        Err(Error::WorkLimit)
    ));
    let live = compile().seed([]).unwrap();
    assert!(matches!(
        live.step([change(0, "a", Some(&row))]),
        Err(Error::WorkLimit)
    ));
}

#[test]
fn real_values_are_identified_by_bits_and_must_be_finite() {
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert_eq!(Real::new(value), None);
    }
    let real = |n| Value::Real(Real::new(n).unwrap());
    assert_eq!(
        Real::new(-0.0).unwrap().get().to_bits(),
        (-0.0f64).to_bits()
    );
    let ordered = [
        Value::Null,
        Value::Bool(true),
        Value::Integer(1),
        real(-0.0),
        real(0.0),
        real(1.0),
        text(""),
    ];
    assert!(ordered.windows(2).all(|pair| pair[0] < pair[1]));
    let delta = Batch::consolidate([(Value::Integer(1), 1), (real(1.0), -1)]).unwrap();
    assert_eq!(delta.iter().count(), 2);
    let delta = Batch::consolidate([(real(0.0), 1), (real(-0.0), -1)]).unwrap();
    assert_eq!(delta.iter().count(), 2);
}

#[test]
fn a_real_value_is_refused_by_an_integer_column_and_a_window() {
    let spec = [source(
        "t",
        &[("id", Kind::Text, false), ("n", Kind::Integer, true)],
        0,
    )];
    let real = Value::Real(Real::new(1.0).unwrap());
    let row = [text("a"), real.clone()];
    for query in [
        "SELECT id FROM t WHERE n > 0 ORDER BY id",
        "SELECT n, count(*) FROM t GROUP BY n HAVING n > 0 ORDER BY n",
        "SELECT id FROM t ORDER BY n, id",
        "SELECT n, count(*) FROM t GROUP BY n ORDER BY n",
        "SELECT a.id AS x, b.id AS y FROM t AS a JOIN t AS b ON b.n=a.n ORDER BY a.id, b.id",
        "SELECT DISTINCT n FROM t ORDER BY n",
        "SELECT sum(n) FROM t",
        "SELECT min(n), max(n) FROM t",
    ] {
        let compile = || {
            Executable::compile(query, &[], &spec, Limits::default())
                .unwrap_or_else(|| panic!("{query}"))
        };
        let sources = compile().sources.len();
        let finite = [text("a"), Value::Integer(1)];
        for slot in 0..sources {
            assert!(compile().seed([change(slot, "a", Some(&finite))]).is_ok());
        }
        let changes = |source| [change(source, "a", Some(&row))];
        for slot in 0..sources {
            assert!(
                matches!(compile().seed(changes(slot)), Err(Error::InvalidValue)),
                "{query}"
            );
            let live = compile().seed([]).unwrap();
            assert!(
                matches!(live.step(changes(slot)), Err(Error::InvalidValue)),
                "{query}"
            );
        }
    }
    let query = "SELECT id FROM t ORDER BY id LIMIT ?";
    assert!(Executable::compile(query, &[real], &spec, Limits::default()).is_none());
}

#[test]
fn negative_zero_in_a_number_column_is_refused_and_as_a_parameter_allowed() {
    let spec = [source(
        "t",
        &[("id", Kind::Text, false), ("x", Kind::Real, true)],
        0,
    )];
    let zero = |x| Value::Real(Real::new(x).unwrap());
    for query in [
        "SELECT x FROM t ORDER BY id",
        "SELECT id FROM t WHERE x = 0 ORDER BY id",
    ] {
        let compile = || Executable::compile(query, &[], &spec, Limits::default()).unwrap();
        let row = [text("a"), zero(-0.0)];
        let changes = || [change(0, "a", Some(&row))];
        assert!(matches!(
            compile().seed(changes()),
            Err(Error::InvalidValue)
        ));
        let live = compile().seed([]).unwrap();
        assert!(matches!(live.step(changes()), Err(Error::InvalidValue)));
    }
    let query = "SELECT id FROM t WHERE x = ? ORDER BY id";
    let plan = Executable::compile(query, &[zero(-0.0)], &spec, Limits::default()).unwrap();
    let row = [text("a"), zero(0.0)];
    let live = plan.seed([change(0, "a", Some(&row))]).unwrap();
    assert_eq!(live.rows().count(), 1);
}

#[test]
fn groups_hidden_by_having_stay_charged() {
    let query = "SELECT status, max(dueAt) FROM \"sales.order\" GROUP BY status HAVING count(*) > 100 ORDER BY status";
    let compile = |retained_bytes| {
        let limits = Limits {
            retained_bytes,
            ..Limits::default()
        };
        Executable::compile(query, &[], &sales(), limits).unwrap()
    };
    let due = text(&"x".repeat(4096));
    let row = [text("a"), text("open"), due];
    let roomy = compile(1 << 20);
    let base = roomy.base;
    let live = roomy.seed([change(0, "a", Some(&row))]).unwrap();
    assert_eq!(values(&live), Vec::<Vec<Value>>::new());
    let used = live.retained_bytes();
    assert!(used > base + 3 * 4096);
    assert!(matches!(
        compile(used - 1).seed([change(0, "a", Some(&row))]),
        Err(Error::WorkLimit)
    ));
}

#[test]
fn order_and_sparse_patch_replay() {
    let exec = Executable::compile("SELECT o.id, o.customerId, o.amountCents AS cents, o.status, o.dueAt FROM \"sales.order\" AS o ORDER BY o.status, o.dueAt DESC NULLS LAST, o.id", &[], &sales(), Limits::default()).unwrap();
    assert_eq!(
        exec.columns(),
        ["id", "customerId", "cents", "status", "dueAt"]
    );
    let order = |id, status, due| vec![text(id), text("c"), Value::Integer(1), text(status), due];
    let a = order("a", "paid", Value::Null);
    let b = order("b", "paid", text("2025"));
    let c = order("c", "paid", text("2024"));
    let live = exec
        .seed([
            change(0, "a", Some(&a)),
            change(0, "b", Some(&b)),
            change(0, "c", Some(&c)),
        ])
        .unwrap();
    assert_eq!(values(&live), [b, c.clone(), a]);
    let mut replica: Vec<_> = live.rows().map(|(key, row)| (key, row.clone())).collect();
    let revised_a = order("a", "open", text("2023"));
    let revised_c = order("c", "open", text("2022"));
    let (live, edits) = live
        .step([
            change(0, "c", Some(&revised_c)),
            change(0, "a", Some(&revised_a)),
            change(0, "b", None),
        ])
        .unwrap();
    assert_eq!(edits.remove.len(), 3);
    for key in edits.remove {
        replica.remove(replica.iter().position(|(id, _)| *id == key).unwrap());
    }
    for put in edits.put {
        let index = put.after.map_or(0, |after| {
            replica.iter().position(|(key, _)| *key == after).unwrap() + 1
        });
        replica.insert(index, (put.key, put.row));
    }
    assert_eq!(
        replica,
        live.rows()
            .map(|(key, row)| (key, row.clone()))
            .collect::<Vec<_>>()
    );
    assert_eq!(values(&live), [revised_a, revised_c.clone()]);
    let (_, edits) = live.step([change(0, "c", Some(&revised_c))]).unwrap();
    assert_eq!(
        edits,
        Edits {
            remove: vec![],
            put: vec![]
        }
    );
}

#[test]
fn grouped_sales_and_global_nullable_sum() {
    let sql = "SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM \"sales.order\" AS o GROUP BY o.status ORDER BY o.status";
    let exec = Executable::compile(sql, &[], &sales(), Limits::default()).unwrap();
    assert_eq!(exec.inputs().first().unwrap().required, [0, 2, 3]);
    let a = [text("a"), Value::Null, text("open")];
    let b = [text("b"), Value::Integer(2), text("open")];
    let live = exec
        .seed([change(0, "a", Some(&a)), change(0, "b", Some(&b))])
        .unwrap();
    assert_eq!(
        values(&live),
        [vec![text("open"), Value::Integer(2), Value::Integer(2)]]
    );
    let (live, _) = live.step([change(0, "b", None)]).unwrap();
    assert_eq!(
        values(&live),
        [vec![text("open"), Value::Integer(1), Value::Null]]
    );
    let (live, _) = live.step([change(0, "a", None)]).unwrap();
    assert_eq!(values(&live), [] as [Vec<Value>; 0]);
    let exec = Executable::compile(
        "SELECT COUNT(*) AS n, SUM(amountCents) AS cents FROM \"sales.order\"",
        &[],
        &sales(),
        Limits::default(),
    )
    .unwrap();
    let live = exec.seed([]).unwrap();
    assert_eq!(values(&live), [vec![Value::Integer(0), Value::Null]]);
    let (live, _) = live
        .step([change(0, "a", Some(&[text("a"), Value::Null]))])
        .unwrap();
    assert_eq!(values(&live), [vec![Value::Integer(1), Value::Null]]);
}

#[test]
fn customer_orders_and_sales_by_region() {
    let base = "FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.customerId = c.id";
    for (projection, suffix, initial, final_) in [
        (
            "o.id, c.region, o.status, o.amountCents",
            "ORDER BY o.id",
            vec![text("o"), text("west"), text("open"), Value::Integer(2)],
            vec![text("o"), text("east"), text("paid"), Value::Integer(3)],
        ),
        (
            "c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents",
            "GROUP BY c.region ORDER BY c.region",
            vec![text("west"), Value::Integer(1), Value::Integer(2)],
            vec![text("east"), Value::Integer(1), Value::Integer(3)],
        ),
    ] {
        let exec = Executable::compile(
            &format!("SELECT {projection} {base} {suffix}"),
            &[],
            &sales(),
            Limits::default(),
        )
        .unwrap();
        let order = |customer, amount, status| {
            let full = [
                text("o"),
                text(customer),
                Value::Integer(amount),
                text(status),
            ];
            exec.inputs()
                .first()
                .unwrap()
                .required
                .iter()
                .map(|&i| full.get(i).unwrap().clone())
                .collect::<Vec<_>>()
        };
        let old_order = order("c", 2, "open");
        let new_order = order("d", 3, "paid");
        let live = exec
            .seed([
                change(0, "o", Some(&old_order)),
                change(1, "c", Some(&[text("c"), text("west")])),
            ])
            .unwrap();
        assert_eq!(values(&live), [initial]);
        let (live, edits) = live
            .step([
                change(0, "o", Some(&new_order)),
                change(1, "c", None),
                change(1, "d", Some(&[text("d"), text("east")])),
            ])
            .unwrap();
        assert_eq!(values(&live), [final_]);
        assert_eq!((edits.remove.len(), edits.put.len()), (1, 1));
    }
}

#[test]
fn self_join_filters_null_keys_and_duplicate_matches() {
    let table = source(
        "data",
        &[
            ("k", Kind::Text, true),
            ("id", Kind::Text, false),
            ("enabled", Kind::Bool, false),
        ],
        1,
    );
    let sql = "SELECT a.id AS lhs, b.id AS rhs FROM data AS a JOIN data AS b ON a.k=b.k WHERE a.enabled=? ORDER BY a.id, b.id";
    let exec = Executable::compile(
        sql,
        &[Value::Bool(true)],
        std::slice::from_ref(&table),
        Limits::default(),
    )
    .unwrap();
    assert_eq!(
        exec.inputs()
            .iter()
            .map(|source| source.schema)
            .collect::<Vec<_>>(),
        [0, 0]
    );
    let mut input = Vec::new();
    for (id, key, enabled) in [
        ("a", text("k"), true),
        ("b", text("k"), false),
        ("c", Value::Null, true),
    ] {
        input.push(change(
            0,
            id,
            Some(&[key.clone(), text(id), Value::Bool(enabled)]),
        ));
        input.push(change(1, id, Some(&[key, text(id)])));
    }
    let live = exec.seed(input).unwrap();
    assert_eq!(
        values(&live),
        [vec![text("a"), text("a")], vec![text("a"), text("b")]]
    );
    let (live, _) = live
        .step([
            change(0, "a", Some(&[text("j"), text("a"), Value::Bool(true)])),
            change(1, "a", Some(&[text("j"), text("a")])),
        ])
        .unwrap();
    assert_eq!(values(&live), [vec![text("a"), text("a")]]);
    let limits = Limits {
        max_pairs: 0,
        ..Limits::default()
    };
    assert_eq!(
        Executable::compile(sql, &[Value::Bool(true)], &[table], limits)
            .unwrap()
            .seed([
                change(0, "a", Some(&[text("k"), text("a"), Value::Bool(true)])),
                change(1, "a", Some(&[text("k"), text("a")]))
            ])
            .unwrap_err(),
        Error::WorkLimit
    );
}

#[test]
fn distinct_counts_and_validates_filtered_changes() {
    let source = source(
        "items",
        &[
            ("flag", Kind::Bool, true),
            ("unused", Kind::Text, true),
            ("id", Kind::Text, false),
            ("label", Kind::Text, true),
        ],
        2,
    );
    let sql = "SELECT DISTINCT label FROM items WHERE flag=FALSE ORDER BY label NULLS LAST";
    let exec =
        || Executable::compile(sql, &[], std::slice::from_ref(&source), Limits::default()).unwrap();
    let rows = |id, flag| [flag, text(id), text("same")];
    let live = exec()
        .seed([
            change(0, "a", Some(&rows("a", Value::Bool(false)))),
            change(0, "b", Some(&rows("b", Value::Bool(false)))),
            change(0, "c", Some(&rows("c", Value::Null))),
        ])
        .unwrap();
    assert_eq!(values(&live), [vec![text("same")]]);
    let before = live.rows().next().unwrap().0;
    let (live, edits) = live
        .step([
            change(0, "a", None),
            change(0, "c", Some(&rows("c", Value::Bool(false)))),
        ])
        .unwrap();
    assert_eq!(
        edits,
        Edits {
            remove: vec![],
            put: vec![]
        }
    );
    assert_eq!(live.rows().next().unwrap().0, before);
    assert_eq!(
        live.step([change(0, "c", None), change(0, "c", None)])
            .unwrap_err(),
        Error::InvalidValue
    );
    assert_eq!(
        exec()
            .seed([change(0, "wrong", Some(&rows("a", Value::Bool(true))))])
            .unwrap_err(),
        Error::InvalidValue
    );
    assert_eq!(
        exec()
            .seed([change(0, "a", Some(&rows("a", Value::Integer(0))))])
            .unwrap_err(),
        Error::InvalidValue
    );
    assert_eq!(
        exec().seed([Err(Error::Underflow)]).unwrap_err(),
        Error::Underflow
    );
}

#[test]
fn scale_budget_and_wide_order_charge() {
    let limits = Limits::default();
    let mut available = limits.scratch_bytes;
    spend(&mut available, 180_001 * INPUT_DELTA_BYTES).unwrap();
    // The join asks for this much before its first pair, and stores no pair.
    spend(&mut available, 180_001 * JOIN_STAGE_BYTES).unwrap();
    assert!(limits.max_pairs >= 100_000);
    let compile = |order| {
        Executable::compile(
            &format!("SELECT id FROM \"sales.order\" ORDER BY {order}"),
            &[],
            &sales(),
            limits,
        )
        .unwrap()
    };
    let narrow = compile("id");
    let wide = compile("id,id,id,id,id,id,id,id,id,id,id,id,id,id,id,id");
    let narrow_base = narrow.base;
    let wide_base = wide.base;
    let live = |exec: Executable| exec.seed([change(0, "a", Some(&[text("a")]))]).unwrap();
    assert!(
        live(wide).retained_bytes() - wide_base
            == live(narrow).retained_bytes() - narrow_base
                + 15 * (size_of::<sort::SortValue>() + 2)
    );
}

#[test]
fn intake_stops_at_combined_seen_and_retained_scratch_limit() {
    let spec = source(
        "items",
        &[
            ("id", Kind::Text, false),
            ("label", Kind::Text, false),
            ("flag", Kind::Bool, false),
        ],
        0,
    );
    let sql = "SELECT label FROM items WHERE flag=FALSE ORDER BY id";
    let mut exec = Executable::compile(sql, &[], &[spec], Limits::default()).unwrap();
    let large = [text("a"), text(&"x".repeat(1024)), Value::Bool(false)];
    let cache_bytes = charge(&large, 769, 2).unwrap();
    exec.limits.retained_bytes = exec.base + cache_bytes - 500;
    exec.limits.scratch_bytes = 1200;
    assert_eq!(
        exec.seed([
            change(0, "a", Some(&large)),
            change(0, "b", Some(&[text("b"), text("small"), Value::Bool(true)])),
            Err(Error::InvalidValue),
        ])
        .unwrap_err(),
        Error::WorkLimit
    );
}

#[test]
fn sparse_integer_filter_and_count_only() {
    let exec = Executable::compile(
        "SELECT status, COUNT(*) AS n FROM \"sales.order\" WHERE amountCents>=? GROUP BY status ORDER BY status",
        &[Value::Integer(100)], &sales(), Limits::default(),
    ).unwrap();
    let row = |amount| [text("a"), amount, text("open")];
    let live = exec
        .seed([change(0, "a", Some(&row(Value::Null)))])
        .unwrap();
    let (live, edits) = live
        .step([change(0, "a", Some(&row(Value::Integer(100))))])
        .unwrap();
    assert_eq!(values(&live), [vec![text("open"), Value::Integer(1)]]);
    assert_eq!(edits.put.len(), 1);
    let key = edits.put.first().unwrap().key;
    let (_, edits) = live
        .step([change(0, "a", Some(&row(Value::Integer(99))))])
        .unwrap();
    assert_eq!(edits.remove, [key]);
    assert_eq!(edits.put.len(), 0);
}

#[test]
#[ignore]
fn grouped_join_scale_smoke() {
    let mut specs = sales();
    specs.get_mut(1).unwrap().columns.push(ColumnSpec {
        name: "name".into(),
        kind: Kind::Text,
        nullable: false,
    });
    let sql = "SELECT c.region, c.name, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM \"sales.order\" AS o JOIN \"sales.customer\" AS c ON o.customerId = c.id WHERE o.status=? GROUP BY c.region, c.name ORDER BY c.region, c.name";
    let exec = Executable::compile(sql, &[text("open")], &specs, Limits::default()).unwrap();
    let customer_id = |i| format!("00000000-0000-0000-0000-{i:012}");
    let orders = (0..100_000).map(|i| {
        let hot = i < 20_000;
        let id = format!("11111111-1111-1111-1111-{i:012}");
        let customer = customer_id(if hot { 0 } else { i - 19_999 });
        change(
            0,
            &id,
            Some(&[
                text(&id),
                text(&customer),
                Value::Integer(if hot { 100 } else { 500 }),
                text("open"),
            ]),
        )
    });
    let customers = (0..80_001).map(|i| {
        let id = customer_id(i);
        change(
            1,
            &id,
            Some(&[
                text(&id),
                text(if i == 0 { "East" } else { "West" }),
                text(if i == 0 { "A" } else { "Cold" }),
            ]),
        )
    });
    let live = exec.seed(orders.chain(customers)).unwrap();
    assert_eq!(
        values(&live),
        [
            vec![
                text("East"),
                text("A"),
                Value::Integer(20_000),
                Value::Integer(2_000_000)
            ],
            vec![
                text("West"),
                text("Cold"),
                Value::Integer(80_000),
                Value::Integer(40_000_000)
            ]
        ]
    );
    let hot = customer_id(0);
    let (live, edits) = live
        .step([change(
            1,
            &hot,
            Some(&[text(&hot), text("West"), text("Cold")]),
        )])
        .unwrap();
    assert_eq!(
        values(&live),
        [vec![
            text("West"),
            text("Cold"),
            Value::Integer(100_000),
            Value::Integer(42_000_000)
        ]]
    );
    assert_eq!((edits.remove.len(), edits.put.len()), (2, 1));
}

#[test]
fn budgets_net_result_and_overflow() {
    let sql = "SELECT id FROM \"sales.order\" ORDER BY id";
    for limits in [
        Limits {
            input_rows: 0,
            ..Limits::default()
        },
        Limits {
            retained_bytes: 0,
            ..Limits::default()
        },
        Limits {
            scratch_bytes: 0,
            ..Limits::default()
        },
        Limits {
            result_rows: 0,
            ..Limits::default()
        },
        Limits {
            result_cells: 0,
            ..Limits::default()
        },
        Limits {
            result_bytes: 0,
            ..Limits::default()
        },
    ] {
        let exec = Executable::compile(sql, &[], &sales(), limits).unwrap();
        assert_eq!(
            exec.seed([change(0, "a", Some(&[text("a")]))]).unwrap_err(),
            Error::WorkLimit
        );
    }
    let exec = Executable::compile(
        sql,
        &[],
        &sales(),
        Limits {
            result_rows: 1,
            ..Limits::default()
        },
    )
    .unwrap();
    let live = exec.seed([change(0, "a", Some(&[text("a")]))]).unwrap();
    let charge = live.retained_bytes();
    let (mut live, _) = live
        .step([change(0, "b", Some(&[text("b")])), change(0, "a", None)])
        .unwrap();
    assert_eq!(live.retained_bytes(), charge);
    assert_eq!(values(&live), [vec![text("b")]]);
    live.next_key = u64::MAX;
    assert_eq!(
        live.step([change(0, "a", Some(&[text("a")])), change(0, "b", None)])
            .unwrap_err(),
        Error::Overflow
    );
    let sql = "SELECT SUM(amountCents) FROM \"sales.order\"";
    let exec = Executable::compile(sql, &[], &sales(), Limits::default()).unwrap();
    assert_eq!(
        exec.seed((0..1025).map(|i| {
            let id = i.to_string();
            change(
                0,
                &id,
                Some(&[text(&id), Value::Integer(9_007_199_254_740_991)]),
            )
        }))
        .unwrap_err(),
        Error::Overflow
    );
}
