//! Names, parameters, kinds and the proof of a total order, from a query block
//! to logical nodes.

use super::logical::{Metric, Node, Plan, Sink, SortColumn};
use super::syntax::{self, Bounds, Item, Literal, Name, Query};
use super::{
    Atom, Column, ColumnSpec, Extreme, JoinKind, Kind, Operand, ParameterKind, Predicate, Source,
    SourceSpec, Window, WindowValue,
};

/// What an output, order or HAVING term reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Expr {
    Column(Column),
    Count(Option<Column>),
    Sum(Column),
    Average(Column),
    Total(Column),
    Extreme(Extreme, Column),
}

#[derive(Clone, Copy, Debug)]
struct JoinSpec {
    kind: JoinKind,
    prior: Column,
    new: Column,
}

const INTEGER: Kind = Kind::Integer;

fn numeric(kind: Kind) -> bool {
    matches!(kind, Kind::Integer | Kind::Real)
}

#[derive(Debug)]
struct Scope<'a> {
    name: &'a str,
    spec: &'a SourceSpec,
    required: Vec<usize>,
    schema: usize,
}

fn hidden(name: &str) -> bool {
    ["rowid", "_rowid_", "oid"]
        .iter()
        .any(|key| key.eq_ignore_ascii_case(name))
}

#[derive(Debug)]
struct Scopes<'a>(Vec<Scope<'a>>);

impl<'a> Scopes<'a> {
    fn add(&mut self, table: syntax::Table<'a>, specs: &'a [SourceSpec]) -> Option<()> {
        let mut matching = specs
            .iter()
            .enumerate()
            .filter(|(_, spec)| spec.name.eq_ignore_ascii_case(table.name));
        let (schema, spec) = matching.next()?;
        let key = spec.columns.get(spec.primary_key)?;
        let name = table.alias.unwrap_or(table.name);
        if matching.next().is_some()
            || key.nullable
            || hidden(&key.name)
            || self
                .0
                .iter()
                .any(|scope| scope.name.eq_ignore_ascii_case(name))
        {
            return None;
        }
        self.0.push(Scope {
            name,
            spec,
            required: vec![spec.primary_key],
            schema,
        });
        Some(())
    }

    fn require(&mut self, column: Column) -> Option<()> {
        let required = &mut self.0.get_mut(column.source)?.required;
        if !required.contains(&column.index) {
            required.push(column.index);
        }
        Some(())
    }

    fn column(&mut self, name: Name<'_>) -> Option<Column> {
        if hidden(name.name) {
            return None;
        }
        let mut found = None;
        for (source, scope) in self.0.iter().enumerate() {
            if name
                .qualifier
                .is_none_or(|qualifier| qualifier.eq_ignore_ascii_case(scope.name))
            {
                for (index, spec) in scope.spec.columns.iter().enumerate() {
                    if name.name.eq_ignore_ascii_case(&spec.name)
                        && found.replace(Column { source, index }).is_some()
                    {
                        return None;
                    }
                }
            }
        }
        let column = found?;
        self.require(column)?;
        Some(column)
    }

    fn spec(&self, column: Column) -> Option<&'a ColumnSpec> {
        self.0.get(column.source)?.spec.columns.get(column.index)
    }

    fn has_column(&self, name: &str) -> bool {
        self.0
            .iter()
            .flat_map(|scope| &scope.spec.columns)
            .any(|column| column.name.eq_ignore_ascii_case(name))
    }

    fn number(&mut self, name: syntax::Name<'_>) -> Option<Column> {
        let column = self.column(name)?;
        numeric(self.spec(column)?.kind).then_some(column)
    }

    fn call(&mut self, expr: syntax::Expr<'_>) -> Option<Expr> {
        Some(match expr {
            syntax::Expr::Column(name) => Expr::Column(self.column(name)?),
            syntax::Expr::Count(None) => Expr::Count(None),
            syntax::Expr::Count(Some(name)) => Expr::Count(Some(self.column(name)?)),
            syntax::Expr::Sum(name) => Expr::Sum(self.number(name)?),
            syntax::Expr::Average(name) => Expr::Average(self.number(name)?),
            syntax::Expr::Total(name) => Expr::Total(self.number(name)?),
            syntax::Expr::Extreme(end, name) => {
                let column = self.column(name)?;
                if self.spec(column)?.kind == Kind::Bool {
                    return None;
                }
                Expr::Extreme(end, column)
            }
        })
    }
}

#[derive(Debug, Default)]
struct Outputs {
    names: Vec<String>,
    exprs: Vec<Expr>,
}

impl Outputs {
    fn push(&mut self, name: &str, expr: Expr) -> Option<()> {
        if hidden(name) || self.names.len() >= 128 || self.named(name).is_some() {
            return None;
        }
        self.names.push(name.into());
        self.exprs.push(expr);
        Some(())
    }

    fn named(&self, name: &str) -> Option<Expr> {
        self.names
            .iter()
            .zip(&self.exprs)
            .find(|(out, _)| out.eq_ignore_ascii_case(name))
            .map(|(_, &expr)| expr)
    }

    /// An unqualified name of an output that is not this column.
    fn shadows(&self, name: Name<'_>, column: Column) -> bool {
        name.qualifier.is_none()
            && self
                .named(name.name)
                .is_some_and(|expr| expr != Expr::Column(column))
    }

    /// An expression of HAVING or ORDER BY, which can name an output.
    fn resolve(&self, scopes: &mut Scopes<'_>, expr: syntax::Expr<'_>) -> Option<Expr> {
        if let syntax::Expr::Column(name) = expr
            && name.qualifier.is_none()
            && let Some(alias) = self.named(name.name)
        {
            if scopes.has_column(name.name) && alias != Expr::Column(scopes.column(name)?) {
                return None;
            }
            return Some(alias);
        }
        scopes.call(expr)
    }
}

fn outputs<'a>(scopes: &mut Scopes<'a>, sql: &str, items: &[Item<'a>]) -> Option<Outputs> {
    let mut outputs = Outputs::default();
    for item in items {
        match item {
            Item::Wildcard(qualifier) => {
                let mut columns = Vec::new();
                let mut found = false;
                for (source, scope) in scopes.0.iter().enumerate() {
                    if qualifier.is_some_and(|name| !name.eq_ignore_ascii_case(scope.name)) {
                        continue;
                    }
                    found = true;
                    columns.extend(
                        scope
                            .spec
                            .columns
                            .iter()
                            .enumerate()
                            .map(|(index, spec)| (Column { source, index }, &spec.name)),
                    );
                }
                if !found {
                    return None;
                }
                for (column, name) in columns {
                    scopes.require(column)?;
                    outputs.push(name, Expr::Column(column))?;
                }
            }
            Item::Term { term, alias } => {
                let expr = scopes.call(term.expr)?;
                let name = match (alias, expr) {
                    (Some(alias), _) => *alias,
                    (None, Expr::Column(column)) => &scopes.spec(column)?.name,
                    (None, _) => sql.get(term.span.start..term.span.end)?,
                };
                outputs.push(name, expr)?;
            }
        }
    }
    Some(outputs)
}

fn predicates<C>(
    raw: Vec<syntax::Filter<'_>>,
    binder: &mut Binder<'_>,
    shadowed: impl Fn(&str) -> bool,
    mut resolve: impl FnMut(syntax::Expr<'_>) -> Option<(C, Kind)>,
) -> Option<Vec<Predicate<Atom<C, Operand>>>> {
    raw.into_iter()
        .map(|term| {
            term.map(&mut |atom| {
                let (column, kind) = resolve(atom.column.expr)?;
                let test = atom.test.map(|literal| match literal {
                    Literal::Null => Some(Operand::Null),
                    Literal::Integer(value) => numeric(kind).then_some(Operand::Integer(value)),
                    Literal::Real(value) => numeric(kind).then_some(Operand::Real(value)),
                    Literal::Text(value) => {
                        (kind == Kind::Text).then(|| Operand::Text(value.replace("''", "'")))
                    }
                    Literal::Bool(value) => (!shadowed(if value { "true" } else { "false" })
                        && kind == Kind::Bool)
                        .then_some(Operand::Bool(value)),
                    Literal::Marker(marker) => match (binder.bind(marker)?, kind) {
                        ((_, ParameterKind::Null), _) => Some(Operand::Null),
                        ((index, ParameterKind::Text), Kind::Text)
                        | ((index, ParameterKind::Bool), Kind::Bool) => {
                            Some(Operand::Parameter(index))
                        }
                        ((index, ParameterKind::Integer | ParameterKind::Real), _)
                            if numeric(kind) =>
                        {
                            Some(Operand::Parameter(index))
                        }
                        _ => None,
                    },
                })?;
                Some(Atom { column, test })
            })
        })
        .collect()
}

fn window(bounds: Option<&Bounds<'_>>, binder: &mut Binder<'_>) -> Option<Option<Window>> {
    let mut value = |literal| match literal {
        // No result has more rows than `usize` counts.
        Literal::Integer(value) => (value >= 0)
            .then(|| WindowValue::Constant(usize::try_from(value).unwrap_or(usize::MAX))),
        Literal::Marker(marker) => {
            let (index, kind) = binder.bind(marker)?;
            (kind == ParameterKind::Integer).then_some(WindowValue::Parameter(index))
        }
        _ => None,
    };
    Some(match bounds {
        None => None,
        Some(&Bounds::Limit(limit)) => Some(Window {
            limit: value(limit)?,
            offset: WindowValue::Constant(0),
        }),
        Some(&Bounds::LimitOffset(limit, offset)) => Some(Window {
            limit: value(limit)?,
            offset: value(offset)?,
        }),
        Some(&Bounds::OffsetLimit(offset, limit)) => {
            let offset = value(offset)?;
            Some(Window {
                limit: value(limit)?,
                offset,
            })
        }
    })
}

#[derive(Clone, Copy, Debug)]
enum Binding {
    Unset,
    Named,
    Positional(usize),
}

#[derive(Debug)]
struct Binder<'a> {
    parameters: &'a [ParameterKind],
    seen: Vec<bool>,
    mode: Binding,
}

impl<'a> Binder<'a> {
    fn new(parameters: &'a [ParameterKind]) -> Self {
        Self {
            parameters,
            seen: vec![false; parameters.len()],
            mode: Binding::Unset,
        }
    }

    /// `None` is `?`, `Some(n)` is `$n+1`.
    fn bind(&mut self, marker: Option<usize>) -> Option<(usize, ParameterKind)> {
        let index = match (self.mode, marker) {
            (Binding::Unset | Binding::Named, Some(index)) => {
                self.mode = Binding::Named;
                index
            }
            (Binding::Unset, None) => {
                self.mode = Binding::Positional(1);
                0
            }
            (Binding::Positional(index), None) => {
                self.mode = Binding::Positional(index.checked_add(1)?);
                index
            }
            _ => return None,
        };
        *self.seen.get_mut(index)? = true;
        Some((index, *self.parameters.get(index)?))
    }

    fn complete(self) -> bool {
        self.seen.into_iter().all(|used| used)
    }
}

#[derive(Debug)]
struct Block<'a> {
    scopes: Scopes<'a>,
    joins: Vec<JoinSpec>,
    outputs: Outputs,
    filters: Vec<Predicate<Atom<Column, Operand>>>,
    group: Vec<Column>,
    having: Vec<Predicate<Atom<Expr, Operand>>>,
    distinct: bool,
    order: Vec<(Expr, bool, bool)>,
    window: Option<Window>,
}

impl Block<'_> {
    fn grouped(&self) -> bool {
        !self.group.is_empty()
            || self
                .outputs
                .exprs
                .iter()
                .any(|expr| !matches!(expr, Expr::Column(_)))
    }

    /// Whether the order decides the place of every row.
    fn total(&self) -> Option<bool> {
        let ordered = |column| {
            self.order
                .iter()
                .any(|(expr, ..)| *expr == Expr::Column(column))
        };
        let key = |source: usize| {
            let spec = self.scopes.0.get(source)?.spec;
            Some(Column {
                source,
                index: spec.primary_key,
            })
        };
        let outputs = &self.outputs.exprs;
        Some(if self.grouped() && self.group.is_empty() {
            true
        } else if self.distinct {
            self.order.iter().all(|(expr, ..)| outputs.contains(expr))
                && outputs
                    .iter()
                    .all(|expr| matches!(*expr, Expr::Column(column) if ordered(column)))
        } else if !self.group.is_empty() {
            self.group.iter().copied().all(ordered)
        } else if let [join] = self.joins.as_slice() {
            let (left, right) = (key(0)?, key(1)?);
            (ordered(left) && (ordered(right) || join.new == right))
                || (join.kind == JoinKind::Inner && ordered(right) && join.prior == left)
        } else {
            (0..self.scopes.0.len()).all(|source| key(source).is_some_and(ordered))
        })
    }
}

fn block<'a>(
    sql: &str,
    query: Query<'a>,
    params: &[ParameterKind],
    specs: &'a [SourceSpec],
) -> Option<Block<'a>> {
    let mut scopes = Scopes(Vec::new());
    scopes.add(query.from, specs)?;
    let mut joins: Vec<JoinSpec> = Vec::new();
    for join in query.joins {
        if join.kind == JoinKind::Left && joins.iter().any(|old| old.kind == JoinKind::Left)
            || join.on.iter().any(|name| name.qualifier.is_none())
        {
            return None;
        }
        let new_source = scopes.0.len();
        scopes.add(join.table, specs)?;
        let [left, right] = join.on;
        let (left, right) = (scopes.column(left)?, scopes.column(right)?);
        let (prior, new) = if left.source == new_source {
            (right, left)
        } else {
            (left, right)
        };
        if prior.source >= new_source
            || new.source != new_source
            || scopes.spec(prior)?.kind != scopes.spec(new)?.kind
        {
            return None;
        }
        joins.push(JoinSpec {
            kind: join.kind,
            prior,
            new,
        });
    }
    let outputs = outputs(&mut scopes, sql, &query.items)?;
    let aggregate = outputs
        .exprs
        .iter()
        .any(|expr| !matches!(expr, Expr::Column(_)));
    let mut binder = Binder::new(params);
    let taken = ["true", "false"].map(|name| {
        (
            name,
            scopes.has_column(name) || outputs.named(name).is_some(),
        )
    });
    let shadowed = |name: &str| taken.contains(&(name, true));
    let filters = predicates(query.filters, &mut binder, shadowed, |expr| {
        let syntax::Expr::Column(name) = expr else {
            return None;
        };
        let column = scopes.column(name)?;
        if outputs.shadows(name, column) {
            return None;
        }
        Some((column, scopes.spec(column)?.kind))
    })?;
    let mut group = Vec::new();
    for name in query.group {
        let column = scopes.column(name)?;
        if group.contains(&column) || outputs.shadows(name, column) {
            return None;
        }
        group.push(column);
    }
    let grouped = aggregate || !group.is_empty();
    let loose = |expr: &Expr| matches!(expr, Expr::Column(column) if !group.contains(column));
    if grouped && outputs.exprs.iter().any(loose) || !grouped && !query.having.is_empty() {
        return None;
    }
    let having = predicates(query.having, &mut binder, shadowed, |expr| {
        let expr = outputs.resolve(&mut scopes, expr)?;
        let kind = match expr {
            Expr::Column(column) if group.contains(&column) => scopes.spec(column)?.kind,
            Expr::Column(_) => return None,
            Expr::Count(_) | Expr::Sum(_) | Expr::Average(_) | Expr::Total(_) => INTEGER,
            Expr::Extreme(_, column) => scopes.spec(column)?.kind,
        };
        Some((expr, kind))
    })?;
    let window = window(query.bounds.as_ref(), &mut binder)?;
    if !binder.complete() {
        return None;
    }
    let mut order = Vec::new();
    for term in query.order {
        let expr = outputs.resolve(&mut scopes, term.term.expr)?;
        let allowed = match expr {
            Expr::Column(column) => !grouped || group.contains(&column),
            _ => grouped,
        };
        if !allowed {
            return None;
        }
        order.push((expr, term.descending, term.nulls_first));
    }
    let block = Block {
        scopes,
        joins,
        outputs,
        filters,
        group,
        having,
        distinct: query.distinct,
        order,
        window,
    };
    // DISTINCT has no column to order by but the selected ones.
    let selected = |(expr, ..): &(Expr, bool, bool)| block.outputs.exprs.contains(expr);
    (!block.distinct || block.order.iter().all(selected)).then_some(block)
}

/// Where each column of the sources is in a row of the joins.
#[derive(Debug)]
struct Layout {
    required: Vec<Vec<usize>>,
}

impl Layout {
    fn local(&self, column: Column) -> Option<usize> {
        self.required
            .get(column.source)?
            .binary_search(&column.index)
            .ok()
    }

    fn joined(&self, column: Column) -> Option<usize> {
        self.required
            .iter()
            .take(column.source)
            .map(Vec::len)
            .try_fold(self.local(column)?, usize::checked_add)
    }
}

fn filter(
    plan: &mut Plan,
    input: usize,
    predicate: Predicate<Atom<Column, Operand>>,
    position: impl Fn(Column) -> Option<usize>,
) -> Option<usize> {
    let predicate = predicate.map(&mut |atom| {
        Some(Atom {
            column: position(atom.column)?,
            test: atom.test,
        })
    })?;
    Some(plan.push(Node::Filter { input, predicate }))
}

fn build(mut block: Block<'_>) -> Option<Plan> {
    let grouped = block.grouped();
    // What gives each row one place, after the order of the statement.
    let mut hidden: Vec<Expr> = if block.total()? {
        Vec::new()
    } else if block.distinct {
        block.outputs.exprs.clone()
    } else if !block.group.is_empty() {
        block
            .group
            .iter()
            .map(|&column| Expr::Column(column))
            .collect()
    } else {
        let keys = block.scopes.0.iter().enumerate().map(|(source, scope)| {
            Expr::Column(Column {
                source,
                index: scope.spec.primary_key,
            })
        });
        keys.collect()
    };
    hidden.retain(|expr| !block.order.iter().any(|(ordered, ..)| ordered == expr));
    for scope in &mut block.scopes.0 {
        scope.required.sort_unstable();
    }
    let layout = Layout {
        required: block
            .scopes
            .0
            .iter()
            .map(|scope| scope.required.clone())
            .collect(),
    };
    let mut plan = Plan {
        sources: block
            .scopes
            .0
            .iter()
            .map(|scope| Source {
                schema: scope.schema,
                required: scope.required.clone(),
            })
            .collect(),
        nodes: Vec::new(),
        sink: Sink {
            names: block.outputs.names,
            order: Vec::new(),
            ties: block.order.len(),
            window: block.window,
        },
    };
    // A term of one column filters its input, unless an outer join can pad it.
    let outer = block.joins.iter().any(|join| join.kind == JoinKind::Left);
    let (mut early, late): (Vec<_>, Vec<_>) = block
        .filters
        .into_iter()
        .map(Some)
        .partition(|term| !outer && matches!(term, Some(Predicate::Atom(_))));
    let mut inputs = Vec::new();
    for source in 0..block.scopes.0.len() {
        let mut top = plan.push(Node::Scan { source });
        for term in &mut early {
            if matches!(term, Some(Predicate::Atom(atom)) if atom.column.source == source) {
                top = filter(&mut plan, top, term.take()?, |column| layout.local(column))?;
            }
        }
        inputs.push(top);
    }
    let mut inputs = inputs.into_iter();
    let mut top = inputs.next()?;
    for (join, right) in block.joins.iter().zip(inputs) {
        top = plan.push(Node::Join {
            kind: join.kind,
            left: top,
            right,
            left_key: layout.joined(join.prior)?,
            right_key: layout.local(join.new)?,
        });
    }
    for term in late.into_iter().flatten() {
        top = filter(&mut plan, top, term, |column| layout.joined(column))?;
    }
    let mut metrics = Vec::new();
    let mut position = |expr| {
        if !grouped {
            let Expr::Column(column) = expr else {
                return None;
            };
            return layout.joined(column);
        }
        let metric = match expr {
            Expr::Column(column) => return block.group.iter().position(|&key| key == column),
            Expr::Count(None) => return Some(block.group.len()),
            Expr::Count(Some(column)) => Metric::Count(layout.joined(column)?),
            Expr::Sum(column) => Metric::Sum(layout.joined(column)?),
            Expr::Average(column) => Metric::Average(layout.joined(column)?),
            Expr::Total(column) => Metric::Total(layout.joined(column)?),
            Expr::Extreme(end, column) => Metric::Extreme(end, layout.joined(column)?),
        };
        let index = metrics
            .iter()
            .position(|&old| old == metric)
            .unwrap_or_else(|| {
                metrics.push(metric);
                metrics.len().saturating_sub(1)
            });
        block.group.len().checked_add(1)?.checked_add(index)
    };
    let mut columns = block
        .outputs
        .exprs
        .iter()
        .map(|&expr| position(expr))
        .collect::<Option<Vec<_>>>()?;
    let order_columns = block
        .order
        .iter()
        .map(|&(expr, ..)| expr)
        .chain(hidden.iter().copied())
        .map(&mut position)
        .collect::<Option<Vec<_>>>()?;
    let having = block
        .having
        .into_iter()
        .map(|term| {
            term.map(&mut |atom| {
                Some(Atom {
                    column: position(atom.column)?,
                    test: atom.test,
                })
            })
        })
        .collect::<Option<Vec<_>>>()?;
    if grouped {
        let keys = block
            .group
            .iter()
            .map(|&column| layout.joined(column))
            .collect::<Option<Vec<_>>>()?;
        top = plan.push(Node::Aggregate {
            input: top,
            keys,
            metrics,
        });
        for predicate in having {
            top = plan.push(Node::Filter {
                input: top,
                predicate,
            });
        }
    }
    let directions = block
        .order
        .iter()
        .map(|&(_, descending, nulls_first)| (descending, nulls_first))
        .chain(std::iter::repeat((false, true)));
    for (&column, (descending, nulls_first)) in order_columns.iter().zip(directions) {
        let column = match columns.iter().position(|&shown| shown == column) {
            Some(index) => index,
            None => {
                columns.push(column);
                columns.len().checked_sub(1)?
            }
        };
        plan.sink.order.push(SortColumn {
            column,
            descending,
            nulls_first,
        });
    }
    let top = plan.push(Node::Map {
        input: top,
        columns,
    });
    if block.distinct {
        plan.push(Node::Distinct { input: top });
    }
    Some(plan)
}

pub(super) fn resolve(sql: &str, params: &[ParameterKind], specs: &[SourceSpec]) -> Option<Plan> {
    build(block(sql, syntax::parse(sql)?, params, specs)?)
}

#[cfg(test)]
pub(super) mod tests;
