//! Temporary: turns logical nodes back into the flat `Plan`, so that `execute`
//! runs the new front end until the node-step executor replaces both.

use super::logical::{self, Metric, Node};
use super::{Atom, Column, Expr, JoinSpec, Order, Output, Plan};

#[derive(Clone, Debug)]
struct Columns {
    /// What each column of a node holds, in terms of the sources.
    exprs: Vec<Expr>,
    aggregated: bool,
}

impl Columns {
    fn column(&self, position: usize) -> Option<Column> {
        match self.exprs.get(position)? {
            &Expr::Column(column) => Some(column),
            _ => None,
        }
    }
}

pub(super) fn lower(plan: logical::Plan) -> Option<Plan> {
    let mut nodes: Vec<Columns> = Vec::new();
    let mut joins = Vec::new();
    let mut filters = Vec::new();
    let mut having = Vec::new();
    let mut group_by = Vec::new();
    let mut distinct = false;
    for node in &plan.nodes {
        let columns = match node {
            &Node::Scan { source } => Columns {
                exprs: plan
                    .sources
                    .get(source)?
                    .required
                    .iter()
                    .map(|&index| Expr::Column(Column { source, index }))
                    .collect(),
                aggregated: false,
            },
            Node::Filter { input, predicate } => {
                let input = nodes.get(*input)?.clone();
                let term = predicate.clone();
                if input.aggregated {
                    having.push(term.map(&mut |atom| {
                        Some(Atom {
                            column: *input.exprs.get(atom.column)?,
                            test: atom.test,
                        })
                    })?);
                } else {
                    filters.push(term.map(&mut |atom| {
                        Some(Atom {
                            column: input.column(atom.column)?,
                            test: atom.test,
                        })
                    })?);
                }
                input
            }
            &Node::Join {
                kind,
                left,
                right,
                left_key,
                right_key,
            } => {
                let (left, right) = (nodes.get(left)?, nodes.get(right)?);
                joins.push(JoinSpec {
                    kind,
                    prior: left.column(left_key)?,
                    new: right.column(right_key)?,
                });
                Columns {
                    exprs: [left.exprs.as_slice(), &right.exprs].concat(),
                    aggregated: false,
                }
            }
            Node::Aggregate {
                input,
                keys,
                metrics,
            } => {
                let input = nodes.get(*input)?;
                group_by = keys
                    .iter()
                    .map(|&key| input.column(key))
                    .collect::<Option<_>>()?;
                let mut exprs: Vec<_> = group_by.iter().copied().map(Expr::Column).collect();
                exprs.push(Expr::Count(None));
                for &metric in metrics {
                    exprs.push(match metric {
                        Metric::Count(at) => Expr::Count(Some(input.column(at)?)),
                        Metric::Sum(at) => Expr::Sum(input.column(at)?),
                        Metric::Average(at) => Expr::Average(input.column(at)?),
                        Metric::Total(at) => Expr::Total(input.column(at)?),
                        Metric::Extreme(end, at) => Expr::Extreme(end, input.column(at)?),
                    });
                }
                Columns {
                    exprs,
                    aggregated: true,
                }
            }
            Node::Map { input, columns } => {
                let input = nodes.get(*input)?;
                Columns {
                    exprs: columns
                        .iter()
                        .map(|&at| input.exprs.get(at).copied())
                        .collect::<Option<_>>()?,
                    aggregated: input.aggregated,
                }
            }
            &Node::Distinct { input } => {
                distinct = true;
                nodes.get(input)?.clone()
            }
        };
        nodes.push(columns);
    }
    let last = nodes.last()?;
    let order_by = plan
        .sink
        .order
        .iter()
        .map(|term| {
            Some(Order {
                expr: *last.exprs.get(term.column)?,
                descending: term.descending,
                nulls_first: term.nulls_first,
            })
        })
        .collect::<Option<_>>()?;
    let outputs = plan
        .sink
        .names
        .into_iter()
        .zip(&last.exprs)
        .map(|(name, &expr)| Output { name, expr })
        .collect();
    Some(Plan {
        sources: plan.sources,
        joins,
        filters,
        outputs,
        group_by,
        having,
        distinct,
        order_by,
        window: plan.sink.window,
    })
}
