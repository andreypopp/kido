//! A random query as a typed tree, its SQL text and the plan that the documented
//! rules give it. Nothing here asks the planner.

use std::fmt::Write;

use crate::storage::sql::{Scalar, Statement};

pub(super) mod form;
pub(super) mod generate;

use form::{Form, Shape};

pub(super) const TABLES: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Ty {
    Text,
    Int,
    Real,
    Bool,
    /// Text that holds the id of a row, or of no row.
    Ref,
}

impl Ty {
    pub(super) fn kind(self) -> Ty {
        if self == Ty::Ref { Ty::Text } else { self }
    }

    fn numeric(self) -> bool {
        matches!(self, Ty::Int | Ty::Real)
    }
}

pub(super) struct Field {
    pub name: &'static str,
    pub ty: Ty,
    pub nullable: bool,
}

const fn field(name: &'static str, ty: Ty, nullable: bool) -> Field {
    Field { name, ty, nullable }
}

/// The columns of each table. The first is the primary key.
pub(super) const FIELDS: [Field; 11] = [
    field("id", Ty::Ref, false),
    field("s", Ty::Text, false),
    field("so", Ty::Text, true),
    field("i", Ty::Int, false),
    field("io", Ty::Int, true),
    field("r", Ty::Real, false),
    field("ro", Ty::Real, true),
    field("b", Ty::Bool, false),
    field("bo", Ty::Bool, true),
    field("k", Ty::Ref, false),
    field("ko", Ty::Ref, true),
];

pub(super) const ID: usize = 0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Column {
    pub input: usize,
    pub field: usize,
}

impl Column {
    fn ty(self) -> Ty {
        FIELDS[self.field].ty
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Term {
    Column(Column),
    Count(Option<Column>),
    Sum(Column),
    Average(Column),
    Total(Column),
    Min(Column),
    Max(Column),
}

impl Term {
    /// The type of the values that a comparison of this term takes.
    fn ty(self) -> Ty {
        match self {
            Term::Column(column) | Term::Min(column) | Term::Max(column) => column.ty(),
            Term::Count(_) | Term::Sum(_) | Term::Average(_) | Term::Total(_) => Ty::Int,
        }
    }

    fn aggregate(self) -> bool {
        !matches!(self, Term::Column(_))
    }

    pub(super) fn column(self) -> Option<Column> {
        match self {
            Term::Count(column) => column,
            Term::Column(c)
            | Term::Sum(c)
            | Term::Average(c)
            | Term::Total(c)
            | Term::Min(c)
            | Term::Max(c) => Some(c),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Item {
    Term {
        term: Term,
        alias: bool,
    },
    /// `*` with `None`, else `a0.*`.
    Star(Option<usize>),
}

/// A value of a predicate or a bound, written in the text or bound.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Operand {
    pub value: Scalar,
    pub bound: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Predicate {
    Compare(Term, &'static str, Operand),
    Null(Term, bool),
    In(Term, Vec<Operand>),
    NotIn(Term, Vec<Operand>),
    And(Vec<Predicate>),
    Or(Vec<Predicate>),
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Join {
    pub left: bool,
    pub table: usize,
    /// A column of an earlier input and one of the new input.
    pub prior: Column,
    pub new: Column,
    pub swapped: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Order {
    pub term: Term,
    pub descending: bool,
    pub nulls_first: Option<bool>,
    /// Name the output of this term, if it has one.
    pub by_alias: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Window {
    pub limit: Operand,
    pub offset: Option<Operand>,
    /// `LIMIT offset, count`.
    pub comma: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Query {
    pub distinct: bool,
    pub items: Vec<Item>,
    pub from: usize,
    pub joins: Vec<Join>,
    pub filter: Option<Predicate>,
    pub group: Vec<Column>,
    pub having: Option<Predicate>,
    pub order: Vec<Order>,
    pub window: Option<Window>,
    pub numbered: bool,
    pub form: Option<Form>,
}

/// Why the documented rules give a query to SQLite. A later stage of the planner
/// removes reasons here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Reason {
    /// `DISTINCT` with a term of `ORDER BY` that is not selected.
    DistinctOrder,
    Form(Shape),
    /// An expression, before the stage that runs them.
    Expression,
    /// A JSON subtype that an aggregate kept goes into a JSON function.
    Subtype,
    Parentheses,
    DistinctAggregate,
    CastKey,
    /// A column of a source that no group key decides.
    Undecided,
    /// An `ON` that is more than one equality of columns, or a second `LEFT JOIN`.
    On,
    SameKey,
    /// `SUM`, `AVG` or `TOTAL` of a column that is no number.
    SumKind,
    /// A term of `GROUP BY` or `ORDER BY` that SQLite can read as the number
    /// of a column.
    ConstantTerm,
    Never(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Expected {
    Incremental,
    Sqlite(Reason),
}

impl Query {
    pub(super) fn grouped(&self) -> bool {
        !self.group.is_empty()
            || self
                .items
                .iter()
                .any(|item| matches!(item, Item::Term { term, .. } if term.aggregate()))
    }

    pub(super) fn tables(&self) -> Vec<usize> {
        std::iter::once(self.from)
            .chain(self.joins.iter().map(|join| join.table))
            .collect()
    }

    /// The terms of the select list, with `*` expanded.
    pub(super) fn outputs(&self) -> Vec<Term> {
        let inputs = self.joins.len() + 1;
        let mut terms = Vec::new();
        for item in &self.items {
            match *item {
                Item::Term { term, .. } => terms.push(term),
                Item::Star(only) => {
                    for input in (0..inputs).filter(|&input| only.is_none_or(|one| one == input)) {
                        terms.extend(
                            (0..FIELDS.len()).map(|field| Term::Column(Column { input, field })),
                        );
                    }
                }
            }
        }
        terms
    }

    /// Whether the order decides the place of every row, as the registry design
    /// says under "Choosing the result".
    pub(super) fn total(&self) -> bool {
        if self
            .form
            .as_ref()
            .is_some_and(|f| !f.shape.keeps_rows_apart())
        {
            return false;
        }
        let ordered = |column| self.order.iter().any(|o| o.term == Term::Column(column));
        let key = |input| Column { input, field: ID };
        if self.grouped() {
            return self.group.iter().all(|&column| ordered(column));
        }
        if self.distinct {
            let outputs = self.outputs();
            return self.order.iter().all(|o| outputs.contains(&o.term))
                && outputs
                    .iter()
                    .all(|&term| matches!(term, Term::Column(c) if ordered(c)));
        }
        if let [join] = self.joins.as_slice() {
            let (left, right) = (key(0), key(1));
            return (ordered(left) && (ordered(right) || join.new == right))
                || (!join.left && ordered(right) && join.prior == left);
        }
        (0..=self.joins.len()).all(|input| ordered(key(input)))
    }

    pub(super) fn expected(&self) -> Expected {
        if let Some(form) = &self.form
            && !form.planned()
        {
            Expected::Sqlite(Reason::Form(form.shape))
        } else if self.distinct && {
            let outputs = self.outputs();
            self.order.iter().any(|o| !outputs.contains(&o.term))
        } {
            Expected::Sqlite(Reason::DistinctOrder)
        } else {
            Expected::Incremental
        }
    }

    fn star(&self) -> bool {
        self.items.contains(&Item::Star(None))
    }

    /// The tables that the statement reads.
    pub(super) fn reads(&self) -> Vec<usize> {
        let mut tables = self.tables();
        tables.extend(self.form.as_ref().and_then(Form::reads));
        tables
    }

    /// For a compound query, whether it is a `UNION ALL`.
    pub(super) fn compound_all(&self) -> Option<bool> {
        let form = self.form.as_ref()?;
        (form.shape == Shape::Compound).then_some(form.variant % 4 == 1)
    }

    /// The number of the columns that `identity` adds to `full`.
    pub(super) fn hidden_count(&self) -> usize {
        self.source_order().len()
            + self.hidden().len()
            + usize::from(self.compound_all() == Some(true))
    }

    /// The columns of `ORDER BY` of a limited derived table, and whether each is
    /// descending: a projection over it has them before the primary keys.
    fn source_order(&self) -> &'static [(&'static str, bool)] {
        let limited = self
            .form
            .as_ref()
            .is_some_and(|f| f.shape == Shape::Derived && f.variant % 3 == 2);
        if limited && !self.total() && !self.grouped() && !self.distinct {
            &[("io", true), ("s", false)]
        } else {
            &[]
        }
    }

    /// The statement of the watch.
    pub(super) fn statement(&self) -> Statement {
        let mut text = Text::new(self);
        text.body(false);
        if let Some(window) = &self.window {
            let limit = &window.limit;
            text.sql.push_str(" LIMIT ");
            match &window.offset {
                Some(offset) if window.comma => {
                    text.operand(offset);
                    text.sql.push_str(", ");
                    text.operand(limit);
                }
                offset => {
                    text.operand(limit);
                    if let Some(offset) = offset {
                        text.sql.push_str(" OFFSET ");
                        text.operand(offset);
                    }
                }
            }
        }
        text.finish()
    }

    /// The columns that tell tied rows of a plan apart, as the registry design
    /// says under "Tied rows". The outputs of `DISTINCT` are its cells.
    pub(super) fn hidden(&self) -> Vec<Column> {
        // A total order has no hidden term: its values and the cells are the row.
        // Equal rows of a compound are one, but for `UNION ALL`.
        if self.total() || self.compound_all() == Some(false) {
            Vec::new()
        } else if self.grouped() {
            self.group.clone()
        } else if self.distinct {
            Vec::new()
        } else {
            let outer = self
                .form
                .as_ref()
                .is_some_and(|f| f.shape == Shape::OuterJoin);
            (0..=self.joins.len() + usize::from(outer))
                .map(|input| Column { input, field: ID })
                .collect()
        }
    }

    /// `full` with the hidden values after the values of ORDER BY. Only for a
    /// query without a form.
    pub(super) fn identity(&self) -> Statement {
        let mut text = Text::new(self);
        text.hidden = true;
        text.body(true);
        text.finish()
    }

    /// The statement without the window, with the values of ORDER BY as more
    /// columns at the end.
    pub(super) fn full(&self) -> Statement {
        let mut text = Text::new(self);
        text.body(true);
        text.finish()
    }
}

struct Text<'a> {
    query: &'a Query,
    sql: String,
    params: Vec<Scalar>,
    hidden: bool,
    /// The number of the arm of a `UNION ALL` that is written, as a hidden term.
    arm: Option<usize>,
}

impl<'a> Text<'a> {
    fn new(query: &'a Query) -> Self {
        Self {
            query,
            sql: String::new(),
            params: Vec::new(),
            hidden: false,
            arm: None,
        }
    }

    fn finish(self) -> Statement {
        Statement {
            sql: self.sql,
            params: self.params,
        }
    }

    fn column(&mut self, column: Column) {
        let name = FIELDS[column.field].name;
        write!(self.sql, "a{}.{name}", column.input).unwrap();
    }

    fn term(&mut self, term: Term) {
        let name = match term {
            Term::Column(column) => return self.column(column),
            Term::Count(None) => return self.sql.push_str("COUNT(*)"),
            Term::Count(_) => "COUNT",
            Term::Sum(_) => "SUM",
            Term::Average(_) => "AVG",
            Term::Total(_) => "TOTAL",
            Term::Min(_) => "MIN",
            Term::Max(_) => "MAX",
        };
        self.sql.push_str(name);
        self.sql.push('(');
        self.column(term.column().unwrap());
        self.sql.push(')');
    }

    /// The name of the output that holds `term` under an alias.
    fn alias_of(&self, term: Term) -> Option<usize> {
        self.query
            .items
            .iter()
            .position(|item| *item == Item::Term { term, alias: true })
    }

    fn operand(&mut self, operand: &Operand) {
        if operand.bound {
            self.params.push(operand.value.clone());
            if self.query.numbered {
                write!(self.sql, "${}", self.params.len()).unwrap();
            } else {
                self.sql.push('?');
            }
            return;
        }
        match &operand.value {
            Scalar::Null => self.sql.push_str("NULL"),
            Scalar::Boolean(value) => self.sql.push_str(if *value { "TRUE" } else { "FALSE" }),
            Scalar::Integer(value) => write!(self.sql, "{value}").unwrap(),
            Scalar::Real(value) => write!(self.sql, "{value:?}").unwrap(),
            Scalar::Text(value) => write!(self.sql, "'{}'", value.replace('\'', "''")).unwrap(),
        }
    }

    fn predicate(&mut self, predicate: &Predicate) {
        match predicate {
            Predicate::Compare(term, op, operand) => {
                self.term(*term);
                write!(self.sql, " {op} ").unwrap();
                self.operand(operand);
            }
            Predicate::Null(term, negated) => {
                self.term(*term);
                self.sql
                    .push_str(if *negated { " IS NOT NULL" } else { " IS NULL" });
            }
            Predicate::In(term, operands) | Predicate::NotIn(term, operands) => {
                self.term(*term);
                let not = matches!(predicate, Predicate::NotIn(..));
                self.sql.push_str(if not { " NOT IN (" } else { " IN (" });
                for (at, operand) in operands.iter().enumerate() {
                    if at > 0 {
                        self.sql.push_str(", ");
                    }
                    self.operand(operand);
                }
                self.sql.push(')');
            }
            Predicate::And(terms) | Predicate::Or(terms) => {
                let word = if matches!(predicate, Predicate::And(_)) {
                    " AND "
                } else {
                    " OR "
                };
                self.sql.push('(');
                for (at, term) in terms.iter().enumerate() {
                    if at > 0 {
                        self.sql.push_str(word);
                    }
                    self.predicate(term);
                }
                self.sql.push(')');
            }
        }
    }

    fn head(&mut self, keys: bool, filter: Option<&Predicate>) {
        let query = self.query;
        self.sql.push_str("SELECT ");
        if query.distinct {
            self.sql.push_str("DISTINCT ");
        }
        for (at, item) in query.items.iter().enumerate() {
            if at > 0 {
                self.sql.push_str(", ");
            }
            match *item {
                Item::Star(None) => self.sql.push('*'),
                Item::Star(Some(input)) => write!(self.sql, "a{input}.*").unwrap(),
                Item::Term { term, alias } => {
                    self.term(term);
                    if alias {
                        write!(self.sql, " AS x{at}").unwrap();
                    }
                }
            }
        }
        self.item();
        if keys {
            for (at, order) in query.order.iter().enumerate() {
                self.sql.push_str(", ");
                self.term(order.term);
                write!(self.sql, " AS o{at}").unwrap();
            }
        }
        if self.hidden {
            let source = query.source_order();
            for (at, (name, _)) in source.iter().enumerate() {
                write!(self.sql, ", a0.{name} AS h{at}").unwrap();
            }
            for (at, column) in (source.len()..).zip(query.hidden()) {
                self.sql.push_str(", ");
                self.column(column);
                write!(self.sql, " AS h{at}").unwrap();
            }
            if let Some(arm) = self.arm {
                write!(self.sql, ", {arm} AS h{}", query.hidden().len()).unwrap();
            }
        }
        self.sql.push_str(" FROM ");
        self.source();
        self.sql.push_str(" AS a0");
        for (at, join) in query.joins.iter().enumerate() {
            let word = if join.left { " LEFT JOIN" } else { " JOIN" };
            write!(self.sql, "{word} \"s{}.t\" AS a{} ON ", join.table, at + 1).unwrap();
            let (first, second) = if join.swapped {
                (join.new, join.prior)
            } else {
                (join.prior, join.new)
            };
            self.column(first);
            self.sql.push_str(" = ");
            self.column(second);
        }
        self.join_form();
        let condition = self.condition();
        if let Some(filter) = filter {
            self.sql.push_str(" WHERE ");
            self.predicate(filter);
        }
        if let Some(condition) = condition {
            self.sql
                .push_str(if filter.is_some() { " AND " } else { " WHERE " });
            self.sql.push_str(&condition);
        }
        for (at, &column) in query.group.iter().enumerate() {
            self.sql.push_str(if at == 0 { " GROUP BY " } else { ", " });
            self.column(column);
        }
        if let Some(having) = &query.having {
            self.sql.push_str(" HAVING ");
            self.predicate(having);
        }
        for (at, order) in query.order.iter().enumerate() {
            self.sql.push_str(if at == 0 { " ORDER BY " } else { ", " });
            match self.alias_of(order.term).filter(|_| order.by_alias) {
                Some(alias) => write!(self.sql, "x{alias}").unwrap(),
                None => self.term(order.term),
            }
            if order.descending {
                self.sql.push_str(" DESC");
            }
            if let Some(first) = order.nulls_first {
                self.sql
                    .push_str(if first { " NULLS FIRST" } else { " NULLS LAST" });
            }
        }
        // The one place of a tied row: the hidden terms, ascending.
        // A compound has one ORDER BY, after its last arm.
        if self.hidden && !query.total() && query.compound_all().is_none() {
            let names = if query.distinct {
                (1..=query.outputs().len())
                    .map(|at| at.to_string())
                    .collect()
            } else {
                let source = query.source_order();
                (0..query.hidden_count())
                    .map(|at| match source.get(at) {
                        Some((_, true)) => format!("h{at} DESC"),
                        _ => format!("h{at}"),
                    })
                    .collect::<Vec<_>>()
            };
            for (at, name) in names.iter().enumerate() {
                let first = at == 0 && query.order.is_empty();
                self.sql.push_str(if first { " ORDER BY " } else { ", " });
                self.sql.push_str(name);
            }
        }
    }
}
