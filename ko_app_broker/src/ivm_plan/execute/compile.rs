use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use super::multi_group::{self, Finish, Groups};
use super::sort::Sort;
use super::{
    Aggregation, Aggregator, Change, Computation, Consumer, Executable, Failure, Field, Filters,
    Form, Input, JOINED, Limits, Live, Node, Operator, Projection, Seen, Stream, Value, bind_test,
    chain, label_charge, prefix, without_deadline,
};
use crate::ivm::{self, BatchMode, Distinct, Group, JoinIndex, Ordered};
use crate::ivm_plan::logical::{self, Fold, Metric};
use crate::ivm_plan::scalar::{Parameters, Program, Scalars};
use crate::ivm_plan::{
    Atom, Column, JoinKind, Kind, ParameterKind, Predicate, SourceSpec, WindowValue, resolve,
};

/// What a column of a logical node reads.
#[derive(Clone, Copy)]
enum Reads {
    Column(Column),
    Group(Field),
}

impl Reads {
    fn column(self) -> Option<Column> {
        match self {
            Self::Column(column) => Some(column),
            Self::Group(_) => None,
        }
    }

    fn field(self) -> Option<Field> {
        match self {
            Self::Group(field) => Some(field),
            Self::Column(_) => None,
        }
    }
}

struct Edge {
    kind: JoinKind,
    prior: Column,
    new: usize,
}

/// The aggregate of an integer column; a real column changes it later.
fn sum(finish: Finish) -> multi_group::Aggregate {
    multi_group::Aggregate::Sum(finish)
}

struct Grouping {
    keys: Vec<Column>,
    metrics: Vec<(Column, multi_group::Aggregate)>,
}

/// The logical nodes, collected by what runs them.
#[derive(Default)]
struct Parts {
    joins: Vec<Edge>,
    filters: Vec<Predicate<Atom<Column, Value>>>,
    filter_sizes: Vec<usize>,
    grouping: Option<Grouping>,
    having: Vec<Predicate<Atom<Field, Value>>>,
    having_cost: usize,
    distinct: bool,
    /// The program of each source that has one.
    scans: BTreeMap<usize, Computation<usize>>,
    joined: Option<Computation<Column>>,
    post: Option<Computation<Field>>,
}

fn computation<T>(plan: &logical::Plan, program: usize, args: Vec<T>) -> Option<Computation<T>> {
    let guards = &plan.programs.get(program)?.guards;
    Some(Computation {
        program,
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

/// Whether the parts keep the meaning of the order of the nodes. They run the
/// filters on the inputs or after all joins, then one aggregate and its
/// filters, one map and one DISTINCT, and use each result once.
fn keeps_order(nodes: &[logical::Node]) -> bool {
    use logical::Node::{Aggregate, Compute, Distinct, Filter, Join, Map, Scan};
    let last_join = nodes.iter().rposition(|node| matches!(node, Join { .. }));
    let outer = nodes.iter().any(|node| {
        matches!(
            node,
            Join {
                kind: JoinKind::Left,
                ..
            }
        )
    });
    let (mut aggregated, mut mapped, mut distinct) = (false, false, false);
    let mut used = vec![0usize; nodes.len()];
    for (at, node) in nodes.iter().enumerate() {
        let before_join = last_join.is_some_and(|join| at < join);
        let inputs = match *node {
            Scan { .. } => [None, None],
            Filter { input, .. } => {
                // A program runs after the simple filters of its place.
                if mapped
                    || distinct
                    || outer && before_join
                    || matches!(nodes.get(input), Some(Compute { .. }))
                {
                    return false;
                }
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
                // No program runs on a source that the join can pad.
                let mut padded = (kind == JoinKind::Left).then_some(right);
                while let Some(at) = padded {
                    padded = match nodes.get(at) {
                        Some(Compute { .. }) => return false,
                        Some(&Filter { input, .. }) if input < at => Some(input),
                        _ => None,
                    };
                }
                [Some(left), Some(right)]
            }
            Aggregate { input, .. } => {
                if aggregated || distinct {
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
    parts(plan, &[]).is_some()
}

/// Returns the parts and the columns of the last logical node.
fn parts(plan: &logical::Plan, params: &[Value]) -> Option<(Parts, Vec<Reads>)> {
    if !keeps_order(&plan.nodes) {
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
                (0..plan.sources.get(source)?.required.len())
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
                if parts.grouping.is_some() {
                    let args = spec
                        .args
                        .iter()
                        .map(|at| read(at)?.field())
                        .collect::<Option<_>>()?;
                    if parts
                        .post
                        .replace(computation(plan, program, args)?)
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
                    let program = computation(plan, program, args)?;
                    if parts.scans.insert(source, program).is_some() {
                        return None;
                    }
                    let base = plan.sources.get(source)?.required.len();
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
                        .replace(computation(plan, program, args)?)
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
                origins.push(origins.get(*input).copied()?);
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
                    parts.filters.push(term);
                    parts.filter_sizes.push(size);
                }
                columns
            }
            &logical::Node::Join {
                kind,
                left,
                right,
                left_key,
                right_key,
            } => {
                let (left, right) = (nodes.get(left)?, nodes.get(right)?);
                let new = right.get(right_key)?.column()?;
                // The chain reads one source after another.
                let prior = left.get(left_key)?.column()?;
                if new.source != parts.joins.len().checked_add(1)? || prior.source >= new.source {
                    return None;
                }
                origins.push(None);
                parts.joins.push(Edge {
                    kind,
                    prior,
                    new: new.index,
                });
                [left.as_slice(), right].concat()
            }
            logical::Node::Aggregate {
                input,
                keys,
                metrics,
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
                origins.push(None);
                parts.grouping = Some(Grouping { keys, metrics });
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
        let (mut parts, last) = parts(&plan, params)?;
        let programs = plan
            .programs
            .iter()
            .map(|program| {
                let value = |&index: &usize| Some((index, params.get(index)?.clone()));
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
                            .map(|index| params.get(*index).cloned())
                            .collect::<Option<_>>()?,
                    )
                };
                Some(Program {
                    expressions: program.expressions.clone(),
                    filter: program.filter.clone(),
                    inputs: program.inputs.clone(),
                    parameters,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        let mut metadata = 0usize;
        let mut base = 2048usize;
        let mut inputs = Vec::new();
        let mut schemas = BTreeSet::new();
        for source in &plan.sources {
            let spec = specs.get(source.schema)?;
            let pk = source.required.binary_search(&spec.primary_key).ok()?;
            if spec.columns.get(spec.primary_key)?.kind != Kind::Text {
                return None;
            }
            if schemas.insert(source.schema) {
                metadata = metadata.checked_add(label_charge(spec.name.as_str())?)?;
            }
            let columns = source
                .required
                .iter()
                .map(|&index| {
                    let column = spec.columns.get(index)?;
                    Some((column.kind, column.nullable))
                })
                .collect::<Option<Vec<_>>>()?;
            base = base.checked_add(columns.len().checked_mul(64)?)?;
            inputs.push(Input {
                pk,
                columns,
                filters: Vec::new(),
                filter_cost: 0,
                program: parts.scans.remove(&inputs.len()),
            });
        }
        let outer = parts.joins.iter().any(|join| join.kind == JoinKind::Left);
        let mut filters = Filters {
            program: parts.joined,
            ..Filters::default()
        };
        for (term, size) in parts.filters.into_iter().zip(parts.filter_sizes) {
            base = base.checked_add(size)?;
            match term {
                Predicate::Atom(atom) if !outer => {
                    let input = inputs.get_mut(atom.column.source)?;
                    input.filter_cost = input.filter_cost.checked_add(size)?;
                    input.filters.push(Atom {
                        column: atom.column.index,
                        test: atom.test,
                    });
                }
                term => {
                    filters.cost = filters.cost.checked_add(size)?;
                    filters.terms.push(term);
                }
            }
        }
        let pair = match parts.joins.as_slice() {
            [join] if join.kind == JoinKind::Inner => Some([join.prior.index, join.new]),
            _ => None,
        };
        // The column types that decide how a sum is kept.
        let types: Vec<Vec<Kind>> = inputs
            .iter()
            .map(|input| input.columns.iter().map(|&(kind, _)| kind).collect())
            .collect();
        let kind = |column: Column| types.get(column.source)?.get(column.index).copied();
        let mut approximate = vec![false; plan.sink.names.len()];
        let mut grouping = parts.grouping;
        // A sum of reals is its own aggregate, which only the groups run.
        for (column, aggregate) in grouping.iter_mut().flat_map(|group| &mut group.metrics) {
            if let multi_group::Aggregate::Sum(finish) = *aggregate
                && kind(*column)? == Kind::Real
            {
                *aggregate = multi_group::Aggregate::RealSum(finish);
            }
        }
        let real_sums = grouping
            .iter()
            .flat_map(|group| &group.metrics)
            .any(|(_, aggregate)| aggregate.inexact());
        let sources = inputs.len();
        let mut nodes: Vec<Node> = inputs
            .into_iter()
            .enumerate()
            .map(|(source, input)| Node {
                input: source,
                operator: Operator::Scan {
                    input,
                    form: match pair {
                        Some(keys) => Form::Keyed(keys.get(source).copied().unwrap_or(0)),
                        None if parts.joins.is_empty() => Form::Rows,
                        None => Form::Chain,
                    },
                },
            })
            .collect();
        let mut top = 0;
        if !parts.joins.is_empty() && pair.is_none() {
            let stages = parts
                .joins
                .iter()
                .map(|join| chain::Stage::new(join.kind, join.prior, join.new))
                .collect();
            top = sources;
            nodes.push(Node {
                input: 0,
                operator: Operator::ChainJoin { stages },
            });
        }
        let order = &plan.sink.order;
        let visible = last.get(..plan.sink.names.len())?;
        let width;
        let consumer = if let Some(Grouping { keys, metrics }) = grouping {
            if parts.distinct {
                return None;
            }
            width = keys
                .len()
                .checked_add(visible.len())?
                .checked_add(order.len())?
                .checked_add(metrics.len())?;
            let input_cost = keys
                .len()
                .checked_mul(size_of::<Value>())?
                .checked_add(192)?
                .checked_add(metrics.len().checked_mul(64)?)?;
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
                    state: Groups::new(global, metrics.iter().map(|&(_, kind)| kind).collect()),
                    metrics,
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
            width = visible.len().checked_add(order.len())?;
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
        nodes.push(Node {
            input: top,
            operator,
        });
        if parts.distinct {
            nodes.push(Node {
                input: nodes.len().checked_sub(1)?,
                operator: Operator::Distinct {
                    state: Distinct::new(),
                },
            });
        }
        let sink_cost = 4096usize
            .checked_add(width.checked_mul(256)?)?
            .checked_add(parts.having_cost.checked_mul(2)?)?;
        let columns = plan.sink.names;
        for name in &columns {
            metadata = metadata.checked_add(label_charge(name)?)?;
        }
        base = base.checked_add(metadata)?.checked_add(sink_cost)?;
        let prefix = if let Some(window) = plan.sink.window {
            let get = |bound| match bound {
                WindowValue::Constant(n) => Some(n),
                WindowValue::Parameter(index) => match params.get(index)? {
                    Value::Integer(n) => usize::try_from(*n).ok(),
                    _ => None,
                },
            };
            let (limit, offset) = (get(window.limit)?, get(window.offset)?);
            Some(prefix::Prefix::new(limit, offset))
        } else {
            None
        };
        Some(Self {
            sources: plan.sources,
            columns,
            approximate,
            real_sums,
            nodes,
            prefix,
            ties: plan.sink.ties,
            unwindowed: crate::ivm_plan::syntax::unwindowed(sql),
            last_key: 0,
            limits,
            deadline: None,
            metadata,
            base,
            sink_cost,
            width,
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
    /// first those that a join looks up by their primary key.
    pub fn seed_order(&self) -> Vec<usize> {
        let mut order: Vec<usize> = (0..self.sources.len()).collect();
        order.sort_by_key(|&source| !self.is_looked_up(source));
        order
    }

    fn is_looked_up(&self, source: usize) -> bool {
        let Some(Operator::Scan { input, form }) =
            self.nodes.get(source).map(|node| &node.operator)
        else {
            return false;
        };
        match form {
            Form::Rows => false,
            Form::Keyed(at) => *at == input.pk,
            Form::Chain => self.nodes.iter().any(|node| match &node.operator {
                Operator::ChainJoin { stages } => source
                    .checked_sub(1)
                    .and_then(|stage| stages.get(stage))
                    .is_some_and(|stage| stage.key() == input.pk),
                _ => false,
            }),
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
        Ok(Seed {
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
        })
    }

    /// The work of all portions so far.
    pub fn work(&self) -> usize {
        self.work
    }

    /// Reads the window and checks the result limits, which a part of the rows
    /// can exceed.
    pub fn finish(self) -> Result<Live, Failure> {
        let fed = if self.fed { self } else { self.portion([])? };
        let mut live = fed.live;
        live.work = fed.work;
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
