//! Names, parameters, kinds and the proof of a total order, from a query block
//! to logical nodes.

use std::collections::{BTreeMap, BTreeSet};

use super::logical::{Fold, Guard, Metric, Node, Plan, Program, Sink, SortColumn};
use super::scalar::{ALIAS, Affinity, Input};
use super::syntax::{self, Bounds, Id, Item, Kind as Syntax, Literal, Name, Query, Token};
use super::{
    Atom, Column, ColumnSpec, Comparison, Extreme, JoinKind, Kind, Operand, ParameterKind,
    Predicate, Source, SourceSpec, Test, Window, WindowValue,
};

/// What an output, order, group or HAVING term reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Expr {
    Column(Column),
    /// `COUNT(*)`.
    Rows,
    /// An aggregate, as its position in [`Resolver::aggregates`].
    Metric(usize),
    /// An expression that SQLite computes.
    Computed(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Function {
    Count,
    Distinct,
    Sum,
    Average,
    Total,
    Extreme(Extreme),
}

/// Where the program of an expression runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Place {
    /// With the rows of one source.
    Scan(usize),
    /// In the condition of the join that adds this source.
    On(usize),
    Joined,
    /// After the aggregate.
    Grouped,
}

/// A text for SQLite and what it reads.
#[derive(Debug, Default)]
struct Text {
    text: String,
    /// The parameters of its marks, in their order.
    marks: Vec<usize>,
    inputs: Vec<(Input, Expr)>,
}

impl Text {
    fn push(&mut self, other: Text) {
        self.text.push_str(&other.text);
        self.marks.extend(other.marks);
        for input in other.inputs {
            if !self.inputs.iter().any(|old| old.0 == input.0) {
                self.inputs.push(input);
            }
        }
    }

    /// Whether SQLite reads both as the same expression.
    fn same(&self, other: &Self) -> bool {
        let (Some(a), Some(b)) = (syntax::lex(&self.text), syntax::lex(&other.text)) else {
            return false;
        };
        // The texts of the tokens: two tokens can be equal and SQLite still
        // read two values.
        self.marks == other.marks
            && a.len() == b.len()
            && a.iter().zip(&b).all(|((a, at), (_, other_at))| {
                let (Some(one), Some(two)) = (
                    self.text.get(at.start..at.end),
                    other.text.get(other_at.start..other_at.end),
                ) else {
                    return false;
                };
                match a {
                    Token::Word(_) | Token::Quoted(_) => one.eq_ignore_ascii_case(two),
                    _ => one == two,
                }
            })
    }
}

#[derive(Debug)]
struct Computed {
    place: Place,
    text: Text,
    guard: Guard,
}

#[derive(Debug)]
struct JoinSpec {
    kind: JoinKind,
    /// A column of an earlier source and one of the joined source.
    key: Option<(Column, Column)>,
    equal: Vec<(Column, Column)>,
    terms: Vec<Condition>,
    /// The terms of `ON` that filter the joined source of a `LEFT JOIN`.
    inputs: Vec<Condition>,
    /// The `LEFT JOIN` has no other condition than one equality.
    single: bool,
}

type Condition = Predicate<Atom<Expr, Operand>>;

/// A condition of WHERE, HAVING or ON.
#[derive(Debug)]
enum Term {
    /// The engine tests it.
    Fast(Condition),
    /// A program tests it.
    Text(Text),
}

impl Term {
    /// The sources that it reads.
    fn sources(&self) -> BTreeSet<usize> {
        fn atoms(condition: &Condition, sources: &mut BTreeSet<usize>) {
            match condition {
                Predicate::Atom(atom) => {
                    if let Expr::Column(column) = atom.column {
                        sources.insert(column.source);
                    }
                }
                Predicate::And(terms) | Predicate::Or(terms) => {
                    for term in terms {
                        atoms(term, sources);
                    }
                }
            }
        }
        let mut sources = BTreeSet::new();
        match self {
            Self::Fast(condition) => atoms(condition, &mut sources),
            Self::Text(text) => {
                sources.extend(text.inputs.iter().filter_map(|input| match input.1 {
                    Expr::Column(column) => Some(column.source),
                    _ => None,
                }))
            }
        }
        sources
    }
}

/// Whether rows of each source can be NULL because a join found no match.
fn padding(kinds: impl Iterator<Item = JoinKind>) -> Vec<bool> {
    let mut padded = vec![false];
    for kind in kinds {
        if matches!(kind, JoinKind::Right | JoinKind::Full) {
            padded.fill(true);
        }
        padded.push(matches!(kind, JoinKind::Left | JoinKind::Full));
    }
    padded
}

fn full(joins: &[JoinSpec]) -> bool {
    joins
        .iter()
        .any(|join| matches!(join.kind, JoinKind::Right | JoinKind::Full))
}

/// Which sources have one row for each value of the given columns.
/// `equal` are the equalities that hold in every row.
fn decided(
    scopes: &Scopes<'_>,
    joins: &[JoinSpec],
    equal: &[(Column, Column)],
    given: &[Column],
) -> Vec<bool> {
    let primary = |column: Column| {
        scopes
            .0
            .get(column.source)
            .is_some_and(|scope| scope.spec.primary_key == column.index)
    };
    let mut decided: Vec<bool> = (0..scopes.0.len())
        .map(|source| {
            given
                .iter()
                .any(|&column| column.source == source && primary(column))
        })
        .collect();
    if full(joins) {
        return decided;
    }
    // Each equality as the column that decides and the one that it decides.
    let mut facts: Vec<(Column, Column)> =
        equal.iter().flat_map(|&(a, b)| [(a, b), (b, a)]).collect();
    facts.extend(
        joins
            .iter()
            .filter(|join| join.kind == JoinKind::Left && join.single)
            .filter_map(|join| join.key),
    );
    loop {
        let mut changed = false;
        for &(from, to) in &facts {
            if primary(to)
                && (given.contains(&from) || decided.get(from.source) == Some(&true))
                && let Some(decided) = decided.get_mut(to.source)
                && !*decided
            {
                *decided = true;
                changed = true;
            }
        }
        if !changed {
            return decided;
        }
    }
}

const INTEGER: Kind = Kind::Integer;

fn numeric(kind: Kind) -> bool {
    matches!(kind, Kind::Integer | Kind::Real)
}

fn affinity(kind: Kind) -> Affinity {
    match kind {
        Kind::Text => Affinity::Text,
        Kind::Bool | Kind::Integer => Affinity::Integer,
        Kind::Real => Affinity::Real,
    }
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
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
            .filter(|(_, spec)| spec.name.is(table.name));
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

/// The node without the collations around it, and their names.
fn uncollated<'a>(query: &Query<'a>, mut id: Id) -> Option<(Id, Vec<&'a str>)> {
    let mut names = Vec::new();
    loop {
        let node = query.nodes.get(id)?;
        let Syntax::Collate(name) = node.kind else {
            return Some((id, names));
        };
        names.push(name);
        id = *node.args.first()?;
    }
}

/// Whether `test` is true of the node or of one below it.
fn any(query: &Query<'_>, id: Id, test: &impl Fn(&syntax::Node<'_>) -> bool) -> bool {
    query
        .nodes
        .get(id)
        .is_some_and(|node| test(node) || node.args.iter().any(|&arg| any(query, arg, test)))
}

fn collated(query: &Query<'_>, id: Id) -> bool {
    any(query, id, &|node| matches!(node.kind, Syntax::Collate(_)))
}

fn aggregates(query: &Query<'_>, id: Id) -> bool {
    any(query, id, &|node| {
        aggregate_call(&node.kind, node.args.len())
    })
}

/// The aggregate of a call, if it is one.
fn function(name: &str, arguments: usize) -> Option<Function> {
    let is = |other: &str| name.eq_ignore_ascii_case(other);
    Some(if is("count") {
        Function::Count
    } else if is("sum") {
        Function::Sum
    } else if is("avg") {
        Function::Average
    } else if is("total") {
        Function::Total
    } else if is("min") && arguments == 1 {
        Function::Extreme(Extreme::Min)
    } else if is("max") && arguments == 1 {
        Function::Extreme(Extreme::Max)
    } else {
        return None;
    })
}

fn aggregate_call(kind: &Syntax<'_>, arguments: usize) -> bool {
    let &Syntax::Call {
        name, filter, star, ..
    } = kind
    else {
        return false;
    };
    let arguments = arguments.saturating_sub(usize::from(filter));
    function(name, arguments.saturating_add(usize::from(star))).is_some()
}

#[derive(Debug)]
struct Resolver<'a, 'q> {
    sql: &'a str,
    query: &'q Query<'a>,
    scopes: Scopes<'a>,
    joins: Vec<JoinSpec>,
    padded: Vec<bool>,
    /// The equalities of columns that hold in every row.
    equal: Vec<(Column, Column)>,
    /// The terms of WHERE that run after all joins.
    late: Vec<(Column, Column)>,
    /// The explicit aliases of the output.
    aliases: Vec<(&'a str, Id)>,
    /// The parameter of the mark at each byte.
    marks: BTreeMap<usize, usize>,
    params: &'a [ParameterKind],
    /// TRUE and FALSE name a column or an alias.
    shadowed: [bool; 2],
    /// The group keys: the written ones, then those that they decide.
    group: Vec<Expr>,
    /// Which sources have one row for each group.
    decided: Vec<bool>,
    aggregates: Vec<(Function, Expr)>,
    computed: Vec<Computed>,
    /// The filter of each program.
    filters: BTreeMap<Place, Text>,
}

impl<'a> Resolver<'a, '_> {
    fn node(&self, id: Id) -> Option<&syntax::Node<'a>> {
        self.query.nodes.get(id)
    }

    fn alias(&self, name: Name<'_>) -> Option<Id> {
        name.qualifier.is_none().then_some(())?;
        self.aliases
            .iter()
            .find(|alias| alias.0.eq_ignore_ascii_case(name.name))
            .map(|alias| alias.1)
    }

    /// Whether a column has this name. An ambiguous one does too.
    fn names_column(&self, name: Name<'_>) -> bool {
        hidden(name.name) || name.qualifier.is_some() || self.scopes.has_column(name.name)
    }

    /// Whether the node names a column, through aliases and parentheses.
    fn column(&mut self, id: Id) -> Option<Column> {
        let Syntax::Column(name) = self.node(id)?.kind else {
            return None;
        };
        if self.names_column(name) {
            return self.scopes.column(name);
        }
        let alias = self.alias(name)?;
        let Syntax::Column(name) = self.node(alias)?.kind else {
            return None;
        };
        self.scopes.column(name)
    }

    fn primary_key(&self, column: Column) -> bool {
        self.scopes
            .0
            .get(column.source)
            .is_some_and(|scope| scope.spec.primary_key == column.index)
    }

    /// Whether the column has one value in each group.
    fn keyed(&mut self, column: Column) -> Option<Expr> {
        let expr = Expr::Column(column);
        if !self.group.contains(&expr) {
            if self.decided.get(column.source) != Some(&true) {
                return None;
            }
            self.group.push(expr);
        }
        Some(expr)
    }

    /// Which sources the written group keys decide.
    fn decide(&mut self) {
        let keys: Vec<Column> = self
            .group
            .iter()
            .filter_map(|&key| match key {
                Expr::Column(column) => Some(column),
                _ => None,
            })
            .collect();
        self.decided = decided(&self.scopes, &self.joins, &self.equal, &keys);
    }

    fn intern(&mut self, place: Place, text: Text) -> usize {
        let found = self
            .computed
            .iter()
            .position(|old| old.place == place && old.text.same(&text));
        found.unwrap_or_else(|| {
            self.computed.push(Computed {
                place,
                text,
                guard: Guard::default(),
            });
            self.computed.len().saturating_sub(1)
        })
    }

    fn guard(&mut self, expr: Expr, set: impl Fn(&mut Guard)) {
        if let Expr::Computed(id) = expr
            && let Some(computed) = self.computed.get_mut(id)
        {
            set(&mut computed.guard);
        }
    }

    fn input(&mut self, expr: Expr) -> Option<Text> {
        let (alias, name, affinity) = match expr {
            Expr::Column(column) => {
                let spec = self.scopes.spec(column)?;
                let scope = self.scopes.0.get(column.source)?;
                (
                    scope.name.to_owned(),
                    spec.name.clone(),
                    affinity(spec.kind),
                )
            }
            expr => {
                let at = match expr {
                    Expr::Computed(at) => at.checked_mul(3)?,
                    Expr::Metric(at) => at.checked_mul(3)?.checked_add(1)?,
                    _ => 2,
                };
                (ALIAS.to_owned(), format!("v{at}"), Affinity::None)
            }
        };
        Some(Text {
            text: format!("{}.{}", quote(&alias), quote(&name)),
            marks: Vec::new(),
            inputs: vec![(
                Input {
                    alias,
                    name,
                    affinity,
                },
                expr,
            )],
        })
    }

    /// The text of the node for SQLite, without parentheses around it.
    /// `grouped` reads groups; `alias` allows names of the output.
    fn render(&mut self, id: Id, grouped: bool, alias: bool) -> Option<Text> {
        let node = self.node(id)?;
        if node.height > syntax::MAX_COMPUTED {
            return None;
        }
        let (kind, span, args) = (node.kind, node.span, node.args.clone());
        match kind {
            Syntax::Column(name) => {
                if !self.names_column(name) {
                    let target = self.alias(name).filter(|_| alias)?;
                    let mut text = self.render(target, grouped, false)?;
                    text.text = format!("({})", text.text);
                    return Some(text);
                }
                let column = self.scopes.column(name)?;
                let expr = if grouped {
                    self.keyed(column)?
                } else {
                    Expr::Column(column)
                };
                return self.input(expr);
            }
            Syntax::Literal(Literal::Bool(value))
                if self.shadowed.get(usize::from(value)) != Some(&false) =>
            {
                return None;
            }
            _ => {}
        }
        if aggregate_call(&kind, args.len()) {
            if !grouped {
                return None;
            }
            let expr = self.aggregate(id)?;
            return self.input(expr);
        }
        // SQLite's `x IS TRUE` is no comparison, so no key replaces a literal.
        if grouped
            && !matches!(kind, Syntax::Literal(_))
            && let Some(key) = self.computed_key(id, alias)
        {
            // The key has the affinity of its cast, which an input does not.
            if matches!(kind, Syntax::Cast) {
                return None;
            }
            return self.input(key);
        }
        let mut text = Text::default();
        if matches!(kind, Syntax::Literal(Literal::Marker)) {
            text.marks.push(*self.marks.get(&span.start)?);
        }
        let mut at = span.start;
        for arg in args {
            let node = self.node(arg)?;
            let (inner, outer) = (node.span, node.outer);
            text.text.push_str(self.sql.get(at..inner.start)?);
            text.push(self.render(arg, grouped, alias)?);
            text.text.push_str(self.sql.get(inner.end..outer.end)?);
            at = outer.end;
        }
        text.text.push_str(self.sql.get(at..span.end)?);
        Some(text)
    }

    /// The computed group key that the node is equal to.
    fn computed_key(&mut self, id: Id, alias: bool) -> Option<Expr> {
        if !self
            .group
            .iter()
            .any(|key| matches!(key, Expr::Computed(_)))
            || aggregates(self.query, id)
        {
            return None;
        }
        let text = self.render(id, false, alias)?;
        self.group.iter().copied().find(|&key| {
            matches!(key, Expr::Computed(at)
                if self.computed.get(at).is_some_and(|key| key.text.same(&text)))
        })
    }

    fn aggregate(&mut self, id: Id) -> Option<Expr> {
        let node = self.node(id)?;
        let &Syntax::Call {
            name,
            distinct,
            star,
            filter,
        } = &node.kind
        else {
            return None;
        };
        let mut args = node.args.clone();
        let filter = if filter { Some(args.pop()?) } else { None };
        let mut function = function(name, args.len().saturating_add(usize::from(star)))?;
        if distinct {
            (function == Function::Count && !star).then_some(())?;
            function = Function::Distinct;
        }
        let argument = match args.as_slice() {
            [] if star && function == Function::Count => None,
            &[argument] => {
                if collated(self.query, argument) {
                    return None;
                }
                Some(argument)
            }
            _ => return None,
        };
        // `COUNT` of a value that is never NULL counts the rows.
        let rows = function == Function::Count
            && argument.is_none_or(|argument| {
                matches!(
                    self.node(argument).map(|node| node.kind),
                    Some(Syntax::Literal(
                        Literal::Integer(_) | Literal::Real(_) | Literal::Text(_)
                    ))
                )
            });
        let argument = if let Some(filter) = filter {
            let value = match argument {
                _ if rows => Text {
                    text: "1".to_owned(),
                    ..Text::default()
                },
                Some(argument) => self.render(argument, false, true)?,
                None => return None,
            };
            let mut condition = self.render(filter, false, true)?;
            let mut text = Text {
                text: format!("CASE WHEN ({}) THEN (", condition.text),
                ..Text::default()
            };
            condition.text.clear();
            text.push(condition);
            text.push(value);
            text.text.push_str(") END");
            Some(self.scan(text))
        } else if rows {
            None
        } else {
            Some(self.term(argument?, false, true)?)
        };
        let expr = match argument {
            None => return Some(Expr::Rows),
            Some(mut argument) => {
                let kind = match argument {
                    Expr::Column(column) => Some(self.scopes.spec(column)?.kind),
                    _ => None,
                };
                match function {
                    Function::Sum | Function::Average | Function::Total => {
                        if !kind.is_none_or(numeric) {
                            return None;
                        }
                    }
                    Function::Extreme(_) => {
                        // SQLite gives an integer for the extreme of a Bool.
                        if kind == Some(Kind::Bool) {
                            let text = self.input(argument)?;
                            argument = self.scan(text);
                        }
                        self.guard(argument, |guard| guard.extreme = true);
                    }
                    Function::Distinct => self.guard(argument, |guard| guard.equal = true),
                    Function::Count => {}
                }
                (function, argument)
            }
        };
        let at = self
            .aggregates
            .iter()
            .position(|&old| old == expr)
            .unwrap_or_else(|| {
                self.aggregates.push(expr);
                self.aggregates.len().saturating_sub(1)
            });
        Some(Expr::Metric(at))
    }

    /// A computed expression of the rows.
    fn scan(&mut self, text: Text) -> Expr {
        let mut sources = text.inputs.iter().filter_map(|input| match input.1 {
            Expr::Column(column) => Some(column.source),
            _ => None,
        });
        // A constant belongs to the first source.
        let source = sources.next().unwrap_or(0);
        let padded = self.padded.get(source) != Some(&false);
        let place = if padded || sources.any(|other| other != source) {
            Place::Joined
        } else {
            Place::Scan(source)
        };
        Expr::Computed(self.intern(place, text))
    }

    /// What a whole expression reads.
    fn term(&mut self, id: Id, grouped: bool, alias: bool) -> Option<Expr> {
        let node = self.node(id)?;
        let (kind, arguments) = (node.kind, node.args.len());
        if let Syntax::Column(name) = kind {
            if !self.names_column(name) {
                let target = self.alias(name).filter(|_| alias)?;
                return self.term(target, grouped, false);
            }
            let column = self.scopes.column(name)?;
            return if grouped {
                self.keyed(column)
            } else {
                Some(Expr::Column(column))
            };
        }
        if aggregate_call(&kind, arguments) {
            return if grouped { self.aggregate(id) } else { None };
        }
        if grouped && let Some(key) = self.computed_key(id, alias) {
            return Some(key);
        }
        let text = self.render(id, grouped, alias)?;
        Some(if grouped {
            Expr::Computed(self.intern(Place::Grouped, text))
        } else {
            self.scan(text)
        })
    }

    /// The kind that a simple condition compares with.
    fn kind(&self, expr: Expr) -> Option<Kind> {
        match expr {
            Expr::Column(column) => Some(self.scopes.spec(column)?.kind),
            Expr::Rows => Some(INTEGER),
            Expr::Metric(at) => match self.aggregates.get(at)? {
                (Function::Extreme(_), Expr::Column(column)) => {
                    Some(self.scopes.spec(*column)?.kind)
                }
                (Function::Extreme(_), _) => None,
                _ => Some(INTEGER),
            },
            Expr::Computed(_) => None,
        }
    }

    fn operand(&self, id: Id, kind: Kind) -> Option<Operand> {
        let node = self.node(id)?;
        let Syntax::Literal(literal) = node.kind else {
            return None;
        };
        match literal {
            Literal::Null => Some(Operand::Null),
            Literal::Integer(value) => numeric(kind).then_some(Operand::Integer(value)),
            Literal::Real(value) => numeric(kind).then_some(Operand::Real(value)),
            Literal::Text(value) => {
                (kind == Kind::Text).then(|| Operand::Text(value.replace("''", "'")))
            }
            Literal::Bool(value) => (self.shadowed.get(usize::from(value)) == Some(&false)
                && kind == Kind::Bool)
                .then_some(Operand::Bool(value)),
            Literal::Marker => {
                let index = *self.marks.get(&node.span.start)?;
                match (self.params.get(index)?, kind) {
                    (ParameterKind::Null, _) => Some(Operand::Null),
                    (ParameterKind::Text, Kind::Text) | (ParameterKind::Bool, Kind::Bool) => {
                        Some(Operand::Parameter(index))
                    }
                    (ParameterKind::Integer | ParameterKind::Real, _) if numeric(kind) => {
                        Some(Operand::Parameter(index))
                    }
                    _ => None,
                }
            }
        }
    }

    /// The condition that the engine can test itself. `subject` reads what it
    /// compares.
    fn fast<C>(
        &mut self,
        id: Id,
        subject: &mut impl FnMut(&mut Self, Id) -> Option<(C, Kind)>,
    ) -> Option<Predicate<Atom<C, Operand>>> {
        let node = self.node(id)?;
        let (kind, args) = (node.kind, node.args.clone());
        let test = match kind {
            Syntax::And | Syntax::Or => {
                let mut terms = Vec::with_capacity(args.len());
                for arg in args {
                    terms.push(self.fast(arg, subject)?);
                }
                return Some(if matches!(kind, Syntax::And) {
                    Predicate::And(terms)
                } else {
                    Predicate::Or(terms)
                });
            }
            Syntax::Compare(_) | Syntax::IsNull { .. } | Syntax::In { negated: false } => kind,
            _ => return None,
        };
        let (&first, rest) = args.split_first()?;
        let (column, kind) = subject(self, first)?;
        let test = match (test, rest) {
            (Syntax::Compare(op), &[value]) => Test::Compare(op, self.operand(value, kind)?),
            (Syntax::IsNull { negated }, &[]) => Test::Null { negated },
            (Syntax::In { .. }, values) => Test::In(
                values
                    .iter()
                    .map(|&value| self.operand(value, kind))
                    .collect::<Option<_>>()?,
            ),
            _ => return None,
        };
        Some(Predicate::Atom(Atom { column, test }))
    }

    /// The terms that AND joins at the top.
    fn conjuncts(&self, root: Id, terms: &mut Vec<Id>) -> Option<()> {
        let node = self.node(root)?;
        if matches!(node.kind, Syntax::And) {
            for &arg in &node.args {
                self.conjuncts(arg, terms)?;
            }
        } else {
            terms.push(root);
        }
        Some(())
    }

    fn condition(&mut self, id: Id, grouped: bool) -> Option<Term> {
        let simple = self.fast(id, &mut |resolver, id| {
            let expr = if let Some(column) = resolver.column(id) {
                if grouped {
                    resolver.keyed(column)?
                } else {
                    Expr::Column(column)
                }
            } else if grouped {
                let node = resolver.node(id)?;
                let target = match node.kind {
                    Syntax::Column(name) => resolver.alias(name)?,
                    _ => id,
                };
                let node = resolver.node(target)?;
                if !aggregate_call(&node.kind, node.args.len()) {
                    return None;
                }
                resolver.aggregate(target)?
            } else {
                return None;
            };
            Some((expr, resolver.kind(expr)?))
        });
        if let Some(simple) = simple {
            return Some(Term::Fast(simple));
        }
        Some(Term::Text(self.text(id, grouped)?))
    }

    /// The text of a term for a filter.
    fn text(&mut self, id: Id, grouped: bool) -> Option<Text> {
        let mut text = self.render(id, grouped, true)?;
        text.text = format!("({})", text.text);
        Some(text)
    }

    /// Adds a term to the filter of the program of a place.
    fn filter(&mut self, place: Place, text: Text) {
        let filter = self.filters.entry(place).or_default();
        if !filter.text.is_empty() {
            filter.text.push_str(" AND ");
        }
        filter.push(text);
    }

    /// The two columns of different sources that a term makes equal, the
    /// earlier source first, if the engine can compare them.
    fn equality(&mut self, id: Id) -> Option<(Column, Column)> {
        let node = self.node(id)?;
        let (Syntax::Compare(Comparison::Equal), &[left, right]) = (node.kind, &node.args[..])
        else {
            return None;
        };
        let (left, right) = (self.column(left)?, self.column(right)?);
        if left.source == right.source
            || self.scopes.spec(left)?.kind != self.scopes.spec(right)?.kind
        {
            return None;
        }
        Some(if left.source < right.source {
            (left, right)
        } else {
            (right, left)
        })
    }

    /// The conditions of each join, then those of WHERE that the engine tests;
    /// the others go to the filters of the programs.
    fn joined(&mut self) -> Option<Vec<Condition>> {
        let full = full(&self.joins);
        // The terms of WHERE, which without a RIGHT or FULL JOIN include those
        // of each inner join.
        let mut pool = Vec::new();
        for (at, join) in self.query.joins.iter().enumerate() {
            let Some(on) = join.on else {
                continue;
            };
            let new = at.checked_add(1)?;
            // An alias of the output is no name here, and no aggregate runs.
            if aggregates(self.query, on)
                || any(
                    self.query,
                    on,
                    &|node| matches!(node.kind, Syntax::Column(name) if !self.names_column(name)),
                )
            {
                return None;
            }
            let mut terms = Vec::new();
            self.conjuncts(on, &mut terms)?;
            if join.kind == JoinKind::Inner && !full {
                pool.extend(terms);
                continue;
            }
            self.outer(new, join.kind, &terms)?;
        }
        if let Some(filter) = self.query.filter {
            self.conjuncts(filter, &mut pool)?;
        }
        let mut late = Vec::new();
        // The equalities of each join, from which one is its key.
        let mut equalities = vec![Vec::new(); self.joins.len()];
        for id in pool {
            if !full && let Some(pair) = self.equality(id) {
                self.equal.push(pair);
                let join = pair.1.source.checked_sub(1)?;
                if self.joins.get(join)?.kind == JoinKind::Inner {
                    equalities.get_mut(join)?.push(pair);
                } else {
                    self.late.push(pair);
                }
                continue;
            }
            match self.condition(id, false)? {
                term if full => match term {
                    Term::Fast(condition) => late.push(condition),
                    Term::Text(text) => self.filter(Place::Joined, text),
                },
                term => {
                    let sources = term.sources();
                    let mut sources = sources.into_iter();
                    let source = sources.next().unwrap_or(0);
                    let one = sources.next().is_none() && self.padded.get(source) == Some(&false);
                    match term {
                        Term::Fast(condition) => late.push(condition),
                        Term::Text(text) if one => self.filter(Place::Scan(source), text),
                        Term::Text(text) => self.filter(Place::Joined, text),
                    }
                }
            }
        }
        for (at, pairs) in equalities.into_iter().enumerate() {
            if !pairs.is_empty() {
                self.key(at, pairs)?;
            }
        }
        Some(late)
    }

    /// Makes one equality the key of the join, preferably one with a primary
    /// key, and the others a part of its condition.
    fn key(&mut self, join: usize, mut pairs: Vec<(Column, Column)>) -> Option<()> {
        let at = pairs
            .iter()
            .position(|&(a, b)| self.primary_key(a) || self.primary_key(b))
            .unwrap_or(0);
        let join = self.joins.get_mut(join)?;
        join.key = Some(pairs.remove(at));
        join.equal = pairs;
        Some(())
    }

    /// The `ON` of a join that keeps it for itself: each term of it is a part of
    /// the condition, but a term of a `LEFT JOIN` which reads only the joined
    /// source filters that source.
    fn outer(&mut self, new: usize, kind: JoinKind, terms: &[Id]) -> Option<()> {
        let left = kind == JoinKind::Left && !full(&self.joins);
        let join = new.checked_sub(1)?;
        let mut pairs = Vec::new();
        for &id in terms {
            if let Some(pair) = self.equality(id) {
                if pair.1.source > new {
                    return None;
                }
                if pair.1.source == new {
                    pairs.push(pair);
                    continue;
                }
            }
            let mut term = self.condition(id, false)?;
            let sources = term.sources();
            if sources.iter().any(|&source| source > new) {
                return None;
            }
            let input = left && sources.len() == 1 && sources.contains(&new);
            if input && matches!(term, Term::Fast(Predicate::And(_) | Predicate::Or(_))) {
                term = Term::Text(self.text(id, false)?);
            }
            match term {
                Term::Fast(condition) if input => {
                    self.joins.get_mut(join)?.inputs.push(condition);
                }
                Term::Fast(condition) => self.joins.get_mut(join)?.terms.push(condition),
                Term::Text(text) if input => self.filter(Place::Scan(new), text),
                Term::Text(text) => self.filter(Place::On(new), text),
            }
        }
        self.joins.get_mut(join)?.single = left && terms.len() == 1 && pairs.len() == 1;
        if !pairs.is_empty() {
            self.key(join, pairs)?;
        }
        Some(())
    }

    /// The conditions of HAVING that the engine tests; the others go to the
    /// filter of its program.
    fn having(&mut self, root: Option<Id>, grouped: bool) -> Option<Vec<Condition>> {
        let Some(root) = root else {
            return Some(Vec::new());
        };
        let mut terms = Vec::new();
        self.conjuncts(root, &mut terms)?;
        let mut fast = Vec::new();
        for id in terms {
            match self.condition(id, grouped)? {
                Term::Fast(condition) => fast.push(condition),
                Term::Text(text) => self.filter(Place::Grouped, text),
            }
        }
        Some(fast)
    }

    /// The output column that a bare number names: `Some(None)` if the term
    /// is no number.
    fn numbered(&self, id: Id, outputs: usize) -> Option<Option<usize>> {
        let constant = !any(self.query, id, &|node| {
            matches!(node.kind, Syntax::Column(_) | Syntax::Call { .. })
        });
        let kind = self.node(id)?.kind;
        // SQLite looks through these calls for a number and for an alias.
        if matches!(kind, Syntax::Call { name, .. }
            if ["likely", "unlikely", "likelihood"]
                .iter()
                .any(|hint| name.eq_ignore_ascii_case(hint)))
        {
            return None;
        }
        Some(match kind {
            Syntax::Literal(Literal::Integer(number)) => Some(
                usize::try_from(number)
                    .ok()
                    .filter(|&number| number <= outputs)?
                    .checked_sub(1)?,
            ),
            // SQLite reads some of these as numbers of columns.
            Syntax::Opaque => return None,
            Syntax::Literal(_) => None,
            // SQLite's parser can fold a constant to a number.
            _ if constant => return None,
            _ => None,
        })
    }
}

#[derive(Debug)]
struct Output {
    name: String,
    /// The column of a wildcard, else the node of the item.
    of: Result<Column, Id>,
}

fn outputs(resolver: &mut Resolver<'_, '_>) -> Option<Vec<Output>> {
    let mut outputs: Vec<Output> = Vec::new();
    let mut push = |name: &str, of| {
        if hidden(name)
            || outputs.len() >= 128
            || outputs
                .iter()
                .any(|old| old.name.eq_ignore_ascii_case(name))
        {
            return None;
        }
        outputs.push(Output {
            name: name.into(),
            of,
        });
        Some(())
    };
    for item in &resolver.query.items {
        match *item {
            Item::Wildcard(qualifier) => {
                let mut found = false;
                let mut columns = Vec::new();
                for (source, scope) in resolver.scopes.0.iter().enumerate() {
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
                    resolver.scopes.require(column)?;
                    push(name, Ok(column))?;
                }
            }
            Item::Term { expr, alias } => {
                let node = resolver.query.nodes.get(expr)?;
                let name = match (alias, node.kind) {
                    (Some(alias), _) => alias,
                    (None, Syntax::Column(name)) => {
                        let column = resolver.scopes.column(name)?;
                        &resolver.scopes.spec(column)?.name
                    }
                    (None, _) => resolver.sql.get(node.outer.start..node.outer.end)?,
                };
                push(name, Err(expr))?;
            }
        }
    }
    Some(outputs)
}

#[derive(Debug)]
struct Order {
    expr: Expr,
    descending: bool,
    nulls_first: bool,
}

#[derive(Debug)]
struct Block<'a> {
    scopes: Scopes<'a>,
    joins: Vec<JoinSpec>,
    /// The equalities of columns that hold in every row.
    equal: Vec<(Column, Column)>,
    /// The equalities that a filter after the joins tests.
    late: Vec<(Column, Column)>,
    names: Vec<String>,
    outputs: Vec<Expr>,
    filters: Vec<Predicate<Atom<Expr, Operand>>>,
    grouped: bool,
    group: Vec<Expr>,
    /// The group keys of the statement; the keys after them only follow.
    written: usize,
    aggregates: Vec<(Function, Expr)>,
    computed: Vec<Computed>,
    programs: BTreeMap<Place, Text>,
    having: Vec<Predicate<Atom<Expr, Operand>>>,
    distinct: bool,
    order: Vec<Order>,
    window: Option<Window>,
}

impl Block<'_> {
    /// Whether the order decides the place of every row.
    fn total(&self) -> Option<bool> {
        let ordered = |expr| self.order.iter().any(|order| order.expr == expr);
        Some(if self.grouped && self.written == 0 {
            true
        } else if self.distinct {
            self.order
                .iter()
                .all(|order| self.outputs.contains(&order.expr))
                && self.outputs.iter().all(|&expr| ordered(expr))
        } else if self.grouped {
            self.group
                .iter()
                .take(self.written)
                .all(|&key| ordered(key))
        } else {
            let given: Vec<Column> = self
                .order
                .iter()
                .filter_map(|order| match order.expr {
                    Expr::Column(column) => Some(column),
                    _ => None,
                })
                .collect();
            decided(&self.scopes, &self.joins, &self.equal, &given)
                .into_iter()
                .all(|decided| decided)
        })
    }
}

fn window(
    query: &Query<'_>,
    marks: &BTreeMap<usize, usize>,
    params: &[ParameterKind],
) -> Option<Option<Window>> {
    let value = |literal, at: usize| match literal {
        // No result has more rows than `usize` counts.
        Literal::Integer(value) => (value >= 0)
            .then(|| WindowValue::Constant(usize::try_from(value).unwrap_or(usize::MAX))),
        Literal::Marker => {
            let index = *marks.get(&query.bound_spans.get(at)?.start)?;
            (*params.get(index)? == ParameterKind::Integer).then_some(WindowValue::Parameter(index))
        }
        _ => None,
    };
    Some(match query.bounds {
        None => None,
        Some(Bounds::Limit(limit)) => Some(Window {
            limit: value(limit, 0)?,
            offset: WindowValue::Constant(0),
        }),
        Some(Bounds::LimitOffset(limit, offset)) => Some(Window {
            limit: value(limit, 0)?,
            offset: value(offset, 1)?,
        }),
        Some(Bounds::OffsetLimit(offset, limit)) => {
            let offset = value(offset, 0)?;
            Some(Window {
                limit: value(limit, 1)?,
                offset,
            })
        }
    })
}

/// The parameter of each mark, in the order of the text.
fn marks(sql: &str, params: &[ParameterKind]) -> Option<BTreeMap<usize, usize>> {
    let mut binder = Binder::new(params);
    let mut marks = BTreeMap::new();
    for (token, span) in syntax::lex(sql)? {
        if let Token::Marker(marker) = token {
            marks.insert(span.start, binder.bind(marker)?.0);
        }
    }
    binder.complete().then_some(marks)
}

fn block<'a>(
    sql: &'a str,
    query: &Query<'a>,
    params: &'a [ParameterKind],
    specs: &'a [SourceSpec],
) -> Option<Block<'a>> {
    let mut scopes = Scopes(Vec::new());
    scopes.add(query.from, specs)?;
    let mut joins = Vec::new();
    for join in &query.joins {
        scopes.add(join.table, specs)?;
        joins.push(JoinSpec {
            kind: join.kind,
            key: None,
            equal: Vec::new(),
            terms: Vec::new(),
            inputs: Vec::new(),
            single: false,
        });
    }
    let aliases: Vec<(&str, Id)> = query
        .items
        .iter()
        .filter_map(|item| match *item {
            Item::Term {
                expr,
                alias: Some(alias),
            } => Some((alias, expr)),
            _ => None,
        })
        .collect();
    let shadowed = ["false", "true"].map(|name| {
        scopes.has_column(name)
            || aliases
                .iter()
                .any(|alias| alias.0.eq_ignore_ascii_case(name))
    });
    let mut resolver = Resolver {
        sql,
        query,
        decided: vec![false; scopes.0.len()],
        scopes,
        padded: padding(joins.iter().map(|join| join.kind)),
        joins,
        equal: Vec::new(),
        late: Vec::new(),
        aliases,
        marks: marks(sql, params)?,
        params,
        shadowed,
        group: Vec::new(),
        aggregates: Vec::new(),
        computed: Vec::new(),
        filters: BTreeMap::new(),
    };
    let outputs = outputs(&mut resolver)?;
    let filters = resolver.joined()?;
    let grouped = !query.group.is_empty()
        || outputs
            .iter()
            .any(|output| output.of.is_err_and(|id| aggregates(query, id)));
    if !grouped && query.having.is_some() {
        return None;
    }
    for &term in &query.group {
        if collated(query, term) {
            return None;
        }
        let key = if let Some(at) = resolver.numbered(term, outputs.len())? {
            match outputs.get(at)?.of {
                Ok(column) => Expr::Column(column),
                Err(id) if !collated(query, id) => resolver.term(id, false, false)?,
                Err(_) => return None,
            }
        } else {
            resolver.term(term, false, true)?
        };
        if resolver.group.contains(&key) {
            return None;
        }
        resolver.guard(key, |guard| guard.equal = true);
        resolver.group.push(key);
    }
    let written = resolver.group.len();
    resolver.decide();
    let shown = outputs
        .iter()
        .map(|output| match output.of {
            Ok(column) if grouped => resolver.keyed(column),
            Ok(column) => Some(Expr::Column(column)),
            Err(id) => resolver.term(id, grouped, false),
        })
        .collect::<Option<Vec<_>>>()?;
    if query.distinct {
        if outputs
            .iter()
            .any(|output| output.of.is_err_and(|id| collated(query, id)))
        {
            return None;
        }
        for &expr in &shown {
            resolver.guard(expr, |guard| guard.equal = true);
        }
    }
    let having = resolver.having(query.having, grouped)?;
    let window = window(query, &resolver.marks, params)?;
    let mut order = Vec::new();
    for term in &query.order {
        let (bare, collations) = uncollated(query, term.expr)?;
        let named = match resolver.node(bare)?.kind {
            Syntax::Column(name) if name.qualifier.is_none() => resolver.alias(name),
            _ => None,
        };
        let number = resolver.numbered(bare, outputs.len())?;
        let mut expr = if let Some(at) = number {
            if outputs.get(at)?.of.is_err_and(|id| collated(query, id)) {
                return None;
            }
            *shown.get(at)?
        } else if let Some(target) = named {
            if collated(query, target) {
                return None;
            }
            resolver.term(target, grouped, false)?
        } else {
            if collated(query, bare) {
                return None;
            }
            resolver.term(bare, grouped, true)?
        };
        if !collations.is_empty() {
            // SQLite folds only ASCII for both.
            let Expr::Column(column) = expr else {
                return None;
            };
            if resolver.scopes.spec(column)?.kind != Kind::Text
                || !collations
                    .iter()
                    .all(|name| name.eq_ignore_ascii_case("nocase"))
            {
                return None;
            }
            let mut text = resolver.input(expr)?;
            // NOCASE stops at a NUL and lower() does not. The blob is an
            // evaluation error, so SQLite answers.
            text.text = format!(
                "CASE WHEN instr({0}, char(0)) THEN x'' ELSE lower({0}) END",
                text.text
            );
            expr = if grouped {
                Expr::Computed(resolver.intern(Place::Grouped, text))
            } else {
                resolver.scan(text)
            };
        }
        order.push(Order {
            expr,
            descending: term.descending,
            nulls_first: term.nulls_first,
        });
    }
    // DISTINCT has no column to order by but the selected ones.
    if query.distinct && !order.iter().all(|order| shown.contains(&order.expr)) {
        return None;
    }
    Some(Block {
        scopes: resolver.scopes,
        joins: resolver.joins,
        equal: resolver.equal,
        late: resolver.late,
        names: outputs.into_iter().map(|output| output.name).collect(),
        outputs: shown,
        filters,
        grouped,
        group: resolver.group,
        written,
        aggregates: resolver.aggregates,
        computed: resolver.computed,
        programs: resolver.filters,
        having,
        distinct: query.distinct,
        order,
        window,
    })
}

/// Where each column and computed cell is in the rows of the nodes.
#[derive(Debug)]
struct Layout {
    required: Vec<Vec<usize>>,
    /// The computed cells that follow the columns of each source.
    cells: Vec<usize>,
    /// The position of each computed expression among those of its place.
    ranks: Vec<usize>,
}

impl Layout {
    fn local(&self, column: Column) -> Option<usize> {
        self.required
            .get(column.source)?
            .binary_search(&column.index)
            .ok()
    }

    /// Where the columns of a source start.
    fn start(&self, source: usize) -> usize {
        self.required
            .iter()
            .zip(&self.cells)
            .take(source)
            .map(|(required, cells)| required.len().saturating_add(*cells))
            .sum()
    }

    fn joined(&self, column: Column) -> Option<usize> {
        self.start(column.source).checked_add(self.local(column)?)
    }
}

impl Block<'_> {
    /// The position of an expression of the rows.
    fn row(&self, layout: &Layout, expr: Expr) -> Option<usize> {
        match expr {
            Expr::Column(column) => layout.joined(column),
            Expr::Computed(at) => {
                let rank = *layout.ranks.get(at)?;
                match self.computed.get(at)?.place {
                    Place::Scan(source) => layout
                        .start(source)
                        .checked_add(layout.required.get(source)?.len())?
                        .checked_add(rank),
                    Place::Joined => layout.start(layout.required.len()).checked_add(rank),
                    Place::On(_) | Place::Grouped => None,
                }
            }
            Expr::Rows | Expr::Metric(_) => None,
        }
    }

    /// The position of an expression of a group.
    fn group(&self, layout: &Layout, expr: Expr) -> Option<usize> {
        let keys = self.group.len();
        match expr {
            Expr::Rows => Some(keys),
            Expr::Metric(at) => keys.checked_add(1)?.checked_add(at),
            Expr::Computed(at) if self.computed.get(at)?.place == Place::Grouped => keys
                .checked_add(1)?
                .checked_add(self.aggregates.len())?
                .checked_add(*layout.ranks.get(at)?),
            key => self.group.iter().position(|&old| old == key),
        }
    }

    fn program(&self, layout: &Layout, place: Place, numbered: bool) -> Option<Option<Program>> {
        let mut program = Program {
            numbered,
            ..Program::default()
        };
        let mut all = Text::default();
        for computed in self.computed.iter().filter(|old| old.place == place) {
            program.expressions.push(computed.text.text.clone());
            program.guards.push(computed.guard);
            all.push(Text {
                text: String::new(),
                marks: computed.text.marks.clone(),
                inputs: computed.text.inputs.clone(),
            });
        }
        if let Some(filter) = self.programs.get(&place) {
            program.filter = Some(filter.text.clone());
            all.push(Text {
                text: String::new(),
                marks: filter.marks.clone(),
                inputs: filter.inputs.clone(),
            });
        }
        if program.expressions.is_empty() && program.filter.is_none() {
            return Some(None);
        }
        for (input, expr) in all.inputs {
            program.args.push(match (place, expr) {
                (Place::Scan(_), Expr::Column(column)) => layout.local(column)?,
                (Place::Grouped, expr) => self.group(layout, expr)?,
                (_, expr) => self.row(layout, expr)?,
            });
            program.inputs.push(input);
        }
        program.parameters = all.marks;
        if numbered {
            program.parameters.sort_unstable();
            program.parameters.dedup();
        }
        Some(Some(program))
    }
}

fn positions(
    condition: Condition,
    position: impl Fn(Expr) -> Option<usize>,
) -> Option<Predicate<Atom<usize, Operand>>> {
    condition.map(&mut |atom| {
        Some(Atom {
            column: position(atom.column)?,
            test: atom.test,
        })
    })
}

fn filter(
    plan: &mut Plan,
    input: usize,
    condition: Condition,
    position: impl Fn(Expr) -> Option<usize>,
) -> Option<usize> {
    let predicate = positions(condition, position)?;
    Some(plan.push(Node::Filter { input, predicate }))
}

fn compute(plan: &mut Plan, input: usize, program: Option<Program>) -> usize {
    let Some(program) = program else {
        return input;
    };
    plan.programs.push(program);
    plan.push(Node::Compute {
        input,
        program: plan.programs.len().saturating_sub(1),
    })
}

fn build(mut block: Block<'_>, numbered: bool) -> Option<Plan> {
    // What gives each row one place, after the order of the statement.
    let mut hidden: Vec<Expr> = if block.total()? {
        Vec::new()
    } else if block.distinct {
        block.outputs.clone()
    } else if block.grouped {
        block.group.iter().take(block.written).copied().collect()
    } else {
        let keys = block.scopes.0.iter().enumerate().map(|(source, scope)| {
            Expr::Column(Column {
                source,
                index: scope.spec.primary_key,
            })
        });
        keys.collect()
    };
    hidden.retain(|expr| !block.order.iter().any(|order| order.expr == *expr));
    for scope in &mut block.scopes.0 {
        scope.required.sort_unstable();
    }
    let sources = block.scopes.0.len();
    let mut cells = vec![0usize; sources];
    let mut places: BTreeMap<Place, usize> = BTreeMap::new();
    let ranks = block
        .computed
        .iter()
        .map(|computed| {
            if let Place::Scan(source) = computed.place
                && let Some(cells) = cells.get_mut(source)
            {
                *cells = cells.saturating_add(1);
            }
            let rank = places.entry(computed.place).or_default();
            *rank = rank.saturating_add(1);
            rank.saturating_sub(1)
        })
        .collect();
    let layout = Layout {
        required: block
            .scopes
            .0
            .iter()
            .map(|scope| scope.required.clone())
            .collect(),
        cells,
        ranks,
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
        programs: Vec::new(),
        sink: Sink {
            names: std::mem::take(&mut block.names),
            order: Vec::new(),
            ties: block.order.len(),
            window: block.window,
        },
    };
    // A term of one column filters its input, unless a join can pad it.
    let padded = padding(block.joins.iter().map(|join| join.kind));
    let full = full(&block.joins);
    let mut early: Vec<_> = std::mem::take(&mut block.filters)
        .into_iter()
        .map(Some)
        .collect();
    let mut inputs = Vec::new();
    for source in 0..sources {
        let mut top = plan.push(Node::Scan { source });
        let own = |column| match column {
            Expr::Column(column) => layout.local(column),
            _ => None,
        };
        for term in &mut early {
            if !full
                && (sources == 1
                    || padded.get(source) == Some(&false)
                        && matches!(term, Some(Predicate::Atom(atom))
                            if matches!(atom.column, Expr::Column(column) if column.source == source)))
                && let Some(term) = term.take()
            {
                top = filter(&mut plan, top, term, own)?;
            }
        }
        if let Some(join) = source.checked_sub(1).and_then(|at| block.joins.get_mut(at)) {
            for term in std::mem::take(&mut join.inputs) {
                top = filter(&mut plan, top, term, own)?;
            }
        }
        let program = block.program(&layout, Place::Scan(source), numbered)?;
        inputs.push(compute(&mut plan, top, program));
    }
    let mut inputs = inputs.into_iter();
    let mut top = inputs.next()?;
    for (at, right) in inputs.enumerate() {
        let new = at.checked_add(1)?;
        let program = block
            .program(&layout, Place::On(new), numbered)?
            .map(|program| {
                plan.programs.push(program);
                plan.programs.len().saturating_sub(1)
            });
        let join = block.joins.get_mut(at)?;
        let key = match join.key {
            Some((prior, new)) => Some((layout.joined(prior)?, layout.local(new)?)),
            None => None,
        };
        let equal = join
            .equal
            .iter()
            .map(|&(a, b)| Some((layout.joined(a)?, layout.joined(b)?)))
            .collect::<Option<_>>()?;
        let terms = std::mem::take(&mut join.terms)
            .into_iter()
            .map(|term| positions(term, |expr| block.row(&layout, expr)))
            .collect::<Option<_>>()?;
        top = plan.push(Node::Join {
            kind: block.joins.get(at)?.kind,
            left: top,
            right,
            key,
            equal,
            terms,
            program,
        });
    }
    if !block.late.is_empty() {
        let equal = block
            .late
            .iter()
            .map(|&(a, b)| Some((layout.joined(a)?, layout.joined(b)?)))
            .collect::<Option<_>>()?;
        top = plan.push(Node::Equal { input: top, equal });
    }
    for term in early.into_iter().flatten() {
        top = filter(&mut plan, top, term, |expr| block.row(&layout, expr))?;
    }
    let program = block.program(&layout, Place::Joined, numbered)?;
    top = compute(&mut plan, top, program);
    let position = |expr| {
        if block.grouped {
            block.group(&layout, expr)
        } else {
            block.row(&layout, expr)
        }
    };
    let mut columns = block
        .outputs
        .iter()
        .map(|&expr| position(expr))
        .collect::<Option<Vec<_>>>()?;
    let ordered: Vec<Expr> = block
        .order
        .iter()
        .map(|order| order.expr)
        .chain(hidden.iter().copied())
        .collect();
    let order_columns = ordered
        .iter()
        .map(|&expr| position(expr))
        .collect::<Option<Vec<_>>>()?;
    if block.grouped {
        let keys = block
            .group
            .iter()
            .map(|&key| block.row(&layout, key))
            .collect::<Option<Vec<_>>>()?;
        let metrics = block
            .aggregates
            .iter()
            .map(|&(function, argument)| {
                let at = block.row(&layout, argument)?;
                let computed = matches!(argument, Expr::Computed(_));
                let sum = |fold, plain: fn(usize) -> Metric| {
                    if computed {
                        Metric::Mixed(fold, at)
                    } else {
                        plain(at)
                    }
                };
                Some(match function {
                    Function::Count => Metric::Count(at),
                    Function::Distinct => Metric::Distinct(at),
                    Function::Sum => sum(Fold::Sum, Metric::Sum),
                    Function::Average => sum(Fold::Average, Metric::Average),
                    Function::Total => sum(Fold::Total, Metric::Total),
                    Function::Extreme(end) => Metric::Extreme(end, at),
                })
            })
            .collect::<Option<Vec<_>>>()?;
        top = plan.push(Node::Aggregate {
            input: top,
            keys,
            metrics,
        });
        for term in std::mem::take(&mut block.having) {
            top = filter(&mut plan, top, term, |expr| block.group(&layout, expr))?;
        }
        let program = block.program(&layout, Place::Grouped, numbered)?;
        top = compute(&mut plan, top, program);
    }
    // Whether the values of a term can be of any class.
    let computed = |expr| match expr {
        Expr::Computed(_) => true,
        Expr::Metric(at) => matches!(
            block.aggregates.get(at),
            Some((
                Function::Sum | Function::Average | Function::Total,
                Expr::Computed(_)
            ))
        ),
        Expr::Column(_) | Expr::Rows => false,
    };
    let directions = block
        .order
        .iter()
        .map(|order| (order.descending, order.nulls_first))
        .chain(std::iter::repeat((false, true)));
    for ((&column, &expr), (descending, nulls_first)) in
        order_columns.iter().zip(&ordered).zip(directions)
    {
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
            computed: computed(expr),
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
    let query = syntax::parse(sql)?;
    let numbered = syntax::lex(sql)?
        .iter()
        .any(|(token, _)| matches!(token, Token::Marker(Some(_))));
    build(block(sql, &query, params, specs)?, numbered)
}

#[cfg(test)]
pub(super) mod tests;
