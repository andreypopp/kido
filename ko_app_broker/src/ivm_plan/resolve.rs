//! Names, parameters, kinds and the proof of a total order, from a query block
//! to logical nodes.

use std::collections::{BTreeMap, BTreeSet};

use super::logical::{
    Cell, Fold, Guard, ListKind, Listing, Metric, Nested, Node, Plan, Program,
    Relation as PlanSource, Separator, Sink, SortColumn, WindowFunction, Windowing,
};
use super::scalar::{ALIAS, Affinity, Input, Subtype};
use super::syntax::{
    self, Arguments, Bounds, Id, Item, Kind as Syntax, Literal, Name, Query, Relation, Token,
};
use super::{
    Atom, Column, Comparison, Extreme, JoinKind, Kind, Operand, ParameterKind, Predicate, Source,
    SourceSpec, Test, Window, WindowValue,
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
    /// A window function, as its position in [`Resolver::calls`].
    Window(usize),
}

/// One `OVER` of the statement.
#[derive(Clone, Copy, Debug)]
struct Occurrence {
    /// Its function in [`Resolver::calls`].
    call: usize,
    /// Where its ORDER BY ends.
    end: usize,
    framed: bool,
}

/// A window function and its window.
#[derive(Clone, Debug, PartialEq)]
struct Call {
    partition: Vec<Expr>,
    /// The terms of the window: descending, NULLs first.
    order: Vec<(Expr, bool, bool)>,
    /// The frame is the whole partition.
    whole: bool,
    function: Over,
    arguments: Vec<Expr>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Over {
    RowNumber,
    Rank,
    DenseRank,
    Lag(isize),
    First,
    Last,
    Count,
    Sum,
    Average,
    Total,
    Min,
    Max,
}

impl Call {
    fn terms(&self) -> impl Iterator<Item = Expr> {
        let order = self.order.iter().map(|term| term.0);
        self.partition
            .iter()
            .copied()
            .chain(order)
            .chain(self.arguments.iter().copied())
    }

    fn same_window(&self, other: &Self) -> bool {
        (&self.partition, &self.order, self.whole) == (&other.partition, &other.order, other.whole)
    }

    /// The function with the positions of its arguments.
    fn function(&self, position: impl Fn(Expr) -> Option<usize>) -> Option<WindowFunction> {
        let at = |index: usize| position(*self.arguments.get(index)?);
        Some(match self.function {
            Over::RowNumber => WindowFunction::RowNumber,
            Over::Rank => WindowFunction::Rank,
            Over::DenseRank => WindowFunction::DenseRank,
            Over::Lag(offset) => WindowFunction::Lag {
                value: at(0)?,
                offset,
                other: match self.arguments.get(1) {
                    Some(&other) => Some(position(other)?),
                    None => None,
                },
            },
            Over::First => WindowFunction::First(at(0)?),
            Over::Last => WindowFunction::Last(at(0)?),
            Over::Count if self.arguments.is_empty() => WindowFunction::Count(None),
            Over::Count => WindowFunction::Count(Some(at(0)?)),
            Over::Sum => WindowFunction::Sum(at(0)?),
            Over::Average => WindowFunction::Average(at(0)?),
            Over::Total => WindowFunction::Total(at(0)?),
            Over::Min => WindowFunction::Min(at(0)?),
            Over::Max => WindowFunction::Max(at(0)?),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Function {
    Count,
    Distinct,
    Sum,
    Average,
    Total,
    Extreme(Extreme),
    /// Its position in [`Resolver::lists`].
    List(usize),
}

/// The aggregate of a call.
#[derive(Clone, Copy, Debug)]
enum Called {
    Value(Function),
    List(ListKind),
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
    /// After the windows.
    Windowed,
}

/// A text for SQLite and what it reads.
#[derive(Debug, Default)]
struct Text {
    text: String,
    /// The parameters of its marks, in their order.
    marks: Vec<usize>,
    inputs: Vec<(Input, Expr)>,
    /// The subqueries over `json_each` in the text.
    queries: usize,
}

impl Text {
    fn push(&mut self, other: Text) {
        self.text.push_str(&other.text);
        self.marks.extend(other.marks);
        self.queries = self.queries.saturating_add(other.queries);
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

/// A part of the text that gives the value of a query in an expression from the
/// columns that its joins add.
#[derive(Clone, Debug)]
enum Piece {
    Text(String),
    Column(Column, Subtype),
    /// The start of a query without a table, which `)` ends. SQLite drops the
    /// subtype of JSON at its boundary, as at the one that it stands for.
    Query,
}

type Value = Vec<Piece>;

/// The columns of `json_each` and `json_tree` that have a name. The ordinal of
/// an element in its list follows them.
const EACH_FIELDS: [&str; 8] = [
    "key", "value", "type", "atom", "id", "parent", "fullkey", "path",
];
const ORDINAL: usize = EACH_FIELDS.len();
/// The name of the table function in the program of its arguments.
const EACH_ALIAS: &str = "koapp_ivm_each";

/// What gives the rows of a source.
#[derive(Debug)]
enum From<'a> {
    Table(usize),
    /// The plan of a nested query.
    Query(Box<Plan>),
    Each {
        function: &'a str,
        arguments: Vec<Id>,
        /// `json_each(…)` with its arguments.
        call: Text,
        guards: [Guard; ORDINAL],
    },
}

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
            .is_some_and(|scope| scope.key == [column.index])
    };
    let padded = padding(joins.iter().map(|join| join.kind));
    let mut decided: Vec<bool> = scopes
        .0
        .iter()
        .zip(padded)
        .enumerate()
        .map(|(source, (scope, padded))| {
            // A table has a key that is never NULL, so a padded row differs
            // from each of its rows. The key of a nested query can be NULL.
            // The LEFT JOIN of a query in an expression without a correlation
            // has no condition: all rows have the same.
            let told = !padded
                || !matches!(scope.from, From::Query(_))
                || scope.solid
                || scope.subquery && scope.key.is_empty();
            told && scope
                .key
                .iter()
                .all(|&index| given.contains(&Column { source, index }))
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

#[derive(Clone, Debug)]
struct Field {
    name: String,
    /// `None` if the values can be of any class.
    kind: Option<Kind>,
    affinity: Affinity,
    /// It comes from a sum of reals, which is not exact. It goes to the output
    /// only.
    approximate: bool,
}

#[derive(Debug)]
struct Scope<'a> {
    name: &'a str,
    fields: Vec<Field>,
    /// The fields that have a name. The others only tell rows apart.
    visible: usize,
    /// The fields that are different in each two rows.
    key: Vec<usize>,
    required: Vec<usize>,
    from: From<'a>,
    /// A query in an expression. It is no part of the identity of a row.
    subquery: bool,
    /// No field of the key is NULL in a row of this source.
    solid: bool,
    /// A nested query with exactly one row.
    always: bool,
    /// The ORDER BY terms of the limited queries that give the rows, which the
    /// order of a query around it starts with.
    order: Vec<(usize, bool, bool)>,
    /// The fields that `USING` compares with a source before this one, and
    /// the kind of that join.
    merged: Vec<(usize, JoinKind)>,
}

fn hidden(name: &str) -> bool {
    ["rowid", "_rowid_", "oid"]
        .iter()
        .any(|key| key.eq_ignore_ascii_case(name))
}

#[derive(Debug)]
struct Scopes<'a>(Vec<Scope<'a>>);

impl<'a> Scopes<'a> {
    /// The columns that are different in each two rows of the joins.
    fn keys(&self) -> Vec<Expr> {
        self.0
            .iter()
            .enumerate()
            .filter(|(_, scope)| !scope.subquery)
            .flat_map(|(source, scope)| {
                scope
                    .key
                    .iter()
                    .map(move |&index| Expr::Column(Column { source, index }))
            })
            .collect()
    }

    /// The name of a column in SQL, if it has one.
    fn named(&self, expr: Expr) -> Option<String> {
        let Expr::Column(column) = expr else {
            return None;
        };
        let scope = self.0.get(column.source)?;
        let visible = scope.fields.get(..scope.visible)?;
        // The ids of the elements of a list are in the order of the list.
        let ordinal = matches!(scope.from, From::Each { .. }) && column.index == ORDINAL;
        let index = if ordinal {
            visible.iter().position(|field| field.name == "id")?
        } else {
            column.index
        };
        let name = &visible.get(index)?.name;
        let same = |field: &&Field| field.name.eq_ignore_ascii_case(name);
        if name.is_empty() || visible.iter().filter(same).count() != 1 {
            return None;
        }
        let quoted = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
        let namesake = |other: &&Scope<'_>| other.name.eq_ignore_ascii_case(scope.name);
        if !scope.name.is_empty() {
            if self.0.iter().filter(namesake).count() != 1 {
                return None;
            }
            Some(format!("{}.{}", quoted(scope.name), quoted(name)))
        } else {
            (self.0.len() == 1).then(|| quoted(name))
        }
    }

    fn push(&mut self, scope: Scope<'a>) -> Option<()> {
        // Derived tables without an alias have no name to share.
        if !scope.name.is_empty()
            && self
                .0
                .iter()
                .any(|old| old.name.eq_ignore_ascii_case(scope.name))
        {
            return None;
        }
        self.0.push(scope);
        Some(())
    }

    fn table(&mut self, table: &str, name: &'a str, specs: &[SourceSpec]) -> Option<()> {
        let mut matching = specs
            .iter()
            .enumerate()
            .filter(|(_, spec)| spec.name.is(table));
        let (schema, spec) = matching.next()?;
        let key = spec.columns.get(spec.primary_key)?;
        if matching.next().is_some() || key.nullable || hidden(&key.name) {
            return None;
        }
        self.push(Scope {
            name,
            fields: spec
                .columns
                .iter()
                .map(|column| Field {
                    name: column.name.clone(),
                    kind: Some(column.kind),
                    affinity: affinity(column.kind),
                    approximate: false,
                })
                .collect(),
            visible: spec.columns.len(),
            key: vec![spec.primary_key],
            required: vec![spec.primary_key],
            from: From::Table(schema),
            subquery: false,
            solid: false,
            always: false,
            order: Vec::new(),
            merged: Vec::new(),
        })
    }

    fn each(&mut self, function: &'a str, arguments: &[Id], name: &'a str) -> Option<()> {
        let field = |name: &str, kind, affinity| Field {
            name: name.to_owned(),
            kind,
            affinity,
            approximate: false,
        };
        let mut fields: Vec<Field> = EACH_FIELDS
            .iter()
            .map(|name| field(name, None, Affinity::Blob))
            .collect();
        fields.push(field("", Some(INTEGER), Affinity::None));
        self.push(Scope {
            name,
            fields,
            visible: ORDINAL,
            key: vec![ORDINAL],
            required: vec![ORDINAL],
            from: From::Each {
                function,
                arguments: arguments.to_vec(),
                call: Text::default(),
                guards: [Guard::default(); ORDINAL],
            },
            subquery: false,
            solid: false,
            always: false,
            order: Vec::new(),
            merged: Vec::new(),
        })
    }

    fn is_each(&self, source: usize) -> bool {
        self.0
            .get(source)
            .is_some_and(|scope| matches!(scope.from, From::Each { .. }))
    }

    fn has_each(&self) -> bool {
        (0..self.0.len()).any(|source| self.is_each(source))
    }

    fn require(&mut self, column: Column) -> Option<()> {
        let required = &mut self.0.get_mut(column.source)?.required;
        if !required.contains(&column.index) {
            required.push(column.index);
        }
        Some(())
    }

    /// The columns that the name can mean, from left to right.
    fn matching(&self, name: Name<'_>) -> Vec<Column> {
        let mut found = Vec::new();
        for (source, scope) in self.0.iter().enumerate() {
            if name
                .qualifier
                .is_none_or(|qualifier| qualifier.eq_ignore_ascii_case(scope.name))
            {
                for (index, field) in scope.fields.iter().take(scope.visible).enumerate() {
                    if name.name.eq_ignore_ascii_case(&field.name) {
                        found.push(Column { source, index });
                    }
                }
            }
        }
        found
    }

    /// The join with `USING` that compares the column.
    fn merge(&self, column: Column) -> Option<JoinKind> {
        let merged = &self.0.get(column.source)?.merged;
        let found = merged.iter().find(|merged| merged.0 == column.index)?;
        Some(found.1)
    }

    fn column(&mut self, name: Name<'_>) -> Option<Column> {
        // SQLite can read these as the hidden columns of a table function.
        let unnamed = name.qualifier.is_none()
            && ["json", "root"]
                .iter()
                .any(|own| name.name.eq_ignore_ascii_case(own));
        if hidden(name.name) || unnamed && self.has_each() {
            return None;
        }
        let found = self.matching(name);
        let (&first, others) = found.split_first()?;
        // `USING` makes one name of the columns, unless one is left out of it.
        if !others.iter().all(|&column| self.merge(column).is_some()) {
            return None;
        }
        let column = match others.first().and_then(|&other| self.merge(other)) {
            Some(JoinKind::Right) => *others.first()?,
            Some(JoinKind::Full) => return None,
            _ => first,
        };
        self.require(column)?;
        Some(column)
    }

    /// The two columns of which the name takes the one that is not NULL.
    fn coalesced(&self, name: Name<'_>) -> Option<(Column, Column)> {
        match self.matching(name).as_slice() {
            &[first, second]
                if name.qualifier.is_none() && self.merge(second) == Some(JoinKind::Full) =>
            {
                Some((first, second))
            }
            _ => None,
        }
    }

    /// The columns that `USING` compares for each join.
    fn using(&mut self, joins: &[syntax::Join<'_>]) -> Option<Vec<Vec<(Column, Column)>>> {
        let outer = joins
            .iter()
            .any(|join| matches!(join.kind, JoinKind::Right | JoinKind::Full));
        let mut pairs = Vec::new();
        for (join, new) in joins.iter().zip(1..) {
            let mut compared = Vec::new();
            for &name in &join.using {
                let found = self.matching(Name {
                    qualifier: None,
                    name,
                });
                let &left = found.first().filter(|column| column.source < new)?;
                let &right = found.iter().find(|column| column.source == new)?;
                let (one, two) = (self.field(left)?, self.field(right)?);
                // A sum of reals has no affinity and goes to the output only.
                if one.kind.is_none()
                    || one.kind != two.kind
                    || one.affinity != two.affinity
                    || outer && found.len() > 2
                    || hidden(name)
                {
                    return None;
                }
                self.require(left)?;
                self.require(right)?;
                self.0.get_mut(new)?.merged.push((right.index, join.kind));
                compared.push((left, right));
            }
            pairs.push(compared);
        }
        Some(pairs)
    }

    fn field(&self, column: Column) -> Option<&Field> {
        self.0.get(column.source)?.fields.get(column.index)
    }

    fn kind(&self, column: Column) -> Option<Kind> {
        self.field(column)?.kind
    }

    fn has_column(&self, name: &str) -> bool {
        self.0
            .iter()
            .flat_map(|scope| scope.fields.iter().take(scope.visible))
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

/// The terms that AND joins at the top.
fn conjuncts(query: &Query<'_>, root: Id, terms: &mut Vec<Id>) -> Option<()> {
    let node = query.nodes.get(root)?;
    if matches!(node.kind, Syntax::And) {
        for &arg in &node.args {
            conjuncts(query, arg, terms)?;
        }
    } else {
        terms.push(root);
    }
    Some(())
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

/// Where the expression that reads an aggregate is computed. A list in a call
/// of a window, or in its terms, has no certain subtype: with two different
/// windows SQLite drops it for all but the last.
#[derive(Clone, Copy, Debug)]
enum Reads {
    Above,
    Having,
    Window,
}

/// The nodes at and under these.
fn under(query: &Query<'_>, roots: impl IntoIterator<Item = Id>) -> BTreeSet<Id> {
    let mut stack: Vec<Id> = roots.into_iter().collect();
    let mut found = BTreeSet::new();
    while let Some(id) = stack.pop() {
        if found.insert(id)
            && let Some(node) = query.nodes.get(id)
        {
            stack.extend_from_slice(&node.args);
        }
    }
    found
}

/// Whether the query has a window.
fn windowed(query: &Query<'_>) -> bool {
    query
        .nodes
        .iter()
        .any(|node| matches!(node.kind, Syntax::Over { .. }))
}

fn windows(query: &Query<'_>, id: Id) -> bool {
    any(query, id, &|node| matches!(node.kind, Syntax::Over { .. }))
}

/// Whether the value can have a collation. An aggregate takes none from its
/// ORDER BY.
fn collated(query: &Query<'_>, id: Id) -> bool {
    query.nodes.get(id).is_some_and(|node| {
        let order = match node.kind {
            Syntax::Call {
                tail: Some(at),
                filter,
                ..
            } => query.calls.get(at).map_or(0..0, |tail| {
                let end = node.args.len().saturating_sub(usize::from(filter));
                end.saturating_sub(tail.order.len())..end
            }),
            _ => 0..0,
        };
        matches!(node.kind, Syntax::Collate(_))
            || node
                .args
                .iter()
                .enumerate()
                .any(|(at, &arg)| !order.contains(&at) && collated(query, arg))
    })
}

fn aggregates(query: &Query<'_>, id: Id) -> bool {
    any(query, id, &|node| {
        aggregate_call(&node.kind, node.args.len())
    })
}

/// The aggregate of a call, if it is one.
fn function(name: &str, arguments: usize) -> Option<Called> {
    let is = |other: &str| name.eq_ignore_ascii_case(other);
    Some(if is("group_concat") || is("string_agg") {
        Called::List(ListKind::Concat)
    } else if is("json_group_array") {
        Called::List(ListKind::Array)
    } else if is("json_group_object") {
        Called::List(ListKind::Object)
    } else {
        Called::Value(if is("count") {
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
    /// The columns that `USING` compares for each join.
    using: Vec<Vec<(Column, Column)>>,
    /// The sources of the query around a query in an expression.
    outer: Option<&'q mut Scopes<'a>>,
    correlated: Vec<(Column, Column)>,
    /// The values of the queries in expressions, by their node.
    values: BTreeMap<Id, Value>,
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
    marks: &'q BTreeMap<usize, usize>,
    params: &'a [ParameterKind],
    /// TRUE and FALSE name a column or an alias.
    shadowed: [bool; 2],
    /// The group keys: the written ones, then those that they decide.
    group: Vec<Expr>,
    /// Which sources have one row for each group.
    decided: Vec<bool>,
    aggregates: Vec<(Function, Expr)>,
    lists: Vec<Listing<Expr, Order>>,
    /// As [`Plan::inserts`].
    inserts: Vec<(usize, String, bool)>,
    computed: Vec<Computed>,
    /// The filter of each program.
    filters: BTreeMap<Place, Text>,
    calls: Vec<Call>,
    overs: Vec<Occurrence>,
    /// Only the output and ORDER BY can have a window.
    windowable: bool,
    reads: Reads,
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

    /// What reads the value of a query in an expression: one column, or a
    /// text over several.
    fn value(&mut self, id: Id, grouped: bool) -> Option<(Expr, bool, Text)> {
        let pieces = self.values.get(&id)?.clone();
        let mut text = Text::default();
        let mut only = None;
        for piece in &pieces {
            match piece {
                Piece::Text(part) => text.text.push_str(part),
                Piece::Query => {
                    text.text.push_str("(SELECT ");
                    text.queries = text.queries.saturating_add(1);
                }
                &Piece::Column(column, subtype) => {
                    self.scopes.require(column)?;
                    let expr = if grouped {
                        self.keyed(column)?
                    } else {
                        Expr::Column(column)
                    };
                    only = Some(expr);
                    let mut input = self.input(expr)?;
                    for (input, _) in &mut input.inputs {
                        input.subtype = subtype;
                    }
                    if subtype == Subtype::Json {
                        input = wrapped(&["json(", ")"], &[&input]);
                    }
                    text.push(input);
                }
            }
        }
        // A text without a column does not occur.
        let expr = only?;
        let alone = matches!(pieces.as_slice(), [Piece::Column(..)]);
        Some((expr, alone, text))
    }

    /// The column of this query and that of the query around which a term
    /// compares, if it is such a term.
    fn correlation(&mut self, id: Id) -> Option<(Column, Column)> {
        let node = self.node(id)?;
        let (Syntax::Compare(Comparison::Equal), &[left, right]) = (node.kind, &node.args[..])
        else {
            return None;
        };
        let around = |resolver: &mut Self, id: Id| {
            let Syntax::Column(name) = resolver.node(id)?.kind else {
                return None;
            };
            // A name of this query hides one of the query around.
            let own = match name.qualifier {
                Some(qualifier) => resolver
                    .scopes
                    .0
                    .iter()
                    .any(|scope| scope.name.eq_ignore_ascii_case(qualifier)),
                None => resolver.scopes.has_column(name.name) || resolver.alias(name).is_some(),
            };
            if own {
                return None;
            }
            resolver.outer.as_mut()?.column(name)
        };
        let (outer, inner) = match (around(self, left), around(self, right)) {
            (Some(outer), None) => (outer, self.column(right)?),
            (None, Some(outer)) => (outer, self.column(left)?),
            _ => return None,
        };
        let around = self.outer.as_ref()?.field(outer)?;
        comparable(self.scopes.field(inner)?, around).then_some((outer, inner))
    }

    /// The text of a name of a FULL JOIN with `USING`. The CAST gives it the
    /// affinity of the columns, which `coalesce` would take away.
    fn coalesce(&mut self, (first, second): (Column, Column)) -> Option<Text> {
        self.scopes.require(first)?;
        self.scopes.require(second)?;
        let type_name = match self.scopes.kind(first)? {
            Kind::Text => "TEXT",
            Kind::Bool | Kind::Integer => "INTEGER",
            Kind::Real => "REAL",
        };
        let mut text = Text {
            text: "CAST(coalesce(".to_owned(),
            ..Text::default()
        };
        text.push(self.input(Expr::Column(first))?);
        text.text.push_str(", ");
        text.push(self.input(Expr::Column(second))?);
        text.text.push_str(&format!(") AS {type_name})"));
        Some(text)
    }

    fn primary_key(&self, column: Column) -> bool {
        self.scopes
            .0
            .get(column.source)
            .is_some_and(|scope| scope.key == [column.index])
    }

    /// Whether the column has one value in each group.
    fn keyed(&mut self, column: Column) -> Option<Expr> {
        let expr = Expr::Column(column);
        if !self.group.contains(&expr) {
            // Without GROUP BY, a key would take away the row over no rows.
            if self.query.group.is_empty() || self.decided.get(column.source) != Some(&true) {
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
        match expr {
            Expr::Computed(id) => {
                if let Some(computed) = self.computed.get_mut(id) {
                    set(&mut computed.guard);
                }
            }
            Expr::Column(column) => {
                if let Some(From::Each { guards, .. }) = self
                    .scopes
                    .0
                    .get_mut(column.source)
                    .map(|scope| &mut scope.from)
                    && let Some(guard) = guards.get_mut(column.index)
                {
                    set(guard);
                }
            }
            Expr::Rows | Expr::Metric(_) | Expr::Window(_) => {}
        }
    }

    /// Renders the arguments of each table function, which read earlier sources.
    fn arguments(&mut self) -> Option<()> {
        for source in 0..self.scopes.0.len() {
            let Some(From::Each {
                function,
                arguments,
                ..
            }) = self.scopes.0.get(source).map(|scope| &scope.from)
            else {
                continue;
            };
            let (function, arguments) = (*function, arguments.clone());
            let mut call = Text {
                text: format!("{function}("),
                ..Text::default()
            };
            for (at, id) in arguments.into_iter().enumerate() {
                // SQLite reads such a name as a column of the function itself.
                let refused = any(self.query, id, &|node| match node.kind {
                    Syntax::Column(name) => {
                        name.qualifier.is_none()
                            && syntax::EACH_COLUMNS
                                .iter()
                                .any(|own| name.name.eq_ignore_ascii_case(own))
                    }
                    Syntax::Subquery(_) | Syntax::Exists(_) | Syntax::InQuery { .. } => true,
                    _ => false,
                });
                if refused {
                    return None;
                }
                let argument = self.render(id, false, false)?;
                if argument
                    .inputs
                    .iter()
                    .any(|input| !matches!(input.1, Expr::Column(column) if column.source < source))
                {
                    return None;
                }
                if at > 0 {
                    call.text.push_str(", ");
                }
                call.push(argument);
            }
            call.text.push(')');
            if let Some(From::Each { call: place, .. }) =
                self.scopes.0.get_mut(source).map(|scope| &mut scope.from)
            {
                *place = call;
            }
        }
        Some(())
    }

    fn input(&mut self, expr: Expr) -> Option<Text> {
        let subtype = match expr {
            Expr::Metric(at) => match self.aggregates.get(at)?.0 {
                Function::List(list) => {
                    let concat = self.lists.get(list)?.kind == ListKind::Concat;
                    match self.reads {
                        Reads::Window => Subtype::Unknown,
                        _ if concat => Subtype::Plain,
                        // SQLite reads the aggregates of a query with a window
                        // from a query below, which drops the subtype.
                        Reads::Above if windowed(self.query) => Subtype::Plain,
                        Reads::Above | Reads::Having => Subtype::Json,
                    }
                }
                _ => Subtype::Unknown,
            },
            _ => Subtype::Unknown,
        };
        let (alias, name, affinity) = match expr {
            Expr::Column(column) => {
                let field = self.scopes.field(column)?;
                let scope = self.scopes.0.get(column.source)?;
                if field.affinity == Affinity::None || scope.subquery || scope.name.is_empty() {
                    let name = format!("c{}_{}", column.source, column.index);
                    (ALIAS.to_owned(), name, field.affinity)
                } else {
                    (scope.name.to_owned(), field.name.clone(), field.affinity)
                }
            }
            expr => {
                let at = match expr {
                    Expr::Computed(at) => at.checked_mul(3)?,
                    Expr::Metric(at) => at.checked_mul(3)?.checked_add(1)?,
                    Expr::Window(at) => at.checked_add(1)?.checked_mul(3)?.checked_add(2)?,
                    _ => 2,
                };
                (ALIAS.to_owned(), format!("v{at}"), Affinity::None)
            }
        };
        let mut text = format!("{}.{}", quote(&alias), quote(&name));
        // The input lost the subtype, which SQLite drops in the FROM of a
        // program too.
        if subtype == Subtype::Json {
            text = format!("json({text})");
        }
        Some(Text {
            text,
            marks: Vec::new(),
            queries: 0,
            inputs: vec![(
                Input {
                    alias,
                    name,
                    affinity,
                    subtype,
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
        if matches!(kind, Syntax::Over { .. }) {
            let expr = self.over(id, grouped)?;
            return self.input(expr);
        }
        if self.values.contains_key(&id) {
            return Some(self.value(id, grouped)?.2);
        }
        match kind {
            Syntax::Column(name) => {
                if let Some(columns) = self.scopes.coalesced(name) {
                    // A group key with this value has lost its affinity.
                    return if grouped {
                        None
                    } else {
                        self.coalesce(columns)
                    };
                }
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
            // The key can have an affinity, which an input does not.
            if matches!(key, Expr::Computed(at)
                if self.computed.get(at).is_none_or(|key| syntax::affine(&key.text.text)))
            {
                return None;
            }
            return self.input(key);
        }
        let mut text = Text::default();
        if let Syntax::Each { at, left, .. } = kind {
            let sources = self.query.sources.get(at)?;
            for &arg in args.iter().skip(usize::from(left)) {
                if let Syntax::Column(column) = self.node(arg)?.kind {
                    // The replaced name must not mean a source of the subquery,
                    // and an alias of the output is not visible in each place.
                    let columns = self.scopes.matching(column);
                    if columns.is_empty()
                        || columns.iter().any(|column| {
                            self.scopes.0.get(column.source).is_none_or(|scope| {
                                sources
                                    .iter()
                                    .any(|name| scope.name.eq_ignore_ascii_case(name))
                            })
                        })
                    {
                        return None;
                    }
                }
            }
            text.queries = 1;
        }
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
            tail,
        } = &node.kind
        else {
            return None;
        };
        let mut args = node.args.clone();
        let filter = if filter { Some(args.pop()?) } else { None };
        let tail = match tail {
            Some(at) => Some(self.query.calls.get(at)?.clone()),
            None => None,
        };
        let terms = tail.as_ref().map_or(0, |tail| tail.order.len());
        args.truncate(args.len().checked_sub(terms)?);
        let mut function = match function(name, args.len().saturating_add(usize::from(star)))? {
            Called::Value(function) if terms == 0 => function,
            Called::Value(_) => return None,
            Called::List(kind) => {
                let call = (kind, distinct, filter);
                return self.list(name, call, &args, &tail?);
            }
        };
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
            let condition = self.render(filter, false, true)?;
            Some(self.scan(filtered(condition, value)))
        } else if rows {
            None
        } else {
            Some(self.term(argument?, false, true)?)
        };
        let expr = match argument {
            None => return Some(Expr::Rows),
            Some(mut argument) => {
                let kind = match argument {
                    Expr::Column(column) => self.scopes.kind(column),
                    _ => None,
                };
                match function {
                    Function::Sum | Function::Average | Function::Total => {
                        // A sum of values of any class is a computed one.
                        if kind.is_none() && matches!(argument, Expr::Column(_)) {
                            let text = self.input(argument)?;
                            argument = self.scan(text);
                        }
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
                    Function::Count | Function::List(_) => {}
                }
                (function, argument)
            }
        };
        Some(self.metric(expr))
    }

    fn metric(&mut self, expr: (Function, Expr)) -> Expr {
        let at = self
            .aggregates
            .iter()
            .position(|&old| old == expr)
            .unwrap_or_else(|| {
                self.aggregates.push(expr);
                self.aggregates.len().saturating_sub(1)
            });
        Expr::Metric(at)
    }

    /// An aggregate that joins values. SQLite computes the text of each member,
    /// and the engine only joins the texts.
    fn list(
        &mut self,
        name: &str,
        (kind, distinct, filter): (ListKind, bool, Option<Id>),
        args: &[Id],
        tail: &Arguments,
    ) -> Option<Expr> {
        let arguments = match kind {
            ListKind::Concat if name.eq_ignore_ascii_case("string_agg") => 2..=2,
            ListKind::Concat => 1..=2,
            ListKind::Array => 1..=1,
            ListKind::Object => 2..=2,
        };
        if !arguments.contains(&args.len()) || distinct && args.len() != 1 {
            return None;
        }
        if args.iter().any(|&arg| collated(self.query, arg)) {
            return None;
        }
        let mut texts = Vec::new();
        for &arg in args {
            texts.push(self.render(arg, false, true)?);
        }
        let mut texts = texts.into_iter();
        let (first, second) = (texts.next()?, texts.next());
        let mut separator = Separator::Constant(",".into());
        let mut member = match kind {
            ListKind::Concat => {
                if let Some(text) = second {
                    separator = match self.node(*args.get(1)?)?.kind {
                        Syntax::Literal(Literal::Null) => Separator::Constant("".into()),
                        Syntax::Literal(Literal::Text(text)) => {
                            Separator::Constant(text.replace("''", "'").into())
                        }
                        _ => Separator::Value({
                            let text = wrapped(&["CAST((", ") AS TEXT)"], &[&text]);
                            self.scan(text)
                        }),
                    };
                }
                wrapped(&["CAST((", ") AS TEXT)"], &[&first])
            }
            ListKind::Array => wrapped(&["json_quote(", ")"], &[&first]),
            // A NULL name leaves the member out. SQLite cuts a name at a NUL,
            // so such a name is an evaluation error. `||` drops a subtype.
            ListKind::Object => wrapped(
                &[
                    "CASE WHEN (",
                    ") IS NULL THEN NULL WHEN instr(CAST((",
                    ") AS TEXT), char(0)) THEN x'' ELSE json_quote(CAST((",
                    ") AS TEXT) || '') || ':' || json_quote(",
                    ") END",
                ],
                &[&first, &first, &first, &second?],
            ),
        };
        if let Some(filter) = filter {
            member = filtered(self.render(filter, false, true)?, member);
        }
        let member = self.scan(member);
        let mut order = Vec::new();
        for term in &tail.order {
            order.push(Order {
                expr: self.sorted(term.expr, false)?,
                descending: term.descending,
                nulls_first: term.nulls_first,
            });
        }
        let ascending = |expr| Order {
            expr,
            descending: false,
            nulls_first: true,
        };
        let insert = if distinct {
            let argument = *args.first()?;
            let value = self.term(argument, false, true)?;
            // 1 and 1.0 are one value.
            self.guard(value, |guard| guard.equal = true);
            if order.len() > 1 || order.first().is_some_and(|term| term.expr != value) {
                return None;
            }
            let span = self.node(argument)?.outer;
            // A copy of a parameter would move the ones after it.
            let copy = order.is_empty() && self.marks.range(span.start..span.end).next().is_none();
            if order.is_empty() {
                order.push(ascending(value));
            }
            copy.then(|| {
                let text = self.sql.get(span.start..span.end)?;
                Some(format!(" ORDER BY {text} "))
            })
            .flatten()
        } else {
            let keys = self.scopes.keys();
            for &key in &keys {
                if let Expr::Column(column) = key {
                    self.scopes.require(column)?;
                }
                order.push(ascending(key));
            }
            let names = keys
                .iter()
                .map(|&key| Some(format!("{} ASC NULLS FIRST", self.scopes.named(key)?)))
                .collect::<Option<Vec<_>>>();
            let start = if tail.order.is_empty() {
                " ORDER BY "
            } else {
                ", "
            };
            names
                .filter(|names| !names.is_empty())
                .map(|names| format!("{start}{} ", names.join(", ")))
        };
        self.inserts
            .extend(insert.map(|text| (tail.end, text, false)));
        let list = Listing {
            kind,
            distinct,
            separator,
            order,
        };
        // Each aggregate has its own members.
        let found = self.aggregates.iter().position(|&old| {
            matches!(old, (Function::List(at), of)
                if of == member && self.lists.get(at) == Some(&list))
        });
        Some(match found {
            Some(at) => Expr::Metric(at),
            None => {
                self.lists.push(list);
                let at = self.lists.len().saturating_sub(1);
                self.metric((Function::List(at), member))
            }
        })
    }

    /// The value that a term of ORDER BY compares.
    fn sorted(&mut self, id: Id, grouped: bool) -> Option<Expr> {
        let (bare, collations) = uncollated(self.query, id)?;
        if collated(self.query, bare) {
            return None;
        }
        let expr = self.term(bare, grouped, true)?;
        self.folded(expr, &collations, grouped)
    }

    /// The value that compares as `expr` with these collations.
    fn folded(&mut self, expr: Expr, collations: &[&str], grouped: bool) -> Option<Expr> {
        if collations.is_empty() {
            return Some(expr);
        }
        // SQLite folds only ASCII for both.
        let Expr::Column(column) = expr else {
            return None;
        };
        if self.scopes.kind(column)? != Kind::Text
            || !collations
                .iter()
                .all(|name| name.eq_ignore_ascii_case("nocase"))
        {
            return None;
        }
        let mut text = self.input(expr)?;
        // NOCASE stops at a NUL and lower() does not. The blob is an
        // evaluation error, so SQLite answers.
        text.text = format!(
            "CASE WHEN instr({0}, char(0)) THEN x'' ELSE lower({0}) END",
            text.text
        );
        Some(if grouped {
            Expr::Computed(self.intern(Place::Grouped, text))
        } else {
            self.scan(text)
        })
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
        if let Syntax::Column(name) = kind
            && self.scopes.coalesced(name).is_none()
        {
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
        if matches!(kind, Syntax::Over { .. }) {
            return self.over(id, grouped);
        }
        if windows(self.query, id) {
            let text = self.render(id, grouped, alias)?;
            return Some(Expr::Computed(self.intern(Place::Windowed, text)));
        }
        if self.values.contains_key(&id) {
            let (expr, alone, text) = self.value(id, grouped)?;
            return Some(match alone {
                true => expr,
                false if grouped => Expr::Computed(self.intern(Place::Grouped, text)),
                false => self.scan(text),
            });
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

    /// The value of a window function.
    fn over(&mut self, id: Id, grouped: bool) -> Option<Expr> {
        if !self.windowable {
            return None;
        }
        let node = self.node(id)?;
        let Syntax::Over {
            name,
            star,
            args,
            window,
        } = node.kind
        else {
            return None;
        };
        let ids = node.args.clone();
        let spec = self.query.windows.get(window)?.clone();
        let is = |other: &str| name.eq_ignore_ascii_case(other);
        let count = if star { 0 } else { args };
        let function = match count {
            0 if star && is("count") => Over::Count,
            0 if !star && is("row_number") => Over::RowNumber,
            0 if !star && is("rank") => Over::Rank,
            0 if !star && is("dense_rank") => Over::DenseRank,
            1 if is("first_value") => Over::First,
            1 if is("last_value") => Over::Last,
            1 if is("count") => Over::Count,
            1 if is("sum") => Over::Sum,
            1 if is("avg") => Over::Average,
            1 if is("total") => Over::Total,
            1 if is("min") => Over::Min,
            1 if is("max") => Over::Max,
            1..=3 if is("lag") || is("lead") => {
                let offset = match ids.get(1) {
                    Some(&at) if count > 1 => match self.node(at)?.kind {
                        Syntax::Literal(Literal::Integer(offset)) => {
                            isize::try_from(offset).ok().filter(|&offset| offset >= 0)?
                        }
                        _ => return None,
                    },
                    _ => 1,
                };
                Over::Lag(if is("lag") {
                    offset
                } else {
                    offset.checked_neg()?
                })
            }
            _ => return None,
        };
        let mut arguments = Vec::new();
        for (at, &argument) in ids.iter().take(args).enumerate() {
            // The offset is a constant of the function.
            if matches!(function, Over::Lag(_)) && at == 1 {
                continue;
            }
            arguments.push(self.window_term(argument, grouped)?);
        }
        let mut partition = Vec::new();
        for &term in &spec.partition {
            let expr = self.window_term(term, grouped)?;
            // 1 and 1.0 are one partition.
            self.guard(expr, |guard| guard.equal = true);
            partition.push(expr);
        }
        let mut order = Vec::new();
        for term in &spec.order {
            let expr = self.window_term(term.expr, grouped)?;
            order.push((expr, term.descending, term.nulls_first));
        }
        let call = Call {
            partition,
            order,
            whole: spec.whole?,
            function,
            arguments,
        };
        let found = self.calls.iter().position(|old| *old == call);
        let at = found.unwrap_or_else(|| {
            self.calls.push(call);
            self.calls.len().saturating_sub(1)
        });
        self.overs.push(Occurrence {
            call: at,
            end: spec.end,
            framed: spec.framed,
        });
        Some(Expr::Window(at))
    }

    /// An argument or a term of a window, which is computed before it.
    fn window_term(&mut self, id: Id, grouped: bool) -> Option<Expr> {
        if windows(self.query, id) || collated(self.query, id) {
            return None;
        }
        self.windowable = false;
        let reads = std::mem::replace(&mut self.reads, Reads::Window);
        let expr = self.term(id, grouped, false);
        self.reads = reads;
        self.windowable = true;
        expr
    }

    /// The kind that a simple condition compares with.
    fn kind(&self, expr: Expr) -> Option<Kind> {
        match expr {
            Expr::Column(column) => self.scopes.kind(column),
            Expr::Rows => Some(INTEGER),
            Expr::Metric(at) => match self.aggregates.get(at)? {
                (Function::Extreme(_), Expr::Column(column)) => self.scopes.kind(*column),
                (Function::Extreme(_), _) => None,
                (Function::List(_), _) => Some(Kind::Text),
                _ => Some(INTEGER),
            },
            Expr::Computed(_) | Expr::Window(_) => None,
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
                    // A column that gave none above is not an alias.
                    Syntax::Column(name) if !resolver.names_column(name) => resolver.alias(name)?,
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
        let (one, two) = (self.scopes.field(left)?, self.scopes.field(right)?);
        if left.source == right.source || !comparable(one, two) {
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
        // The equalities of `USING` of the inner joins.
        let mut merged = Vec::new();
        for (at, join) in self.query.joins.iter().enumerate() {
            let using = self.using.get(at)?.clone();
            let new = at.checked_add(1)?;
            let Some(on) = join.on else {
                if join.kind == JoinKind::Inner && !full {
                    merged.extend(using);
                } else if !using.is_empty() {
                    self.outer(new, join.kind, &[], using)?;
                }
                continue;
            };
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
            conjuncts(self.query, on, &mut terms)?;
            if join.kind == JoinKind::Inner && !full {
                pool.extend(terms);
                continue;
            }
            self.outer(new, join.kind, &terms, Vec::new())?;
        }
        if let Some(filter) = self.query.filter {
            conjuncts(self.query, filter, &mut pool)?;
        }
        let mut late = Vec::new();
        // The equalities of each join, from which one is its key.
        let mut equalities = vec![Vec::new(); self.joins.len()];
        for id in pool {
            if let Some(pair) = self.correlation(id) {
                self.correlated.push(pair);
                continue;
            }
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
        for pair in merged {
            self.equal.push(pair);
            equalities
                .get_mut(pair.1.source.checked_sub(1)?)?
                .push(pair);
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
        // A table function has no index, so its join tests each equality.
        if self.scopes.is_each(join.checked_add(1)?) {
            self.joins.get_mut(join)?.equal = pairs;
            return Some(());
        }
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
    fn outer(
        &mut self,
        new: usize,
        kind: JoinKind,
        terms: &[Id],
        mut pairs: Vec<(Column, Column)>,
    ) -> Option<()> {
        let left = kind == JoinKind::Left && !full(&self.joins);
        let join = new.checked_sub(1)?;
        let conditions = terms.len().checked_add(pairs.len())?;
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
        self.joins.get_mut(join)?.single = left && conditions == 1 && pairs.len() == 1;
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
        conjuncts(self.query, root, &mut terms)?;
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
            matches!(
                node.kind,
                Syntax::Column(_)
                    | Syntax::Call { .. }
                    | Syntax::Subquery(_)
                    | Syntax::Exists(_)
                    | Syntax::InQuery { .. }
            )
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

/// The texts between the `parts`.
fn wrapped(parts: &[&str], texts: &[&Text]) -> Text {
    let mut wrapped = Text::default();
    let mut texts = texts.iter();
    for part in parts {
        wrapped.text.push_str(part);
        if let Some(&text) = texts.next() {
            wrapped.push(Text {
                text: text.text.clone(),
                marks: text.marks.clone(),
                inputs: text.inputs.clone(),
                queries: text.queries,
            });
        }
    }
    wrapped
}

/// The value of the rows that FILTER takes, and NULL for the others.
fn filtered(condition: Text, value: Text) -> Text {
    wrapped(&["CASE WHEN (", ") THEN (", ") END"], &[&condition, &value])
}

/// The output of a correlated aggregate: its text, and for each name in it the
/// column of the block and the value without a row.
#[derive(Debug)]
struct Template {
    text: String,
    parts: Vec<(String, usize, Option<&'static str>, Subtype)>,
}

/// The subtype of a value that a query in an expression gives. SQLite drops the
/// one of JSON there, so a list is a text like any other.
fn leaving(aggregates: &[(Function, Expr)], expr: Expr) -> Subtype {
    match expr {
        Expr::Metric(at) if matches!(aggregates.get(at), Some((Function::List(_), _))) => {
            Subtype::Plain
        }
        _ => Subtype::Unknown,
    }
}

impl Template {
    fn value(&self, columns: &[Column]) -> Option<Value> {
        let mut value = Vec::new();
        let mut rest = self.text.as_str();
        loop {
            // The next name in the text.
            let next = self
                .parts
                .iter()
                .filter_map(|part| Some((rest.find(&part.0)?, part)))
                .min_by_key(|found| found.0);
            let Some((at, (name, column, empty, subtype))) = next else {
                break;
            };
            value.push(Piece::Text(rest.get(..at)?.to_owned()));
            let column = Piece::Column(*columns.get(*column)?, *subtype);
            match empty {
                Some(empty) => value.extend([
                    Piece::Text("coalesce(".to_owned()),
                    column,
                    Piece::Text(format!(", {empty})")),
                ]),
                None => value.push(column),
            }
            rest = rest.get(at.checked_add(name.len())?..)?;
        }
        value.push(Piece::Text(rest.to_owned()));
        value.retain(|piece| !matches!(piece, Piece::Text(text) if text.is_empty()));
        if !matches!(value.as_slice(), [Piece::Column(..)]) {
            value.insert(0, Piece::Query);
            value.push(Piece::Text(")".to_owned()));
        }
        Some(value)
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
            || !resolver.query.later
                && outputs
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
                            .fields
                            .iter()
                            .take(scope.visible)
                            .enumerate()
                            // `*` has each name of `USING` once.
                            .filter(|&(index, _)| {
                                qualifier.is_some()
                                    || resolver.scopes.merge(Column { source, index }).is_none()
                            })
                            .map(|(index, field)| (Column { source, index }, field.name.clone())),
                    );
                }
                if !found {
                    return None;
                }
                for (mut column, name) in columns {
                    let merged = Name {
                        qualifier: None,
                        name: &name,
                    };
                    let shared = resolver
                        .scopes
                        .matching(merged)
                        .into_iter()
                        .any(|column| resolver.scopes.merge(column).is_some());
                    if qualifier.is_none() && shared {
                        column = resolver.scopes.column(merged)?;
                    }
                    resolver.scopes.require(column)?;
                    push(&name, Ok(column))?;
                }
            }
            Item::Term { expr, alias } => {
                let node = resolver.query.nodes.get(expr)?;
                let name = match (alias, node.kind) {
                    (Some(alias), _) => alias,
                    (None, Syntax::Column(name)) => {
                        let column = match resolver.scopes.coalesced(name) {
                            Some((first, _)) => first,
                            None => resolver.scopes.column(name)?,
                        };
                        &resolver.scopes.field(column)?.name
                    }
                    (None, _) => resolver.sql.get(node.outer.start..node.outer.end)?,
                };
                push(name, Err(expr))?;
            }
        }
    }
    Some(outputs)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Order {
    expr: Expr,
    descending: bool,
    nulls_first: bool,
}

#[derive(Debug)]
struct Block<'a> {
    /// As [`Plan::inserts`].
    inserts: Vec<(usize, String, bool)>,
    /// The columns of the query around and of this one that must be equal.
    correlated: Vec<(Column, Column)>,
    /// The query takes the first row in its order for each key.
    first: bool,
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
    lists: Vec<Listing<Expr, Order>>,
    computed: Vec<Computed>,
    programs: BTreeMap<Place, Text>,
    calls: Vec<Call>,
    having: Vec<Predicate<Atom<Expr, Operand>>>,
    distinct: bool,
    order: Vec<Order>,
    window: Option<Window>,
}

impl Block<'_> {
    /// What tells the rows that a window reads apart.
    fn identity(&self) -> Vec<Expr> {
        if self.grouped {
            self.group.iter().take(self.written).copied().collect()
        } else {
            self.scopes.keys()
        }
    }

    /// The terms to add to the windows whose functions give another value if
    /// tied rows change places. SQLite then orders them as the plan does.
    /// Without them, the first result can differ, and SQLite answers.
    fn ties(&self, overs: &[Occurrence]) -> Vec<(usize, String, bool)> {
        let identity = self.identity();
        let Some(names) = identity
            .iter()
            .map(|&expr| Some(format!("{} ASC NULLS FIRST", self.scopes.named(expr)?)))
            .collect::<Option<Vec<_>>>()
        else {
            return Vec::new();
        };
        let names = names.join(", ");
        let mut inserts = BTreeMap::new();
        for &Occurrence { end, framed, .. } in overs {
            // A named window has several functions at one place.
            let calls = || {
                overs
                    .iter()
                    .filter(move |over| over.end == end)
                    .filter_map(|over| self.calls.get(over.call))
            };
            let depends = calls().any(|call| {
                let total = identity.iter().all(|&expr| {
                    call.partition.contains(&expr) || call.order.iter().any(|term| term.0 == expr)
                });
                !total
                    && matches!(
                        call.function,
                        Over::RowNumber | Over::Lag(_) | Over::First | Over::Last
                    )
            });
            // The terms would change the value of these.
            let changes = calls().any(|call| match call.function {
                Over::Rank | Over::DenseRank => true,
                Over::RowNumber | Over::Lag(_) | Over::First => false,
                _ => !call.whole,
            });
            if !depends || changes {
                continue;
            }
            let ordered = calls().any(|call| !call.order.is_empty());
            let text = if ordered {
                format!(", {names}")
            } else if framed {
                format!(" ORDER BY {names} ")
            } else {
                format!(
                    " ORDER BY {names} RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING"
                )
            };
            inserts.insert(end, text);
        }
        inserts
            .into_iter()
            .map(|(end, text)| (end, text, false))
            .collect()
    }

    /// The terms of the limited queries that give the rows, in the order of the
    /// sources.
    fn source_order(&self) -> Vec<Order> {
        self.scopes
            .0
            .iter()
            .enumerate()
            .flat_map(|(source, scope)| {
                scope
                    .order
                    .iter()
                    .map(move |&(index, descending, nulls_first)| Order {
                        expr: Expr::Column(Column { source, index }),
                        descending,
                        nulls_first,
                    })
            })
            .collect()
    }

    /// The terms after those of the statement, which give each row of the sink
    /// its own place.
    fn hidden(&self) -> Option<Vec<Order>> {
        if self.total()? {
            return Some(Vec::new());
        }
        let ascending = |expr| Order {
            expr,
            descending: false,
            nulls_first: true,
        };
        let terms: Vec<Order> = if self.distinct {
            self.outputs.iter().copied().map(ascending).collect()
        } else if self.grouped {
            let keys = self.group.iter().take(self.written);
            keys.copied().map(ascending).collect()
        } else {
            let mut terms = self.source_order();
            terms.extend(self.scopes.keys().into_iter().map(ascending));
            terms
        };
        let mut hidden: Vec<Order> = Vec::new();
        for term in terms {
            if !self
                .order
                .iter()
                .chain(&hidden)
                .any(|o| o.expr == term.expr)
            {
                hidden.push(term);
            }
        }
        Some(hidden)
    }

    /// The text that makes SQLite take the rows of a LIMIT as the plan does.
    /// Without it, the first result can differ at tied rows, and SQLite
    /// answers. The first `outputs` outputs are the columns of the statement.
    fn insert(&self, query: &Query<'_>, outputs: usize) -> Option<(usize, String, bool)> {
        let terms = self
            .hidden()?
            .iter()
            .map(|term| {
                let shown = self.outputs.iter().take(outputs);
                let name = match shown.into_iter().position(|&old| old == term.expr) {
                    Some(at) => at.saturating_add(1).to_string(),
                    None => self
                        .scopes
                        .named(term.expr)
                        .filter(|name| name.contains("\".\""))?,
                };
                let direction = if term.descending { "DESC" } else { "ASC" };
                let nulls = if term.nulls_first { "FIRST" } else { "LAST" };
                Some(format!("{name} {direction} NULLS {nulls}"))
            })
            .collect::<Option<Vec<_>>>()?;
        order_insert(query, terms)
    }

    /// Takes the output of a correlated aggregate apart: the block gives the
    /// aggregates that it reads, and the query around computes the rest, also
    /// for a key without a row.
    fn template(&mut self) -> Option<Template> {
        let &[output] = self.outputs.as_slice() else {
            return None;
        };
        let (text, read) = match output {
            Expr::Computed(at) => {
                let computed = self.computed.get_mut(at)?;
                if computed.place != Place::Grouped || !computed.text.marks.is_empty() {
                    return None;
                }
                // No program of the block computes it: no join has this place.
                computed.place = Place::On(0);
                let read = computed
                    .text
                    .inputs
                    .iter()
                    .map(|(input, expr)| {
                        (
                            format!("{}.{}", quote(&input.alias), quote(&input.name)),
                            *expr,
                            input.subtype,
                        )
                    })
                    .collect();
                (computed.text.text.clone(), read)
            }
            expr => (
                "?".to_owned(),
                vec![("?".to_owned(), expr, leaving(&self.aggregates, expr))],
            ),
        };
        let mut outputs: Vec<Expr> = Vec::new();
        let mut parts = Vec::new();
        for (name, expr, subtype) in read {
            // What a count and a total give for no rows.
            let empty = match expr {
                Expr::Rows => Some("0"),
                Expr::Metric(at) => match self.aggregates.get(at)?.0 {
                    Function::Count | Function::Distinct => Some("0"),
                    Function::Total => Some("0.0"),
                    Function::List(list) => match self.lists.get(list)?.kind {
                        ListKind::Concat => None,
                        ListKind::Array if subtype == Subtype::Json => Some("json('[]')"),
                        ListKind::Array => Some("'[]'"),
                        ListKind::Object if subtype == Subtype::Json => Some("json('{}')"),
                        ListKind::Object => Some("'{}'"),
                    },
                    _ => None,
                },
                _ => return None,
            };
            let at = outputs
                .iter()
                .position(|&old| old == expr)
                .unwrap_or_else(|| {
                    outputs.push(expr);
                    outputs.len().saturating_sub(1)
                });
            parts.push((name, at, empty, subtype));
        }
        // An expression without an aggregate is none of the groups.
        if outputs.is_empty() {
            return None;
        }
        self.names = (0..outputs.len()).map(|at| format!("a{at}")).collect();
        self.outputs = outputs;
        Some(Template { text, parts })
    }

    /// The column that a query around this one reads for an expression.
    fn field(&self, name: &str, expr: Expr) -> Option<Field> {
        let column = |column| {
            let field = self.scopes.field(column)?;
            Some((field.kind, field.affinity))
        };
        let (kind, affinity) = match expr {
            Expr::Column(at) => column(at)?,
            Expr::Rows => (Some(INTEGER), Affinity::None),
            Expr::Window(at) => (self.window_kind(self.calls.get(at)?), Affinity::None),
            Expr::Metric(at) => match *self.aggregates.get(at)? {
                (Function::Count | Function::Distinct, _) => (Some(INTEGER), Affinity::None),
                (Function::Sum, Expr::Column(at)) => (
                    column(at)?.0.filter(|&kind| kind == INTEGER),
                    Affinity::None,
                ),
                (Function::Extreme(_), Expr::Column(at)) => (column(at)?.0, Affinity::None),
                (Function::List(_), _) => (Some(Kind::Text), Affinity::None),
                _ => (None, Affinity::None),
            },
            Expr::Computed(at) => {
                // An input has no affinity.
                if syntax::affine(&self.computed.get(at)?.text.text) {
                    return None;
                }
                (None, Affinity::None)
            }
        };
        Some(Field {
            name: name.to_owned(),
            kind,
            affinity,
            approximate: self.approximate(expr, true),
        })
    }

    /// The kind of the value of a window function, which has no affinity.
    fn window_kind(&self, call: &Call) -> Option<Kind> {
        let argument = |at: usize| match *call.arguments.get(at)? {
            Expr::Column(column) => match self.scopes.kind(column)? {
                Kind::Bool => Some(INTEGER),
                kind => Some(kind),
            },
            Expr::Rows => Some(INTEGER),
            _ => None,
        };
        match call.function {
            Over::RowNumber | Over::Rank | Over::DenseRank | Over::Count => Some(INTEGER),
            Over::Sum => argument(0).filter(|&kind| kind == INTEGER),
            Over::First | Over::Last | Over::Min | Over::Max => argument(0),
            Over::Lag(_) if call.arguments.len() == 1 => argument(0),
            Over::Lag(_) => argument(0).filter(|&kind| argument(1) == Some(kind)),
            Over::Average | Over::Total => None,
        }
    }

    /// Whether the value of a window function is from a sum of reals.
    fn inexact(&self, call: &Call) -> bool {
        matches!(call.function, Over::Sum | Over::Average | Over::Total)
            && !call.arguments.iter().all(|&argument| match argument {
                Expr::Column(column) => {
                    matches!(self.scopes.kind(column), Some(Kind::Integer | Kind::Bool))
                }
                Expr::Rows => true,
                _ => false,
            })
    }

    /// Whether the value is from a sum of reals: of a nested query, or of this
    /// block if `own`.
    fn approximate(&self, expr: Expr, own: bool) -> bool {
        let column = |expr| match expr {
            Expr::Column(column) => self
                .scopes
                .field(column)
                .is_some_and(|field| field.approximate),
            _ => false,
        };
        match expr {
            Expr::Metric(at) if own => matches!(
                self.aggregates.get(at),
                Some(&(Function::Sum | Function::Average | Function::Total, argument))
                    if column(argument) || !matches!(argument, Expr::Column(at)
                        if self.scopes.kind(at) != Some(Kind::Real))
            ),
            Expr::Computed(at) => self.computed.get(at).is_some_and(|computed| {
                computed
                    .text
                    .inputs
                    .iter()
                    .any(|input| self.approximate(input.1, own))
            }),
            Expr::Window(at) => self.calls.get(at).is_some_and(|call| self.inexact(call)),
            expr => column(expr),
        }
    }

    /// Whether such a value goes anywhere but to the output. A query around a
    /// nested one can not tell that its sums are not exact, so `own` ones count
    /// too.
    fn uses_approximate(&self, own: bool) -> bool {
        fn atoms(condition: &Condition, used: &mut Vec<Expr>) {
            match condition {
                Predicate::Atom(atom) => used.push(atom.column),
                Predicate::And(terms) | Predicate::Or(terms) => {
                    for term in terms {
                        atoms(term, used);
                    }
                }
            }
        }
        // No window compares or adds such a value again.
        let mut terms = self.calls.iter().flat_map(Call::terms);
        if terms.any(|expr| self.approximate(expr, true)) {
            return true;
        }
        let mut used = self.group.clone();
        used.extend(self.aggregates.iter().map(|aggregate| aggregate.1));
        for list in &self.lists {
            used.extend(list.order.iter().map(|order| order.expr));
            if let Separator::Value(expr) = list.separator {
                used.push(expr);
            }
        }
        used.extend(self.order.iter().map(|order| order.expr));
        if self.distinct {
            used.extend_from_slice(&self.outputs);
        }
        let calls = self.scopes.0.iter().filter_map(|scope| match &scope.from {
            From::Each { call, .. } => Some(call),
            From::Table(_) | From::Query(_) => None,
        });
        for text in self.programs.values().chain(calls) {
            used.extend(text.inputs.iter().map(|input| input.1));
        }
        let mut columns: Vec<(Column, Column)> = [self.equal.as_slice(), &self.late].concat();
        for join in &self.joins {
            columns.extend(join.key);
            columns.extend_from_slice(&join.equal);
            for condition in join.terms.iter().chain(&join.inputs) {
                atoms(condition, &mut used);
            }
        }
        for condition in self.filters.iter().chain(&self.having) {
            atoms(condition, &mut used);
        }
        used.extend(
            columns
                .into_iter()
                .flat_map(|(a, b)| [Expr::Column(a), Expr::Column(b)]),
        );
        used.into_iter().any(|expr| self.approximate(expr, own))
    }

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
                .zip(&self.scopes.0)
                .all(|(decided, scope)| decided || scope.subquery)
        })
    }
}

/// Adds `terms` to the ORDER BY of a query.
fn order_insert(query: &Query<'_>, terms: Vec<String>) -> Option<(usize, String, bool)> {
    if terms.is_empty() {
        return None;
    }
    let terms = terms.join(", ");
    let text = if query.order.is_empty() {
        format!(" ORDER BY {terms} ")
    } else {
        format!(", {terms}")
    };
    Some((query.order_end, text, true))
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

/// What all queries of a statement share.
struct Statement<'a> {
    sql: &'a str,
    params: &'a [ParameterKind],
    specs: &'a [SourceSpec],
    marks: BTreeMap<usize, usize>,
    numbered: bool,
}

/// The queries of the WITH lists around a query, the innermost last.
type With<'a, 'q> = [&'q [syntax::Cte<'a>]];

impl<'a> Statement<'a> {
    /// The source that a table of FROM or JOIN names.
    fn source<'q>(
        &self,
        table: &'q syntax::Table<'a>,
        with: &With<'a, 'q>,
        scopes: &mut Scopes<'a>,
    ) -> Option<()> {
        let (query, with, columns, name) = match &table.relation {
            Relation::Query(query) => {
                let alias = table.alias.unwrap_or("");
                (query.as_ref(), with.to_vec(), &[][..], alias)
            }
            &Relation::Name(name) => {
                let alias = table.alias.unwrap_or(name);
                let Some((level, list, at)) = find_cte(with, name) else {
                    return scopes.table(name, alias, self.specs);
                };
                let cte = list.get(at)?;
                // A query reads the earlier queries of its list. SQLite
                // refuses a cycle; a later one is left to it.
                let mut visible = with.get(..level)?.to_vec();
                visible.push(list.get(..at)?);
                let later = list.get(at..)?;
                if later.iter().any(|other| reads(&cte.query, other.name)) {
                    return None;
                }
                (&cte.query, visible, cte.columns.as_slice(), alias)
            }
            // The first source can not be a table function.
            Relation::Each(..) => return None,
        };
        scopes.push(self.nested(query, &with, columns, name)?)
    }

    fn nested<'q>(
        &self,
        query: &'q Query<'a>,
        with: &With<'a, 'q>,
        columns: &[&str],
        name: &'a str,
    ) -> Option<Scope<'a>> {
        let mut scope = if query.compound.is_empty() {
            self.arm(query, with, name, true)?
        } else {
            let window = window(query, &self.marks, self.params)?;
            let chain = self.compound(query, with, true)?;
            let insert = window.and_then(|_| chain.insert(query));
            let mut scope = chain.scope(name);
            if let Some(window) = window
                && let From::Query(plan) = &mut scope.from
            {
                let input = plan.nodes.len().checked_sub(1)?;
                plan.push(Node::Limit {
                    input,
                    keys: Vec::new(),
                    window,
                });
                plan.inserts.extend(insert);
            }
            scope
        };
        if !columns.is_empty() {
            if columns.len() != scope.visible {
                return None;
            }
            for (field, &column) in scope.fields.iter_mut().zip(columns) {
                column.clone_into(&mut field.name);
            }
        }
        Some(scope)
    }

    /// The source of a nested query or of one arm, without the arms after it.
    fn arm<'q>(
        &self,
        query: &'q Query<'a>,
        with: &With<'a, 'q>,
        name: &'a str,
        guarded: bool,
    ) -> Option<Scope<'a>> {
        let mut block = block(self, query, with, None, None)?;
        // The ORDER BY of a query without LIMIT decides nothing.
        if block.window.is_none() {
            block.order.clear();
        }
        let identity: Vec<Expr> = if block.distinct {
            block.outputs.clone()
        } else if block.grouped {
            block.group.iter().take(block.written).copied().collect()
        } else {
            block.scopes.keys()
        };
        self.finish(query, block, identity, name, guarded)
    }

    /// The plan of a compound query. A nested one gives the columns that tell
    /// its rows apart after the named ones, and its ORDER BY decides nothing.
    fn compound<'q>(
        &self,
        query: &'q Query<'a>,
        with: &With<'a, 'q>,
        nested: bool,
    ) -> Option<Compound> {
        // The first arm adds the WITH list of the query itself.
        let mut inner = with.to_vec();
        if !query.with.is_empty() {
            inner.push(&query.with);
        }
        let mut arms = vec![self.arm(query, with, "", false)?];
        for (_, arm) in &query.compound {
            arms.push(self.arm(arm, &inner, "", false)?);
        }
        let visible = arms.first()?.visible;
        if arms.iter().any(|arm| arm.visible != visible) {
            return None;
        }
        let all = query.compound.iter().all(|(kind, _)| kind.is_none());
        let queries: Vec<&Query<'_>> = std::iter::once(query)
            .chain(query.compound.iter().map(|(_, arm)| arm))
            .collect();
        let mut fields = Vec::new();
        for at in 0..visible {
            // A literal NULL takes the kind of the other arms in UNION ALL.
            let typed: Vec<&Field> = arms
                .iter()
                .zip(&queries)
                .filter(|(_, query)| !(all && null(query, at)))
                .map(|(arm, _)| arm.fields.get(at))
                .collect::<Option<_>>()?;
            let (mut kind, mut affinity) = typed
                .first()
                .map_or((None, Affinity::None), |field| (field.kind, field.affinity));
            if typed
                .iter()
                .any(|field| (field.kind, field.affinity) != (kind, affinity))
            {
                // Only the output and ORDER BY of a whole UNION ALL read the
                // values, and both take them as they are.
                let boolean = typed.iter().any(|field| field.kind == Some(Kind::Bool));
                if nested || !all || boolean {
                    return None;
                }
                (kind, affinity) = (None, Affinity::None);
            }
            // SQLite takes the type of a boolean from the first arm, but in a
            // derived table or CTE from the last.
            if kind == Some(Kind::Bool)
                && (null(query, at) || nested && queries.iter().any(|arm| null(arm, at)))
            {
                return None;
            }
            let approximate = typed.iter().any(|field| field.approximate);
            if approximate && !all {
                return None;
            }
            fields.push(Field {
                name: arms.first()?.fields.get(at)?.name.clone(),
                kind,
                affinity,
                approximate,
            });
        }
        let mut order = Vec::new();
        for term in &query.order {
            // SQLite also looks in the other arms and for equal expressions.
            let at = match query.nodes.get(term.expr)?.kind {
                Syntax::Literal(Literal::Integer(number)) => {
                    usize::try_from(number).ok()?.checked_sub(1)?
                }
                Syntax::Column(name) if name.qualifier.is_none() => {
                    // An alias, or a column of the first arm, which SQLite
                    // finds as an equal expression if only one source has it.
                    let named = |item: &Item<'_>| match *item {
                        Item::Term {
                            alias: Some(alias), ..
                        } => alias.eq_ignore_ascii_case(name.name),
                        Item::Term { expr, alias: None } if query.joins.is_empty() => matches!(
                            query.nodes.get(expr).map(|node| node.kind),
                            Some(Syntax::Column(column))
                                if column.name.eq_ignore_ascii_case(name.name)
                        ),
                        _ => false,
                    };
                    query.items.iter().any(named).then_some(())?;
                    fields
                        .iter()
                        .position(|field| field.name.eq_ignore_ascii_case(name.name))?
                }
                _ => return None,
            };
            // A sum of reals goes to the output only.
            (!fields.get(at)?.approximate).then_some(())?;
            order.push((at, term.descending, term.nulls_first));
        }
        let mut chain = Compound {
            sources: Vec::new(),
            nodes: Vec::new(),
            fields,
            key: Vec::new(),
            visible,
            order: Vec::new(),
            ties: 0,
        };
        chain.join(query, arms, nested)?;
        let limited = nested && query.bounds.is_some();
        chain.finish(if nested && !limited { &[] } else { &order }, limited)?;
        Some(chain)
    }

    /// The source that the block of a nested query gives. `identity` is
    /// different in each two of its rows.
    fn finish(
        &self,
        query: &Query<'a>,
        mut block: Block<'a>,
        identity: Vec<Expr>,
        name: &'a str,
        guarded: bool,
    ) -> Option<Scope<'a>> {
        // A collation of the output would hold for the query around.
        if query
            .items
            .iter()
            .any(|item| matches!(*item, Item::Term { expr, .. } if collated(query, expr)))
        {
            return None;
        }
        let mut fields = Vec::new();
        for (name, &expr) in block.names.iter().zip(&block.outputs) {
            fields.push(block.field(name, expr)?);
        }
        let visible = fields.len();
        let mut key = Vec::new();
        for expr in identity {
            let at = match block.outputs.iter().position(|&old| old == expr) {
                Some(at) => at,
                None => {
                    block.outputs.push(expr);
                    fields.push(block.field("", expr)?);
                    block.names.push(String::new());
                    fields.len().checked_sub(1)?
                }
            };
            if !key.contains(&at) {
                key.push(at);
            }
        }
        // A query around starts its order with the one of the rows that LIMIT
        // takes, as SQLite shows them.
        let window = block.window.take();
        let written = if window.is_some() {
            if let Some(insert) = block.insert(query, visible) {
                block.inserts.push(insert);
            }
            block.order.clone()
        } else if block.grouped || block.distinct {
            Vec::new()
        } else {
            block.source_order()
        };
        let mut order = Vec::new();
        for term in written {
            let at = match block.outputs.iter().position(|&old| old == term.expr) {
                Some(at) => at,
                None => {
                    block.outputs.push(term.expr);
                    fields.push(block.field("", term.expr)?);
                    block.names.push(String::new());
                    fields.len().checked_sub(1)?
                }
            };
            order.push((at, term.descending, term.nulls_first));
        }
        // The values that a program or a sum gives can be of several classes,
        // and a sum of them is not exact.
        // Those of an arm are guarded where its rows meet the others.
        for computed in block.computed.iter_mut().filter(|_| guarded) {
            computed.guard = Guard {
                equal: true,
                extreme: true,
            };
        }
        // So are the columns of a table function that the query gives.
        for &expr in block.outputs.iter().take(visible).filter(|_| guarded) {
            if let Expr::Column(column) = expr
                && let Some(From::Each { guards, .. }) = block
                    .scopes
                    .0
                    .get_mut(column.source)
                    .map(|scope| &mut scope.from)
                && let Some(guard) = guards.get_mut(column.index)
            {
                *guard = Guard {
                    equal: true,
                    extreme: true,
                };
            }
        }
        if block.uses_approximate(true) {
            return None;
        }
        let first = block.first;
        let solid = block.scopes.0.len() == 1
            && !key.is_empty()
            && key.iter().all(|&at| {
                matches!(block.outputs.get(at), Some(&Expr::Column(column))
                if block.scopes.0.first().is_some_and(|scope| {
                    matches!(scope.from, From::Table(_)) && scope.key == [column.index]
                }))
            });
        let always = block.grouped && block.group.is_empty() && window.is_none();
        // The rows that LIMIT takes need the whole order, so such a query is no
        // nested query to `build`.
        let bounds = if first {
            let limit = Window {
                limit: WindowValue::Constant(1),
                offset: WindowValue::Constant(0),
            };
            Some((key.clone(), limit))
        } else {
            window.map(|window| (Vec::new(), window))
        };
        let mut plan = build(block, self.numbered, bounds.is_none())?;
        if let Some((keys, window)) = bounds {
            let input = plan.nodes.len().checked_sub(1)?;
            plan.push(Node::Limit {
                input,
                keys,
                window,
            });
        }
        Some(Scope {
            name,
            required: (0..fields.len()).collect(),
            fields,
            visible,
            key,
            from: From::Query(Box::new(plan)),
            subquery: false,
            solid,
            always,
            order,
            merged: Vec::new(),
        })
    }

    /// Reads a query in an expression, and the columns that it compares with
    /// those around it. A correlated one has inner joins only.
    fn correlated<'q>(
        &self,
        query: &'q Query<'a>,
        with: &With<'a, 'q>,
        outer: &mut Scopes<'a>,
    ) -> Option<Correlated<'a>> {
        if query.distinct
            || !query.group.is_empty()
            || query.having.is_some()
            || !query.compound.is_empty()
        {
            return None;
        }
        let mut block = block(self, query, with, Some(outer), None)?;
        if !block.calls.is_empty() {
            return None;
        }
        block.window = None;
        let correlated = std::mem::take(&mut block.correlated);
        if !correlated.is_empty() && block.scopes.has_each() {
            return None;
        }
        let mut inner: Vec<Expr> = Vec::new();
        for &(_, column) in &correlated {
            if !inner.contains(&Expr::Column(column)) {
                inner.push(Expr::Column(column));
            }
        }
        // The joins of its own queries in expressions do not count.
        if !inner.is_empty()
            && block
                .joins
                .iter()
                .zip(block.scopes.0.iter().skip(1))
                .any(|(join, scope)| join.kind != JoinKind::Inner && !scope.subquery)
        {
            return None;
        }
        Some((block, correlated, inner))
    }

    /// Adds the block of a query in an expression as a source, which a LEFT
    /// JOIN after all joins reads. It has one row for each value of
    /// `identity`, and `compared` are columns around it and of the block that
    /// must be equal.
    fn joined(
        &self,
        query: &Query<'a>,
        block: Block<'a>,
        identity: Vec<Expr>,
        compared: &[(Column, Expr)],
        outer: &mut Scopes<'a>,
    ) -> Option<(JoinSpec, Vec<Column>)> {
        // The place of each column among those of the source.
        let mut places = block.outputs.clone();
        for &expr in &identity {
            if !places.contains(&expr) {
                places.push(expr);
            }
        }
        let outputs = block.outputs.len();
        let mut scope = self.finish(query, block, identity, "", true)?;
        // No name reads it.
        scope.visible = 0;
        scope.subquery = true;
        let source = outer.0.len();
        outer.0.push(scope);
        let mut pairs = Vec::new();
        for &(column, expr) in compared {
            let index = places.iter().position(|&old| old == expr)?;
            outer.require(column)?;
            pairs.push((column, Column { source, index }));
        }
        let single = pairs.len() <= 1;
        let mut pairs = pairs.into_iter();
        let join = JoinSpec {
            kind: JoinKind::Left,
            key: pairs.next(),
            equal: pairs.collect(),
            terms: Vec::new(),
            inputs: Vec::new(),
            single,
        };
        let columns = (0..outputs).map(|index| Column { source, index }).collect();
        Some((join, columns))
    }

    /// The source and the value of a scalar query or of `EXISTS`.
    fn subquery<'q>(
        &self,
        query: &'q Query<'a>,
        exists: bool,
        with: &With<'a, 'q>,
        outer: &mut Scopes<'a>,
    ) -> Option<(JoinSpec, Value)> {
        // Whether the query takes no more than its first rows: more than one
        // makes no difference to EXISTS.
        let limited = match query.bounds {
            None => false,
            Some(Bounds::Limit(Literal::Integer(limit))) if exists => {
                (limit >= 1).then_some(false)?
            }
            Some(Bounds::Limit(Literal::Integer(1))) => true,
            Some(_) => return None,
        };
        let (mut block, correlated, inner) = self.correlated(query, with, outer)?;
        let compared: Vec<(Column, Expr)> = correlated
            .iter()
            .map(|&(outer, inner)| (outer, Expr::Column(inner)))
            .collect();
        // The aggregates whose values are read, if the query has a row for
        // each key only.
        let mut template = None;
        if exists {
            // With an aggregate, EXISTS is always true.
            if block.grouped {
                return None;
            }
            block.order.clear();
            block.outputs = vec![Expr::Rows];
            block.names = vec!["exists".to_owned()];
            block
                .computed
                .retain(|computed| computed.place != Place::Joined);
            block.grouped = true;
        } else if block.outputs.len() != 1 {
            return None;
        } else if block.grouped {
            if limited {
                return None;
            }
            block.order.clear();
            // The template computes outside, where no guard refuses the 0 of
            // `coalesce` beside a real value.
            let inexact = block.outputs.iter().any(|&e| block.approximate(e, true));
            if !inner.is_empty() || inexact {
                template = Some(block.template()?);
            }
        } else if limited && !block.order.is_empty() {
            block.first = true;
        } else {
            // A value by the primary key of the only table.
            let primary = block.scopes.0.len() == 1
                && inner.iter().any(|&expr| {
                    matches!(expr, Expr::Column(column)
                        if block.scopes.0.first().is_some_and(|scope| scope.key == [column.index]))
                });
            if !primary || !matches!(block.outputs.first(), Some(Expr::Column(_))) {
                return None;
            }
            block.order.clear();
        }
        if block.grouped {
            block.written = inner.len();
            block.group.clone_from(&inner);
        }
        let of = block.outputs.first().map_or(Subtype::Unknown, |&output| {
            leaving(&block.aggregates, output)
        });
        let (join, columns) = self.joined(query, block, inner.clone(), &compared, outer)?;
        let text = |part: &str| Piece::Text(part.to_owned());
        let value = if exists {
            let test = if inner.is_empty() {
                " > 0)"
            } else {
                " IS NOT NULL)"
            };
            vec![
                text("("),
                Piece::Column(*columns.first()?, Subtype::Unknown),
                text(test),
            ]
        } else if let Some(template) = template {
            template.value(&columns)?
        } else {
            vec![Piece::Column(*columns.first()?, of)]
        };
        Some((join, value))
    }

    /// The sources and the value of `left IN (query)`. `only` says that only
    /// whether a row matches counts.
    fn membership<'q>(
        &self,
        query: &'q Query<'a>,
        left: Column,
        only: bool,
        with: &With<'a, 'q>,
        outer: &mut Scopes<'a>,
    ) -> Option<(Vec<JoinSpec>, Value)> {
        if query.bounds.is_some() {
            return None;
        }
        let (mut block, correlated, inner) = self.correlated(query, with, outer)?;
        let &[Expr::Column(right)] = block.outputs.as_slice() else {
            return None;
        };
        // SQLite applies an affinity between a column and another value.
        if block.grouped || !comparable(block.scopes.field(right)?, outer.field(left)?) {
            return None;
        }
        let right = Expr::Column(right);
        let mut keys = inner.clone();
        if !keys.contains(&right) {
            keys.push(right);
        }
        let mut compared: Vec<(Column, Expr)> = correlated
            .iter()
            .map(|&(outer, inner)| (outer, Expr::Column(inner)))
            .collect();
        block.order.clear();
        block.grouped = true;
        block.group.clone_from(&keys);
        block.written = keys.len();
        block.outputs = vec![Expr::Rows];
        block.names = vec!["found".to_owned()];
        compared.push((left, right));
        let (join, columns) = self.joined(query, block, keys, &compared, outer)?;
        compared.pop();
        let mut joins = vec![join];
        let text = |part: &str| Piece::Text(part.to_owned());
        let found = Piece::Column(*columns.first()?, Subtype::Unknown);
        if only {
            return Some((joins, vec![text("("), found, text(" IS NOT NULL)")]));
        }
        // For each key: 0 for no rows, 2 for a NULL among them, else 1. The
        // value changes less often than the numbers, so fewer rows change.
        let (mut block, _, _) = self.correlated(query, with, outer)?;
        let count = (Function::Count, right);
        block.aggregates = vec![count];
        let input = |name: &str, expr| {
            let input = Input {
                alias: ALIAS.to_owned(),
                name: name.to_owned(),
                affinity: Affinity::None,
                subtype: Subtype::Unknown,
            };
            (input, expr)
        };
        let rows = format!("{}.\"v2\"", quote(ALIAS));
        let values = format!("{}.\"v1\"", quote(ALIAS));
        block.computed.push(Computed {
            place: Place::Grouped,
            text: Text {
                text: format!(
                    "CASE WHEN {rows} = 0 THEN 0 WHEN {values} < {rows} THEN 2 ELSE 1 END"
                ),
                marks: Vec::new(),
                queries: 0,
                inputs: vec![input("v2", Expr::Rows), input("v1", Expr::Metric(0))],
            },
            guard: Guard::default(),
        });
        block.outputs = vec![Expr::Computed(block.computed.len().checked_sub(1)?)];
        block.names = vec!["state".to_owned()];
        block.order.clear();
        block.grouped = true;
        block.group.clone_from(&inner);
        block.written = inner.len();
        let (join, columns) = self.joined(query, block, inner, &compared, outer)?;
        joins.push(join);
        let state = Piece::Column(*columns.first()?, Subtype::Unknown);
        let value = vec![
            text("(CASE WHEN "),
            found,
            text(" IS NOT NULL THEN 1 WHEN coalesce("),
            state.clone(),
            text(", 0) = 0 THEN 0 WHEN "),
            Piece::Column(left, Subtype::Unknown),
            text(" IS NULL OR "),
            state,
            text(" = 2 THEN NULL ELSE 0 END)"),
        ];
        Some((joins, value))
    }
}

/// Whether the engine compares two columns as SQLite does. Only an equal text
/// matches a TEXT column, so a column of `json_each` can be compared as it is.
fn comparable(one: &Field, two: &Field) -> bool {
    let text = |text: &Field, other: &Field| {
        text.kind == Some(Kind::Text) && other.affinity == Affinity::Blob
    };
    one.kind.is_some() && one.kind == two.kind || text(one, two) || text(two, one)
}

/// The block of a query in an expression, the columns around it and of it that
/// must be equal, and its own of those.
type Correlated<'a> = (Block<'a>, Vec<(Column, Column)>, Vec<Expr>);

/// The list of the CTE that a name means, its level and place in it.
fn find_cte<'a, 'q>(
    with: &With<'a, 'q>,
    name: &str,
) -> Option<(usize, &'q [syntax::Cte<'a>], usize)> {
    with.iter().enumerate().rev().find_map(|(level, list)| {
        let at = list
            .iter()
            .position(|cte| cte.name.eq_ignore_ascii_case(name))?;
        Some((level, *list, at))
    })
}

/// The source and the values that the block around a split aggregate has.
type Base<'a> = (Scope<'a>, BTreeMap<Id, Value>);

/// The terms of the output, HAVING and ORDER BY.
fn results<'q>(query: &'q Query<'_>) -> impl Iterator<Item = Id> + 'q {
    query
        .items
        .iter()
        .filter_map(|item| match *item {
            Item::Term { expr, .. } => Some(expr),
            Item::Wildcard(_) => None,
        })
        .chain(query.having)
        .chain(query.order.iter().map(|order| order.expr))
}

/// The aggregate calls of the output, HAVING and ORDER BY, and whether these
/// read a query outside them.
fn calls(query: &Query<'_>) -> (Vec<Id>, bool) {
    let mut stack: Vec<Id> = results(query).collect();
    let (mut calls, mut asks) = (Vec::new(), false);
    while let Some(id) = stack.pop() {
        let Some(node) = query.nodes.get(id) else {
            continue;
        };
        if aggregate_call(&node.kind, node.args.len()) {
            calls.push(id);
            continue;
        }
        asks |= matches!(
            node.kind,
            Syntax::Subquery(_) | Syntax::Exists(_) | Syntax::InQuery { .. }
        );
        stack.extend_from_slice(&node.args);
    }
    calls.sort_unstable();
    calls.dedup();
    (calls, asks)
}

/// The nodes that a clause of the query reads.
fn reached(query: &Query<'_>) -> BTreeSet<Id> {
    let mut stack: Vec<Id> = results(query)
        .chain(query.joins.iter().filter_map(|join| join.on))
        .chain(query.filter)
        .chain(query.group.iter().copied())
        .collect();
    let mut reached = BTreeSet::new();
    while let Some(id) = stack.pop() {
        if reached.insert(id)
            && let Some(node) = query.nodes.get(id)
        {
            stack.extend_from_slice(&node.args);
        }
    }
    reached
}

/// Whether the unqualified name can be a column of a source below the split.
fn below(columns: &BTreeSet<String>, name: Name<'_>) -> bool {
    name.qualifier.is_none()
        && (hidden(name.name) || columns.contains(&name.name.to_ascii_lowercase()))
}

/// Whether HAVING, or a term of ORDER BY that is more than one name, names a
/// column of the sources below a split aggregate outside its calls. SQLite
/// reads that column, but the block around has only the aliases, and it gives
/// its queries no names.
fn reads_below(query: &Query<'_>, columns: &BTreeSet<String>) -> Option<bool> {
    let mut stack: Vec<Id> = query.having.into_iter().collect();
    for order in &query.order {
        // A term that is one name is the alias first.
        let (root, _) = uncollated(query, order.expr)?;
        if !matches!(query.nodes.get(root)?.kind, Syntax::Column(_)) {
            stack.push(root);
        }
    }
    while let Some(id) = stack.pop() {
        let node = query.nodes.get(id)?;
        if aggregate_call(&node.kind, node.args.len()) {
            continue;
        }
        if matches!(node.kind, Syntax::Column(name) if below(columns, name)) {
            return Some(true);
        }
        stack.extend_from_slice(&node.args);
    }
    Some(false)
}

/// An aggregate over all rows beside queries in expressions: the aggregate
/// without them is a nested query with one row, and the block around it joins
/// the queries and computes the output. HAVING is its WHERE.
fn split<'a, 'q>(
    statement: &Statement<'a>,
    query: &'q Query<'a>,
    with: &With<'a, 'q>,
    calls: &[Id],
) -> Option<Block<'a>> {
    let mut inner = query.clone();
    inner.distinct = false;
    inner.having = None;
    inner.order = Vec::new();
    inner.bounds = None;
    inner.items = Vec::new();
    let mut texts: Vec<&str> = Vec::new();
    let mut values = BTreeMap::new();
    let over = query
        .nodes
        .iter()
        .filter(|node| matches!(node.kind, Syntax::Over { .. }));
    let in_window = under(query, over.flat_map(|node| node.args.iter().copied()));
    let in_having = under(query, query.having);
    for &id in calls {
        let node = query.nodes.get(id)?;
        let Syntax::Call { name, filter, .. } = node.kind else {
            return None;
        };
        // Only a minimum or a maximum can keep the subtype of its argument.
        let arguments = node.args.len().saturating_sub(usize::from(filter));
        let subtype = match function(name, arguments)? {
            Called::List(_) if in_window.contains(&id) => Subtype::Unknown,
            Called::List(ListKind::Array | ListKind::Object)
                if !windowed(query) || in_having.contains(&id) =>
            {
                Subtype::Json
            }
            Called::List(_) => Subtype::Plain,
            Called::Value(Function::Extreme(_)) => Subtype::Unknown,
            Called::Value(_) => Subtype::Plain,
        };
        let span = node.span;
        let text = statement.sql.get(span.start..span.end)?;
        // Equal texts are one value, but each `?` is another parameter.
        let found = texts
            .iter()
            .position(|&old| old == text && !text.contains(['?', '$']));
        let index = found.unwrap_or_else(|| {
            texts.push(text);
            inner.items.push(Item::Term {
                expr: id,
                alias: None,
            });
            texts.len().saturating_sub(1)
        });
        values.insert(
            id,
            vec![Piece::Column(Column { source: 0, index }, subtype)],
        );
    }
    let block = block(statement, &inner, with, None, None)?;
    let columns: BTreeSet<String> = block
        .scopes
        .0
        .iter()
        .flat_map(|scope| scope.fields.iter().take(scope.visible))
        .map(|field| field.name.to_ascii_lowercase())
        .collect();
    if reads_below(query, &columns)? {
        return None;
    }
    let mut scope = statement.finish(&inner, block, Vec::new(), "", true)?;
    scope.visible = 0;
    let mut around = query.clone();
    around.from = None;
    around.joins = Vec::new();
    around.filter = query.having;
    around.having = None;
    self::block(statement, &around, with, None, Some((scope, values)))
}

/// How many blocks a statement can have.
const MAX_BLOCKS: usize = 64;

/// Whether the output at `at` is a literal NULL.
fn null(query: &Query<'_>, at: usize) -> bool {
    let terms = query.items.iter().map(|item| match *item {
        Item::Term { expr, .. } => Some(expr),
        Item::Wildcard(_) => None,
    });
    terms
        .take(at.saturating_add(1))
        .collect::<Option<Vec<_>>>()
        .and_then(|terms| query.nodes.get(*terms.get(at)?))
        .is_some_and(|node| matches!(node.kind, Syntax::Literal(Literal::Null)))
}

/// The arms of a compound query as sources, and the nodes that combine them.
struct Compound {
    sources: Vec<PlanSource>,
    nodes: Vec<Node>,
    /// The columns of the last node.
    fields: Vec<Field>,
    /// Those that are different in each two of its rows.
    key: Vec<usize>,
    visible: usize,
    order: Vec<SortColumn>,
    ties: usize,
}

impl Compound {
    /// Adds the scans of the arms and the nodes between them, from left to right.
    fn join(&mut self, query: &Query<'_>, arms: Vec<Scope<'_>>, nested: bool) -> Option<()> {
        let count = arms.len();
        let mut keys = Vec::new();
        let mut kinds = Vec::new();
        for (source, arm) in arms.into_iter().enumerate() {
            keys.push(arm.key);
            let From::Query(plan) = arm.from else {
                return None;
            };
            let nested = Nested {
                kinds: arm.fields.iter().map(|field| field.kind).collect(),
                approximate: arm.fields.iter().map(|field| field.approximate).collect(),
                plan: *plan,
            };
            kinds.push(arm.fields);
            self.sources.push(PlanSource::Query(Box::new(nested)));
            self.nodes.push(Node::Scan { source });
        }
        let visible = self.visible;
        // The node of the arms so far.
        let mut top = 0;
        self.key = keys.first()?.clone();
        let mut next = 1;
        while next < count {
            let kind = query.compound.get(next.checked_sub(1)?)?.0;
            let named = |from: usize| (from, (0..visible).map(Cell::Column).collect::<Vec<_>>());
            let inputs = if kind.is_some() {
                let inputs = vec![named(top), named(next)];
                next = next.checked_add(1)?;
                self.fields.truncate(visible);
                self.key = (0..visible).collect();
                inputs
            } else {
                // A run of UNION ALL is one node, with one number for each arm.
                let mut parts = vec![(top, std::mem::take(&mut self.key))];
                while next < count && query.compound.get(next.checked_sub(1)?)?.0.is_none() {
                    parts.push((next, keys.get(next)?.clone()));
                    next = next.checked_add(1)?;
                }
                let mut hidden = Vec::new();
                for (part, (_, key)) in parts.iter().enumerate() {
                    for &at in key {
                        hidden.push((part, at));
                    }
                }
                let inputs = parts
                    .iter()
                    .enumerate()
                    .map(|(part, &(from, _))| {
                        let mut cells = named(from).1;
                        cells.push(Cell::Arm(i64::try_from(part).ok()?));
                        cells.extend(hidden.iter().map(|&(of, at)| {
                            if of == part {
                                Cell::Column(at)
                            } else {
                                Cell::Null
                            }
                        }));
                        Some((from, cells))
                    })
                    .collect::<Option<Vec<_>>>()?;
                let mut fields: Vec<Field> = (0..visible)
                    .map(|at| self.fields.get(at).cloned())
                    .collect::<Option<_>>()?;
                fields.push(Field {
                    name: String::new(),
                    kind: Some(Kind::Integer),
                    affinity: Affinity::None,
                    approximate: false,
                });
                for &(part, at) in &hidden {
                    let (from, _) = *parts.get(part)?;
                    // The first part is the arms before, the others are arms.
                    let field = if part == 0 && from >= count {
                        self.fields.get(at)?
                    } else {
                        kinds.get(from)?.get(at)?
                    };
                    fields.push(Field {
                        name: String::new(),
                        ..field.clone()
                    });
                }
                self.fields = fields;
                self.key = (visible..self.fields.len()).collect();
                inputs
            };
            let last = next == count;
            let guards = self
                .fields
                .iter()
                .enumerate()
                .map(|(at, field)| {
                    // Values of no kind can be 1 in one row and 1.0 in another.
                    let computed = at < visible && field.kind.is_none();
                    Guard {
                        equal: computed && (kind.is_some() || nested && last),
                        extreme: computed && nested && last,
                    }
                })
                .collect();
            top = self.nodes.len();
            self.nodes.push(Node::Set {
                kind,
                inputs,
                guards,
            });
        }
        Some(())
    }

    /// Ends the nodes with the named columns and those that tell rows apart,
    /// and orders the rows by `order`.
    fn finish(&mut self, order: &[(usize, bool, bool)], limited: bool) -> Option<()> {
        let mut columns: Vec<usize> = (0..self.visible).collect();
        columns.extend(self.key.iter().copied().filter(|&at| at >= self.visible));
        let place = |at| columns.iter().position(|&column| column == at);
        let key: Vec<usize> = self
            .key
            .iter()
            .map(|&at| place(at))
            .collect::<Option<_>>()?;
        self.fields = columns
            .iter()
            .map(|&at| self.fields.get(at).cloned())
            .collect::<Option<_>>()?;
        self.ties = order.len();
        // The number of an arm has no text for the comparison, so the rows that
        // LIMIT takes are ordered by their values first.
        let values = if limited { self.visible } else { 0 };
        let hidden = (0..values)
            .chain(key.iter().copied().filter(|&at| at >= values))
            .filter(|&at| !order.iter().any(|term| term.0 == at))
            .map(|at| (at, false, true));
        self.order = order
            .iter()
            .copied()
            .chain(hidden)
            .map(|(column, descending, nulls_first)| {
                Some(SortColumn {
                    column,
                    descending,
                    nulls_first,
                    computed: self.fields.get(column)?.kind.is_none(),
                })
            })
            .collect::<Option<_>>()?;
        self.key = key;
        let input = self.nodes.len().checked_sub(1)?;
        self.nodes.push(Node::Map { input, columns });
        Some(())
    }

    /// As [`Block::insert`], for the columns that the text can name.
    fn insert(&self, query: &Query<'_>) -> Option<(usize, String, bool)> {
        let written = self.order.get(..self.ties)?;
        let terms = (0..self.visible)
            .filter(|&at| !written.iter().any(|term| term.column == at))
            .map(|at| format!("{} ASC NULLS FIRST", at.saturating_add(1)))
            .collect();
        order_insert(query, terms)
    }

    fn plan(self, window: Option<Window>) -> Plan {
        let names = self.fields.iter().take(self.visible);
        Plan {
            inserts: Vec::new(),
            sink: Sink {
                names: names.map(|field| field.name.clone()).collect(),
                order: self.order,
                ties: self.ties,
                window,
            },
            sources: self.sources,
            nodes: self.nodes,
            programs: Vec::new(),
        }
    }

    /// The source that a nested compound query gives.
    fn scope(mut self, name: &str) -> Scope<'_> {
        let fields = self.fields.to_vec();
        let key = std::mem::take(&mut self.key);
        let visible = self.visible;
        let order = self
            .order
            .iter()
            .take(self.ties)
            .map(|term| (term.column, term.descending, term.nulls_first))
            .collect();
        let mut plan = self.plan(None);
        plan.sink.names = fields.iter().map(|field| field.name.clone()).collect();
        Scope {
            name,
            required: (0..fields.len()).collect(),
            fields,
            visible,
            key,
            from: From::Query(Box::new(plan)),
            subquery: false,
            solid: false,
            always: false,
            order,
            merged: Vec::new(),
        }
    }
}

/// Whether the blocks of a query, with each CTE in the place of its name, are
/// few and not deeply nested: the stack of the storage thread and its memory
/// bear only so much. It stops at the first block over a limit.
fn bounded<'a, 'q>(
    query: &'q Query<'a>,
    with: &With<'a, 'q>,
    level: usize,
    blocks: &mut usize,
) -> Option<()> {
    *blocks = blocks.checked_add(1)?;
    if level > syntax::MAX_QUERIES || *blocks > MAX_BLOCKS {
        return None;
    }
    let below = level.checked_add(1)?;
    let mut with = with.to_vec();
    if !query.with.is_empty() {
        with.push(&query.with);
    }
    for table in query
        .from
        .iter()
        .chain(query.joins.iter().map(|join| &join.table))
    {
        match &table.relation {
            Relation::Query(query) => bounded(query, &with, below, blocks)?,
            Relation::Name(name) => {
                if let Some((level, list, at)) = find_cte(&with, name) {
                    let mut visible = with.get(..level)?.to_vec();
                    visible.push(list.get(..at)?);
                    bounded(&list.get(at)?.query, &visible, below, blocks)?;
                }
            }
            // Its arguments are among the nodes of the query.
            Relation::Each(..) => {}
        }
    }
    for (_, arm) in &query.compound {
        bounded(arm, &with, level, blocks)?;
    }
    for node in &query.nodes {
        // `IN` can read its query twice.
        let (at, times) = match node.kind {
            Syntax::Subquery(at) | Syntax::Exists(at) => (at, 1),
            Syntax::InQuery { at, .. } => (at, 2),
            _ => continue,
        };
        for _ in 0..times {
            bounded(query.subqueries.get(at)?, &with, below, blocks)?;
        }
    }
    Some(())
}

/// Whether a query names this table, in any of its parts.
fn reads(query: &Query<'_>, name: &str) -> bool {
    query
        .from
        .iter()
        .chain(query.joins.iter().map(|join| &join.table))
        .any(|table| match &table.relation {
            Relation::Name(other) => other.eq_ignore_ascii_case(name),
            Relation::Query(query) => reads(query, name),
            Relation::Each(..) => false,
        })
        || query.with.iter().any(|cte| reads(&cte.query, name))
        || query.subqueries.iter().any(|query| reads(query, name))
        || query.compound.iter().any(|(_, arm)| reads(arm, name))
}

fn block<'a, 'q>(
    statement: &Statement<'a>,
    query: &'q Query<'a>,
    with: &With<'a, 'q>,
    outer: Option<&mut Scopes<'a>>,
    base: Option<Base<'a>>,
) -> Option<Block<'a>> {
    if base.is_none() && outer.is_none() && query.from.is_some() && query.group.is_empty() {
        let (calls, asks) = calls(query);
        if asks && !calls.is_empty() {
            return split(statement, query, with, &calls);
        }
    }
    let mut with = with.to_vec();
    if !query.with.is_empty() {
        with.push(&query.with);
    }
    let sql = statement.sql;
    let params = statement.params;
    let mut scopes = Scopes(Vec::new());
    let based = base.is_some();
    let mut values = BTreeMap::new();
    if let Some((scope, given)) = base {
        scopes.push(scope)?;
        values = given;
    } else if let Some(from) = &query.from {
        statement.source(from, &with, &mut scopes)?;
    }
    // Without a table, the only columns are those of the queries.
    let bare = based || query.from.is_none();
    if bare
        && (query.filter.is_some() && !based
            || query.having.is_some()
            || !query.group.is_empty()
            || query
                .items
                .iter()
                .any(|item| matches!(item, Item::Wildcard(_))))
    {
        return None;
    }
    let mut joins = Vec::new();
    for join in &query.joins {
        match &join.table.relation {
            Relation::Each(function, arguments) if !scopes.0.is_empty() => {
                scopes.each(function, arguments, join.table.alias.unwrap_or(function))?;
            }
            _ => statement.source(&join.table, &with, &mut scopes)?,
        }
        joins.push(JoinSpec {
            kind: join.kind,
            key: None,
            equal: Vec::new(),
            terms: Vec::new(),
            inputs: Vec::new(),
            single: false,
        });
    }
    let unsupported = |join: &syntax::Join<'_>| {
        !join.using.is_empty() || matches!(join.kind, JoinKind::Right | JoinKind::Full)
    };
    if scopes.has_each() && query.joins.iter().any(unsupported) {
        return None;
    }
    let using = scopes.using(&query.joins)?;
    // `x IN` as a whole term of WHERE drops the rows alike for 0 and NULL.
    let mut terms = Vec::new();
    if let Some(filter) = query.filter {
        conjuncts(query, filter, &mut terms)?;
    }
    let reached = reached(query);
    let mut order: Vec<(usize, &syntax::Node<'_>)> = query
        .nodes
        .iter()
        .enumerate()
        .filter(|(id, _)| reached.contains(id))
        .collect();
    if scopes.0.is_empty() {
        // The first query gives the rows that the others join.
        order.sort_by_key(|(_, node)| match node.kind {
            Syntax::Exists(_) => false,
            Syntax::Subquery(at) => !query.subqueries.get(at).is_some_and(|nested| {
                nested.items.iter().any(
                    |item| matches!(*item, Item::Term { expr, .. } if aggregates(nested, expr)),
                )
            }),
            _ => true,
        });
    }
    for (id, node) in order {
        let value = match node.kind {
            Syntax::Subquery(at) | Syntax::Exists(at) => {
                let exists = matches!(node.kind, Syntax::Exists(_));
                let nested = query.subqueries.get(at)?;
                let start = scopes.0.is_empty();
                let (join, value) = statement.subquery(nested, exists, &with, &mut scopes)?;
                if !start {
                    joins.push(join);
                } else if !scopes.0.first()?.always {
                    return None;
                }
                value
            }
            Syntax::InQuery { negated, at } => {
                let nested = query.subqueries.get(at)?;
                let &[left] = node.args.as_slice() else {
                    return None;
                };
                let Syntax::Column(name) = query.nodes.get(left)?.kind else {
                    return None;
                };
                let left = scopes.column(name)?;
                let only = !negated && terms.contains(&id);
                let (added, value) =
                    statement.membership(nested, left, only, &with, &mut scopes)?;
                joins.extend(added);
                if negated {
                    let text = |part: &str| Piece::Text(part.to_owned());
                    std::iter::once(text("(NOT "))
                        .chain(value)
                        .chain([text(")")])
                        .collect()
                } else {
                    value
                }
            }
            _ => continue,
        };
        values.insert(id, value);
    }
    if scopes.0.is_empty() {
        return None;
    }
    // No join and no group reads a query.
    let asks = |node: &syntax::Node<'_>| {
        matches!(
            node.kind,
            Syntax::Subquery(_) | Syntax::Exists(_) | Syntax::InQuery { .. }
        )
    };
    if query
        .joins
        .iter()
        .filter_map(|join| join.on)
        .chain(query.group.iter().copied())
        .any(|root| any(query, root, &asks))
    {
        return None;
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
        using,
        outer,
        correlated: Vec::new(),
        values,
        sql,
        query,
        decided: vec![false; scopes.0.len()],
        scopes,
        padded: padding(joins.iter().map(|join| join.kind)),
        joins,
        equal: Vec::new(),
        late: Vec::new(),
        aliases,
        marks: &statement.marks,
        params,
        shadowed,
        group: Vec::new(),
        aggregates: Vec::new(),
        lists: Vec::new(),
        inserts: Vec::new(),
        computed: Vec::new(),
        filters: BTreeMap::new(),
        calls: Vec::new(),
        overs: Vec::new(),
        windowable: false,
        reads: Reads::Above,
    };
    resolver.arguments()?;
    let outputs = outputs(&mut resolver)?;
    let filters = resolver.joined()?;
    // Over the queries alone, each aggregate call is a value of one of them.
    let grouped = !based
        && (!query.group.is_empty()
            || outputs
                .iter()
                .any(|output| output.of.is_err_and(|id| aggregates(query, id))));
    if grouped && query.from.is_none() {
        return None;
    }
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
    resolver.windowable = true;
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
    resolver.windowable = false;
    resolver.reads = Reads::Having;
    let having = resolver.having(query.having, grouped);
    resolver.reads = Reads::Above;
    let having = having?;
    resolver.windowable = true;
    let (window, terms) = if query.compound.is_empty() {
        (
            window(query, resolver.marks, params)?,
            query.order.as_slice(),
        )
    } else {
        (None, [].as_slice())
    };
    let mut order = Vec::new();
    for term in terms {
        let (bare, collations) = uncollated(query, term.expr)?;
        let named = match resolver.node(bare)?.kind {
            Syntax::Column(name) if name.qualifier.is_none() => resolver.alias(name),
            _ => None,
        };
        let number = resolver.numbered(bare, outputs.len())?;
        let expr = if let Some(at) = number {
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
        let expr = resolver.folded(expr, &collations, grouped)?;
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
    let overs = resolver.overs;
    let mut block = Block {
        inserts: Vec::new(),
        correlated: resolver.correlated,
        first: false,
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
        lists: resolver.lists,
        computed: resolver.computed,
        programs: resolver.filters,
        calls: resolver.calls,
        having,
        distinct: query.distinct,
        order,
        window,
    };
    block.inserts = block.ties(&overs);
    block.inserts.append(&mut resolver.inserts);
    Some(block)
}

/// Where each column and computed cell is in the rows of the nodes.
#[derive(Debug)]
struct Layout {
    required: Vec<Vec<usize>>,
    /// The computed cells that follow the columns of each source.
    cells: Vec<usize>,
    /// The position of each computed expression among those of its place.
    ranks: Vec<usize>,
    /// The columns that the windows read, and the calls in the order of their
    /// values, which follow those columns.
    windowed: Vec<Expr>,
    calls: Vec<usize>,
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
                    Place::On(_) | Place::Grouped | Place::Windowed => None,
                }
            }
            Expr::Rows | Expr::Metric(_) | Expr::Window(_) => None,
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

    /// The position of an expression after the windows.
    fn windowed(&self, layout: &Layout, expr: Expr) -> Option<usize> {
        let calls = layout.windowed.len();
        match expr {
            Expr::Window(at) => calls.checked_add(layout.calls.iter().position(|&c| c == at)?),
            Expr::Computed(at) if self.computed.get(at)?.place == Place::Windowed => calls
                .checked_add(layout.calls.len())?
                .checked_add(*layout.ranks.get(at)?),
            expr => layout.windowed.iter().position(|&old| old == expr),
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
                queries: computed.text.queries,
            });
        }
        if let Some(filter) = self.programs.get(&place) {
            program.filter = Some(filter.text.clone());
            all.push(Text {
                text: String::new(),
                marks: filter.marks.clone(),
                inputs: filter.inputs.clone(),
                queries: filter.queries,
            });
        }
        if program.expressions.is_empty() && program.filter.is_none() {
            return Some(None);
        }
        for (input, expr) in all.inputs {
            program.args.push(match (place, expr) {
                (Place::Scan(_), Expr::Column(column)) => layout.local(column)?,
                (Place::Grouped, expr) => self.group(layout, expr)?,
                (Place::Windowed, expr) => self.windowed(layout, expr)?,
                (_, expr) => self.row(layout, expr)?,
            });
            program.inputs.push(input);
        }
        program.parameters = all.marks;
        program.queries = all.queries;
        if numbered {
            program.parameters.sort_unstable();
            program.parameters.dedup();
        }
        Some(Some(program))
    }

    /// The program of the arguments of a table function, which gives the
    /// required columns.
    fn each(
        &self,
        layout: &Layout,
        call: &Text,
        guards: &[Guard],
        required: &[usize],
        numbered: bool,
    ) -> Option<Program> {
        let mut program = Program {
            numbered,
            queries: call.queries,
            parameters: call.marks.clone(),
            table: Some(format!("{} AS {}", call.text, quote(EACH_ALIAS))),
            ..Program::default()
        };
        for &index in required.iter().filter(|&&index| index != ORDINAL) {
            let column = format!("{}.{}", quote(EACH_ALIAS), quote(EACH_FIELDS.get(index)?));
            program.expressions.push(column);
            program.guards.push(*guards.get(index)?);
        }
        for (input, expr) in &call.inputs {
            program.args.push(self.row(layout, *expr)?);
            program.inputs.push(input.clone());
        }
        if numbered {
            program.parameters.sort_unstable();
            program.parameters.dedup();
        }
        Some(program)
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

fn build(mut block: Block<'_>, numbered: bool, nested: bool) -> Option<Plan> {
    // What gives each row one place, after the order of the statement. The
    // rows of a nested query have no order.
    let hidden = if nested { Vec::new() } else { block.hidden()? };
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
    let mut layout = Layout {
        required: block
            .scopes
            .0
            .iter()
            .map(|scope| scope.required.clone())
            .collect(),
        cells,
        ranks,
        windowed: Vec::new(),
        calls: Vec::new(),
    };
    // What tells the rows that a window reads apart.
    let identity = block.identity();
    let kindless: Vec<bool> = block
        .calls
        .iter()
        .map(|call| block.window_kind(call).is_none())
        .collect();
    let inexact: Vec<bool> = block.calls.iter().map(|call| block.inexact(call)).collect();
    let loose: Vec<Column> = block
        .order
        .iter()
        .map(|order| order.expr)
        .chain(hidden.iter().map(|order| order.expr))
        .chain(identity.iter().copied())
        .chain(block.calls.iter().flat_map(Call::terms))
        .chain(
            block
                .lists
                .iter()
                .flat_map(|list| list.order.iter().map(|order| order.expr)),
        )
        .filter_map(|expr| match expr {
            Expr::Column(column) if block.scopes.kind(column).is_none() => Some(column),
            _ => None,
        })
        .collect();
    let mut programs = Vec::new();
    let mut calls = Vec::new();
    for scope in &block.scopes.0 {
        if let From::Each { call, guards, .. } = &scope.from {
            calls.push(programs.len());
            programs.push(block.each(&layout, call, guards, &scope.required, numbered)?);
        }
    }
    let mut calls = calls.into_iter();
    let sources_of = std::mem::take(&mut block.scopes.0)
        .into_iter()
        .map(|scope| {
            Some(match scope.from {
                From::Table(schema) => PlanSource::Table(Source {
                    schema,
                    required: scope.required,
                }),
                From::Query(plan) => PlanSource::Query(Box::new(Nested {
                    kinds: scope.fields.iter().map(|field| field.kind).collect(),
                    approximate: scope.fields.iter().map(|field| field.approximate).collect(),
                    plan: *plan,
                })),
                From::Each { .. } => PlanSource::Each {
                    program: calls.next()?,
                    width: scope.required.len(),
                },
            })
        })
        .collect::<Option<_>>()?;
    let mut plan = Plan {
        inserts: std::mem::take(&mut block.inserts),
        sources: sources_of,
        nodes: Vec::new(),
        programs,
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
        Expr::Column(column) => loose.contains(&column),
        Expr::Window(at) => kindless.get(at) == Some(&true),
        Expr::Rows => false,
    };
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
                    Function::List(list) => Metric::List(at, list),
                })
            })
            .collect::<Option<Vec<_>>>()?;
        let lists = block
            .lists
            .iter()
            .map(|list| {
                Some(Listing {
                    kind: list.kind,
                    distinct: list.distinct,
                    separator: match &list.separator {
                        Separator::Constant(text) => Separator::Constant(text.clone()),
                        &Separator::Value(expr) => Separator::Value(block.row(&layout, expr)?),
                    },
                    order: list
                        .order
                        .iter()
                        .map(|order| {
                            Some(SortColumn {
                                column: block.row(&layout, order.expr)?,
                                descending: order.descending,
                                nulls_first: order.nulls_first,
                                computed: computed(order.expr),
                            })
                        })
                        .collect::<Option<_>>()?,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        top = plan.push(Node::Aggregate {
            input: top,
            keys,
            metrics,
            lists,
        });
        for term in std::mem::take(&mut block.having) {
            top = filter(&mut plan, top, term, |expr| block.group(&layout, expr))?;
        }
        let program = block.program(&layout, Place::Grouped, numbered)?;
        top = compute(&mut plan, top, program);
    }
    let plain = |expr| {
        if block.grouped {
            block.group(&layout, expr)
        } else {
            block.row(&layout, expr)
        }
    };
    let ordered: Vec<Expr> = block
        .order
        .iter()
        .chain(&hidden)
        .map(|order| order.expr)
        .collect();
    if !block.calls.is_empty() {
        let later = |expr: &Expr| match *expr {
            Expr::Window(_) => true,
            Expr::Computed(at) => block
                .computed
                .get(at)
                .is_some_and(|computed| computed.place == Place::Windowed),
            _ => false,
        };
        let after = block
            .computed
            .iter()
            .filter(|computed| computed.place == Place::Windowed)
            .flat_map(|computed| computed.text.inputs.iter().map(|input| input.1));
        let mut needed = Vec::new();
        for expr in block
            .calls
            .iter()
            .flat_map(Call::terms)
            .chain(identity.iter().copied())
            .chain(block.outputs.iter().copied())
            .chain(ordered.iter().copied())
            .chain(after)
        {
            if !later(&expr) && !needed.contains(&expr) {
                needed.push(expr);
            }
        }
        let columns = needed
            .iter()
            .map(|&expr| plain(expr))
            .collect::<Option<_>>()?;
        top = plan.push(Node::Map {
            input: top,
            columns,
        });
        let at = |expr| needed.iter().position(|&old| old == expr);
        let mut calls: Vec<usize> = Vec::new();
        for (first, window) in block.calls.iter().enumerate() {
            if calls.contains(&first) {
                continue;
            }
            let group: Vec<(usize, &Call)> = block
                .calls
                .iter()
                .enumerate()
                .filter(|(_, call)| call.same_window(window))
                .collect();
            let ties = identity.iter().map(|&expr| (expr, false, true));
            let order = window
                .order
                .iter()
                .copied()
                .chain(ties)
                .map(|(expr, descending, nulls_first)| {
                    Some(SortColumn {
                        column: at(expr)?,
                        descending,
                        nulls_first,
                        computed: computed(expr),
                    })
                })
                .collect::<Option<_>>()?;
            top = plan.push(Node::Window {
                input: top,
                window: Box::new(Windowing {
                    partition: window
                        .partition
                        .iter()
                        .map(|&e| at(e))
                        .collect::<Option<_>>()?,
                    order,
                    peers: window.order.len(),
                    whole: window.whole,
                    functions: group
                        .iter()
                        .map(|(_, call)| call.function(at))
                        .collect::<Option<_>>()?,
                    inexact: group
                        .iter()
                        .map(|&(index, _)| inexact.get(index).copied())
                        .collect::<Option<_>>()?,
                }),
            });
            calls.extend(group.iter().map(|call| call.0));
        }
        layout.windowed = needed;
        layout.calls = calls;
        let program = block.program(&layout, Place::Windowed, numbered)?;
        top = compute(&mut plan, top, program);
    }
    let position = |expr| {
        if !block.calls.is_empty() {
            block.windowed(&layout, expr)
        } else if block.grouped {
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
    let order_columns = ordered
        .iter()
        .map(|&expr| position(expr))
        .collect::<Option<Vec<_>>>()?;
    let directions = block
        .order
        .iter()
        .chain(&hidden)
        .map(|order| (order.descending, order.nulls_first));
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
    bounded(&query, &[], 1, &mut 0)?;
    let numbered = syntax::lex(sql)?
        .iter()
        .any(|(token, _)| matches!(token, Token::Marker(Some(_))));
    let statement = Statement {
        sql,
        params,
        specs,
        marks: marks(sql, params)?,
        numbered,
    };
    if !query.compound.is_empty() {
        let window = window(&query, &statement.marks, params)?;
        let chain = statement.compound(&query, &[], false)?;
        return Some(chain.plan(window));
    }
    let block = block(&statement, &query, &[], None, None)?;
    if block.uses_approximate(false) {
        return None;
    }
    build(block, numbered, false)
}

#[cfg(test)]
pub(super) mod tests;
