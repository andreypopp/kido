//! The plan that the documented rules give a query, and the values that can make
//! a view leave it.

use super::*;

impl ExprQuery {
    /// Whether a term is written as a constant that is no plain literal, or
    /// inside of `likely` and its kin.
    fn constant_terms(&self) -> bool {
        let unsure = |e: &Expr| {
            constant_term(e) || matches!(e, Expr::Call("likely" | "unlikely" | "likelihood", _))
        };
        // A term that is written as the number or the name of an output is plain.
        let named = |e: &Expr, by: bool| by && self.items.contains(e);
        self.group
            .iter()
            .any(|key| unsure(key) && !named(key, self.numbered))
            || self
                .order
                .iter()
                .any(|o| unsure(&o.expr) && !named(&o.expr, o.by_alias))
    }

    /// Whether ORDER BY or GROUP BY names an output by its number.
    fn names_a_number(&self) -> bool {
        self.numbered
            && (self.group.iter().any(|key| self.items.contains(key))
                || self
                    .order
                    .iter()
                    .any(|o| o.by_alias && self.items.contains(&o.expr)))
    }

    /// Whether an expression after the aggregate replaces a value and one of
    /// them has a `json` function: SQLite does not see whether that value was
    /// JSON.
    fn replaced_json(&self) -> bool {
        let replaced = |e: &Expr| {
            matches!(e, Expr::Aggregate { .. })
                || !matches!(e, Expr::Column(_)) && self.grouped() && self.group.contains(e)
        };
        let after = || {
            self.items
                .iter()
                .chain(&self.having)
                .chain(self.order.iter().map(|o| &o.expr))
        };
        // Each expression counts apart.
        after().any(|e| !replaced(e) && e.any(&replaced) && json_beside(e, &replaced))
    }

    /// Whether a computed key is repeated with other parentheses inside: the
    /// outputs of `quoted` have them around each column.
    fn other_parentheses(&self) -> bool {
        self.quoted
            && self.group.iter().any(|key| {
                if matches!(key, Expr::Column(_)) || !key.has_column() {
                    return false;
                }
                let holds = |e: &Expr| repeats(e, key);
                // GROUP BY with a number has the text of the output.
                if self.numbered && self.items.contains(key) {
                    self.having.iter().any(holds)
                        || self.order.iter().any(|o| {
                            !(o.by_alias && self.items.contains(&o.expr)) && holds(&o.expr)
                        })
                } else {
                    self.items.iter().any(holds)
                }
            })
    }

    /// Whether a column outside of the aggregates and group keys is of a
    /// source that no group key decides.
    fn undecided(&self) -> bool {
        if !self.grouped() {
            return false;
        }
        let decided = decided(&self.joins, self.filter.as_ref(), &self.group);
        self.items
            .iter()
            .chain(&self.having)
            .chain(self.order.iter().map(|o| self.sorted_by(o)))
            .any(|e| loose(e, &self.group, &decided))
    }

    /// A bit for each output that reads a column which SQLite takes from any row
    /// of its group.
    pub(in crate::storage::tests::random) fn undecided_outputs(&self) -> u64 {
        if !self.grouped() {
            return 0;
        }
        let decided = decided(&self.joins, self.filter.as_ref(), &self.group);
        self.items
            .iter()
            .enumerate()
            .filter(|(at, item)| *at < 64 && loose(item, &self.group, &decided))
            .fold(0, |bits, (at, _)| bits | 1 << at)
    }

    /// Whether the query is one of the subset without expressions.
    fn plain(&self) -> bool {
        let column = |e: &Expr| matches!(e, Expr::Column(_));
        let term = |e: &Expr| column(e) || plain_aggregate(e);
        // Today an alias needs AS, and no number names an output.
        self.with_as
            && !self.names_a_number()
            && self.items.iter().all(term)
            && (!self.grouped()
                || self
                    .items
                    .iter()
                    .all(|e| !column(e) || self.group.contains(e)))
            && self.order.iter().all(|o| term(&o.expr))
            && self.group.iter().all(column)
            && self.filter.as_ref().is_none_or(plain_condition)
            && self.having.as_ref().is_none_or(plain_condition)
            && self.joins.iter().all(|join| join.equality())
    }

    pub(in crate::storage::tests::random) fn expected(&self) -> Expected {
        let subtype = self.replaced_json();
        let repeated = self
            .group
            .iter()
            .enumerate()
            .any(|(at, key)| self.group[..at].contains(key));
        let distinct = self.exprs().any(|e| {
            e.any(
                &|e| matches!(e, Expr::Aggregate { name, distinct: true, .. } if *name != "COUNT"),
            )
        });
        // Without a filter, a sum needs a column of numbers.
        let summed = self.exprs().any(|e| {
            e.any(&|e| {
                matches!(e, Expr::Aggregate { name: "SUM" | "AVG" | "TOTAL", arg: Some(arg), filter: None, .. }
                    if matches!(&**arg, Expr::Column(c) if !matches!(FIELDS[c.field].ty, Ty::Int | Ty::Real)))
            })
        });
        // A key with an affinity is incremental alone, not inside of a larger
        // expression.
        let cast = self.group.iter().any(|key| {
            typed(key)
                && self
                    .exprs()
                    .any(|e| e != key && e.any(&|inner| inner == key))
        });
        if subtype {
            Expected::Sqlite(Reason::Subtype)
        } else if self.other_parentheses() {
            Expected::Sqlite(Reason::Parentheses)
        } else if distinct {
            Expected::Sqlite(Reason::DistinctAggregate)
        } else if summed {
            Expected::Sqlite(Reason::SumKind)
        } else if self.constant_terms() {
            Expected::Sqlite(Reason::ConstantTerm)
        } else if repeated {
            Expected::Sqlite(Reason::SameKey)
        } else if STAGE < 2
            && (!self.joins.iter().all(Join::equality)
                || self.joins.iter().filter(|join| join.kind.outer()).count() > 1
                || self
                    .joins
                    .iter()
                    .any(|join| !matches!(join.kind, JoinKind::Inner | JoinKind::Left)))
        {
            Expected::Sqlite(Reason::On)
        } else if self.undecided() {
            Expected::Sqlite(Reason::Undecided)
        } else if cast {
            Expected::Sqlite(Reason::CastKey)
        } else if STAGE == 0 && !self.plain() {
            Expected::Sqlite(Reason::Expression)
        } else {
            Expected::Incremental
        }
    }

    /// The computed values that can make a view leave its plan.
    pub(in crate::storage::tests::random) fn checked(&self) -> Vec<(Checked, Expr)> {
        let computed = |e: &&Expr| !matches!(e, Expr::Column(_));
        let mut all: Vec<(Checked, Expr)> = self
            .group
            .iter()
            .chain(
                self.items
                    .iter()
                    .filter(|_| self.distinct && !self.grouped()),
            )
            .filter(computed)
            .map(|e| (Checked::Key, e.clone()))
            .collect();
        let mut nodes: Vec<&Expr> = self
            .items
            .iter()
            .chain(&self.having)
            .chain(self.order.iter().map(|o| &o.expr))
            .collect();
        while let Some(node) = nodes.pop() {
            nodes.extend(node.children());
            let Expr::Aggregate {
                name,
                distinct,
                arg: Some(arg),
                filter,
            } = node
            else {
                continue;
            };
            let kind = match *name {
                "COUNT" if *distinct => Checked::Key,
                "MIN" | "MAX" => Checked::Extreme,
                "SUM" | "AVG" | "TOTAL" => Checked::Sum,
                _ => continue,
            };
            // A filter is a CASE in the argument.
            let arg = match filter {
                Some(filter) => Expr::Case(None, vec![((**filter).clone(), (**arg).clone())], None),
                None => (**arg).clone(),
            };
            // The integers of a plain column can also exceed an `i64`.
            if computed(&&arg) || kind == Checked::Sum {
                all.push((kind, arg));
            }
        }
        all
    }
}

/// Whether `expr` has a column, outside of aggregates and group keys, of an
/// input that is not decided.
fn loose(expr: &Expr, group: &[Expr], decided: &[bool]) -> bool {
    !group.contains(expr)
        && match expr {
            Expr::Column(column) => !decided[column.input],
            Expr::Aggregate { .. } => false,
            _ => expr.children().iter().any(|e| loose(e, group, decided)),
        }
}

/// The inputs that the group keys decide, as "With grouping" says.
pub(super) fn decided(joins: &[Join], filter: Option<&Expr>, group: &[Expr]) -> Vec<bool> {
    let mut decided: Vec<bool> = (0..=joins.len())
        .map(|input| group.contains(&ExprQuery::key(input)))
        .collect();
    if joins
        .iter()
        .any(|join| matches!(join.kind, JoinKind::Right | JoinKind::Full))
    {
        return decided;
    }
    // Each equality, with the one input that it can decide.
    let mut equal: Vec<(&Expr, &Expr, Option<usize>)> = Vec::new();
    for (at, join) in joins.iter().enumerate() {
        match (&join.on, join.kind) {
            (Some(Expr::Binary(a, "=", b)), JoinKind::Left) => equal.push((a, b, Some(at + 1))),
            (Some(on), JoinKind::Comma | JoinKind::Cross | JoinKind::Inner) => {
                equalities(on, &mut equal);
            }
            _ => {}
        }
    }
    if let Some(filter) = filter {
        equalities(filter, &mut equal);
    }
    let mut more = true;
    while more {
        more = false;
        for &(a, b, only) in &equal {
            for (key, other) in [(a, b), (b, a)] {
                let (Expr::Column(c), Expr::Column(o)) = (key, other) else {
                    continue;
                };
                if c.field == ID
                    && !decided[c.input]
                    && only.is_none_or(|input| input == c.input)
                    && (group.contains(other) || decided[o.input])
                {
                    decided[c.input] = true;
                    more = true;
                }
            }
        }
    }
    decided
}

/// The equalities that each row of `expr` meets.
fn equalities<'a>(expr: &'a Expr, out: &mut Vec<(&'a Expr, &'a Expr, Option<usize>)>) {
    match expr {
        Expr::Binary(a, "AND", b) => {
            equalities(a, out);
            equalities(b, out);
        }
        Expr::Binary(a, "=" | "==", b) => out.push((a, b, None)),
        _ => {}
    }
}

/// Whether `expr` has `key` outside of the arguments of aggregates, which
/// read the rows.
fn repeats(expr: &Expr, key: &Expr) -> bool {
    expr == key
        || !matches!(expr, Expr::Aggregate { .. })
            && expr.children().iter().any(|e| repeats(e, key))
}

/// Whether `expr` has a `json` function that no replaced part holds.
fn json_beside(expr: &Expr, replaced: &dyn Fn(&Expr) -> bool) -> bool {
    !replaced(expr)
        && (matches!(expr, Expr::Call(name, _) if name.starts_with("json"))
            || matches!(expr, Expr::List(..))
            || expr.children().iter().any(|e| json_beside(e, replaced)))
}
