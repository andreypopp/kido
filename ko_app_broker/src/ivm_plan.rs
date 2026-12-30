#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

pub mod execute;
mod predicate;
pub mod scalar;
mod sql;
pub use predicate::{Atom, Comparison, Operand, Predicate, Test};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceSpec {
    pub name: String,
    pub columns: Vec<ColumnSpec>,
    pub primary_key: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ColumnSpec {
    pub name: String,
    pub kind: Kind,
    pub nullable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Text,
    Bool,
    Integer,
    Real,
}

/// The integers that every client of a watch can hold exactly.
pub(crate) const INTEGERS: std::ops::RangeInclusive<i64> =
    -9_007_199_254_740_991..=9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParameterKind {
    Null,
    Bool,
    Integer,
    Real,
    Text,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub sources: Vec<Source>,
    pub joins: Vec<JoinSpec>,
    pub filters: Vec<Predicate<Atom<Column, Operand>>>,
    pub outputs: Vec<Output>,
    pub group_by: Vec<Column>,
    pub having: Vec<Predicate<Atom<Expr, Operand>>>,
    pub distinct: bool,
    pub order_by: Vec<Order>,
    pub window: Option<Window>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowValue {
    Constant(usize),
    Parameter(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window {
    pub limit: WindowValue,
    pub offset: WindowValue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub schema: usize,
    pub required: Vec<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Column {
    pub source: usize,
    pub index: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JoinKind {
    Inner,
    Left,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct JoinSpec {
    pub kind: JoinKind,
    pub prior: Column,
    pub new: Column,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    pub name: String,
    pub expr: Expr,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Extreme {
    Min,
    Max,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Expr {
    Column(Column),
    Count(Option<Column>),
    Sum(Column),
    Extreme(Extreme, Column),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Order {
    pub expr: Expr,
    pub descending: bool,
    pub nulls_first: bool,
}

#[derive(Debug)]
struct Scope<'a> {
    name: &'a str,
    spec: &'a SourceSpec,
    source: Source,
}

impl<'a> Scope<'a> {
    fn new(raw: sql::Source<'a>, specs: &'a [SourceSpec]) -> Option<Self> {
        let mut matching = specs
            .iter()
            .enumerate()
            .filter(|(_, s)| s.name.eq_ignore_ascii_case(raw.name));
        let (schema, spec) = matching.next()?;
        let pk = spec.columns.get(spec.primary_key)?;
        if matching.next().is_some() || pk.nullable || hidden(&pk.name) {
            return None;
        }
        Some(Self {
            name: raw.alias.unwrap_or(raw.name),
            spec,
            source: Source {
                schema,
                required: vec![spec.primary_key],
            },
        })
    }
}

fn hidden(name: &str) -> bool {
    ["rowid", "_rowid_", "oid"]
        .iter()
        .any(|key| key.eq_ignore_ascii_case(name))
}

fn resolve(scopes: &mut [Scope<'_>], col: sql::Column<'_>) -> Option<Column> {
    if hidden(col.name) {
        return None;
    }
    let mut found = None;
    for (source, scope) in scopes.iter().enumerate() {
        if col
            .qualifier
            .is_none_or(|name| name.eq_ignore_ascii_case(scope.name))
        {
            for (index, spec) in scope.spec.columns.iter().enumerate() {
                if col.name.eq_ignore_ascii_case(&spec.name) {
                    if found.is_some() {
                        return None;
                    }
                    found = Some(Column { source, index });
                }
            }
        }
    }
    let column = found?;
    let required = &mut scopes.get_mut(column.source)?.source.required;
    if !required.contains(&column.index) {
        required.push(column.index);
    }
    Some(column)
}

fn spec<'a>(scopes: &[Scope<'a>], column: Column) -> Option<&'a ColumnSpec> {
    scopes.get(column.source)?.spec.columns.get(column.index)
}

fn resolve_expression(
    scopes: &mut [Scope<'_>],
    raw: sql::Expr<'_>,
    outputs: &[Output],
) -> Option<Expr> {
    Some(match raw {
        sql::Expr::Wildcard(_) => return None,
        sql::Expr::Direct(column) => {
            if column.qualifier.is_none()
                && let Some(alias) = outputs
                    .iter()
                    .find(|out| out.name.eq_ignore_ascii_case(column.name))
            {
                let physical = scopes
                    .iter()
                    .flat_map(|scope| &scope.spec.columns)
                    .any(|spec| spec.name.eq_ignore_ascii_case(column.name));
                if physical && alias.expr != Expr::Column(resolve(scopes, column)?) {
                    return None;
                }
                return Some(alias.expr);
            }
            Expr::Column(resolve(scopes, column)?)
        }
        sql::Expr::Count(None) => Expr::Count(None),
        sql::Expr::Count(Some(col)) => Expr::Count(Some(resolve(scopes, col)?)),
        sql::Expr::Sum(col) => {
            let col = resolve(scopes, col)?;
            if spec(scopes, col)?.kind != Kind::Integer {
                return None;
            }
            Expr::Sum(col)
        }
        sql::Expr::Extreme(end, col) => {
            let col = resolve(scopes, col)?;
            if matches!(spec(scopes, col)?.kind, Kind::Bool | Kind::Real) {
                return None;
            }
            Expr::Extreme(end, col)
        }
    })
}

pub fn compile(sql: &str, params: &[ParameterKind], sources: &[SourceSpec]) -> Option<Plan> {
    let parsed = sql::parse(sql)?;
    let left = Scope::new(parsed.source, sources)?;
    let mut scopes = vec![left];
    let mut joins = Vec::new();
    let mut outer = false;
    for raw in parsed.joins {
        if raw.kind == JoinKind::Left {
            if outer {
                return None;
            }
            outer = true;
        }
        let right = Scope::new(raw.source, sources)?;
        if scopes
            .iter()
            .any(|scope| scope.name.eq_ignore_ascii_case(right.name))
            || raw.lhs.qualifier.is_none()
            || raw.rhs.qualifier.is_none()
        {
            return None;
        }
        let new_source = scopes.len();
        scopes.push(right);
        let lhs = resolve(&mut scopes, raw.lhs)?;
        let rhs = resolve(&mut scopes, raw.rhs)?;
        let (prior, new) = if lhs.source == new_source {
            (rhs, lhs)
        } else {
            (lhs, rhs)
        };
        if prior.source >= new_source
            || new.source != new_source
            || spec(&scopes, prior)?.kind != spec(&scopes, new)?.kind
            || spec(&scopes, new)?.kind == Kind::Real
        {
            return None;
        }
        joins.push(JoinSpec {
            kind: raw.kind,
            prior,
            new,
        });
    }
    let mut outputs: Vec<Output> = Vec::new();
    let mut push = |name: &str, expr| {
        if hidden(name)
            || outputs.len() >= 128
            || outputs
                .iter()
                .any(|out| out.name.eq_ignore_ascii_case(name))
        {
            return None;
        }
        outputs.push(Output {
            name: name.into(),
            expr,
        });
        Some(())
    };
    for raw in parsed.projection {
        let expr = match raw.expr {
            sql::Expr::Wildcard(qualifier) => {
                let mut found = false;
                for (source, scope) in scopes.iter_mut().enumerate() {
                    if qualifier.is_some_and(|name| !name.eq_ignore_ascii_case(scope.name)) {
                        continue;
                    }
                    found = true;
                    for (index, column) in scope.spec.columns.iter().enumerate() {
                        if !scope.source.required.contains(&index) {
                            scope.source.required.push(index);
                        }
                        push(&column.name, Expr::Column(Column { source, index }))?;
                    }
                }
                if !found {
                    return None;
                }
                continue;
            }
            raw => resolve_expression(&mut scopes, raw, &[])?,
        };
        let name = match (raw.alias, expr) {
            (Some(alias), _) => alias,
            (None, Expr::Column(col)) => &spec(&scopes, col)?.name,
            (None, _) => raw.label?,
        };
        push(name, expr)?;
    }
    let real = |expr, scopes: &[Scope<'_>]| matches!(expr, Expr::Column(col) if spec(scopes, col).is_some_and(|spec| spec.kind == Kind::Real));
    if parsed.distinct && outputs.iter().any(|out| real(out.expr, &scopes)) {
        return None;
    }
    let aggregate = outputs
        .iter()
        .any(|out| !matches!(out.expr, Expr::Column(_)));
    let mut binder = predicate::Binder::new(params);
    let [false_shadowed, true_shadowed] = ["false", "true"].map(|name| {
        scopes
            .iter()
            .flat_map(|scope| &scope.spec.columns)
            .any(|column| column.name.eq_ignore_ascii_case(name))
            || outputs
                .iter()
                .any(|out| out.name.eq_ignore_ascii_case(name))
    });
    let shadowed = |value| if value { true_shadowed } else { false_shadowed };
    let filters = predicate::compile(parsed.filters, &mut binder, shadowed, |raw| {
        let sql::Expr::Direct(raw) = raw else {
            return None;
        };
        let column = resolve(&mut scopes, raw)?;
        if raw.qualifier.is_none()
            && outputs.iter().any(|out| {
                out.name.eq_ignore_ascii_case(raw.name) && out.expr != Expr::Column(column)
            })
        {
            return None;
        }
        Some((column, spec(&scopes, column)?.kind))
    })?;
    let shadows = |raw: sql::Column<'_>, column| {
        raw.qualifier.is_none()
            && outputs.iter().any(|out| {
                out.name.eq_ignore_ascii_case(raw.name) && out.expr != Expr::Column(column)
            })
    };
    let mut group_by = Vec::new();
    for raw in parsed.group {
        let column = resolve(&mut scopes, raw)?;
        if group_by.contains(&column) || shadows(raw, column) || real(Expr::Column(column), &scopes)
        {
            return None;
        }
        group_by.push(column);
    }
    if (aggregate || !group_by.is_empty())
        && outputs
            .iter()
            .any(|out| matches!(out.expr, Expr::Column(col) if !group_by.contains(&col)))
    {
        return None;
    }
    if !parsed.having.is_empty() && !aggregate && group_by.is_empty() {
        return None;
    }
    let having = predicate::compile(parsed.having, &mut binder, shadowed, |raw| {
        let expr = resolve_expression(&mut scopes, raw, &outputs)?;
        let kind = match expr {
            Expr::Column(column) if group_by.contains(&column) => spec(&scopes, column)?.kind,
            Expr::Column(_) => return None,
            Expr::Count(_) | Expr::Sum(_) => Kind::Integer,
            Expr::Extreme(_, column) => spec(&scopes, column)?.kind,
        };
        Some((expr, kind))
    })?;
    let mut bound = |value| match value {
        sql::Value::Int(value) => Some(WindowValue::Constant(usize::try_from(value).ok()?)),
        _ => {
            let (index, kind) = binder.bind(value)?;
            (kind == ParameterKind::Integer).then_some(WindowValue::Parameter(index))
        }
    };
    let window = match parsed.window {
        None => None,
        Some(sql::Window::Limit(limit)) => Some(Window {
            limit: bound(limit)?,
            offset: WindowValue::Constant(0),
        }),
        Some(sql::Window::Offset { limit, offset }) => Some(Window {
            limit: bound(limit)?,
            offset: bound(offset)?,
        }),
        Some(sql::Window::Comma { offset, limit }) => {
            let offset = bound(offset)?;
            Some(Window {
                limit: bound(limit)?,
                offset,
            })
        }
    };
    if !binder.complete() {
        return None;
    }
    let mut order_by = Vec::new();
    for raw in parsed.order {
        let expr = resolve_expression(&mut scopes, raw.expr, &outputs)?;
        if real(expr, &scopes) {
            return None;
        }
        match expr {
            Expr::Column(column)
                if (aggregate || !group_by.is_empty()) && !group_by.contains(&column) =>
            {
                return None;
            }
            Expr::Column(_) => (),
            _ if !aggregate && group_by.is_empty() => return None,
            _ => (),
        }
        order_by.push(Order {
            expr,
            descending: raw.descending,
            nulls_first: raw.nulls_first,
        });
    }
    let ordered = |col| order_by.iter().any(|term| term.expr == Expr::Column(col));
    let total = if aggregate && group_by.is_empty() {
        true
    } else if parsed.distinct {
        order_by
            .iter()
            .all(|term| outputs.iter().any(|out| out.expr == term.expr))
            && outputs
                .iter()
                .all(|out| matches!(out.expr, Expr::Column(col) if ordered(col)))
    } else if !group_by.is_empty() {
        group_by.iter().copied().all(ordered)
    } else {
        let left_pk = Column {
            source: 0,
            index: scopes.first()?.spec.primary_key,
        };
        if let [join] = joins.as_slice() {
            let right_pk = Column {
                source: 1,
                index: scopes.get(1)?.spec.primary_key,
            };
            (ordered(left_pk) && (ordered(right_pk) || join.new == right_pk))
                || (join.kind == JoinKind::Inner && ordered(right_pk) && join.prior == left_pk)
        } else {
            scopes.iter().enumerate().all(|(source, scope)| {
                ordered(Column {
                    source,
                    index: scope.spec.primary_key,
                })
            })
        }
    };
    if !total || (window.is_some() && order_by.is_empty()) {
        return None;
    }
    Some(Plan {
        sources: scopes
            .into_iter()
            .map(|mut scope| {
                scope.source.required.sort_unstable();
                scope.source
            })
            .collect(),
        joins,
        filters,
        outputs,
        group_by,
        having,
        distinct: parsed.distinct,
        order_by,
        window,
    })
}

#[cfg(test)]
mod tests;
