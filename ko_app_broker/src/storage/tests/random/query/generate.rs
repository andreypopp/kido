//! The random choices of a query.

use crate::storage::sql::Scalar;

use super::{
    Column, FIELDS, ID, Item, Join, Operand, Order, Predicate, Query, TABLES, Term, Ty, Window,
    form::{Form, Shape},
};
use crate::storage::tests::random::data::{Rng, value};

struct Generator<'a> {
    rng: &'a mut Rng,
    inputs: usize,
}

impl Generator<'_> {
    fn column(&mut self, fit: impl Fn(Ty) -> bool) -> Column {
        let fields: Vec<usize> = (0..FIELDS.len()).filter(|&f| fit(FIELDS[f].ty)).collect();
        Column {
            input: self.rng.below(self.inputs),
            field: fields[self.rng.below(fields.len())],
        }
    }

    fn any(&mut self) -> Column {
        self.column(|_| true)
    }

    fn aggregate(&mut self) -> Term {
        match self.rng.below(8) {
            0 => Term::Count(None),
            1 => Term::Count(Some(self.any())),
            2 => Term::Sum(self.column(Ty::numeric)),
            3 => Term::Average(self.column(Ty::numeric)),
            4 => Term::Total(self.column(Ty::numeric)),
            n => {
                let column = self.column(|ty| ty != Ty::Bool);
                if n % 2 == 0 {
                    Term::Min(column)
                } else {
                    Term::Max(column)
                }
            }
        }
    }

    fn operand(&mut self, ty: Ty) -> Operand {
        let ty = if ty.numeric() && self.rng.chance(20) {
            if ty == Ty::Int { Ty::Real } else { Ty::Int }
        } else {
            ty
        };
        let value = if self.rng.chance(3) {
            Scalar::Null
        } else {
            value(self.rng, ty)
        };
        Operand {
            value,
            bound: self.rng.chance(35),
        }
    }

    fn predicate(&mut self, depth: usize, term: &mut dyn FnMut(&mut Self) -> Term) -> Predicate {
        if depth < 2 && self.rng.chance(30) {
            let count = 2 + self.rng.below(2);
            let terms = (0..count)
                .map(|_| self.predicate(depth + 1, term))
                .collect();
            return if self.rng.chance(50) {
                Predicate::And(terms)
            } else {
                Predicate::Or(terms)
            };
        }
        let term = term(self);
        let ty = term.ty();
        match self.rng.below(10) {
            0 => Predicate::Null(term, self.rng.chance(70)),
            1 => {
                let count = 1 + self.rng.below(3);
                Predicate::In(term, (0..count).map(|_| self.operand(ty)).collect())
            }
            n => {
                let ops = [
                    "=", "==", "!=", "<>", "<", "<=", ">", ">=", "!=", "<=", ">=",
                ];
                let op = ops[(n - 2 + self.rng.below(2)) % ops.len()];
                Predicate::Compare(term, op, self.operand(ty))
            }
        }
    }

    fn join(&mut self, at: usize, left_used: bool) -> Join {
        let table = self.rng.below(TABLES);
        self.inputs = at;
        // Mostly a reference to a key, so that joins stay small.
        let kinds = if self.rng.large() { 7 } else { 10 };
        let (prior, new) = match self.rng.below(kinds) {
            0..=3 => {
                let prior = self.column(|ty| ty == Ty::Ref);
                (
                    prior,
                    Column {
                        input: at,
                        field: ID,
                    },
                )
            }
            4..=6 => {
                let prior = Column {
                    input: self.rng.below(at),
                    field: ID,
                };
                let field = if self.rng.chance(60) { 9 } else { 10 };
                (prior, Column { input: at, field })
            }
            _ => {
                let real = self.rng.chance(35);
                let prior = self.column(|ty| !real || ty == Ty::Real);
                let kind = prior.ty().kind();
                let fields: Vec<usize> = (0..FIELDS.len())
                    .filter(|&f| FIELDS[f].ty.kind() == kind)
                    .collect();
                let field = fields[self.rng.below(fields.len())];
                (prior, Column { input: at, field })
            }
        };
        self.inputs = at + 1;
        Join {
            left: !left_used && self.rng.chance(30),
            table,
            prior,
            new,
            swapped: self.rng.chance(30),
        }
    }

    fn order(&mut self, term: Term, items: &[Item]) -> Order {
        Order {
            term,
            descending: self.rng.chance(35),
            nulls_first: self.rng.chance(20).then(|| self.rng.chance(50)),
            by_alias: items.contains(&Item::Term { term, alias: true }) && self.rng.chance(50),
        }
    }
}

pub(in crate::storage::tests::random) fn generate(rng: &mut Rng) -> Query {
    let mut g = Generator { rng, inputs: 1 };
    let from = g.rng.below(TABLES);
    let large = g.rng.large();
    let count = [0, 0, 0, 0, 1, 1, 1, 2, 2, 3][g.rng.below(if large { 9 } else { 10 })];
    let mut joins: Vec<Join> = Vec::new();
    for at in 1..=count {
        let left = joins.iter().any(|join| join.left);
        joins.push(g.join(at, left));
    }
    // Groups and distinct rows are few, so a large case has them less often.
    let shape = g.rng.below(if large { 40 } else { 10 });
    let grouped = shape < 4;
    let distinct = shape == 4;
    let mut group: Vec<Column> = Vec::new();
    if grouped && g.rng.chance(75) {
        for _ in 0..1 + g.rng.below(2) {
            let column = g.any();
            if !group.contains(&column) {
                group.push(column);
            }
        }
    }
    let mut items = Vec::new();
    if grouped {
        for &column in &group {
            if g.rng.chance(75) {
                items.push(Item::Term {
                    term: Term::Column(column),
                    alias: true,
                });
            }
        }
        let aggregates = if group.is_empty() { 1 } else { 0 } + g.rng.below(3);
        for _ in 0..aggregates {
            items.push(Item::Term {
                term: g.aggregate(),
                alias: g.rng.chance(80),
            });
        }
        if items.is_empty() {
            items.push(Item::Term {
                term: Term::Count(None),
                alias: true,
            });
        }
    } else if !distinct && joins.is_empty() && g.rng.chance(12) {
        items.push(Item::Star(None));
    } else {
        let star = !distinct && g.rng.chance(8);
        if star {
            items.push(Item::Star(Some(g.rng.below(g.inputs))));
        }
        for _ in 0..usize::from(!star) + g.rng.below(3) {
            items.push(Item::Term {
                term: Term::Column(g.any()),
                alias: true,
            });
        }
    }
    let filter = g.rng.chance(if large { 10 } else { 30 }).then(|| {
        if large {
            let column = g.any();
            Predicate::Null(Term::Column(column), true)
        } else {
            g.predicate(0, &mut |g| Term::Column(g.any()))
        }
    });
    let grouped = !group.is_empty()
        || items
            .iter()
            .any(|item| matches!(item, Item::Term { term, .. } if term.aggregate()));
    let having = (grouped && g.rng.chance(25)).then(|| {
        g.predicate(0, &mut |g| {
            if !group.is_empty() && g.rng.chance(30) {
                Term::Column(group[g.rng.below(group.len())])
            } else {
                g.aggregate()
            }
        })
    });
    let mut query = Query {
        distinct,
        items,
        from,
        joins,
        filter,
        group,
        having,
        order: Vec::new(),
        window: None,
        numbered: g.rng.chance(20),
        form: None,
    };
    unaliased(&mut g, &mut query);
    order(&mut g, &mut query);
    // Mostly a window where it can cut a tie group.
    let chance = match (query.total(), query.order.is_empty()) {
        (true, _) => 40,
        (false, true) => 45,
        (false, false) => 85,
    };
    if g.rng.chance(chance) {
        let bound = |g: &mut Generator<'_>, values: usize| Operand {
            value: Scalar::Integer(i64::try_from(g.rng.below(values)).unwrap()),
            bound: g.rng.chance(30),
        };
        let mut limit = bound(&mut g, 5);
        if let Scalar::Integer(value) = &mut limit.value
            && !g.rng.chance(4)
        {
            *value += if large { 11 } else { 1 };
        }
        query.window = Some(Window {
            limit,
            offset: g.rng.chance(40).then(|| bound(&mut g, 3)),
            comma: g.rng.chance(30),
        });
    }
    if g.rng.chance(30) {
        form(&mut g, &mut query);
    }
    query
}

fn form(g: &mut Generator<'_>, query: &mut Query) {
    let shapes: Vec<Shape> = Shape::ALL.into_iter().filter(|s| s.fits(query)).collect();
    let shape = shapes[g.rng.below(shapes.len())];
    let mut arm = None;
    if shape == Shape::Compound {
        // The order of a compound can only name its outputs.
        query.order.clear();
        query.window = None;
        if g.rng.chance(60) {
            arm = Some(g.predicate(0, &mut |g| Term::Column(g.any())));
        }
    }
    query.form = Some(Form {
        shape,
        table: g.rng.below(TABLES),
        variant: g.rng.below(60),
        number: g.rng.below(3),
        arm,
    });
}

/// Removes some aliases where the names of the outputs stay different.
fn unaliased(g: &mut Generator<'_>, query: &mut Query) {
    let mut names: Vec<&str> = Vec::new();
    for item in &query.items {
        if let Item::Star(_) = item {
            names.extend(FIELDS.iter().map(|f| f.name));
        }
    }
    let mut calls = Vec::new();
    for item in &mut query.items {
        // The name of an unaliased aggregate is its text, so only one can have it.
        if let Item::Term { term, alias } = item
            && !*alias
            && !matches!(term, Term::Column(_))
        {
            *alias = calls.contains(term);
            calls.push(*term);
        }
        if let Item::Term {
            term: Term::Column(column),
            alias,
        } = item
        {
            let name = FIELDS[column.field].name;
            if !names.contains(&name) && g.rng.chance(40) {
                *alias = false;
                names.push(name);
            }
        }
    }
}

fn order(g: &mut Generator<'_>, query: &mut Query) {
    let grouped = query.grouped();
    let outputs = query.outputs();
    let mut terms: Vec<Term> = Vec::new();
    for _ in 0..g.rng.below(3) {
        let term = if query.distinct {
            outputs[g.rng.below(outputs.len())]
        } else if !grouped {
            Term::Column(g.any())
        } else if !query.group.is_empty() && g.rng.chance(40) {
            Term::Column(query.group[g.rng.below(query.group.len())])
        } else {
            g.aggregate()
        };
        terms.push(term);
    }
    // Mostly a total order.
    // A large result with a partial order is slow to compare.
    let total = if g.rng.large() { 82 } else { 55 };
    if g.rng.chance(total) {
        let needed: Vec<Term> = if grouped {
            query.group.iter().map(|&c| Term::Column(c)).collect()
        } else if query.distinct {
            outputs.clone()
        } else {
            (0..=query.joins.len())
                .map(|input| Term::Column(Column { input, field: ID }))
                .collect()
        };
        for term in needed {
            if !terms.contains(&term) {
                let at = g.rng.below(terms.len() + 1);
                terms.insert(at, term);
            }
        }
    }
    query.order = terms
        .into_iter()
        .map(|term| g.order(term, &query.items))
        .collect();
}
