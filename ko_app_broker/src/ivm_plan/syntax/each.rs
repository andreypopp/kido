//! The names in a query over `json_each`: which are columns of its sources and
//! which of the row around it, as SQLite reads them.

use super::super::scalar::AGGREGATES;
use super::{Form, Id, Item, Kind, Literal, Node, Query, Relation};
use std::collections::BTreeMap;

/// The names that mean a column of `json_each` or `json_tree` itself.
pub(in crate::ivm_plan) const EACH_COLUMNS: [&str; 13] = [
    "key", "value", "type", "atom", "id", "parent", "fullkey", "path", "json", "root", "rowid",
    "_rowid_", "oid",
];

/// What the query around reads of such a query.
pub(super) struct Row<'a> {
    pub sources: Vec<&'a str>,
    /// The columns of the row and the literals, in the order of the text.
    pub leaves: Vec<Node<'a>>,
    pub typed: bool,
    pub height: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Of {
    Source,
    Row,
    Constant,
}

/// `None` if the query has no plan.
pub(super) fn row<'a>(query: &Query<'a>, form: Form) -> Option<Row<'a>> {
    (query.with.is_empty()
        && query.compound.is_empty()
        && query.subqueries.is_empty()
        && query.windows.is_empty())
    .then_some(())?;
    let mut sources = Vec::new();
    let mut roots: Vec<(Id, Option<usize>)> = Vec::new();
    let tables = query
        .from
        .iter()
        .chain(query.joins.iter().map(|join| &join.table));
    for (at, table) in tables.enumerate() {
        let Relation::Each(function, arguments) = &table.relation else {
            return None;
        };
        let name = table.alias.unwrap_or(function);
        (!sources
            .iter()
            .any(|other: &&str| other.eq_ignore_ascii_case(name)))
        .then_some(())?;
        sources.push(name);
        roots.extend(arguments.iter().map(|&id| (id, Some(at))));
    }
    for join in &query.joins {
        (join.using.is_empty()
            && matches!(join.kind, super::JoinKind::Inner | super::JoinKind::Left))
        .then_some(())?;
        roots.extend(join.on.map(|id| (id, None)));
    }
    let mut aliases = Vec::new();
    for item in &query.items {
        match *item {
            Item::Term { expr, alias } => {
                roots.push((expr, None));
                aliases.extend(alias);
            }
            Item::Wildcard(qualifier) => {
                (matches!(form, Form::Exists)
                    && qualifier.is_none_or(|qualifier| {
                        sources
                            .iter()
                            .any(|name| qualifier.eq_ignore_ascii_case(name))
                    }))
                .then_some(())?;
            }
        }
    }
    (matches!(form, Form::Exists) || query.items.len() == 1).then_some(())?;
    // An alias `true` or `false` would take the place of the literal.
    if aliases.iter().any(|alias: &&str| {
        alias.eq_ignore_ascii_case("true") || alias.eq_ignore_ascii_case("false")
    }) {
        return None;
    }
    roots.extend(
        query
            .filter
            .iter()
            .chain(&query.group)
            .chain(&query.having)
            .map(|&id| (id, None)),
    );
    for order in &query.order {
        // A whole term with the name of an output is that output, before any
        // column of this name. SQLite looks through COLLATE.
        let mut term = query.nodes.get(order.expr)?;
        while matches!(term.kind, Kind::Collate(_)) {
            term = query.nodes.get(*term.args.first()?)?;
        }
        let output = matches!(term.kind, Kind::Column(column)
            if column.qualifier.is_none()
                && aliases.iter().any(|alias| alias.eq_ignore_ascii_case(column.name)));
        if !output {
            roots.push((order.expr, None));
        }
    }
    let mut read = BTreeMap::new();
    let mut calls = Vec::new();
    while let Some((id, argument)) = roots.pop() {
        let node = query.nodes.get(id)?;
        match node.kind {
            Kind::Column(column) => {
                let own = EACH_COLUMNS
                    .iter()
                    .any(|other| column.name.eq_ignore_ascii_case(other));
                let qualified = column.qualifier.and_then(|qualifier| {
                    sources
                        .iter()
                        .position(|name| qualifier.eq_ignore_ascii_case(name))
                });
                let of = match qualified {
                    // SQLite looks further out for a name that is no column of
                    // the function, and the arguments read only earlier sources.
                    Some(source) => {
                        (own && argument.is_none_or(|at| source < at)).then_some(Of::Source)?
                    }
                    // SQLite reads such a name in the arguments as a column of
                    // the function itself, and it is ambiguous with two.
                    None if own && column.qualifier.is_none() => {
                        (argument.is_none() && sources.len() == 1).then_some(Of::Source)?
                    }
                    None => (column.qualifier.is_some()
                        || !aliases
                            .iter()
                            .any(|alias| alias.eq_ignore_ascii_case(column.name)))
                    .then_some(Of::Row)?,
                };
                read.insert(id, of);
            }
            Kind::Literal(_) => {
                read.insert(id, Of::Constant);
            }
            Kind::Subquery(_)
            | Kind::Exists(_)
            | Kind::InQuery { .. }
            | Kind::Each { .. }
            | Kind::Over { .. } => return None,
            Kind::Call { name, filter, .. } => {
                let arguments = node.args.len().saturating_sub(usize::from(filter));
                let extreme = name.eq_ignore_ascii_case("min") || name.eq_ignore_ascii_case("max");
                if AGGREGATES
                    .iter()
                    .any(|other| name.eq_ignore_ascii_case(other))
                    && (!extreme || arguments == 1)
                {
                    calls.push(id);
                }
                roots.extend(node.args.iter().map(|&arg| (arg, argument)));
            }
            _ => roots.extend(node.args.iter().map(|&arg| (arg, argument))),
        }
    }
    // SQLite gives an aggregate that reads only columns of the row to the query
    // around.
    for call in calls {
        let mut stack = vec![call];
        let (mut own, mut around) = (false, false);
        while let Some(id) = stack.pop() {
            match read.get(&id) {
                Some(Of::Source) => own = true,
                Some(Of::Row) => around = true,
                Some(Of::Constant) => {}
                None => stack.extend(&query.nodes.get(id)?.args),
            }
        }
        (own || !around).then_some(())?;
    }
    let typed = match (form, query.items.first()) {
        (Form::Scalar, Some(&Item::Term { expr, .. })) => affinity(query, &read, expr)?,
        _ => false,
    };
    let mut leaves = Vec::new();
    for (&id, &of) in &read {
        if of != Of::Source {
            leaves.push(query.nodes.get(id)?.clone());
        }
    }
    // A parameter of LIMIT or OFFSET needs its number.
    if let Some(bounds) = &query.bounds {
        let literals = match bounds {
            super::Bounds::Limit(limit) => vec![limit],
            super::Bounds::LimitOffset(first, second)
            | super::Bounds::OffsetLimit(first, second) => vec![first, second],
        };
        for (literal, &span) in literals.into_iter().zip(&query.bound_spans) {
            if matches!(literal, Literal::Marker) {
                leaves.push(Node {
                    kind: Kind::Literal(*literal),
                    args: Vec::new(),
                    span,
                    outer: span,
                    height: 1,
                });
            }
        }
    }
    leaves.sort_unstable_by_key(|leaf| leaf.span.start);
    Some(Row {
        sources,
        leaves,
        typed,
        height: query
            .nodes
            .iter()
            .map(|node| node.height)
            .max()
            .unwrap_or(0),
    })
}

/// Whether the value of a query with this output has an affinity. `None` for a
/// column of the row, whose type the query around would also get.
fn affinity(query: &Query<'_>, read: &BTreeMap<Id, Of>, id: Id) -> Option<bool> {
    let node = query.nodes.get(id)?;
    let through = match node.kind {
        Kind::Collate(_) => true,
        Kind::Call { name, .. } => ["likely", "unlikely", "likelihood"]
            .iter()
            .any(|other| name.eq_ignore_ascii_case(other)),
        _ => false,
    };
    if through {
        return affinity(query, read, *node.args.first()?);
    }
    match read.get(&id) {
        Some(Of::Row) => None,
        // The columns of the functions have the BLOB affinity.
        Some(Of::Source) => Some(true),
        _ => Some(matches!(node.kind, Kind::Cast)),
    }
}
