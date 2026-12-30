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
        after().any(|e| !replaced(e) && e.any(&replaced))
            && after().any(|e| json_beside(e, &replaced))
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
        // A CAST key is incremental alone, not inside of a larger expression.
        let cast = self.group.iter().any(|key| {
            matches!(key, Expr::Cast(..))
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
        } else if !self.joins.iter().all(Join::equality)
            || self.joins.iter().filter(|join| join.left).count() > 1
        {
            Expected::Sqlite(Reason::On)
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
            || expr.children().iter().any(|e| json_beside(e, replaced)))
}
