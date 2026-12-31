use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use super::limit::Limit;
use super::list;
use super::multi_group::{self, Finish, Groups};
use super::sort::Sort;
use super::window::{Spec, Window};
use super::{
    Aggregation, Aggregator, Change, Computation, Consumer, Executable, Failure, Field, Filters,
    Form, Input, JOINED, Limits, Live, Node, Operator, Projection, Seen, SetNode, Stream, Value,
    bind_test, chain, label_charge, prefix, without_deadline,
};
use crate::ivm::{self, BatchMode, Distinct, Group, JoinIndex, Ordered};
use crate::ivm_plan::logical::{self, Fold, Metric, Separator};
use crate::ivm_plan::scalar::{Parameters, Program, Scalars};
use crate::ivm_plan::{
    Atom, Column, JoinKind, Kind, ParameterKind, Predicate, Source, SourceSpec, WindowValue,
    resolve,
};

/// What a column of a logical node reads.
#[derive(Clone, Copy)]
enum Reads {
    Column(Column),
    Group(Field),
    /// A column of the rows of a window.
    Window(usize),
}

impl Reads {
    fn column(self) -> Option<Column> {
        match self {
            Self::Column(column) => Some(column),
            Self::Group(_) | Self::Window(_) => None,
        }
    }

    fn window(self) -> Option<usize> {
        match self {
            Self::Window(at) => Some(at),
            _ => None,
        }
    }

    fn field(self) -> Option<Field> {
        match self {
            Self::Group(field) => Some(field),
            Self::Column(_) | Self::Window(_) => None,
        }
    }
}

struct Edge {
    /// The arguments of a table function, which takes no rows of a scan.
    each: Option<Computation<Column>>,
    kind: JoinKind,
    /// A column of an earlier source and one of the joined source.
    key: Option<(Column, usize)>,
    condition: Filters,
}

/// The aggregate of an integer column; a real column changes it later.
fn sum(finish: Finish) -> multi_group::Aggregate {
    multi_group::Aggregate::Sum(finish)
}

struct Grouping {
    keys: Vec<Column>,
    metrics: Vec<(Column, multi_group::Aggregate)>,
    lists: Vec<list::Spec>,
    /// As [`Aggregator::Multi::read`].
    read: Vec<Column>,
}

/// The logical nodes, collected by what runs them.
#[derive(Default)]
struct Parts {
    joins: Vec<Edge>,
    /// The terms of each input that the scan tests, with their bytes.
    inputs: Vec<(usize, Atom<usize, Value>, usize)>,
    /// The conditions after the joins, but for their program.
    filters: Filters,
    grouping: Option<Grouping>,
    having: Vec<Predicate<Atom<Field, Value>>>,
    having_cost: usize,
    distinct: bool,
    /// The key and the bounds of the rows that the last node takes.
    limit: Option<(Vec<usize>, crate::ivm_plan::Window)>,
    /// The program of each source that has one.
    scans: BTreeMap<usize, Computation<usize>>,
    joined: Option<Computation<Column>>,
    post: Option<Computation<Field>>,
    /// The windows, and the program after the last one.
    windows: Vec<logical::Windowing>,
    over: Option<Computation<usize>>,
    /// The columns that the first window reads.
    windowed: Vec<Reads>,
}

/// The programs of a plan start at `first` among those of the statement.
fn computation<T>(
    plan: &logical::Plan,
    first: usize,
    program: usize,
    args: Vec<T>,
) -> Option<Computation<T>> {
    let guards = &plan.programs.get(program)?.guards;
    Some(Computation {
        program: first.checked_add(program)?,
        args,
        seen: guards
            .iter()
            .map(|&guard| Seen {
                guard,
                ..Seen::default()
            })
            .collect(),
    })
}

/// The limit and the offset.
fn bounds(window: crate::ivm_plan::Window, params: &[Value]) -> Option<(usize, usize)> {
    let get = |bound| match bound {
        WindowValue::Constant(n) => Some(n),
        WindowValue::Parameter(index) => match params.get(index)? {
            Value::Integer(n) => usize::try_from(*n).ok(),
            _ => None,
        },
    };
    Some((get(window.limit)?, get(window.offset)?))
}

/// Whether the node or one below it has a program with expressions.
fn computes(plan: &logical::Plan, at: usize) -> bool {
    match plan.nodes.get(at) {
        Some(&logical::Node::Compute { input, program }) => {
            plan.programs
                .get(program)
                .is_none_or(|program| !program.expressions.is_empty())
                || input < at && computes(plan, input)
        }
        Some(&logical::Node::Filter { input, .. }) => input < at && computes(plan, input),
        Some(&logical::Node::Join { left, right, .. }) => {
            left < at && computes(plan, left) || right < at && computes(plan, right)
        }
        _ => false,
    }
}

/// Whether the parts keep the meaning of the order of the nodes. They run the
/// filters on the inputs, in the joins or after all joins, then one aggregate
/// and its filters, one map and one DISTINCT, and use each result once.
fn keeps_order(plan: &logical::Plan) -> bool {
    use logical::Node::{Aggregate, Compute, Distinct, Equal, Filter, Join, Map, Scan};
    let nodes = &plan.nodes;
    let last_join = nodes.iter().rposition(|node| matches!(node, Join { .. }));
    let (mut aggregated, mut mapped, mut distinct) = (false, false, false);
    let mut windowed = false;
    // It is the last node.
    if nodes
        .iter()
        .rev()
        .skip(1)
        .any(|node| matches!(node, logical::Node::Limit { .. }))
    {
        return false;
    }
    let mut used = vec![0usize; nodes.len()];
    // Whether the node only reads one source.
    let mut single: Vec<bool> = Vec::with_capacity(nodes.len());
    for (at, node) in nodes.iter().enumerate() {
        let before_join = last_join.is_some_and(|join| at < join);
        let below = |input: usize| single.get(input) == Some(&true);
        single.push(match *node {
            Scan { .. } => true,
            Filter { input, .. } | Compute { input, .. } => below(input),
            _ => false,
        });
        let inputs = match *node {
            Scan { .. } => [None, None],
            Filter { input, .. } | Equal { input, .. } => {
                // A program runs after the simple filters of its place. Below a
                // join, a scan runs only one atom, and the parts run any other
                // filter after all joins.
                let scanned = single.get(input) == Some(&true)
                    && matches!(
                        node,
                        Filter {
                            predicate: Predicate::Atom(_),
                            ..
                        }
                    );
                if mapped
                    || windowed
                    || distinct
                    || before_join && !scanned
                    || matches!(nodes.get(input), Some(Compute { .. }))
                {
                    return false;
                }
                [Some(input), None]
            }
            logical::Node::Window { input, .. } => {
                if distinct || before_join {
                    return false;
                }
                // The projection before it gives the columns that it reads.
                (windowed, mapped) = (true, false);
                [Some(input), None]
            }
            Compute { input, .. } => {
                if mapped || distinct || matches!(nodes.get(input), Some(Compute { .. })) {
                    return false;
                }
                [Some(input), None]
            }
            Join {
                kind, left, right, ..
            } => {
                if aggregated || distinct {
                    return false;
                }
                // No expression runs on a source that the join can pad.
                let (pads_left, pads_right) = (
                    matches!(kind, JoinKind::Right | JoinKind::Full),
                    matches!(kind, JoinKind::Left | JoinKind::Full),
                );
                if pads_left && computes(plan, left) || pads_right && computes(plan, right) {
                    return false;
                }
                [Some(left), Some(right)]
            }
            Aggregate { input, .. } => {
                if aggregated || distinct || windowed {
                    return false;
                }
                aggregated = true;
                mapped = false;
                [Some(input), None]
            }
            Map { input, .. } => {
                if distinct || before_join {
                    return false;
                }
                mapped = true;
                [Some(input), None]
            }
            // The nodes of a compound query are no parts.
            logical::Node::Set { .. } => return false,
            logical::Node::Limit { input, .. } => [Some(input), None],
            Distinct { input } => {
                if distinct {
                    return false;
                }
                distinct = true;
                [Some(input), None]
            }
        };
        for input in inputs.into_iter().flatten() {
            match used.get_mut(input) {
                Some(count) if input < at => *count = count.saturating_add(1),
                _ => return false,
            }
        }
    }
    used.pop() == Some(0) && used.iter().all(|&count| count == 1)
}

#[cfg(test)]
pub(super) fn runs(plan: &logical::Plan) -> bool {
    parts(plan, &[], 0).is_some()
}

fn pairs(columns: &[Reads], equal: &[(usize, usize)]) -> Option<Vec<(Column, Column)>> {
    equal
        .iter()
        .map(|&(a, b)| Some((columns.get(a)?.column()?, columns.get(b)?.column()?)))
        .collect()
}

/// Returns the parts and the columns of the last logical node.
fn parts(plan: &logical::Plan, params: &[Value], first: usize) -> Option<(Parts, Vec<Reads>)> {
    if !keeps_order(plan) {
        return None;
    }
    let mut parts = Parts::default();
    let mut nodes: Vec<Vec<Reads>> = Vec::new();
    let mut scans = 0usize;
    // The source of the nodes that only read it.
    let mut origins: Vec<Option<usize>> = Vec::new();
    for node in &plan.nodes {
        let columns = match node {
            &logical::Node::Scan { source } => {
                // The graph has one scan for each source, in their order.
                if source != scans {
                    return None;
                }
                scans = scans.checked_add(1)?;
                origins.push(Some(source));
                (0..plan.sources.get(source)?.width())
                    .map(|index| Reads::Column(Column { source, index }))
                    .collect()
            }
            &logical::Node::Compute { input, program } => {
                let mut columns = nodes.get(input)?.clone();
                let spec = plan.programs.get(program)?;
                let outputs = spec.expressions.len();
                let origin = origins.get(input).copied()?;
                origins.push(origin);
                let read = |at: &usize| columns.get(*at).copied();
                if !parts.windows.is_empty() {
                    let args = spec
                        .args
                        .iter()
                        .map(|at| read(at)?.window())
                        .collect::<Option<_>>()?;
                    if parts
                        .over
                        .replace(computation(plan, first, program, args)?)
                        .is_some()
                    {
                        return None;
                    }
                    let base = columns.len();
                    columns.extend((0..outputs).map(|at| Reads::Window(base.saturating_add(at))));
                } else if parts.grouping.is_some() {
                    let args = spec
                        .args
                        .iter()
                        .map(|at| read(at)?.field())
                        .collect::<Option<_>>()?;
                    if parts
                        .post
                        .replace(computation(plan, first, program, args)?)
                        .is_some()
                    {
                        return None;
                    }
                    columns.extend((0..outputs).map(|at| Reads::Group(Field::Computed(at))));
                } else if let Some(source) = origin {
                    let args = spec
                        .args
                        .iter()
                        .map(|at| Some(read(at)?.column()?.index))
                        .collect::<Option<_>>()?;
                    let program = computation(plan, first, program, args)?;
                    if parts.scans.insert(source, program).is_some() {
                        return None;
                    }
                    let base = plan.sources.get(source)?.width();
                    columns.extend((0..outputs).map(|at| {
                        Reads::Column(Column {
                            source,
                            index: base.saturating_add(at),
                        })
                    }));
                } else {
                    let args = spec
                        .args
                        .iter()
                        .map(|at| read(at)?.column())
                        .collect::<Option<_>>()?;
                    if parts
                        .joined
                        .replace(computation(plan, first, program, args)?)
                        .is_some()
                    {
                        return None;
                    }
                    columns.extend((0..outputs).map(|index| {
                        Reads::Column(Column {
                            source: JOINED,
                            index,
                        })
                    }));
                }
                columns
            }
            logical::Node::Filter { input, predicate } => {
                let columns = nodes.get(*input)?.clone();
                let origin = origins.get(*input).copied()?;
                origins.push(origin);
                let mut size = 0usize;
                if parts.grouping.is_some() {
                    let term = predicate.clone().map(&mut |atom| {
                        Some(Atom {
                            column: columns.get(atom.column)?.field()?,
                            test: bind_test(atom.test, params, &mut size)?,
                        })
                    })?;
                    parts.having.push(term);
                    parts.having_cost = parts.having_cost.checked_add(size)?;
                } else {
                    let term = predicate.clone().map(&mut |atom| {
                        Some(Atom {
                            column: columns.get(atom.column)?.column()?,
                            test: bind_test(atom.test, params, &mut size)?,
                        })
                    })?;
                    match (origin, term) {
                        (Some(source), Predicate::Atom(atom)) => parts.inputs.push((
                            source,
                            Atom {
                                column: atom.column.index,
                                test: atom.test,
                            },
                            size,
                        )),
                        (_, term) => {
                            parts.filters.cost = parts.filters.cost.checked_add(size)?;
                            parts.filters.terms.push(term);
                        }
                    }
                }
                columns
            }
            logical::Node::Equal { input, equal } => {
                let columns = nodes.get(*input)?.clone();
                origins.push(None);
                parts.filters.equal.extend(pairs(&columns, equal)?);
                columns
            }
            logical::Node::Join {
                kind,
                left,
                right,
                key,
                equal,
                terms,
                program,
            } => {
                let (left, right) = (nodes.get(*left)?, nodes.get(*right)?);
                let new = right.first()?.column()?.source;
                // The chain reads one source after another.
                if new != parts.joins.len().checked_add(1)? {
                    return None;
                }
                let key = match *key {
                    Some((prior, at)) => {
                        let prior = left.get(prior)?.column()?;
                        if prior.source >= new {
                            return None;
                        }
                        Some((prior, right.get(at)?.column()?.index))
                    }
                    None => None,
                };
                let columns = [left.as_slice(), right].concat();
                let mut condition = Filters {
                    equal: pairs(&columns, equal)?,
                    ..Filters::default()
                };
                for term in terms {
                    let mut size = 0usize;
                    condition.terms.push(term.clone().map(&mut |atom| {
                        Some(Atom {
                            column: columns.get(atom.column)?.column()?,
                            test: bind_test(atom.test, params, &mut size)?,
                        })
                    })?);
                    condition.cost = condition.cost.checked_add(size)?;
                }
                if let Some(program) = *program {
                    let args = plan
                        .programs
                        .get(program)?
                        .args
                        .iter()
                        .map(|&at| columns.get(at)?.column())
                        .collect::<Option<_>>()?;
                    condition.program = Some(computation(plan, first, program, args)?);
                }
                origins.push(None);
                let each = match plan.sources.get(new)? {
                    logical::Relation::Each { program, .. } => {
                        let args = plan
                            .programs
                            .get(*program)?
                            .args
                            .iter()
                            .map(|&at| columns.get(at)?.column())
                            .collect::<Option<_>>()?;
                        Some(computation(plan, first, *program, args)?)
                    }
                    _ => None,
                };
                parts.joins.push(Edge {
                    each,
                    kind: *kind,
                    key,
                    condition,
                });
                columns
            }
            logical::Node::Aggregate {
                input,
                keys,
                metrics,
                lists,
            } => {
                let input = nodes.get(*input)?;
                let column = |at: usize| input.get(at)?.column();
                let keys: Vec<_> = keys.iter().map(|&at| column(at)).collect::<Option<_>>()?;
                let metrics: Vec<_> = metrics
                    .iter()
                    .map(|&metric| {
                        Some(match metric {
                            Metric::Count(at) => (column(at)?, multi_group::Aggregate::Count),
                            Metric::Sum(at) => (column(at)?, sum(Finish::Sum)),
                            Metric::Average(at) => (column(at)?, sum(Finish::Average)),
                            Metric::Total(at) => (column(at)?, sum(Finish::Total)),
                            Metric::Extreme(end, at) => {
                                (column(at)?, multi_group::Aggregate::Extreme(end))
                            }
                            Metric::Distinct(at) => (column(at)?, multi_group::Aggregate::Distinct),
                            Metric::List(at, list) => {
                                (column(at)?, multi_group::Aggregate::List(list))
                            }
                            Metric::Mixed(fold, at) => {
                                let finish = match fold {
                                    Fold::Sum => Finish::Sum,
                                    Fold::Average => Finish::Average,
                                    Fold::Total => Finish::Total,
                                };
                                (column(at)?, multi_group::Aggregate::Mixed(finish))
                            }
                        })
                    })
                    .collect::<Option<_>>()?;
                let fields = (0..keys.len())
                    .map(Field::Key)
                    .chain([Field::Count])
                    .chain((0..metrics.len()).map(Field::Metric))
                    .map(Reads::Group)
                    .collect();
                // The values of the lists follow those of the metrics.
                let mut read = Vec::new();
                let mut slot = |at: usize| {
                    read.push(column(at)?);
                    metrics.len().checked_add(read.len())?.checked_sub(1)
                };
                let lists = lists
                    .iter()
                    .map(|list| {
                        Some(list::Spec {
                            kind: list.kind,
                            distinct: list.distinct,
                            separator: match &list.separator {
                                Separator::Constant(text) => Separator::Constant(text.clone()),
                                &Separator::Value(at) => Separator::Value(slot(at)?),
                            },
                            order: list
                                .order
                                .iter()
                                .map(|term| {
                                    Some(Sort {
                                        slot: slot(term.column)?,
                                        descending: term.descending,
                                        nulls_first: term.nulls_first,
                                        computed: term.computed,
                                    })
                                })
                                .collect::<Option<_>>()?,
                        })
                    })
                    .collect::<Option<_>>()?;
                origins.push(None);
                parts.grouping = Some(Grouping {
                    keys,
                    metrics,
                    lists,
                    read,
                });
                fields
            }
            logical::Node::Map { input, columns } => {
                origins.push(None);
                let input = nodes.get(*input)?;
                columns
                    .iter()
                    .map(|&at| input.get(at).copied())
                    .collect::<Option<_>>()?
            }
            logical::Node::Set { .. } => return None,
            logical::Node::Window { input, window } => {
                origins.push(None);
                let input = nodes.get(*input)?;
                if parts.windows.is_empty() {
                    parts.windowed.clone_from(input);
                } else if parts.over.is_some() {
                    return None;
                }
                let width = input.len().checked_add(window.functions.len())?;
                parts.windows.push(logical::Windowing::clone(window));
                (0..width).map(Reads::Window).collect()
            }
            logical::Node::Limit {
                input,
                keys,
                window,
            } => {
                origins.push(None);
                parts.limit = Some((keys.clone(), *window));
                nodes.get(*input)?.clone()
            }
            &logical::Node::Distinct { input } => {
                origins.push(None);
                parts.distinct = true;
                nodes.get(input)?.clone()
            }
        };
        nodes.push(columns);
    }
    Some((parts, nodes.pop()?))
}

fn sorts<T>(
    order: &[logical::SortColumn],
    last: &[Reads],
    read: impl Fn(Reads) -> Option<T>,
) -> Option<Vec<Sort<T>>> {
    order
        .iter()
        .map(|term| {
            Some(Sort {
                slot: read(*last.get(term.column)?)?,
                descending: term.descending,
                nulls_first: term.nulls_first,
                computed: term.computed,
            })
        })
        .collect()
}

/// The tables of a plan and of its nested plans, and how deep each is nested.
fn tables(plan: &logical::Plan, depth: usize, sources: &mut Vec<Source>, depths: &mut Vec<usize>) {
    for source in &plan.sources {
        match source {
            logical::Relation::Query(nested) => {
                tables(&nested.plan, depth.saturating_add(1), sources, depths);
            }
            logical::Relation::Table(source) => {
                sources.push(source.clone());
                depths.push(depth);
            }
            logical::Relation::Each { .. } => {}
        }
    }
}

/// The statement with the inserts of the plan and of its nested queries, and
/// whether one of them is for a LIMIT.
fn compared(plan: &logical::Plan, sql: &str) -> Option<(String, bool)> {
    fn collect<'a>(plan: &'a logical::Plan, inserts: &mut BTreeMap<usize, (&'a str, bool)>) {
        for (at, text, limit) in &plan.inserts {
            inserts.insert(*at, (text, *limit));
        }
        for source in &plan.sources {
            if let logical::Relation::Query(nested) = source {
                collect(&nested.plan, inserts);
            }
        }
    }
    let mut inserts = BTreeMap::new();
    collect(plan, &mut inserts);
    if inserts.is_empty() {
        return None;
    }
    let mut compared = sql.to_owned();
    for (&at, &(text, _)) in inserts.iter().rev() {
        if !compared.is_char_boundary(at) {
            return None;
        }
        compared.insert_str(at, text);
    }
    let limit = inserts.values().any(|insert| insert.1);
    Some((compared, limit))
}

/// The nodes of a statement as they are built. The first ones are the scans of
/// the tables.
struct Graph<'a> {
    params: &'a [Value],
    specs: &'a [SourceSpec],
    nodes: Vec<Option<Node>>,
    programs: Vec<Program>,
    /// The next table.
    table: usize,
    metadata: usize,
    base: usize,
    schemas: BTreeSet<usize>,
    having_cost: usize,
    /// The widest rows of any plan.
    width: usize,
    nested: bool,
}

/// Where a plan of the graph ends.
struct Top {
    at: usize,
    approximate: Vec<bool>,
    real_sums: bool,
}

/// The node of a source of a plan, with its operator but for how it gives rows.
struct Leaf {
    /// A table function has no node.
    at: Option<usize>,
    input: Input,
    /// The node of the nested plan, if the source is one.
    from: Option<usize>,
}

impl Graph<'_> {
    fn program(&self, program: &logical::Program) -> Option<Program> {
        let value = |&index: &usize| Some((index, self.params.get(index)?.clone()));
        let parameters = if program.numbered {
            Parameters::Numbered(
                program
                    .parameters
                    .iter()
                    .map(value)
                    .collect::<Option<_>>()?,
            )
        } else {
            Parameters::Positional(
                program
                    .parameters
                    .iter()
                    .map(|index| self.params.get(*index).cloned())
                    .collect::<Option<_>>()?,
            )
        };
        Some(Program {
            expressions: program.expressions.clone(),
            table: program.table.clone(),
            filter: program.filter.clone(),
            inputs: program.inputs.clone(),
            parameters,
            queries: program.queries,
        })
    }

    fn table(&mut self, source: &Source) -> Option<(Input, Vec<Option<Kind>>)> {
        let spec = self.specs.get(source.schema)?;
        let pk = source.required.binary_search(&spec.primary_key).ok()?;
        if spec.columns.get(spec.primary_key)?.kind != Kind::Text {
            return None;
        }
        if self.schemas.insert(source.schema) {
            self.metadata = self
                .metadata
                .checked_add(label_charge(spec.name.as_str())?)?;
        }
        let columns = source
            .required
            .iter()
            .map(|&index| {
                let column = spec.columns.get(index)?;
                Some((column.kind, column.nullable))
            })
            .collect::<Option<Vec<_>>>()?;
        let kinds = columns.iter().map(|&(kind, _)| Some(kind)).collect();
        let input = Input {
            pk: Some(pk),
            columns,
            filters: Vec::new(),
            filter_cost: 0,
            program: None,
        };
        Some((input, kinds))
    }

    /// Takes the bounded rows of the last node.
    fn limit(&mut self, keys: Vec<usize>, window: crate::ivm_plan::Window) -> Option<()> {
        let (limit, offset) = bounds(window, self.params)?;
        let from = self.nodes.len().checked_sub(1)?;
        self.nodes.push(Some(Node {
            inputs: vec![from],
            operator: Operator::Limit(Limit::new(keys, limit, offset)),
        }));
        Some(())
    }

    /// The nodes of a compound query: its arms, the operators between them,
    /// and the projection of the sink.
    fn set(
        &mut self,
        plan: &logical::Plan,
        leaves: Vec<Leaf>,
        inexact: Vec<Vec<bool>>,
    ) -> Option<Top> {
        // The graph node of each logical node, and its inexact columns.
        let mut places = Vec::new();
        let mut flags: Vec<Vec<bool>> = Vec::new();
        let mut arms = leaves.into_iter().zip(inexact);
        let mut top = None;
        for node in &plan.nodes {
            match node {
                logical::Node::Scan { .. } => {
                    let (leaf, inexact) = arms.next()?;
                    *self.nodes.get_mut(leaf.at?)? = Some(Node {
                        inputs: vec![leaf.from?],
                        operator: Operator::Source {
                            input: leaf.input,
                            form: Form::Rows,
                        },
                    });
                    places.push(leaf.at?);
                    flags.push(inexact);
                }
                logical::Node::Set {
                    kind,
                    inputs,
                    guards,
                } => {
                    let mut inexact = vec![false; guards.len()];
                    for (from, cells) in inputs {
                        let from = flags.get(*from)?;
                        for (flag, cell) in inexact.iter_mut().zip(cells) {
                            if let &logical::Cell::Column(at) = cell {
                                *flag |= *from.get(at)?;
                            }
                        }
                    }
                    let from = inputs
                        .iter()
                        .map(|&(from, _)| places.get(from).copied())
                        .collect::<Option<_>>()?;
                    let cells = inputs.iter().map(|(_, cells)| cells.clone()).collect();
                    self.width = self.width.max(guards.len());
                    places.push(self.nodes.len());
                    flags.push(inexact);
                    self.nodes.push(Some(Node {
                        inputs: from,
                        operator: Operator::Set(Box::new(SetNode::new(*kind, cells, guards))),
                    }));
                }
                logical::Node::Map { input, columns } => {
                    let inexact = flags.get(*input)?;
                    let approximate: Vec<bool> = columns
                        .iter()
                        .take(plan.sink.names.len())
                        .map(|&at| inexact.get(at).copied())
                        .collect::<Option<_>>()?;
                    let outputs: Vec<Column> = columns
                        .iter()
                        .map(|&index| Column { source: 0, index })
                        .collect();
                    let sort = plan
                        .sink
                        .order
                        .iter()
                        .map(|term| {
                            Some(Sort {
                                slot: *outputs.get(term.column)?,
                                descending: term.descending,
                                nulls_first: term.nulls_first,
                                computed: term.computed,
                            })
                        })
                        .collect::<Option<_>>()?;
                    self.width = self
                        .width
                        .max(outputs.len().checked_add(plan.sink.order.len())?);
                    let projection = Projection {
                        filters: Filters::default(),
                        outputs: outputs.get(..plan.sink.names.len())?.to_vec(),
                        sort,
                    };
                    let from = *places.get(*input)?;
                    self.nodes.push(Some(Node {
                        inputs: vec![from],
                        operator: Operator::Project(projection),
                    }));
                    top = Some(approximate);
                }
                logical::Node::Limit { keys, window, .. } => {
                    // The columns order the rows, and a value that is not
                    // exact may not decide a cut.
                    if top.as_ref()?.iter().any(|&inexact| inexact) {
                        return None;
                    }
                    self.limit(keys.clone(), *window)?;
                }
                _ => return None,
            }
        }
        Some(Top {
            at: self.nodes.len().checked_sub(1)?,
            approximate: top?,
            real_sums: false,
        })
    }

    fn build(&mut self, plan: &logical::Plan) -> Option<Top> {
        // The nested plans come first, as their rows are sources of this one.
        let mut leaves = Vec::new();
        let mut types = Vec::new();
        // The columns of each source that come from a sum of reals.
        let mut inexact = Vec::new();
        for source in &plan.sources {
            let (leaf, kinds) = match source {
                logical::Relation::Query(nested) => {
                    let top = self.build(&nested.plan)?;
                    let input = Input {
                        pk: None,
                        // Only the number of the columns counts here.
                        columns: vec![(Kind::Text, true); nested.kinds.len()],
                        filters: Vec::new(),
                        filter_cost: 0,
                        program: None,
                    };
                    self.nodes.push(None);
                    let leaf = Leaf {
                        at: Some(self.nodes.len().checked_sub(1)?),
                        input,
                        from: Some(top.at),
                    };
                    (leaf, nested.kinds.clone())
                }
                logical::Relation::Table(source) => {
                    let (input, kinds) = self.table(source)?;
                    let leaf = Leaf {
                        at: Some(self.table),
                        input,
                        from: None,
                    };
                    self.table = self.table.checked_add(1)?;
                    (leaf, kinds)
                }
                logical::Relation::Each { width, .. } => {
                    let input = Input {
                        pk: None,
                        columns: vec![(Kind::Text, true); *width],
                        filters: Vec::new(),
                        filter_cost: 0,
                        program: None,
                    };
                    // The ordinal is the last column, the others can be of any class.
                    let mut kinds = vec![None; width.checked_sub(1)?];
                    kinds.push(Some(Kind::Integer));
                    (
                        Leaf {
                            at: None,
                            input,
                            from: None,
                        },
                        kinds,
                    )
                }
            };
            self.base = self
                .base
                .checked_add(leaf.input.columns.len().checked_mul(64)?)?;
            leaves.push(leaf);
            types.push(kinds);
            inexact.push(match source {
                logical::Relation::Query(nested) => nested.approximate.clone(),
                logical::Relation::Table(_) | logical::Relation::Each { .. } => Vec::new(),
            });
        }
        if plan
            .nodes
            .iter()
            .any(|node| matches!(node, logical::Node::Set { .. }))
        {
            return self.set(plan, leaves, inexact);
        }
        let first = self.programs.len();
        let (mut parts, last) = parts(plan, self.params, first)?;
        for program in &plan.programs {
            let program = self.program(program)?;
            self.programs.push(program);
        }
        for (source, leaf) in leaves.iter_mut().enumerate() {
            leaf.input.program = parts.scans.remove(&source);
            // What a program computes from a sum of reals is no more exact.
            if let Some(program) = &leaf.input.program {
                let flags = inexact.get_mut(source)?;
                if program.args.iter().any(|&at| flags.get(at) == Some(&true)) {
                    let outputs = self.programs.get(program.program)?.expressions.len();
                    flags.resize(flags.len().checked_add(outputs)?, true);
                }
            }
        }
        let mut filters = parts.filters;
        filters.program = parts.joined;
        self.base = self.base.checked_add(filters.cost)?;
        for (source, atom, size) in parts.inputs {
            self.base = self.base.checked_add(size)?;
            let input = &mut leaves.get_mut(source)?.input;
            input.filter_cost = input.filter_cost.checked_add(size)?;
            input.filters.push(atom);
        }
        for join in &parts.joins {
            self.base = self.base.checked_add(join.condition.cost)?;
        }
        // One inner join with a key and no condition streams its pairs.
        let pair = match parts.joins.as_slice() {
            [
                Edge {
                    each: None,
                    kind: JoinKind::Inner,
                    key: Some((prior, new)),
                    condition,
                },
            ] if condition.is_empty() && !self.nested => Some([prior.index, *new]),
            _ => None,
        };
        // The column types that decide how a sum is kept.
        let kind = |column: Column| *types.get(column.source)?.get(column.index)?;
        let mut approximate = vec![false; plan.sink.names.len()];
        let mut grouping = parts.grouping;
        // A sum of reals is its own aggregate, which only the groups run.
        for (column, aggregate) in grouping.iter_mut().flat_map(|group| &mut group.metrics) {
            if let multi_group::Aggregate::Sum(finish) = *aggregate
                && kind(*column) == Some(Kind::Real)
            {
                *aggregate = multi_group::Aggregate::RealSum(finish);
            }
        }
        let mut real_sums = grouping
            .iter()
            .flat_map(|group| &group.metrics)
            .any(|(_, aggregate)| aggregate.inexact());
        let mut reads = Vec::new();
        // The inputs of the table functions, in the order of their joins.
        let mut elements = Vec::new();
        for (source, leaf) in leaves.into_iter().enumerate() {
            let Some(at) = leaf.at else {
                elements.push(leaf.input);
                continue;
            };
            let form = match pair {
                Some(keys) => Form::Keyed(keys.get(source).copied().unwrap_or(0)),
                None if parts.joins.is_empty() => Form::Rows,
                None => Form::Chain,
            };
            let node = match leaf.from {
                Some(from) => Node {
                    inputs: vec![from],
                    operator: Operator::Source {
                        input: leaf.input,
                        form,
                    },
                },
                None => Node {
                    inputs: Vec::new(),
                    operator: Operator::Scan {
                        input: leaf.input,
                        form,
                    },
                },
            };
            *self.nodes.get_mut(at)? = Some(node);
            reads.push(at);
        }
        let mut order = plan.sink.order.as_slice();
        let mut visible = last.get(..plan.sink.names.len())?;
        // Before a window, the consumer gives the columns that the window
        // reads, and the last window gives those of the sink.
        let windows = std::mem::take(&mut parts.windows);
        let windowed = std::mem::take(&mut parts.windowed);
        if !windows.is_empty() {
            visible = &windowed;
            order = &[];
            approximate = vec![false; windowed.len()];
        }
        let mut width = visible.len().checked_add(order.len())?;
        if let Some(Grouping {
            keys,
            metrics,
            read,
            ..
        }) = &grouping
        {
            width = width
                .checked_add(keys.len())?
                .checked_add(metrics.len())?
                .checked_add(read.len())?;
        }
        if !parts.joins.is_empty() && pair.is_none() {
            let mut elements = elements.into_iter();
            let stages = parts
                .joins
                .into_iter()
                .map(|join| {
                    Some(match join.each {
                        Some(program) => {
                            let each = chain::Each {
                                program,
                                input: elements.next()?,
                            };
                            chain::Stage::each(join.kind, join.condition, each)
                        }
                        None => chain::Stage::new(join.kind, join.key, join.condition),
                    })
                })
                .collect::<Option<_>>()?;
            let inputs = std::mem::take(&mut reads);
            reads.push(self.nodes.len());
            self.nodes.push(Some(Node {
                inputs,
                operator: Operator::ChainJoin { stages, width },
            }));
        }
        let consumer = if let Some(Grouping {
            keys,
            metrics,
            lists,
            read,
        }) = grouping
        {
            if parts.distinct {
                return None;
            }
            let input_cost = keys
                .len()
                .checked_mul(size_of::<Value>())?
                .checked_add(192)?
                .checked_add(metrics.len().checked_add(read.len())?.checked_mul(64)?)?;
            let state_cost = metrics.len().checked_mul(128)?.checked_add(512)?;
            let global = keys.is_empty();
            let group = || {
                if global {
                    Group::global(std::rc::Rc::from([]))
                } else {
                    Group::new()
                }
            };
            for (flag, reads) in approximate.iter_mut().zip(visible) {
                let inexact = |field| match field {
                    Field::Metric(at) => metrics.get(at).is_some_and(|metric| metric.1.inexact()),
                    _ => false,
                };
                *flag = match reads.field() {
                    // A value from a sum of reals is no more exact than it.
                    Some(Field::Computed(_)) => parts
                        .post
                        .as_ref()
                        .is_some_and(|post| post.args.iter().any(|&arg| inexact(arg))),
                    Some(field) => inexact(field),
                    None => false,
                };
            }
            let aggregator = match metrics.as_slice() {
                [] => Aggregator::Single {
                    sum: None,
                    state: group(),
                },
                &[(column, multi_group::Aggregate::Sum(Finish::Sum))] => Aggregator::Single {
                    sum: Some(column),
                    state: group(),
                },
                _ => Aggregator::Multi {
                    state: Groups::new(
                        global,
                        metrics.iter().map(|&(_, kind)| kind).collect(),
                        lists,
                    ),
                    metrics,
                    read,
                },
            };
            let aggregation = Box::new(Aggregation {
                filters,
                keys,
                aggregator,
                having: parts.having,
                program: parts.post,
                outputs: visible
                    .iter()
                    .map(|reads| reads.field())
                    .collect::<Option<_>>()?,
                sort: sorts(order, &last, Reads::field)?,
                input_cost,
                state_cost,
            });
            Consumer::Aggregate(aggregation)
        } else {
            let exact = |column: &Column| {
                inexact
                    .get(column.source)
                    .and_then(|columns: &Vec<bool>| columns.get(column.index))
                    != Some(&true)
            };
            let joined = filters
                .program
                .as_ref()
                .is_some_and(|program| !program.args.iter().all(exact));
            for (flag, reads) in approximate.iter_mut().zip(visible) {
                *flag = reads.column().is_some_and(|column| {
                    if column.source == JOINED {
                        joined
                    } else {
                        !exact(&column)
                    }
                });
            }
            Consumer::Project(Projection {
                filters,
                outputs: visible
                    .iter()
                    .map(|reads| reads.column())
                    .collect::<Option<_>>()?,
                sort: sorts(order, &last, Reads::column)?,
            })
        };
        let operator = match (pair, consumer) {
            (Some(_), consumer) => Operator::PairJoin {
                left: JoinIndex::new(),
                right: JoinIndex::new(),
                consumer,
            },
            (None, Consumer::Aggregate(aggregation)) => Operator::Aggregate(aggregation),
            (None, Consumer::Project(projection)) => Operator::Project(projection),
        };
        self.nodes.push(Some(Node {
            inputs: reads,
            operator,
        }));
        let count = windows.len();
        for (at, window) in windows.into_iter().enumerate() {
            let last_one = at.checked_add(1)? == count;
            for (function, &inexact) in window.functions.iter().zip(&window.inexact) {
                let read = function
                    .arguments()
                    .any(|column| approximate.get(column) == Some(&true));
                real_sums |= inexact;
                approximate.push(inexact || read);
            }
            let program = if last_one { parts.over.take() } else { None };
            if let Some(program) = &program {
                let inexact = program
                    .args
                    .iter()
                    .any(|&column| approximate.get(column) == Some(&true));
                let outputs = self.programs.get(program.program)?.expressions.len();
                approximate.extend(std::iter::repeat_n(inexact, outputs));
            }
            let outputs: Vec<usize> = if last_one {
                last.get(..plan.sink.names.len())?
                    .iter()
                    .map(|reads| reads.window())
                    .collect::<Option<_>>()?
            } else {
                (0..approximate.len()).collect()
            };
            let sink = if last_one {
                sorts(&plan.sink.order, &last, Reads::window)?
            } else {
                Vec::new()
            };
            width = width.max(approximate.len().checked_add(sink.len())?);
            if last_one {
                approximate = outputs
                    .iter()
                    .map(|&column| approximate.get(column).copied())
                    .collect::<Option<_>>()?;
            }
            let from = self.nodes.len().checked_sub(1)?;
            self.nodes.push(Some(Node {
                inputs: vec![from],
                operator: Operator::Window(Box::new(Window::new(Spec {
                    partition: window.partition,
                    order: window
                        .order
                        .iter()
                        .map(|term| Sort {
                            slot: term.column,
                            descending: term.descending,
                            nulls_first: term.nulls_first,
                            computed: term.computed,
                        })
                        .collect(),
                    peers: window.peers,
                    whole: window.whole,
                    functions: window.functions,
                    program,
                    sink,
                    outputs,
                }))),
            }));
        }
        if parts.distinct {
            let consumer = self.nodes.len().checked_sub(1)?;
            self.nodes.push(Some(Node {
                inputs: vec![consumer],
                operator: Operator::Distinct {
                    state: Distinct::new(),
                },
            }));
        }
        if let Some((keys, window)) = parts.limit {
            self.limit(keys, window)?;
        }
        self.width = self.width.max(width);
        self.having_cost = self.having_cost.checked_add(parts.having_cost)?;
        Some(Top {
            at: self.nodes.len().checked_sub(1)?,
            approximate,
            real_sums,
        })
    }
}

impl Executable {
    pub fn compile(
        sql: &str,
        params: &[Value],
        specs: &[SourceSpec],
        limits: Limits,
    ) -> Option<Self> {
        if params.len() > 256 {
            return None;
        }
        let kinds: Vec<_> = params
            .iter()
            .map(|value| match value {
                Value::Null => Some(ParameterKind::Null),
                Value::Bool(_) => Some(ParameterKind::Bool),
                Value::Integer(_) => Some(ParameterKind::Integer),
                Value::Text(_) => Some(ParameterKind::Text),
                Value::Real(_) => Some(ParameterKind::Real),
            })
            .collect::<Option<Vec<_>>>()?;
        let plan = resolve::resolve(sql, &kinds, specs)?;
        let mut sources = Vec::new();
        let mut depths = Vec::new();
        tables(&plan, 0, &mut sources, &mut depths);
        let mut graph = Graph {
            params,
            specs,
            nodes: sources.iter().map(|_| None).collect(),
            programs: Vec::new(),
            table: 0,
            metadata: 0,
            base: 2048,
            schemas: BTreeSet::new(),
            having_cost: 0,
            width: 0,
            nested: plan
                .sources
                .iter()
                .any(|source| matches!(source, logical::Relation::Query(_))),
        };
        let top = graph.build(&plan)?;
        let Graph {
            nodes,
            programs,
            mut metadata,
            mut base,
            having_cost,
            width,
            ..
        } = graph;
        let nodes = nodes.into_iter().collect::<Option<Vec<_>>>()?;
        let sink_cost = 4096usize
            .checked_add(width.checked_mul(256)?)?
            .checked_add(having_cost.checked_mul(2)?)?;
        let compared = compared(&plan, sql);
        let columns = plan.sink.names;
        for name in &columns {
            metadata = metadata.checked_add(label_charge(name)?)?;
        }
        base = base.checked_add(metadata)?.checked_add(sink_cost)?;
        let prefix = if let Some(window) = plan.sink.window {
            let (limit, offset) = bounds(window, params)?;
            Some(prefix::Prefix::new(limit, offset))
        } else {
            None
        };
        Some(Self {
            sources,
            depths,
            columns,
            approximate: top.approximate,
            real_sums: top.real_sums,
            nodes,
            prefix,
            ties: plan.sink.ties,
            unwindowed: crate::ivm_plan::syntax::unwindowed(
                compared.as_ref().map_or(sql, |compared| &compared.0),
            ),
            compared,
            flushing: None,
            last_key: 0,
            limits,
            deadline: None,
            metadata,
            base,
            sink_cost,
            programs,
            scalars: None,
        })
    }

    /// The programs that the plan needs an evaluator for.
    pub fn programs(&self) -> &[Program] {
        &self.programs
    }

    pub fn set_scalars(&mut self, scalars: Box<dyn Scalars>) {
        self.scalars = Some(scalars);
    }

    pub fn inputs(&self) -> &[crate::ivm_plan::Source] {
        &self.sources
    }

    pub fn columns(&self) -> &[String] {
        &self.columns
    }

    /// For each column, whether it is a sum of real numbers.
    pub fn approximate(&self) -> &[bool] {
        &self.approximate
    }

    /// The sources in the order in which a seed in portions should read them:
    /// first those that a LEFT JOIN can pad, so that no padded row that the
    /// whole seed does not have reaches a program, then those that a join
    /// looks up by their primary key.
    pub fn seed_order(&self) -> Vec<usize> {
        let mut order: Vec<usize> = (0..self.sources.len()).collect();
        order.sort_by_key(|&source| {
            let depth = self.depths.get(source).copied().unwrap_or(0);
            (
                std::cmp::Reverse(depth),
                !self.is_left_joined(source),
                !self.is_looked_up(source),
            )
        });
        order
    }

    /// The stage that joins the rows of this node.
    fn stage(&self, source: usize) -> Option<&chain::Stage> {
        self.nodes.iter().find_map(|node| match &node.operator {
            Operator::ChainJoin { stages, .. } => {
                let at = node.inputs.iter().position(|&input| input == source)?;
                // A table function has no input.
                let mut scanned = stages.iter().filter(|stage| !stage.is_each());
                scanned.nth(at.checked_sub(1)?)
            }
            _ => None,
        })
    }

    fn is_left_joined(&self, source: usize) -> bool {
        self.stage(source)
            .is_some_and(|stage| stage.kind() == JoinKind::Left)
    }

    fn is_looked_up(&self, source: usize) -> bool {
        let Some(Operator::Scan { input, form }) =
            self.nodes.get(source).map(|node| &node.operator)
        else {
            return false;
        };
        match form {
            Form::Rows => false,
            Form::Keyed(at) => Some(*at) == input.pk,
            Form::Chain => self
                .stage(source)
                .is_some_and(|stage| stage.key() == input.pk),
        }
    }

    /// Starts a seed that takes the rows in portions.
    pub fn seeding(mut self) -> Result<Seed, Failure> {
        if !self.programs.is_empty() {
            let Some(scalars) = &self.scalars else {
                return Err(Failure::Storage("a plan has no evaluator".into()));
            };
            self.base = self.base.saturating_add(scalars.retained_bytes());
        }
        if self.base > self.limits.retained_bytes {
            return Err(Failure::Memory);
        }
        if self.metadata > self.limits.result_bytes {
            return Err(Failure::Value(ivm::Error::WorkLimit));
        }
        let order = self.seed_order();
        let mut ends: Vec<usize> = Vec::with_capacity(self.nodes.len());
        for (at, node) in self.nodes.iter().enumerate() {
            let end = if at < self.sources.len() {
                order.iter().position(|&source| source == at)
            } else {
                node.inputs
                    .iter()
                    .filter_map(|&input| ends.get(input))
                    .max()
                    .copied()
            };
            ends.push(end.unwrap_or(0));
        }
        Ok(Seed {
            order,
            ends,
            fed: false,
            work: 0,
            live: Live {
                cache: (0..self.sources.len()).map(|_| BTreeMap::new()).collect(),
                streams: self.nodes.iter().map(|_| Stream::Empty).collect(),
                ordered: Ordered::new(),
                next_key: self.last_key,
                result_rows: 0,
                result_bytes: self.metadata,
                retained: self.base,
                work: 0,
                plan: self,
            },
        })
    }

    /// The changed statement of the comparison, if it has one, and whether it
    /// can have another number of rows than the statement: a LIMIT of it can
    /// take other tied rows.
    pub fn compared(&self) -> Option<(&str, bool)> {
        self.compared
            .as_ref()
            .map(|(sql, limit)| (sql.as_str(), *limit))
    }

    /// The statement without its window, if it has one.
    pub fn unwindowed(&self) -> Option<&str> {
        self.unwindowed.as_deref()
    }

    /// Near sums of reals can then have SQLite's rows in another order.
    pub fn real_sums(&self) -> bool {
        self.real_sums
    }

    /// A plan that takes over a view gives no row a key that the view had.
    pub fn set_last_key(&mut self, key: u64) {
        self.last_key = key;
    }

    pub fn set_deadline(&mut self, deadline: Option<Instant>) {
        self.deadline = deadline;
        if let Some(scalars) = &mut self.scalars {
            scalars.set_deadline(without_deadline(deadline));
        }
    }

    pub fn seed(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
    ) -> Result<Live, ivm::Error> {
        self.seeding()
            .and_then(|seed| seed.portion(changes))
            .and_then(Seed::finish)
            .map_err(Failure::into_ivm)
    }
}

/// A seed that has a part of the rows. It owns all its state and publishes
/// nothing before [`Seed::finish`], so it can be dropped between two portions.
#[derive(Debug)]
pub struct Seed {
    live: Live,
    /// The sources in the order of their rows.
    order: Vec<usize>,
    /// For each node, the place in `order` of the last source below it.
    ends: Vec<usize>,
    /// A global aggregate gets its row from a portion, also from an empty one.
    fed: bool,
    /// The work of all portions.
    work: usize,
}

impl Seed {
    pub(crate) fn retained_bytes(&self) -> usize {
        self.live.retained_bytes()
    }

    pub(crate) fn set_deadline(&mut self, deadline: Option<Instant>) {
        self.live.plan.set_deadline(deadline);
    }

    /// Takes more rows, with the work limits of one step.
    pub fn portion(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
    ) -> Result<Self, Failure> {
        let (live, _) = self.live.apply(changes, true, BatchMode::Tree)?;
        Ok(Self {
            work: self.work.saturating_add(live.work),
            live,
            fed: true,
            ..self
        })
    }

    /// The work of all portions so far.
    pub fn work(&self) -> usize {
        self.work
    }

    /// The first node that has rows that it has not given, and all the rows
    /// that it takes: the rows to come are of the source `next` and of later
    /// ones.
    fn next_pending(&self, next: Option<usize>) -> Option<usize> {
        let read = next
            .and_then(|next| self.order.iter().position(|&source| source == next))
            .unwrap_or(self.order.len());
        self.live
            .plan
            .nodes
            .iter()
            .zip(&self.ends)
            .position(|(node, &end)| {
                end < read
                    && match &node.operator {
                        Operator::Window(window) => window.pending(),
                        Operator::Limit(limit) => limit.pending(),
                        Operator::Aggregate(aggregation)
                        | Operator::PairJoin {
                            consumer: Consumer::Aggregate(aggregation),
                            ..
                        } => aggregation.pending(),
                        _ => false,
                    }
            })
    }

    /// Whether a window or a limit has to give rows before the rows of `next`,
    /// or before the finish if there are none.
    pub(crate) fn pending(&self, next: Option<usize>) -> bool {
        self.next_pending(next).is_some()
    }

    /// Computes one batch of the first such node: whole partitions of a window,
    /// or a part of the rows of a limit. The portions only keep their rows, and
    /// a node over another one is computed after all of that.
    pub(crate) fn flush(self, next: Option<usize>) -> Result<Self, Failure> {
        let pending = self.next_pending(next);
        let mut live = self.live;
        live.plan.flushing = pending;
        let (mut live, _) = live.apply([], true, BatchMode::Tree)?;
        live.plan.flushing = None;
        Ok(Self {
            work: self.work.saturating_add(live.work),
            live,
            ..self
        })
    }

    /// Reads the window and checks the result limits, which a part of the rows
    /// can exceed.
    pub fn finish(self) -> Result<Live, Failure> {
        let mut fed = if self.fed { self } else { self.portion([])? };
        while fed.pending(None) {
            fed = fed.flush(None)?;
        }
        let (mut live, work) = (fed.live, fed.work);
        live.work = work;
        if let Some(prefix) = &mut live.plan.prefix {
            let mut scratch = live.plan.limits.scratch_bytes;
            prefix.walk(&live.ordered, &mut live.next_key, &mut scratch)?;
            live.retained = live.retained.saturating_add(prefix.retained_bytes()?);
            if live.retained > live.plan.limits.retained_bytes {
                return Err(Failure::Memory);
            }
            live.work = live
                .work
                .saturating_add(live.plan.limits.scratch_bytes.saturating_sub(scratch));
        }
        live.check_result()
            .map_err(|_| Failure::Value(ivm::Error::WorkLimit))?;
        Ok(live)
    }
}
