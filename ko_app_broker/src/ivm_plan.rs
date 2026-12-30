#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

pub mod execute;
mod sql;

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
    NonNegativeInteger,
}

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
    pub filters: Vec<Filter>,
    pub outputs: Vec<Output>,
    pub group_by: Vec<Column>,
    pub distinct: bool,
    pub order_by: Vec<Order>,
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Filter {
    pub column: Column,
    pub comparison: Comparison,
    pub value: Operand,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Comparison {
    Equal,
    GreaterOrEqual,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operand {
    Parameter(usize),
    Bool(bool),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    pub name: String,
    pub expr: Expr,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Expr {
    Column(Column),
    Count,
    Sum(Column),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Order {
    pub column: Column,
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

pub fn compile(sql: &str, params: &[ParameterKind], sources: &[SourceSpec]) -> Option<Plan> {
    let parsed = sql::parse(sql)?;
    if params.len() > parsed.filters.len() {
        return None;
    }
    let left = Scope::new(parsed.source, sources)?;
    let mut scopes = vec![left];
    let mut joins = Vec::new();
    let mut outer = false;
    for raw in parsed.joins {
        if raw.kind == JoinKind::Left {
            if outer || !parsed.filters.is_empty() {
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
    let mut sum = false;
    for raw in parsed.projection {
        let expr = match raw.expr {
            sql::Expr::Direct(col) => Expr::Column(resolve(&mut scopes, col)?),
            sql::Expr::Count => Expr::Count,
            sql::Expr::Sum(col) => {
                let col = resolve(&mut scopes, col)?;
                if sum || spec(&scopes, col)?.kind != Kind::NonNegativeInteger {
                    return None;
                }
                sum = true;
                Expr::Sum(col)
            }
        };
        let name = match (raw.alias, expr) {
            (Some(alias), _) => alias,
            (None, Expr::Column(col)) => &spec(&scopes, col)?.name,
            (None, _) => raw.label?,
        };
        if hidden(name)
            || outputs
                .iter()
                .any(|out| out.name.eq_ignore_ascii_case(name))
        {
            return None;
        }
        outputs.push(Output {
            name: name.to_owned(),
            expr,
        });
    }
    let aggregate = outputs
        .iter()
        .any(|out| matches!(out.expr, Expr::Count | Expr::Sum(_)));
    let filters = filters(&parsed.filters, params, &outputs, &mut scopes)?;
    let shadows = |raw: sql::Column<'_>, column| {
        raw.qualifier.is_none()
            && outputs.iter().any(|out| {
                out.name.eq_ignore_ascii_case(raw.name) && out.expr != Expr::Column(column)
            })
    };
    let mut group_by = Vec::new();
    for raw in parsed.group {
        let column = resolve(&mut scopes, raw)?;
        if group_by.contains(&column) || shadows(raw, column) {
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
    let mut order_by = Vec::new();
    for raw in parsed.order {
        let column = resolve(&mut scopes, raw.column)?;
        if shadows(raw.column, column) || (!group_by.is_empty() && !group_by.contains(&column)) {
            return None;
        }
        order_by.push(Order {
            column,
            descending: raw.descending,
            nulls_first: raw.nulls_first,
        });
    }
    let ordered = |col| order_by.iter().any(|term| term.column == col);
    let total = if aggregate && group_by.is_empty() {
        order_by.is_empty()
    } else if parsed.distinct {
        let projected = |col| outputs.iter().any(|out| out.expr == Expr::Column(col));
        order_by.iter().all(|term| projected(term.column))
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
    if !total {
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
        distinct: parsed.distinct,
        order_by,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Binding {
    Unset,
    Named,
    Positional(usize),
}

fn filters(
    raw: &[sql::Filter<'_>],
    params: &[ParameterKind],
    outputs: &[Output],
    scopes: &mut [Scope<'_>],
) -> Option<Vec<Filter>> {
    if raw.iter().any(|term| term.value == sql::Value::False)
        && (scopes.iter().any(|scope| {
            scope
                .spec
                .columns
                .iter()
                .any(|col| col.name.eq_ignore_ascii_case("false"))
        }) || outputs
            .iter()
            .any(|out| out.name.eq_ignore_ascii_case("false")))
    {
        return None;
    }
    let mut seen = vec![false; params.len()];
    let mut binding = Binding::Unset;
    let mut filters = Vec::new();
    for raw in raw {
        let column = resolve(scopes, raw.column)?;
        let kind = spec(scopes, column)?.kind;
        if raw.comparison == Comparison::GreaterOrEqual && kind != Kind::NonNegativeInteger {
            return None;
        }
        let (mode, index) = match (binding, raw.value) {
            (mode, sql::Value::False) => (mode, None),
            (Binding::Unset | Binding::Named, sql::Value::Named(index)) => {
                (Binding::Named, Some(index))
            }
            (Binding::Unset, sql::Value::Param) => (Binding::Positional(1), Some(0)),
            (Binding::Positional(next), sql::Value::Param) => {
                (Binding::Positional(next.checked_add(1)?), Some(next))
            }
            (Binding::Named, sql::Value::Param)
            | (Binding::Positional(_), sql::Value::Named(_)) => return None,
        };
        binding = mode;
        let value = if let Some(index) = index {
            let expected = match kind {
                Kind::Text => ParameterKind::Text,
                Kind::Bool => ParameterKind::Bool,
                Kind::NonNegativeInteger => ParameterKind::Integer,
            };
            if *params.get(index)? != expected {
                return None;
            }
            *seen.get_mut(index)? = true;
            Operand::Parameter(index)
        } else {
            (kind == Kind::Bool).then_some(Operand::Bool(false))?
        };
        filters.push(Filter {
            column,
            comparison: raw.comparison,
            value,
        });
    }
    seen.into_iter().all(|used| used).then_some(filters)
}

#[cfg(test)]
mod tests;
