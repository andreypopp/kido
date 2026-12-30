use std::collections::{BTreeMap, BTreeSet};

use super::multi_group::{self, Finish, Groups};
use super::sort::Sort;
use super::{
    Aggregation, Aggregator, Change, Consumer, Executable, Field, Filters, Form, Input, Limits,
    Live, Node, Operator, Projection, Stream, Value, bind_test, chain, label_charge, prefix,
};
use crate::ivm::{self, BatchMode, Distinct, Group, JoinIndex, Ordered};
use crate::ivm_plan::logical::{self, Metric};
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
}

/// Whether the parts keep the meaning of the order of the nodes. They run the
/// filters on the inputs or after all joins, then one aggregate and its
/// filters, one map and one DISTINCT, and use each result once.
fn keeps_order(nodes: &[logical::Node]) -> bool {
    use logical::Node::{Aggregate, Distinct, Filter, Join, Map, Scan};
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
                if mapped || distinct || outer && before_join {
                    return false;
                }
                [Some(input), None]
            }
            Join { left, right, .. } => {
                if aggregated || distinct {
                    return false;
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
    for node in &plan.nodes {
        let columns = match node {
            &logical::Node::Scan { source } => {
                // The graph has one scan for each source, in their order.
                if source != scans {
                    return None;
                }
                scans = scans.checked_add(1)?;
                (0..plan.sources.get(source)?.required.len())
                    .map(|index| Reads::Column(Column { source, index }))
                    .collect()
            }
            logical::Node::Filter { input, predicate } => {
                let columns = nodes.get(*input)?.clone();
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
                        })
                    })
                    .collect::<Option<_>>()?;
                let fields = (0..keys.len())
                    .map(Field::Key)
                    .chain([Field::Count])
                    .chain((0..metrics.len()).map(Field::Metric))
                    .map(Reads::Group)
                    .collect();
                parts.grouping = Some(Grouping { keys, metrics });
                fields
            }
            logical::Node::Map { input, columns } => {
                let input = nodes.get(*input)?;
                columns
                    .iter()
                    .map(|&at| input.get(at).copied())
                    .collect::<Option<_>>()?
            }
            &logical::Node::Distinct { input } => {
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
        let (parts, last) = parts(&plan, params)?;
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
                metadata = metadata.checked_add(label_charge(&spec.name)?)?;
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
            });
        }
        let outer = parts.joins.iter().any(|join| join.kind == JoinKind::Left);
        let mut filters = Filters::default();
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
                if let Some(Field::Metric(at)) = reads.field() {
                    *flag = matches!(metrics.get(at)?.1, multi_group::Aggregate::RealSum(_));
                }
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
            if limit > limits.result_rows || offset > limits.result_rows {
                return None;
            }
            base = base.checked_add(limit.checked_mul(192)?)?;
            Some(prefix::Prefix::new(limit, offset))
        } else {
            None
        };
        Some(Self {
            sources: plan.sources,
            columns,
            approximate,
            nodes,
            prefix,
            limits,
            metadata,
            base,
            sink_cost,
            width,
        })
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

    pub fn seed(
        self,
        changes: impl IntoIterator<Item = Result<Change, ivm::Error>>,
    ) -> Result<Live, ivm::Error> {
        if self.base > self.limits.retained_bytes || self.metadata > self.limits.result_bytes {
            return Err(ivm::Error::WorkLimit);
        }
        let live = Live {
            cache: (0..self.sources.len()).map(|_| BTreeMap::new()).collect(),
            streams: self.nodes.iter().map(|_| Stream::Empty).collect(),
            ordered: Ordered::new(),
            next_key: 0,
            input_rows: 0,
            result_rows: 0,
            result_bytes: self.metadata,
            retained: self.base,
            plan: self,
        };
        match live.apply(changes, true, BatchMode::Tree) {
            Ok((live, _)) => Ok(live),
            Err(error) => Err(error.into_ivm()),
        }
    }
}
