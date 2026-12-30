//! The clauses of one query.

use super::*;

/// The form that a case leans on, and the domain of its texts.
fn focus(rng: &mut Rng) -> (Option<Feature>, Domain) {
    let focus = [
        Some(Feature::Scalar),
        Some(Feature::Logic),
        Some(Feature::Mixed),
        Some(Feature::Date),
        Some(Feature::Json),
        Some(Feature::Filtered),
        Some(Feature::DistinctAggregate),
        None,
    ][rng.below(8)];
    let domain = match focus {
        Some(Feature::Date) => Domain::Dates,
        Some(Feature::Json) => Domain::Json,
        _ => [Domain::Words, Domain::Digits, Domain::Mixed, Domain::Mixed][rng.below(4)],
    };
    (focus, domain)
}

/// Also sets the domain of the texts of the case.
pub(in crate::storage::tests::random) fn generate(rng: &mut Rng) -> ExprQuery {
    let (focus, domain) = focus(rng);
    rng.2 = domain;
    let mut g = Generator {
        rng,
        inputs: 1,
        focus,
        groups: None,
        fixed: false,
    };
    let from = g.rng.below(TABLES);
    let count = [0, 0, 0, 1, 1, 2][g.rng.below(6)];
    let joins: Vec<Join> = (1..=count).map(|at| g.join(at)).collect();
    let filter = g.rng.chance(35).then(|| g.term(T::Bool));
    let shape = match focus {
        Some(Feature::Filtered | Feature::DistinctAggregate) => 0,
        _ => g.rng.below(100),
    };
    let grouped = shape < 45;
    let distinct = (45..60).contains(&shape);
    let mut group: Vec<(Expr, T)> = Vec::new();
    // Group by a key, with the other columns that it decides.
    let keyed = grouped && g.rng.chance(20);
    if keyed {
        group.push((ExprQuery::key(0), T::Text));
    } else if grouped && g.rng.chance(75) {
        g.fixed = true;
        for _ in 0..1 + g.rng.below(2) {
            let t = g.any_type();
            let expr = g.term(t);
            if group.iter().all(|old| old.0 != expr) {
                group.push((expr, t));
            }
        }
        g.fixed = false;
    }
    if grouped && !keyed && g.rng.chance(30) {
        // Often the only key.
        if g.rng.chance(40) {
            group.clear();
        }
        let constant = g.fixed_term();
        if group.iter().all(|old| old.0 != constant.0) {
            group.push(constant);
        }
    }
    let mut items = Vec::new();
    if grouped {
        let mut leaves = group.clone();
        if keyed {
            leaves.extend(FIELDS.iter().enumerate().skip(1).map(|(field, f)| {
                let t = match f.ty {
                    Ty::Int => T::Int,
                    Ty::Real => T::Real,
                    Ty::Bool => T::Bool,
                    Ty::Text | Ty::Ref => T::Text,
                };
                (Expr::Column(Column { input: 0, field }), t)
            }));
            for _ in 0..1 + g.rng.below(2) {
                items.push(leaves[g.rng.below(leaves.len())].0.clone());
            }
        }
        g.groups = Some(leaves);
        for (expr, _) in &group {
            if g.rng.chance(75) {
                items.push(expr.clone());
            }
        }
        for _ in 0..1 + g.rng.below(2) {
            let t = g.any_type();
            // Also around aggregates.
            let item = if g.rng.chance(55) {
                g.aggregate(t)
            } else {
                g.term(t)
            };
            items.push(item);
        }
        // A query without a group key is grouped by its aggregates only.
        if !items.iter().any(Expr::aggregated) {
            items.push(g.aggregate(T::Int));
        }
    } else {
        for _ in 0..1 + g.rng.below(3) {
            let t = g.any_type();
            items.push(g.term(t));
        }
    }
    if g.rng.chance(12) {
        items.push(g.fixed_term().0);
    }
    // A value that a padded row does not give as NULL.
    if let Some(input) = joins.iter().position(|join| join.left).map(|at| at + 1)
        && g.rng.chance(50)
    {
        let (name, other) =
            [("s", lit(Scalar::Text("-".to_owned()))), ("i", int(7))][g.rng.below(2)].clone();
        let field = FIELDS.iter().position(|f| f.name == name).unwrap();
        let value = call(
            "coalesce",
            vec![Expr::Column(Column { input, field }), other],
        );
        items.push(if grouped {
            Expr::Aggregate {
                name: g.pick(&["MIN", "MAX", "COUNT"]),
                distinct: false,
                arg: Some(boxed(value)),
                filter: None,
            }
        } else {
            value
        });
    }
    // A constant key, also written inside another expression.
    let mut simple = false;
    let constant = group
        .iter()
        .find(|key| !key.0.has_column())
        .map(|key| key.0.clone());
    if let Some(constant) = constant.filter(|_| g.rng.chance(80)) {
        let op = g.pick(&["IS", "IS", "IS NOT", "=", "||"]);
        // Half of the time a plain sum in a small query, which has a plan more often.
        let over = if g.rng.chance(50) && group.len() == 1 {
            items.retain(|item| *item == constant);
            simple = true;
            Expr::Aggregate {
                name: g.pick(&["SUM", "SUM", "MIN", "MAX"]),
                distinct: false,
                arg: Some(boxed(Expr::Column(Column {
                    input: 0,
                    field: FIELDS.iter().position(|f| f.name == "i").unwrap(),
                }))),
                filter: None,
            }
        } else {
            g.aggregate(T::Int)
        };
        items.push(binary(over, op, constant));
    }
    // A REAL key beside a list of other kinds.
    let real = group
        .iter()
        .find(|key| key.1 == T::Real && matches!(key.0, Expr::Column(_)))
        .map(|key| key.0.clone());
    if let Some(key) = real.filter(|_| g.rng.chance(40)) {
        let list = g.mixed_list();
        items.push(key.clone());
        items.push(Expr::In(g.rng.chance(20), boxed(key), list));
    }
    if grouped {
        // The same aggregate with another filter.
        let again = items
            .iter()
            .find(|item| matches!(item, Expr::Aggregate { .. }))
            .cloned();
        if let Some(mut again) = again.filter(|_| g.rng.chance(15)) {
            let condition = g.term(T::Bool);
            if let Expr::Aggregate { filter, .. } = &mut again {
                *filter = (!condition.aggregated()).then(|| boxed(condition));
            }
            items.push(again);
        }
        if focus == Some(Feature::DistinctAggregate) {
            items.push(g.count_distinct(None));
        }
        if g.rng.chance(5) {
            items.push(g.constant_aggregate());
        }
    }
    let having = (grouped && !simple && g.rng.chance(30)).then(|| g.term(T::Bool));
    let mut terms: Vec<Expr> = Vec::new();
    for _ in 0..g.rng.below(3) {
        let term = if distinct {
            items[g.rng.below(items.len())].clone()
        } else {
            let t = g.any_type();
            g.term(t)
        };
        terms.push(term);
    }
    if !distinct && g.rng.chance(10) {
        let constant = g.order_constant(items.len());
        let at = g.rng.below(terms.len() + 1);
        terms.insert(at, constant);
    }
    // With a NOCASE term on a text column, the keys make the order total.
    let percent = if domain == Domain::Mixed { 75 } else { 8 };
    let nocase = (!grouped && !distinct && g.rng.chance(percent)).then(|| g.column(&["s", "so"]));
    if let Some(term) = &nocase {
        // The order shows only in an output that differs.
        items.push(term.clone());
        terms.insert(0, term.clone());
    }
    // Mostly a total order.
    if nocase.is_some() || g.rng.chance(75) {
        let needed: Vec<Expr> = if grouped {
            group.iter().map(|g| g.0.clone()).collect()
        } else if distinct {
            items.clone()
        } else {
            (0..=count).map(ExprQuery::key).collect()
        };
        for term in needed {
            if !terms.contains(&term) {
                let at = g.rng.below(terms.len() + 1);
                terms.insert(at, term);
            }
        }
    }
    let order: Vec<Order> = terms
        .into_iter()
        .enumerate()
        .map(|(at, expr)| Order {
            nocase: at == 0 && nocase.as_ref() == Some(&expr),
            expr,
            descending: g.rng.chance(35),
            nulls_first: g.rng.chance(20).then(|| g.rng.chance(50)),
            // A parameter of DISTINCT is the same only under its name.
            by_alias: distinct || g.rng.chance(40),
        })
        .collect();
    let window = g
        .rng
        .chance(if order.is_empty() { 4 } else { 30 })
        .then(|| {
            let limit = 1 + g.rng.below(5);
            (limit, g.rng.chance(40).then(|| g.rng.below(3)))
        });
    ExprQuery {
        bare: joins.is_empty() && g.rng.chance(25),
        quoted: g.rng.chance(15),
        renamed: g.rng.chance(20),
        dollars: g.rng.chance(20),
        with_as: g.rng.chance(70),
        numbered: g.rng.chance(20),
        distinct,
        items,
        from,
        joins,
        filter,
        group: group.into_iter().map(|g| g.0).collect(),
        having,
        order,
        window,
    }
}
