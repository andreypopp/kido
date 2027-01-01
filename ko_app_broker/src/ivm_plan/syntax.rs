//! One query block as written. Names are not yet resolved.

mod each;
mod lex;

pub(super) use each::EACH_COLUMNS;

pub(super) use lex::{Span, Token, lex};

use super::scalar;
use super::{Comparison, JoinKind, execute::Real};
use crate::ivm::SetKind;
use std::collections::BTreeSet;

const RESERVED: [&str; 37] = [
    "SELECT",
    "DISTINCT",
    "FROM",
    "AS",
    "INNER",
    "JOIN",
    "LEFT",
    "OUTER",
    "ON",
    "WHERE",
    "AND",
    "OR",
    "IS",
    "NOT",
    "IN",
    "GROUP",
    "HAVING",
    "BY",
    "ORDER",
    "LIMIT",
    "OFFSET",
    "ASC",
    "DESC",
    "NULLS",
    "FIRST",
    "LAST",
    "NULL",
    "TRUE",
    "FALSE",
    "CURRENT_DATE",
    "CURRENT_TIME",
    "CURRENT_TIMESTAMP",
    "CASE",
    "CAST",
    "EXISTS",
    "RAISE",
    "COLLATE",
];

/// The other words that SQLite does not read as an alias without `AS`, or that
/// continue an expression.
const NOT_ALIAS: [&str; 24] = [
    "BETWEEN",
    "CROSS",
    "DO",
    "ESCAPE",
    "EXCEPT",
    "FILTER",
    "FULL",
    "GLOB",
    "INDEXED",
    "INTERSECT",
    "ISNULL",
    "LIKE",
    "MATCH",
    "NATURAL",
    "NOTNULL",
    "OVER",
    "REGEXP",
    "RIGHT",
    "THEN",
    "ELSE",
    "UNION",
    "USING",
    "WHEN",
    "WINDOW",
];

#[derive(Clone, Copy, Debug)]
pub(super) struct Name<'a> {
    pub qualifier: Option<&'a str>,
    pub name: &'a str,
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Literal<'a> {
    Marker,
    Null,
    Bool(bool),
    Integer(i64),
    Real(Real),
    Text(&'a str),
}

#[derive(Clone, Debug)]
pub(super) enum Relation<'a> {
    /// A table or a CTE.
    Name(&'a str),
    Query(Box<Query<'a>>),
    /// `json_each` or `json_tree` with its arguments.
    Each(&'a str, Vec<Id>),
}

#[derive(Clone, Debug)]
pub(super) struct Table<'a> {
    pub relation: Relation<'a>,
    pub alias: Option<&'a str>,
}

#[derive(Clone, Debug)]
pub(super) struct Cte<'a> {
    pub name: &'a str,
    /// The names of the column list, or none.
    pub columns: Vec<&'a str>,
    pub query: Query<'a>,
}

#[derive(Clone, Debug)]
pub(super) struct Join<'a> {
    pub kind: JoinKind,
    pub table: Table<'a>,
    pub on: Option<Id>,
    /// The names of `USING`.
    pub using: Vec<&'a str>,
}

fn each_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("json_each") || name.eq_ignore_ascii_case("json_tree")
}

/// The position of a node in [`Query::nodes`].
pub(super) type Id = usize;

#[derive(Clone, Copy, Debug)]
pub(super) enum Kind<'a> {
    Column(Name<'a>),
    Literal(Literal<'a>),
    /// A number or a blob that only SQLite reads.
    Opaque,
    /// A window function. Its node has the arguments, then the partition and
    /// order terms of the window at `window` in [`Query::windows`].
    Over {
        name: &'a str,
        star: bool,
        args: usize,
        window: usize,
    },
    /// `filter`: the last argument is that of `FILTER (WHERE …)`.
    Call {
        name: &'a str,
        distinct: bool,
        star: bool,
        filter: bool,
        /// Its place in [`Query::calls`], for an aggregate that can have an
        /// ORDER BY. Its terms follow the arguments.
        tail: Option<usize>,
    },
    Compare(Comparison),
    In {
        negated: bool,
    },
    IsNull {
        negated: bool,
    },
    And,
    Or,
    Not,
    Cast,
    Collate(&'a str),
    /// A query as a value, at this position in [`Query::subqueries`].
    Subquery(usize),
    /// `EXISTS` with such a query.
    Exists(usize),
    /// `IN` with such a query.
    InQuery {
        negated: bool,
        at: usize,
    },
    /// A query that reads only `json_each` of the row around it, alone or with
    /// `EXISTS` or `IN`, which is a computed value of that row. The arguments
    /// are the left side of `IN`, if `left`, then each column of a query around
    /// it and each literal in it.
    Each {
        /// The position of the names of its sources in [`Query::sources`].
        at: usize,
        left: bool,
        /// Its value has an affinity, as that of a `CAST`.
        typed: bool,
    },
    /// An operator that only SQLite computes.
    Other,
}

#[derive(Clone, Debug)]
pub(super) struct Node<'a> {
    pub kind: Kind<'a>,
    pub args: Vec<Id>,
    /// The bytes of the node, and those with the parentheses around it.
    pub span: Span,
    pub outer: Span,
    pub height: usize,
}

#[derive(Clone, Debug)]
pub(super) enum Item<'a> {
    Wildcard(Option<&'a str>),
    Term { expr: Id, alias: Option<&'a str> },
}

/// The bounds in the order of the text, which is the order of their parameters.
#[derive(Clone, Debug)]
pub(super) enum Bounds<'a> {
    Limit(Literal<'a>),
    LimitOffset(Literal<'a>, Literal<'a>),
    OffsetLimit(Literal<'a>, Literal<'a>),
}

#[derive(Clone, Debug)]
pub(super) struct Order {
    pub expr: Id,
    pub descending: bool,
    pub nulls_first: bool,
}

#[derive(Clone, Debug)]
pub(super) struct Query<'a> {
    pub with: Vec<Cte<'a>>,
    pub subqueries: Vec<Query<'a>>,
    /// The arms after this one, each with its operator, `None` for UNION ALL.
    /// ORDER BY and LIMIT of this query are those of the whole.
    pub compound: Vec<(Option<SetKind>, Query<'a>)>,
    /// An arm after the first one, whose names no one reads.
    pub later: bool,
    pub distinct: bool,
    pub items: Vec<Item<'a>>,
    /// `None` without FROM.
    pub from: Option<Table<'a>>,
    pub joins: Vec<Join<'a>>,
    pub filter: Option<Id>,
    pub group: Vec<Id>,
    pub having: Option<Id>,
    pub order: Vec<Order>,
    pub bounds: Option<Bounds<'a>>,
    /// The bytes of each bound, in the order of the text.
    pub bound_spans: Vec<Span>,
    /// The byte after the terms of ORDER BY, or where they would be.
    pub order_end: usize,
    pub nodes: Vec<Node<'a>>,
    /// The window of each [`Kind::Over`].
    pub windows: Vec<Window<'a>>,
    /// The names of the sources of each [`Kind::Each`].
    pub sources: Vec<Vec<&'a str>>,
    pub calls: Vec<Arguments>,
}

/// The end of the arguments of a call.
#[derive(Clone, Debug)]
pub(super) struct Arguments {
    pub order: Vec<Order>,
    /// The byte of the closing parenthesis.
    pub end: usize,
}

/// What `OVER` says. A frame that is not the default one has no plan.
#[derive(Clone, Debug)]
pub(super) struct Window<'a> {
    /// The name in the `WINDOW` clause, until that is read.
    pub name: Option<&'a str>,
    pub partition: Vec<Id>,
    pub order: Vec<Order>,
    /// The frame is the whole partition, also with an ORDER BY.
    pub whole: Option<bool>,
    /// The byte after the terms of ORDER BY, or where they would be.
    pub end: usize,
    /// The text has a frame.
    pub framed: bool,
}

/// SQLite's limit on the depth of an expression.
const MAX_DEPTH: usize = 1_000;
/// The walks of the nodes use the stack of the storage thread, which has 2 MiB.
/// The walks of AND, OR and simple conditions have small frames. An expression
/// that SQLite computes must be lower, see [`MAX_COMPUTED`]. Flat chains of AND,
/// OR, `+` and `||` are one node, and parentheses are none.
const MAX_HEIGHT: usize = MAX_DEPTH + 2;
pub(super) const MAX_COMPUTED: usize = 200;

/// How tightly an operator binds, as SQLite orders them.
const OR: u8 = 1;
const AND: u8 = 2;
const NOT: u8 = 3;
const EQUALITY: u8 = 4;
const RELATION: u8 = 5;
const BITS: u8 = 6;
const SUM: u8 = 7;
const PRODUCT: u8 = 8;
const CONCAT: u8 = 9;
const SIGN: u8 = 11;

#[derive(Debug)]
enum Infix {
    Or,
    And,
    Compare(Comparison),
    Is {
        negated: bool,
    },
    /// `+` and `||`, whose chains are one node.
    Chain(Chain),
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Chain {
    Add,
    Concat,
}

/// What waits for the expression that the parser reads.
#[derive(Debug)]
enum Frame<'a> {
    Infix {
        op: Infix,
        power: u8,
        left: Id,
    },
    /// `-`, `+`, `~` or `NOT`.
    Prefix {
        op: &'a str,
        power: u8,
        start: usize,
    },
    Group {
        start: usize,
    },
    /// The low bound of `BETWEEN`, until its `AND`.
    Between {
        value: Id,
    },
    /// The arguments of a call, of `IN`, of `CASE` or of `FILTER`.
    List {
        list: List<'a>,
        start: usize,
        args: Vec<Id>,
    },
}

#[derive(Debug)]
enum List<'a> {
    Call {
        name: &'a str,
        distinct: bool,
    },
    In {
        negated: bool,
    },
    Case,
    Cast,
    Filter {
        name: &'a str,
        distinct: bool,
        star: bool,
        tail: Option<usize>,
    },
}

#[derive(Debug)]
struct Parser<'a> {
    tokens: std::vec::IntoIter<(Token<'a>, Span)>,
    /// Where the last token that was taken ends.
    end: usize,
    nodes: Vec<Node<'a>>,
    /// The `+` and `||` chains that can still take a term.
    chains: Vec<(Id, Chain)>,
    subqueries: Vec<Query<'a>>,
    windows: Vec<Window<'a>>,
    sources: Vec<Vec<&'a str>>,
    calls: Vec<Arguments>,
    /// The parser reads the ORDER BY of a call.
    ordering: bool,
    /// How many queries are around the one that the parser reads.
    depth: usize,
    /// The parser reads the query of a [`Kind::Each`].
    in_each: bool,
}

/// Whether the name is that of an aggregate that joins the values of rows.
fn listing(name: &str) -> bool {
    [
        "group_concat",
        "string_agg",
        "json_group_array",
        "json_group_object",
    ]
    .iter()
    .any(|other| name.eq_ignore_ascii_case(other))
}

/// How deep queries can nest, for the stack of the storage thread.
pub(super) const MAX_QUERIES: usize = 12;

/// Where a [`Kind::Each`] is.
#[derive(Clone, Copy, Debug)]
enum Form {
    Scalar,
    Exists,
    /// After this value.
    In(Id),
}

/// What the parser reads after an operand.
enum Next {
    Operand,
    Operator(Id),
}

impl<'a> Parser<'a> {
    fn current(&self) -> Option<Token<'a>> {
        self.tokens.as_slice().first().map(|(token, _)| *token)
    }

    fn start(&self) -> usize {
        self.tokens
            .as_slice()
            .first()
            .map_or(self.end, |token| token.1.start)
    }

    fn next(&mut self) -> Option<Token<'a>> {
        let (token, span) = self.tokens.next()?;
        self.end = span.end;
        Some(token)
    }

    fn take(&mut self, token: Token<'a>) -> bool {
        let found = self.current() == Some(token);
        if found {
            self.next();
        }
        found
    }

    fn is_keyword(&self, keyword: &str) -> bool {
        matches!(self.current(), Some(Token::Word(word)) if word.eq_ignore_ascii_case(keyword))
    }

    fn keyword(&mut self, keyword: &str) -> bool {
        let found = self.is_keyword(keyword);
        if found {
            self.next();
        }
        found
    }

    fn list<T>(&mut self, mut one: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        let mut items = vec![one(self)?];
        while self.take(Token::Comma) {
            items.push(one(self)?);
        }
        Some(items)
    }

    fn identifier(&mut self, physical: bool) -> Option<&'a str> {
        match self.next()? {
            Token::Quoted(name) if physical || !name.contains('.') => Some(name),
            Token::Word(name) if !RESERVED.iter().any(|word| name.eq_ignore_ascii_case(word)) => {
                Some(name)
            }
            _ => None,
        }
    }

    fn alias(&mut self) -> Option<Option<&'a str>> {
        if self.keyword("AS") {
            return Some(Some(self.identifier(false)?));
        }
        let bare = match self.current() {
            Some(Token::Quoted(_)) => true,
            Some(Token::Word(word)) => !RESERVED
                .iter()
                .chain(&NOT_ALIAS)
                .any(|other| word.eq_ignore_ascii_case(other)),
            _ => false,
        };
        if bare {
            return Some(Some(self.identifier(false)?));
        }
        Some(None)
    }

    fn name(&mut self) -> Option<Name<'a>> {
        let first = self.identifier(true)?;
        if self.take(Token::Dot) {
            Some(Name {
                qualifier: Some(first),
                name: self.identifier(false)?,
            })
        } else {
            (!first.contains('.')).then_some(Name {
                qualifier: None,
                name: first,
            })
        }
    }

    fn literal(&mut self) -> Option<Literal<'a>> {
        for (word, literal) in [
            ("TRUE", Literal::Bool(true)),
            ("FALSE", Literal::Bool(false)),
            ("NULL", Literal::Null),
        ] {
            if self.keyword(word) {
                return Some(literal);
            }
        }
        let negated = self.take(Token::Operator("-"));
        if !negated {
            self.take(Token::Operator("+"));
        }
        let literal = match self.next()? {
            Token::Marker(_) if !negated => Literal::Marker,
            Token::Integer(value) => Literal::Integer(value),
            Token::Real(value) => Literal::Real(value),
            Token::Text(value) if !negated => Literal::Text(value),
            _ => return None,
        };
        if negated {
            negate(literal)
        } else {
            Some(literal)
        }
    }

    fn push(&mut self, kind: Kind<'a>, args: Vec<Id>, start: usize) -> Option<Id> {
        let height = args
            .iter()
            .filter_map(|&arg| self.nodes.get(arg))
            .map(|node| node.height)
            .max()
            .unwrap_or(0)
            .checked_add(1)?;
        if height > MAX_HEIGHT {
            return None;
        }
        let span = Span {
            start,
            end: self.end,
        };
        self.nodes.push(Node {
            kind,
            args,
            span,
            outer: span,
            height,
        });
        self.nodes.len().checked_sub(1)
    }

    fn begin(&self, id: Id) -> Option<usize> {
        Some(self.nodes.get(id)?.outer.start)
    }

    /// Adds `right` to `left` if `left` is such a chain without parentheses.
    fn extend(&mut self, left: Id, kind: Kind<'a>, right: Id) -> Option<bool> {
        let height = self.nodes.get(right)?.height.checked_add(1)?;
        let end = self.end;
        let node = self.nodes.get_mut(left)?;
        let same = matches!(
            (node.kind, kind),
            (Kind::And, Kind::And) | (Kind::Or, Kind::Or)
        ) && node.span == node.outer;
        if same {
            node.args.push(right);
            node.height = node.height.max(height);
            node.span.end = end;
            node.outer.end = end;
        }
        Some(same && node.height <= MAX_HEIGHT)
    }

    fn reduce(&mut self, frame: Frame<'a>, value: Id) -> Option<Id> {
        match frame {
            Frame::Prefix { op, start, .. } => {
                let node = self.nodes.get(value)?;
                if let Kind::Literal(literal @ (Literal::Integer(_) | Literal::Real(_))) = node.kind
                    && node.span == node.outer
                    && (op == "-" || op == "+")
                {
                    let literal = if op == "-" { negate(literal)? } else { literal };
                    return self.push(Kind::Literal(literal), Vec::new(), start);
                }
                let kind = if op.eq_ignore_ascii_case("NOT") {
                    Kind::Not
                } else {
                    Kind::Other
                };
                self.push(kind, vec![value], start)
            }
            Frame::Infix { op, left, .. } => {
                let start = self.begin(left)?;
                let right = self.nodes.get(value)?;
                let null =
                    matches!(right.kind, Kind::Literal(Literal::Null)) && right.span == right.outer;
                let kind = match op {
                    Infix::Or => Kind::Or,
                    Infix::And => Kind::And,
                    Infix::Compare(comparison) => Kind::Compare(comparison),
                    Infix::Is { negated } if null => {
                        return self.push(Kind::IsNull { negated }, vec![left], start);
                    }
                    Infix::Chain(chain) => {
                        if self.chains.last() == Some(&(left, chain))
                            && self
                                .nodes
                                .get(left)
                                .is_some_and(|node| node.span == node.outer)
                        {
                            let height = self.nodes.get(value)?.height.checked_add(1)?;
                            let end = self.end;
                            let node = self.nodes.get_mut(left)?;
                            node.args.push(value);
                            node.height = node.height.max(height);
                            node.span.end = end;
                            node.outer.end = end;
                            return (node.height <= MAX_HEIGHT).then_some(left);
                        }
                        let id = self.push(Kind::Other, vec![left, value], start)?;
                        self.chains.push((id, chain));
                        return Some(id);
                    }
                    Infix::Is { .. } | Infix::Other => Kind::Other,
                };
                if self.extend(left, kind, value)? {
                    return Some(left);
                }
                self.push(kind, vec![left, value], start)
            }
            Frame::Group { .. } | Frame::Between { .. } | Frame::List { .. } => None,
        }
    }

    /// Applies the operators that bind at least as tightly as `power`.
    fn close(&mut self, stack: &mut Vec<Frame<'a>>, mut value: Id, power: u8) -> Option<Id> {
        while let Some(Frame::Infix { power: top, .. } | Frame::Prefix { power: top, .. }) =
            stack.last()
        {
            if *top < power {
                break;
            }
            let frame = stack.pop()?;
            // The operator that ends the node is read, and is no part of it.
            let read = std::mem::replace(&mut self.end, self.nodes.get(value)?.outer.end);
            value = self.reduce(frame, value)?;
            self.end = read;
        }
        Some(value)
    }

    /// Reads one operand or what comes before one.
    fn operand(&mut self, stack: &mut Vec<Frame<'a>>) -> Option<Next> {
        let start = self.start();
        if self.current() == Some(Token::Open)
            && stack
                .iter()
                .filter(|frame| matches!(frame, Frame::Group { .. }))
                .count()
                >= MAX_DEPTH
        {
            return None;
        }
        let exists = matches!(self.tokens.as_slice(), [(Token::Word(word), _), (Token::Open, _), ..]
            if word.eq_ignore_ascii_case("EXISTS"));
        if exists && self.reads_each(2) {
            self.next();
            self.next();
            return self.each(Form::Exists, start).map(Next::Operator);
        }
        if self.current() == Some(Token::Open) && self.reads_each(1) {
            self.next();
            return self.each(Form::Scalar, start).map(Next::Operator);
        }
        if exists
            || matches!(self.tokens.as_slice(), [(Token::Open, _), (Token::Word(word), _), ..]
                if word.eq_ignore_ascii_case("SELECT") || word.eq_ignore_ascii_case("WITH"))
        {
            if exists {
                self.next();
            }
            self.next();
            let query = self.query()?;
            self.take(Token::Close).then_some(())?;
            let at = self.subqueries.len();
            self.subqueries.push(query);
            let kind = if exists {
                Kind::Exists(at)
            } else {
                Kind::Subquery(at)
            };
            return self.push(kind, Vec::new(), start).map(Next::Operator);
        }
        if self.take(Token::Open) {
            stack.push(Frame::Group { start });
            return Some(Next::Operand);
        }
        if let Some(Token::Operator(op @ ("-" | "+" | "~"))) = self.current() {
            self.next();
            stack.push(Frame::Prefix {
                op,
                power: SIGN,
                start,
            });
            return Some(Next::Operand);
        }
        if self.keyword("NOT") {
            stack.push(Frame::Prefix {
                op: "NOT",
                power: NOT,
                start,
            });
            return Some(Next::Operand);
        }
        let list = |list| Frame::List {
            list,
            start,
            args: Vec::new(),
        };
        if self.keyword("CASE") {
            self.keyword("WHEN");
            stack.push(list(List::Case));
            return Some(Next::Operand);
        }
        if self.keyword("CAST") {
            self.take(Token::Open).then_some(())?;
            stack.push(list(List::Cast));
            return Some(Next::Operand);
        }
        let call = matches!(self.tokens.as_slice(), [(Token::Word(word), _), (Token::Open, _), ..]
            if !RESERVED.iter().any(|other| word.eq_ignore_ascii_case(other)));
        if call {
            let name = self.identifier(false)?;
            self.next();
            let distinct = self.keyword("DISTINCT");
            let star = self.take(Token::Star);
            if star || self.current() == Some(Token::Close) {
                self.take(Token::Close).then_some(())?;
                let call = (name, distinct, star, None);
                return self.called(stack, call, Vec::new(), start);
            }
            stack.push(list(List::Call { name, distinct }));
            return Some(Next::Operand);
        }
        let kind = match self.current()? {
            Token::Opaque => {
                self.next();
                Kind::Opaque
            }
            Token::Word(word)
                if ["TRUE", "FALSE", "NULL"]
                    .iter()
                    .any(|other| word.eq_ignore_ascii_case(other)) =>
            {
                Kind::Literal(self.literal()?)
            }
            Token::Word(_) | Token::Quoted(_) => Kind::Column(self.name()?),
            _ => Kind::Literal(self.literal()?),
        };
        self.push(kind, Vec::new(), start).map(Next::Operator)
    }

    /// Whether the tokens after the first `skip` start `SELECT … FROM json_each(`.
    fn reads_each(&self, skip: usize) -> bool {
        let tokens = self.tokens.as_slice().get(skip..).unwrap_or_default();
        let word = |token: Option<&(Token<'_>, Span)>, wanted: &str| matches!(token, Some((Token::Word(word), _)) if word.eq_ignore_ascii_case(wanted));
        if !word(tokens.first(), "SELECT") {
            return false;
        }
        let mut open = 0_usize;
        for (at, (token, _)) in tokens.iter().enumerate() {
            match token {
                Token::Open => open = open.saturating_add(1),
                Token::Close => match open.checked_sub(1) {
                    Some(left) => open = left,
                    None => return false,
                },
                Token::Word(from) if open == 0 && from.eq_ignore_ascii_case("FROM") => {
                    let mut after = tokens.iter().skip(at.saturating_add(1));
                    if matches!(after.next(), Some((Token::Word(name) | Token::Quoted(name), _)) if each_name(name))
                        && matches!(after.next(), Some((Token::Open, _)))
                    {
                        return true;
                    }
                }
                _ => {}
            }
        }
        false
    }

    /// Reads `SELECT … FROM json_each(…) …)`, a query alone or after `EXISTS` or
    /// `IN`, as one node. Its expressions are part of the query around it.
    /// `None` if a name in it could mean something else in the program that
    /// computes the node.
    fn each(&mut self, form: Form, start: usize) -> Option<Id> {
        // One inside another has no plan, and would have no bound on the stack.
        (!std::mem::replace(&mut self.in_each, true)).then_some(())?;
        let query = self.query()?;
        self.take(Token::Close).then_some(())?;
        self.in_each = false;
        let row = each::row(&query, form)?;
        let left = match form {
            Form::In(value) => Some(value),
            Form::Exists | Form::Scalar => None,
        };
        let mut args: Vec<Id> = left.into_iter().collect();
        for leaf in row.leaves {
            args.push(self.nodes.len());
            self.nodes.push(leaf);
        }
        let kind = Kind::Each {
            at: self.sources.len(),
            left: left.is_some(),
            typed: row.typed,
        };
        self.sources.push(row.sources);
        let id = self.push(kind, args, start)?;
        let node = self.nodes.get_mut(id)?;
        // The limit of a computed expression holds inside the query too.
        node.height = node.height.max(row.height.checked_add(1)?);
        (node.height <= MAX_HEIGHT).then_some(id)
    }

    /// A call whose `)` is read.
    fn called(
        &mut self,
        stack: &mut Vec<Frame<'a>>,
        (name, distinct, star, tail): (&'a str, bool, bool, Option<usize>),
        args: Vec<Id>,
        start: usize,
    ) -> Option<Next> {
        if self.keyword("FILTER") {
            self.take(Token::Open).then_some(())?;
            self.keyword("WHERE").then_some(())?;
            stack.push(Frame::List {
                list: List::Filter {
                    name,
                    distinct,
                    star,
                    tail,
                },
                start,
                args,
            });
            return Some(Next::Operand);
        }
        if self.keyword("OVER") {
            if distinct {
                return None;
            }
            return self.over(name, star, args, start).map(Next::Operator);
        }
        let kind = Kind::Call {
            name,
            distinct,
            star,
            filter: false,
            tail,
        };
        self.push(kind, args, start).map(Next::Operator)
    }

    fn over(&mut self, name: &'a str, star: bool, mut args: Vec<Id>, start: usize) -> Option<Id> {
        // Its terms are expressions of their own inside the one that is read.
        let chains = std::mem::take(&mut self.chains);
        let window = if self.take(Token::Open) {
            let window = self.window()?;
            self.take(Token::Close).then_some(())?;
            window
        } else {
            Window {
                name: Some(self.identifier(false)?),
                partition: Vec::new(),
                order: Vec::new(),
                whole: None,
                end: 0,
                framed: false,
            }
        };
        self.chains = chains;
        let kind = Kind::Over {
            name,
            star,
            args: args.len(),
            window: self.windows.len(),
        };
        args.extend(&window.partition);
        args.extend(window.order.iter().map(|order| order.expr));
        self.windows.push(window);
        self.push(kind, args, start)
    }

    /// What is between the parentheses of a window.
    fn window(&mut self) -> Option<Window<'a>> {
        let partition = if self.keyword("PARTITION") {
            self.keyword("BY").then_some(())?;
            self.list(Parser::expr)?
        } else {
            Vec::new()
        };
        let order = self.by("ORDER", Parser::order)?;
        let mut whole = Some(order.is_empty());
        let end = self.end;
        let mut framed = false;
        let rows = self.keyword("ROWS");
        if rows || self.keyword("RANGE") {
            let between = self.keyword("BETWEEN");
            self.keyword("UNBOUNDED").then_some(())?;
            self.keyword("PRECEDING").then_some(())?;
            let mut all = false;
            if between {
                self.keyword("AND").then_some(())?;
                if self.keyword("CURRENT") {
                    self.keyword("ROW").then_some(())?;
                } else {
                    self.keyword("UNBOUNDED").then_some(())?;
                    self.keyword("FOLLOWING").then_some(())?;
                    all = true;
                }
            }
            // ROWS to the current row is not the default: it has no peers.
            (all || !rows && !order.is_empty()).then_some(())?;
            whole = Some(all);
            framed = true;
        }
        Some(Window {
            name: None,
            partition,
            order,
            whole,
            end,
            framed,
        })
    }

    /// The WINDOW clause, and its windows in the calls that name them.
    fn named(&mut self) -> Option<()> {
        let mut named: Vec<(&str, Window<'a>)> = Vec::new();
        if self.keyword("WINDOW") {
            named = self.list(|p| {
                let name = p.identifier(false)?;
                p.keyword("AS").then_some(())?;
                p.take(Token::Open).then_some(())?;
                let window = p.window()?;
                p.take(Token::Close).then_some(())?;
                Some((name, window))
            })?;
        }
        // SQLite takes the last window of a repeated name.
        let mut names = BTreeSet::new();
        if !named
            .iter()
            .all(|named| names.insert(named.0.to_ascii_lowercase()))
        {
            return None;
        }
        for node in &mut self.nodes {
            let Kind::Over { window, .. } = node.kind else {
                continue;
            };
            let call = self.windows.get_mut(window)?;
            let Some(name) = call.name else {
                continue;
            };
            let found = named
                .iter()
                .find(|named| named.0.eq_ignore_ascii_case(name))?;
            *call = found.1.clone();
            node.args.extend(&call.partition);
            node.args.extend(call.order.iter().map(|order| order.expr));
        }
        Some(())
    }

    /// Reads one expression with a stack of its own, so that no depth of
    /// parentheses overflows the thread's.
    fn expr(&mut self) -> Option<Id> {
        let mut stack = Vec::new();
        self.chains.clear();
        loop {
            let Next::Operator(mut value) = self.operand(&mut stack)? else {
                continue;
            };
            loop {
                if let Some(Token::Word(_) | Token::Compare(_) | Token::Star | Token::Operator(_)) =
                    self.current()
                    && let Some(next) = self.operator(&mut stack, value)?
                {
                    match next {
                        Next::Operand => break,
                        Next::Operator(next) => value = next,
                    }
                    continue;
                }
                value = self.close(&mut stack, value, 0)?;
                match stack.pop() {
                    None => return Some(value),
                    Some(Frame::Group { start }) => {
                        self.take(Token::Close).then_some(())?;
                        let end = self.end;
                        self.nodes.get_mut(value)?.outer = Span { start, end };
                    }
                    Some(Frame::List { list, start, args }) => {
                        match self.part(&mut stack, list, start, args, value)? {
                            Next::Operand => break,
                            Next::Operator(next) => value = next,
                        }
                    }
                    Some(_) => return None,
                }
            }
        }
    }

    /// Reads what follows one part of a list.
    fn part(
        &mut self,
        stack: &mut Vec<Frame<'a>>,
        list: List<'a>,
        start: usize,
        mut args: Vec<Id>,
        value: Id,
    ) -> Option<Next> {
        args.push(value);
        let more = match list {
            List::Case => ["WHEN", "THEN", "ELSE"]
                .iter()
                .any(|word| self.keyword(word)),
            List::Call { .. } | List::In { .. } => self.take(Token::Comma),
            List::Cast | List::Filter { .. } => false,
        };
        if more {
            stack.push(Frame::List { list, start, args });
            return Some(Next::Operand);
        }
        let kind = match list {
            List::Case => {
                self.keyword("END").then_some(())?;
                Kind::Other
            }
            List::Cast => {
                self.keyword("AS").then_some(())?;
                let mut open = 0_usize;
                loop {
                    match self.next()? {
                        Token::Open => open = open.checked_add(1)?,
                        Token::Close if open == 0 => break,
                        Token::Close => open = open.checked_sub(1)?,
                        _ => {}
                    }
                }
                Kind::Cast
            }
            List::In { negated } => {
                self.take(Token::Close).then_some(())?;
                // `IN ((SELECT …))` is a list with the first value of the query.
                let scalar = |&arg: &Id| {
                    self.nodes
                        .get(arg)
                        .is_some_and(|node| matches!(node.kind, Kind::Subquery(_)))
                };
                if args.iter().skip(1).any(scalar) {
                    return None;
                }
                Kind::In { negated }
            }
            List::Call { name, distinct } => {
                let mut order = Vec::new();
                if self.in_each && self.is_keyword("ORDER") {
                    self.ordered(&mut args, start)?;
                } else if listing(name) {
                    order = self.call_order()?;
                    args.extend(order.iter().map(|order| order.expr));
                }
                let tail = (!self.in_each && listing(name)).then(|| {
                    let end = self.start();
                    self.calls.push(Arguments { order, end });
                    self.calls.len().saturating_sub(1)
                });
                self.take(Token::Close).then_some(())?;
                return self.called(stack, (name, distinct, false, tail), args, start);
            }
            List::Filter {
                name,
                distinct,
                star,
                tail,
            } => {
                self.take(Token::Close).then_some(())?;
                if self.is_keyword("OVER") {
                    return None;
                }
                Kind::Call {
                    name,
                    distinct,
                    star,
                    filter: true,
                    tail,
                }
            }
        };
        self.push(kind, args, start).map(Next::Operator)
    }

    /// Reads the ORDER BY of an aggregate. Its terms go into the last argument.
    fn ordered(&mut self, args: &mut [Id], start: usize) -> Option<()> {
        let order = self.call_order()?;
        let last = args.last_mut()?;
        let terms = std::iter::once(*last)
            .chain(order.iter().map(|order| order.expr))
            .collect();
        *last = self.push(Kind::Other, terms, start)?;
        Some(())
    }

    /// The terms of the ORDER BY of a call, if there is one. They are not
    /// nested, for the depth of the stack.
    fn call_order(&mut self) -> Option<Vec<Order>> {
        if !self.is_keyword("ORDER") {
            return Some(Vec::new());
        }
        (!std::mem::replace(&mut self.ordering, true)).then_some(())?;
        let chains = std::mem::take(&mut self.chains);
        let order = self.by("ORDER", Parser::order)?;
        self.chains = chains;
        self.ordering = false;
        Some(order)
    }

    /// The operator at the current token, after `value`. The inner `None` is no
    /// operator.
    fn operator(&mut self, stack: &mut Vec<Frame<'a>>, value: Id) -> Option<Option<Next>> {
        let current = self.current()?;
        let negated = matches!(self.tokens.as_slice(), [(Token::Word(not), _), (Token::Word(word), _), ..]
            if not.eq_ignore_ascii_case("NOT")
                && ["IN", "LIKE", "GLOB", "BETWEEN", "REGEXP", "MATCH", "NULL"]
                    .iter()
                    .any(|other| word.eq_ignore_ascii_case(other)));
        if negated {
            self.next();
        }
        if let Some((op, power)) = match current {
            Token::Compare(comparison @ (Comparison::Equal | Comparison::NotEqual)) => {
                Some((Infix::Compare(comparison), EQUALITY))
            }
            Token::Compare(comparison) => Some((Infix::Compare(comparison), RELATION)),
            Token::Star => Some((Infix::Other, PRODUCT)),
            Token::Operator("/" | "%") => Some((Infix::Other, PRODUCT)),
            Token::Operator("+") => Some((Infix::Chain(Chain::Add), SUM)),
            Token::Operator("-") => Some((Infix::Other, SUM)),
            Token::Operator("||") => Some((Infix::Chain(Chain::Concat), CONCAT)),
            Token::Operator("->" | "->>") => Some((Infix::Other, CONCAT)),
            Token::Operator("&" | "|" | "<<" | ">>") => Some((Infix::Other, BITS)),
            _ => None,
        } {
            self.next();
            let left = self.close(stack, value, power)?;
            stack.push(Frame::Infix { op, power, left });
            return Some(Some(Next::Operand));
        }
        if self.keyword("OR") {
            let left = self.close(stack, value, OR)?;
            stack.push(Frame::Infix {
                op: Infix::Or,
                power: OR,
                left,
            });
        } else if self.keyword("AND") {
            let value = self.close(stack, value, NOT)?;
            if let Some(&Frame::Between { value: between }) = stack.last() {
                stack.pop();
                let start = self.begin(between)?;
                let left = self.push(Kind::Other, vec![between, value], start)?;
                stack.push(Frame::Infix {
                    op: Infix::Other,
                    power: EQUALITY,
                    left,
                });
            } else {
                let left = self.close(stack, value, AND)?;
                stack.push(Frame::Infix {
                    op: Infix::And,
                    power: AND,
                    left,
                });
            }
        } else if self.keyword("BETWEEN") {
            let value = self.close(stack, value, EQUALITY)?;
            stack.push(Frame::Between { value });
        } else if self.keyword("IS") {
            let left = self.close(stack, value, EQUALITY)?;
            let not = self.keyword("NOT");
            let op = if self.keyword("DISTINCT") {
                self.keyword("FROM").then_some(())?;
                Infix::Other
            } else {
                Infix::Is { negated: not }
            };
            stack.push(Frame::Infix {
                op,
                power: EQUALITY,
                left,
            });
        } else if self.keyword("ISNULL") {
            return self.postfix(stack, value, Kind::IsNull { negated: false });
        } else if self.keyword("NOTNULL") || negated && self.keyword("NULL") {
            return self.postfix(stack, value, Kind::IsNull { negated: true });
        } else if self.keyword("IN") {
            let value = self.close(stack, value, EQUALITY)?;
            self.take(Token::Open).then_some(())?;
            let start = self.begin(value)?;
            if self.reads_each(0) {
                let id = self.each(Form::In(value), start)?;
                return Some(Some(Next::Operator(id)));
            }
            if self.is_keyword("SELECT") || self.is_keyword("WITH") {
                let query = self.query()?;
                self.take(Token::Close).then_some(())?;
                let at = self.subqueries.len();
                self.subqueries.push(query);
                let id = self.push(Kind::InQuery { negated, at }, vec![value], start)?;
                return Some(Some(Next::Operator(id)));
            }
            if self.take(Token::Close) {
                let id = self.push(Kind::In { negated }, vec![value], start)?;
                return Some(Some(Next::Operator(id)));
            }
            stack.push(Frame::List {
                list: List::In { negated },
                start,
                args: vec![value],
            });
        } else if ["LIKE", "GLOB", "REGEXP", "MATCH", "ESCAPE"]
            .iter()
            .any(|word| self.keyword(word))
        {
            let left = self.close(stack, value, EQUALITY)?;
            stack.push(Frame::Infix {
                op: Infix::Other,
                power: EQUALITY,
                left,
            });
        } else if self.keyword("COLLATE") {
            let value = self.close(stack, value, SIGN)?;
            let name = self.identifier(false)?;
            let start = self.begin(value)?;
            let id = self.push(Kind::Collate(name), vec![value], start)?;
            return Some(Some(Next::Operator(id)));
        } else {
            return Some(None);
        }
        Some(Some(Next::Operand))
    }

    fn postfix(
        &mut self,
        stack: &mut Vec<Frame<'a>>,
        value: Id,
        kind: Kind<'a>,
    ) -> Option<Option<Next>> {
        let value = self.close(stack, value, EQUALITY)?;
        let start = self.begin(value)?;
        let id = self.push(kind, vec![value], start)?;
        Some(Some(Next::Operator(id)))
    }

    fn item(&mut self) -> Option<Item<'a>> {
        if self.take(Token::Star) {
            return Some(Item::Wildcard(None));
        }
        if matches!(
            self.tokens.as_slice(),
            [_, (Token::Dot, _), (Token::Star, _), ..]
        ) {
            let qualifier = self.identifier(true)?;
            self.take(Token::Dot);
            self.take(Token::Star);
            return Some(Item::Wildcard(Some(qualifier)));
        }
        Some(Item::Term {
            expr: self.expr()?,
            alias: self.alias()?,
        })
    }

    fn table(&mut self) -> Option<Table<'a>> {
        let function = match self.tokens.as_slice() {
            [
                (Token::Word(name) | Token::Quoted(name), _),
                (Token::Open, _),
                ..,
            ] if each_name(name) => Some(*name),
            _ => None,
        };
        let relation = if let Some(function) = function {
            self.next();
            self.next();
            let arguments = self.list(Parser::expr)?;
            self.take(Token::Close).then_some(())?;
            (arguments.len() <= 2).then_some(())?;
            Relation::Each(function, arguments)
        } else if self.take(Token::Open) {
            let query = self.query()?;
            self.take(Token::Close).then_some(())?;
            Relation::Query(Box::new(query))
        } else {
            Relation::Name(self.identifier(true)?)
        };
        let alias = self.alias()?;
        // Such a name would hide the function from a query in an expression.
        if matches!(relation, Relation::Name(name) if each_name(name))
            || alias.is_some_and(each_name)
        {
            return None;
        }
        Some(Table { relation, alias })
    }

    fn cte(&mut self) -> Option<Cte<'a>> {
        let name = self.identifier(true)?;
        if each_name(name) {
            return None;
        }
        let columns = if self.take(Token::Open) {
            let columns = self.list(|p| p.identifier(false))?;
            self.take(Token::Close).then_some(())?;
            columns
        } else {
            Vec::new()
        };
        self.keyword("AS").then_some(())?;
        // The hints of SQLite change no rows.
        if self.keyword("NOT") {
            self.keyword("MATERIALIZED").then_some(())?;
        } else {
            self.keyword("MATERIALIZED");
        }
        self.take(Token::Open).then_some(())?;
        let query = self.query()?;
        self.take(Token::Close).then_some(())?;
        Some(Cte {
            name,
            columns,
            query,
        })
    }

    /// One query block, with its own nodes.
    fn query(&mut self) -> Option<Query<'a>> {
        self.depth = self.depth.checked_add(1)?;
        if self.depth > MAX_QUERIES {
            return None;
        }
        let nodes = std::mem::take(&mut self.nodes);
        let subqueries = std::mem::take(&mut self.subqueries);
        let windows = std::mem::take(&mut self.windows);
        let sources = std::mem::take(&mut self.sources);
        let calls = std::mem::take(&mut self.calls);
        let chains = std::mem::take(&mut self.chains);
        let with = if self.keyword("WITH") {
            self.list(Parser::cte)?
        } else {
            Vec::new()
        };
        let mut query = self.select()?;
        loop {
            let kind = if self.keyword("UNION") {
                (!self.keyword("ALL")).then_some(SetKind::Union)
            } else if self.keyword("INTERSECT") {
                Some(SetKind::Intersect)
            } else if self.keyword("EXCEPT") {
                Some(SetKind::Except)
            } else {
                break;
            };
            // Each arm has its own expressions.
            let nodes = std::mem::take(&mut self.nodes);
            let subqueries = std::mem::take(&mut self.subqueries);
            let windows = std::mem::take(&mut self.windows);
            let sources = std::mem::take(&mut self.sources);
            let calls = std::mem::take(&mut self.calls);
            let chains = std::mem::take(&mut self.chains);
            let mut arm = self.select()?;
            arm.calls = std::mem::replace(&mut self.calls, calls);
            arm.sources = std::mem::replace(&mut self.sources, sources);
            arm.windows = std::mem::replace(&mut self.windows, windows);
            arm.later = true;
            arm.nodes = std::mem::replace(&mut self.nodes, nodes);
            arm.subqueries = std::mem::replace(&mut self.subqueries, subqueries);
            self.chains = chains;
            query.compound.push((kind, arm));
        }
        let order = self.by("ORDER", Parser::order)?;
        let order_end = if order.is_empty() {
            self.start()
        } else {
            self.end
        };
        let mut bound_spans = Vec::new();
        let bounds = self.bounds(&mut bound_spans)?;
        self.chains = chains;
        self.depth = self.depth.checked_sub(1)?;
        query.with = with;
        query.order = order;
        query.order_end = order_end;
        query.bounds = bounds;
        query.bound_spans = bound_spans;
        query.subqueries = std::mem::replace(&mut self.subqueries, subqueries);
        query.nodes = std::mem::replace(&mut self.nodes, nodes);
        query.windows = std::mem::replace(&mut self.windows, windows);
        query.sources = std::mem::replace(&mut self.sources, sources);
        query.calls = std::mem::replace(&mut self.calls, calls);
        Some(query)
    }

    /// From SELECT to HAVING. The expressions stay in the parser.
    fn select(&mut self) -> Option<Query<'a>> {
        self.keyword("SELECT").then_some(())?;
        let distinct = self.keyword("DISTINCT");
        let items = self.list(Parser::item)?;
        let mut from = None;
        let mut joins = Vec::new();
        if self.keyword("FROM") {
            from = Some(self.table()?);
            joins = self.joins()?;
        }
        let filter = self.condition("WHERE")?;
        let group = self.by("GROUP", Parser::expr)?;
        let having = self.condition("HAVING")?;
        self.named()?;
        Some(Query {
            with: Vec::new(),
            subqueries: Vec::new(),
            compound: Vec::new(),
            later: false,
            distinct,
            items,
            from,
            joins,
            filter,
            group,
            having,
            order: Vec::new(),
            bounds: None,
            bound_spans: Vec::new(),
            order_end: 0,
            nodes: Vec::new(),
            windows: Vec::new(),
            sources: Vec::new(),
            calls: Vec::new(),
        })
    }

    fn joins(&mut self) -> Option<Vec<Join<'a>>> {
        let mut joins = Vec::new();
        loop {
            let kind = if self.take(Token::Comma) {
                JoinKind::Inner
            } else {
                let kind = if self.keyword("LEFT") {
                    Some(JoinKind::Left)
                } else if self.keyword("RIGHT") {
                    Some(JoinKind::Right)
                } else if self.keyword("FULL") {
                    Some(JoinKind::Full)
                } else {
                    None
                };
                if kind.is_some() {
                    self.keyword("OUTER");
                } else if !(self.keyword("INNER")
                    || self.keyword("CROSS")
                    || self.is_keyword("JOIN"))
                {
                    return Some(joins);
                }
                if !self.keyword("JOIN") {
                    return None;
                }
                kind.unwrap_or(JoinKind::Inner)
            };
            let table = self.table()?;
            let (using, on) = if self.keyword("USING") {
                self.take(Token::Open).then_some(())?;
                let using = self.list(|p| p.identifier(false))?;
                self.take(Token::Close).then_some(())?;
                (using, None)
            } else {
                (Vec::new(), self.condition("ON")?)
            };
            joins.push(Join {
                kind,
                table,
                on,
                using,
            });
        }
    }

    fn condition(&mut self, keyword: &str) -> Option<Option<Id>> {
        if !self.keyword(keyword) {
            return Some(None);
        }
        self.expr().map(Some)
    }

    fn order(&mut self) -> Option<Order> {
        let expr = self.expr()?;
        let descending = self.keyword("DESC");
        if !descending {
            self.keyword("ASC");
        }
        let nulls_first = if !self.keyword("NULLS") {
            !descending
        } else if self.keyword("FIRST") {
            true
        } else {
            self.keyword("LAST").then_some(false)?
        };
        Some(Order {
            expr,
            descending,
            nulls_first,
        })
    }

    fn by<T>(&mut self, keyword: &str, one: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        if !self.keyword(keyword) {
            return Some(Vec::new());
        }
        self.keyword("BY").then_some(())?;
        self.list(one)
    }

    fn bounds(&mut self, spans: &mut Vec<Span>) -> Option<Option<Bounds<'a>>> {
        if !self.keyword("LIMIT") {
            return Some(None);
        }
        let first = self.bound(spans)?;
        Some(Some(if self.keyword("OFFSET") {
            Bounds::LimitOffset(first, self.bound(spans)?)
        } else if self.take(Token::Comma) {
            Bounds::OffsetLimit(first, self.bound(spans)?)
        } else {
            Bounds::Limit(first)
        }))
    }

    fn bound(&mut self, spans: &mut Vec<Span>) -> Option<Literal<'a>> {
        let start = self.start();
        let literal = self.literal()?;
        spans.push(Span {
            start,
            end: self.end,
        });
        Some(literal)
    }
}

fn negate(literal: Literal<'_>) -> Option<Literal<'_>> {
    match literal {
        Literal::Integer(value) => value.checked_neg().map(Literal::Integer),
        Literal::Real(value) => Real::new(-value.get()).map(Literal::Real),
        _ => None,
    }
}

impl<'a> Parser<'a> {
    fn new(tokens: Vec<(Token<'a>, Span)>) -> Self {
        Self {
            tokens: tokens.into_iter(),
            end: 0,
            nodes: Vec::new(),
            chains: Vec::new(),
            subqueries: Vec::new(),
            windows: Vec::new(),
            sources: Vec::new(),
            calls: Vec::new(),
            ordering: false,
            depth: 0,
            in_each: false,
        }
    }
}

/// Whether SQLite gives the node an affinity.
fn affinity(nodes: &[Node<'_>], subqueries: &[Query<'_>], id: Id) -> Option<bool> {
    let node = nodes.get(id)?;
    let inner = |id: &Id| affinity(nodes, subqueries, *id);
    Some(match node.kind {
        // Alone, or under one of those below.
        Kind::Column(_) | Kind::Cast => true,
        Kind::Each { typed, .. } => typed,
        Kind::Collate(_) => inner(node.args.first()?)?,
        Kind::Call { name, .. }
            if ["likely", "unlikely", "likelihood"]
                .iter()
                .any(|hint| name.eq_ignore_ascii_case(hint)) =>
        {
            inner(node.args.first()?)?
        }
        // A query takes that of its result. A value of a query around the
        // aggregates of a query is one without a table.
        Kind::Subquery(at) => {
            let query = subqueries.get(at)?;
            match query.items.as_slice() {
                [Item::Term { expr, .. }] if query.from.is_none() => {
                    affinity(&query.nodes, &query.subqueries, *expr)?
                }
                _ => false,
            }
        }
        _ => false,
    })
}

/// Whether SQLite gives the value of an expression of a program an affinity,
/// which is lost when another program reads the value. Also true for a text
/// that the parser does not read.
pub(super) fn affine(text: &str) -> bool {
    let read = || {
        let mut p = Parser::new(lex(text)?);
        let id = p.expr()?;
        p.current().is_none().then_some(())?;
        affinity(&p.nodes, &p.subqueries, id)
    };
    read().unwrap_or(true)
}

pub(super) fn parse(sql: &str) -> Option<Query<'_>> {
    let tokens = lex(sql)?;
    // These names are those of the values that a program reads. A program
    // finds them by a text search, so no literal may have one either.
    let reserved = |(token, _): &(Token<'_>, Span)| match token {
        Token::Word(name) | Token::Quoted(name) => name
            .get(..scalar::ALIAS.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(scalar::ALIAS)),
        Token::Text(text) => text.to_ascii_lowercase().contains(scalar::ALIAS),
        _ => false,
    };
    if tokens.iter().any(reserved) {
        return None;
    }
    let mut p = Parser::new(tokens);
    let query = p.query()?;
    p.take(Token::Semicolon);
    p.current().is_none().then_some(query)
}

/// `sql` with the same parameters and a window that shows every row, or `None`
/// if it has no window.
pub(super) fn unwindowed(sql: &str) -> Option<String> {
    let query = parse(sql)?;
    let (limit, offset) = ("-1-0*", "0*");
    let forms = match query.bounds? {
        Bounds::Limit(_) => [limit, offset],
        Bounds::LimitOffset(..) => [limit, offset],
        Bounds::OffsetLimit(..) => [offset, limit],
    };
    let mut text = sql.to_owned();
    for (span, form) in query.bound_spans.iter().zip(forms).rev() {
        let value = sql.get(span.start..span.end)?;
        text.replace_range(span.start..span.end, &format!("{form}({value})"));
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::lex::{Token, lex};
    use super::parse;

    fn lexed(text: &str) -> Option<f64> {
        let tokens = lex(text)?;
        match tokens.iter().map(|&(token, _)| token).collect::<Vec<_>>()[..] {
            [Token::Real(value)] => Some(value.get()),
            [Token::Operator("-"), Token::Real(value)] => Some(-value.get()),
            [Token::Operator("+"), Token::Real(value)] => Some(value.get()),
            _ => None,
        }
    }

    /// Integers of up to 15 digits for which `digits / 10^scale` lies next to a
    /// midpoint of two f64. There the quotient `digits * 2^(shift - scale) / 5^scale`
    /// has 54 bits and almost no remainder, or one that almost completes it.
    fn near_midpoints(scale: u32) -> Vec<u64> {
        let (five, ten) = (5_u128.pow(scale), 10_u128.pow(scale));
        let half = five.div_ceil(2);
        let mut found = Vec::new();
        let mut inverse = 1_u128;
        for up in 0..90_u32 {
            let shift = scale.checked_add(up).unwrap();
            let low = ten.checked_shl(53).unwrap().checked_shr(shift).unwrap();
            let high = ten.checked_shl(54).unwrap().checked_shr(shift).unwrap();
            for rest in 1..five.min(5) {
                for above in [true, false] {
                    let remainder = if above {
                        rest
                    } else {
                        five.checked_sub(rest).unwrap()
                    };
                    let first = remainder
                        .checked_mul(inverse)
                        .and_then(|product| product.checked_rem(five))
                        .unwrap();
                    let steps = low.saturating_sub(first).div_ceil(five);
                    for step in 0..4 {
                        let digits = steps
                            .checked_add(step)
                            .and_then(|steps| steps.checked_mul(five))
                            .and_then(|digits| digits.checked_add(first))
                            .unwrap();
                        if digits == 0 || digits >= high.min(1_000_000_000_000_000) {
                            break;
                        }
                        let quotient = digits
                            .checked_shl(up)
                            .and_then(|scaled| scaled.checked_div(five))
                            .unwrap();
                        // An odd quotient is a midpoint.
                        if (quotient & 1 == 1) == above {
                            found.push(u64::try_from(digits).unwrap());
                        }
                    }
                }
            }
            inverse = inverse
                .checked_mul(half)
                .and_then(|product| product.checked_rem(five))
                .unwrap();
        }
        found
    }

    /// Integers of up to 15 digits for which `digits * 10^scale` lies on or next to a
    /// midpoint of two f64. The product has the significant bits of
    /// `n = digits * 5^scale`, and an `n` of `length` bits is a midpoint when
    /// `n mod 2^(length - 53)` is half of that modulus. Scale 1 has no such case: its
    /// `n` has at most 53 bits.
    fn near_products(scale: u32) -> Vec<u64> {
        const END: u128 = 1_000_000_000_000_000;
        let five = 5_u128.pow(scale);
        let bits = |n: u128| u128::BITS.checked_sub(n.leading_zeros()).unwrap();
        // Newton's iteration for the inverse of an odd number modulo a power of two.
        let inverse = (0..7).fold(five, |inverse, _| {
            inverse.wrapping_mul(2_u128.wrapping_sub(five.wrapping_mul(inverse)))
        });
        let longest = bits(five.checked_mul(END.checked_sub(1).unwrap()).unwrap());
        let mut found = Vec::new();
        for length in bits(five).max(54)..=longest {
            let modulus = 1_u128.checked_shl(length.checked_sub(53).unwrap()).unwrap();
            let half = modulus.checked_div(2).unwrap();
            let low = 1_u128
                .checked_shl(length.checked_sub(1).unwrap())
                .unwrap()
                .div_ceil(five);
            let high = 1_u128.checked_shl(length).unwrap().div_ceil(five).min(END);
            // The tie, and the closest values on each side of it.
            for rest in [0_i128, 1, -1, 2, -2, 3, -3] {
                if rest != 0 && rest.unsigned_abs() >= half {
                    continue;
                }
                let first = half.wrapping_add_signed(rest).wrapping_mul(inverse)
                    & modulus.checked_sub(1).unwrap();
                let start = low
                    .saturating_sub(first)
                    .div_ceil(modulus)
                    .checked_mul(modulus)
                    .and_then(|steps| steps.checked_add(first))
                    .unwrap();
                let step = usize::try_from(modulus).unwrap();
                found.extend(
                    (start..high)
                        .step_by(step)
                        .take(3)
                        .map(|digits| u64::try_from(digits).unwrap()),
                );
            }
        }
        found
    }

    #[test]
    fn accepted_decimal_literals_have_the_bits_that_sqlite_reads() {
        let db = Connection::open_in_memory().unwrap();
        let check = |text: &str| {
            let Some(value) = lexed(text) else {
                return false;
            };
            let sqlite: f64 = db
                .query_row(&format!("SELECT {text}"), [], |row| row.get(0))
                .unwrap();
            // A negative zero falls back later, so only its value counts.
            assert!(
                value.to_bits() == sqlite.to_bits() || value == 0.0 && sqlite == 0.0,
                "{text}: {value:e} {sqlite:e}"
            );
            true
        };
        for text in [
            "999999999999999e19",
            "999999999999999e-10",
            "-0.0000000001",
            "+123456.789012345",
            "0.1",
            "1E+19",
        ] {
            assert!(check(text), "{text}");
        }
        for text in [
            "1234567890123456.0",
            "1e20",
            "287701301379793e20",
            "73373227715933e21",
            "12915426938745e22",
            "752047999e-11",
            "1e-11",
            "0.00000000001",
            "4965486971e-15",
            "0.000004965486971",
            "2336745981e-13",
            "0.0002336745981",
            "1.",
            "1.e2",
            "1e",
            "1e+",
            "1.5x",
            "1.5.5",
            "-.5",
        ] {
            assert_eq!(lexed(text), None, "{text}");
        }
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut below = move |bound: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state.checked_rem(bound).unwrap()
        };
        let mut accepted = 0;
        for _ in 0..50_000 {
            let mut text = String::from(["", "-", "+"][usize::try_from(below(3)).unwrap()]);
            for _ in 0..=below(9) {
                text.push(char::from(b'0' + u8::try_from(below(10)).unwrap()));
            }
            if below(4) != 0 {
                text.push('.');
                for _ in 0..=below(9) {
                    text.push(char::from(b'0' + u8::try_from(below(10)).unwrap()));
                }
            }
            if below(2) == 0 {
                let exponent = i64::try_from(below(61)).unwrap() - 30;
                text.push_str(&format!("e{exponent}"));
            }
            accepted += u32::from(check(&text));
        }
        assert!(accepted > 20_000, "{accepted}");
        // Random texts rarely lie near the midpoint of two f64, where one bit of
        // error changes the result.
        for scale in 1..=10 {
            let unit = 10_u64.pow(scale);
            let width = usize::try_from(scale).unwrap();
            let near = near_midpoints(scale);
            assert!(!near.is_empty(), "{scale}");
            for digits in near {
                let whole = digits.checked_div(unit).unwrap();
                let fraction = digits.checked_rem(unit).unwrap();
                assert!(check(&format!("{digits}e-{scale}")));
                assert!(check(&format!("{whole}.{fraction:0width$}")));
            }
        }
        for scale in 2..=19 {
            let near = near_products(scale);
            assert!(!near.is_empty(), "{scale}");
            for digits in near {
                assert!(check(&format!("{digits}e{scale}")));
            }
        }
    }

    #[test]
    fn join_keyword_is_required_after_inner() {
        let prefix = r#"SELECT a.id FROM "sales.item" AS a"#;
        let suffix = r#""sales.item" AS b ON a.id=b.id ORDER BY a.id,b.id"#;
        for keyword in ["JOIN", "INNER JOIN"] {
            assert!(parse(&format!("{prefix} {keyword} {suffix}")).is_some());
        }
        assert!(parse(&format!("{prefix} INNER {suffix}")).is_none());
        assert!(parse(&format!("{prefix} INNER ORDER BY a.id")).is_none());
    }
}
