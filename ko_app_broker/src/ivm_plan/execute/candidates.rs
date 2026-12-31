//! The rows that a seed can show when two sums of reals are too near to tell
//! their order. SQLite rounds a sum of reals in scan order, so a small
//! difference in such a value can change what HAVING keeps and where ORDER BY
//! puts a row.

use std::cmp::Ordering;

use super::multi_group::{Aggregate, Totals};
use super::sort::{Sort, SortKey};
use super::{
    Aggregation, Aggregator, Atom, Consumer, Failure, Field, Live, Operator, Predicate, Row, Test,
    Value, text_len,
};
use crate::ivm_plan::scalar::ScalarError;

pub(crate) const REAL_TOLERANCE: f64 = 1e-12;

pub(crate) fn near(a: f64, b: f64) -> bool {
    a == b || (a - b).abs() <= REAL_TOLERANCE * a.abs().max(b.abs())
}

#[derive(Debug)]
pub(crate) struct Candidate {
    pub(crate) row: Row,
    /// Whether SQLite's HAVING can hide or show the row.
    pub(crate) optional: bool,
    sort: SortKey,
}

#[derive(Debug)]
pub(crate) struct Candidates {
    /// In the order of the sink.
    pub(crate) rows: Vec<Candidate>,
    /// The offset and the limit of the query.
    pub(crate) window: (usize, Option<usize>),
    approximate_terms: Vec<bool>,
}

impl Candidates {
    /// The order of two candidates if SQLite cannot have the other one.
    pub(crate) fn precedes(&self, i: usize, j: usize) -> Option<Ordering> {
        let (a, b) = (self.rows.get(i)?, self.rows.get(j)?);
        a.sort.compare(&b.sort, |term, a, b| {
            self.approximate_terms.get(term) == Some(&true)
                && matches!((a, b), (Value::Real(a), Value::Real(b)) if near(a.get(), b.get()))
        })
    }
}

/// In the order of Kleene's logic: AND is the minimum, OR is the maximum.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Truth {
    No,
    Undecided,
    Yes,
}

fn evaluate(
    predicate: &Predicate<Atom<Field, Value>>,
    atom: &impl Fn(&Atom<Field, Value>) -> Option<Truth>,
) -> Option<Truth> {
    match predicate {
        Predicate::Atom(term) => atom(term),
        Predicate::And(terms) => terms.iter().try_fold(Truth::Yes, |result, term| {
            Some(result.min(evaluate(term, atom)?))
        }),
        Predicate::Or(terms) => terms.iter().try_fold(Truth::No, |result, term| {
            Some(result.max(evaluate(term, atom)?))
        }),
    }
}

fn judge(test: &Test<Value>, value: &Value, approximate: bool) -> Truth {
    if approximate && let Value::Real(value) = value {
        let close = |rhs: &Value| match rhs {
            Value::Integer(rhs) => near(value.get(), *rhs as f64),
            Value::Real(rhs) => near(value.get(), rhs.get()),
            _ => false,
        };
        let undecided = match test {
            Test::Compare(_, rhs) => close(rhs),
            Test::In(values) => values.iter().any(close),
            Test::Null { .. } => false,
        };
        if undecided {
            return Truth::Undecided;
        }
    }
    if test.accepts(value) {
        Truth::Yes
    } else {
        Truth::No
    }
}

fn mentions(
    predicate: &Predicate<Atom<Field, Value>>,
    approximate: &impl Fn(Field) -> bool,
) -> bool {
    match predicate {
        Predicate::Atom(atom) => approximate(atom.column),
        Predicate::And(terms) | Predicate::Or(terms) => {
            terms.iter().any(|term| mentions(term, approximate))
        }
    }
}

impl Live {
    /// `None` if no sum of reals decides a row or its place. The candidates
    /// can use `room` bytes of memory.
    pub(crate) fn candidates(&mut self, mut room: usize) -> Result<Option<Candidates>, Failure> {
        let scratch = self.plan.limits.scratch_bytes;
        let Some(Aggregation {
            aggregator,
            having,
            program,
            outputs,
            sort,
            ..
        }) = self
            .plan
            .nodes
            .iter()
            .find_map(|node| match &node.operator {
                Operator::Aggregate(aggregation)
                | Operator::PairJoin {
                    consumer: Consumer::Aggregate(aggregation),
                    ..
                } => Some(aggregation.as_ref()),
                _ => None,
            })
        else {
            return Ok(None);
        };
        let Aggregator::Multi { metrics, state } = aggregator else {
            return Ok(None);
        };
        // Hidden terms do not decide what SQLite can have.
        let Some(sort) = sort.get(..self.plan.ties) else {
            return Ok(None);
        };
        let inexact = |field| {
            matches!(field, Field::Metric(at)
                if metrics.get(at).is_some_and(|metric| metric.1.inexact()))
        };
        // Whether the program reads a sum of reals.
        let fed = program
            .as_ref()
            .is_some_and(|program| program.args.iter().any(|&arg| inexact(arg)));
        let approximate = |field| match field {
            Field::Computed(_) => fed,
            field => inexact(field),
        };
        let approximate_terms: Vec<bool> = sort.iter().map(|term| approximate(term.slot)).collect();
        // Whether such a filter keeps a near group is not known.
        let filtered = program.as_ref().filter(|program| {
            fed && self
                .plan
                .programs
                .get(program.program)
                .is_some_and(|p| p.filter.is_some())
        });
        if filtered.is_some()
            || !approximate_terms.contains(&true)
                && !having.iter().any(|term| mentions(term, &approximate))
        {
            return Ok(None);
        }
        let mut rows = Vec::new();
        for (key, totals) in state.emitted() {
            let Totals {
                count,
                metrics: values,
            } = totals;
            let group = |field| match field {
                Field::Computed(_) => None,
                Field::Key(index) => key.get(index).cloned(),
                Field::Count => Some(Value::Integer(*count)),
                Field::Metric(index) => {
                    let (count, value) = values.get(index)?;
                    Some(match metrics.get(index)?.1 {
                        Aggregate::Count => Value::Integer(*count),
                        Aggregate::Sum(_)
                        | Aggregate::RealSum(_)
                        | Aggregate::Mixed(_)
                        | Aggregate::Extreme(_)
                        | Aggregate::Distinct => value.clone().unwrap_or(Value::Null),
                    })
                }
            };
            let Some(truth) = having.iter().try_fold(Truth::Yes, |result, term| {
                let term = evaluate(term, &|atom| {
                    let value = group(atom.column)?;
                    Some(judge(&atom.test, &value, approximate(atom.column)))
                })?;
                Some(result.min(term))
            }) else {
                return Ok(None);
            };
            if truth == Truth::No {
                continue;
            }
            let cells = match program {
                Some(program) => {
                    let Some(args) = program
                        .args
                        .iter()
                        .map(|&field| group(field))
                        .collect::<Option<Vec<_>>>()
                    else {
                        return Ok(None);
                    };
                    let args: Vec<_> = args.iter().collect();
                    let scalars = self.plan.scalars.as_mut();
                    let mut values = Vec::new();
                    let mut budget = scratch;
                    match scalars.map(|scalars| {
                        scalars.eval(program.program, &args, &mut budget, &mut values)
                    }) {
                        Some(Ok(true)) => values,
                        Some(Ok(false)) => continue,
                        Some(Err(ScalarError::Storage(error))) => {
                            return Err(Failure::Storage(error.to_string()));
                        }
                        Some(Err(ScalarError::Deadline)) => return Err(Failure::Time),
                        _ => return Ok(None),
                    }
                }
                None => Vec::new(),
            };
            let read = |field| match field {
                Field::Computed(index) => cells.get(index).cloned(),
                field => group(field),
            };
            let Some(row) = outputs
                .iter()
                .map(|&field| read(field))
                .collect::<Option<Row>>()
            else {
                return Ok(None);
            };
            // A computed term sorts its numbers by value, which the near test
            // does not see.
            if sort.iter().zip(&approximate_terms).any(|(term, &near)| {
                near && term.computed && !matches!(read(term.slot), Some(Value::Real(_)))
            }) {
                return Ok(None);
            }
            let plain: Vec<_> = sort
                .iter()
                .zip(&approximate_terms)
                .map(|(term, &near)| Sort {
                    computed: term.computed && !near,
                    ..*term
                })
                .collect();
            let Ok(sort) = SortKey::new(&plain, |field| {
                read(field).ok_or(crate::ivm::Error::InvalidGroupKey)
            }) else {
                return Ok(None);
            };
            let bytes = row.iter().fold(256_usize, |bytes, value| {
                bytes.saturating_add(64).saturating_add(text_len(value))
            });
            let bytes = bytes.saturating_add(sort.retained_bytes().map_err(|_| Failure::Memory)?);
            room = room.checked_sub(bytes).ok_or(Failure::Memory)?;
            rows.push(Candidate {
                row,
                optional: truth == Truth::Undecided,
                sort,
            });
        }
        rows.sort_by(|a, b| a.sort.cmp(&b.sort));
        let window = self
            .plan
            .prefix
            .as_ref()
            .map_or((0, None), |prefix| (prefix.offset, Some(prefix.limit)));
        Ok(Some(Candidates {
            rows,
            window,
            approximate_terms,
        }))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;
    use crate::ivm_plan::execute::{Change, Executable, Limits, Real};
    use crate::ivm_plan::{ColumnSpec, Kind, SourceSpec};

    fn real(value: f64) -> Value {
        Value::Real(Real::new(value).unwrap())
    }

    // Groups of one value each, as (tag, x, n).
    fn candidates(sql: &str, rows: &[(&str, Option<f64>, i64)]) -> Option<Candidates> {
        seeded(sql, rows).candidates(usize::MAX).unwrap()
    }

    fn seeded(sql: &str, rows: &[(&str, Option<f64>, i64)]) -> Live {
        let column = |name: &str, kind, nullable| ColumnSpec {
            name: name.into(),
            kind,
            nullable,
        };
        let specs = [SourceSpec {
            name: "t".into(),
            primary_key: 0,
            columns: vec![
                column("id", Kind::Text, false),
                column("tag", Kind::Text, false),
                column("x", Kind::Real, true),
                column("n", Kind::Integer, false),
            ],
        }];
        let plan = Executable::compile(sql, &[], &specs, Limits::default()).expect(sql);
        let required = plan.inputs()[0].required.clone();
        let changes = rows.iter().enumerate().map(|(at, &(tag, x, n))| {
            let id = at.to_string();
            let row = [
                Value::Text(id.as_str().into()),
                Value::Text(tag.into()),
                x.map_or(Value::Null, real),
                Value::Integer(n),
            ];
            Ok(Change {
                source: 0,
                id: id.into(),
                current: Some(required.iter().map(|&at| row[at].clone()).collect()),
            })
        });
        plan.seed(changes).unwrap()
    }

    fn tags(sql: &str, rows: &[(&str, Option<f64>, i64)]) -> Vec<(String, bool)> {
        candidates(sql, rows)
            .unwrap()
            .rows
            .into_iter()
            .map(|row| match &row.row[0] {
                Value::Text(tag) => (tag.to_string(), row.optional),
                other => panic!("{other:?}"),
            })
            .collect()
    }

    fn having(condition: &str, x: Option<f64>) -> Option<bool> {
        let sql = format!("SELECT tag FROM t GROUP BY tag HAVING {condition} ORDER BY tag");
        tags(&sql, &[("a", x, 1)])
            .first()
            .map(|&(_, optional)| optional)
    }

    #[test]
    fn near_is_equality_within_a_relative_tolerance() {
        assert!(near(0.0, -0.0));
        assert!(near(1.0, 1.0));
        assert!(near(1.0, 1.0 + 0.9e-12));
        assert!(!near(1.0, 1.0 + 1.1e-12));
        assert!(near(-1e9, -1e9 - 0.9e-3));
        assert!(!near(-1e-300, 1e-300));
        assert!(!near(0.0, f64::from_bits(1)));
        let steps = [1.0, 1.0 + 0.8e-12, 1.0 + 1.6e-12];
        assert!(near(steps[0], steps[1]) && near(steps[1], steps[2]));
        assert!(!near(steps[0], steps[2]));
    }

    #[test]
    fn having_has_three_results() {
        let one = Some(1.0);
        // Every comparison with a near number is undecided, also an equal one.
        for op in ["=", "<>", "<", "<=", ">", ">="] {
            assert_eq!(having(&format!("sum(x) {op} 1.0"), one), Some(true), "{op}");
        }
        assert_eq!(having("sum(x) = 1", one), Some(true));
        assert_eq!(having("sum(x) IN (5, 1)", one), Some(true));
        assert_eq!(having("sum(x) IN (5, 2)", one), None);
        assert_eq!(having("sum(x) > 0.5", one), Some(false));
        assert_eq!(having("sum(x) > 2", one), None);
        assert_eq!(having("sum(x) > 1 AND count(*) > 0", one), Some(true));
        assert_eq!(having("sum(x) > 1 AND count(*) > 1", one), None);
        assert_eq!(having("sum(x) > 1 OR count(*) > 0", one), Some(false));
        assert_eq!(having("sum(x) > 1 OR count(*) > 1", one), Some(true));
        assert_eq!(having("sum(x) IS NULL", one), None);
        assert_eq!(having("sum(x) IS NOT NULL", one), Some(false));
        assert_eq!(having("sum(x) IS NULL", None), Some(false));
        assert_eq!(having("sum(x) = 1", None), None);
    }

    #[test]
    fn a_hidden_group_is_a_candidate_only_if_it_is_near() {
        let rows = [("near", Some(1.0), 1), ("far", Some(0.5), 1)];
        assert_eq!(
            tags(
                "SELECT tag FROM t GROUP BY tag HAVING sum(x) > 1 ORDER BY tag",
                &rows
            ),
            [("near".to_owned(), true)]
        );
    }

    #[test]
    fn candidates_have_no_count_limit_and_use_memory() {
        let tags: Vec<_> = (0..10_001).map(|at| at.to_string()).collect();
        let rows: Vec<_> = tags
            .iter()
            .map(|tag| (tag.as_str(), Some(1.0), 1))
            .collect();
        let plan = |room| {
            seeded(
                "SELECT tag FROM t GROUP BY tag ORDER BY sum(x) LIMIT 5",
                &rows,
            )
            .candidates(room)
        };
        assert_eq!(plan(usize::MAX).unwrap().unwrap().rows.len(), 10_001);
        assert!(matches!(plan(1 << 20), Err(Failure::Memory)));
    }

    #[test]
    fn integer_aggregates_alone_give_no_candidates() {
        let rows = [("a", Some(1.0), 1)];
        for sql in [
            "SELECT tag, sum(x) AS s FROM t GROUP BY tag HAVING sum(n) > 0 ORDER BY count(*), tag",
            "SELECT tag, sum(x) AS s FROM t GROUP BY tag HAVING count(x) > 0 ORDER BY sum(n), tag",
            "SELECT sum(n) AS s FROM t",
            "SELECT id FROM t ORDER BY x, id",
        ] {
            assert!(candidates(sql, &rows).is_none(), "{sql}");
        }
    }

    #[test]
    fn precedes_is_certain_only_outside_the_tolerance() {
        let rows = [
            ("a", Some(1.0), 1),
            ("b", Some(1.0), 1),
            ("c", Some(2.0), 2),
            ("d", None, 2),
        ];
        let order = |order: &str| {
            let sql = format!("SELECT tag FROM t GROUP BY tag ORDER BY {order}");
            candidates(&sql, &rows).unwrap()
        };
        let less = Some(Ordering::Less);
        // d, a, b, c
        let ascending = order("sum(x), tag");
        assert_eq!(ascending.precedes(0, 1), less);
        assert_eq!(ascending.precedes(1, 2), None);
        assert_eq!(ascending.precedes(2, 1), None);
        assert_eq!(ascending.precedes(2, 3), less);
        assert_eq!(ascending.precedes(3, 2), Some(Ordering::Greater));
        assert_eq!(ascending.precedes(3, 3), None);
        // c, a, b, d
        let descending = order("sum(x) DESC, tag");
        assert_eq!(descending.precedes(0, 1), less);
        assert_eq!(descending.precedes(1, 2), None);
        assert_eq!(descending.precedes(2, 3), less);
        for (terms, first) in [
            ("sum(x) NULLS LAST, tag", "a"),
            ("sum(x) DESC NULLS FIRST, tag", "d"),
        ] {
            let found = order(terms);
            assert_eq!(found.rows[0].row[0], Value::Text(first.into()), "{terms}");
            assert_eq!(found.precedes(0, 3), less);
        }
        // a, b, c, d by n: the exact term decides before the sum.
        let exact = order("count(*), sum(n), sum(x), tag");
        assert_eq!(exact.precedes(1, 2), less);
        assert_eq!(exact.precedes(0, 1), None);
    }
}
