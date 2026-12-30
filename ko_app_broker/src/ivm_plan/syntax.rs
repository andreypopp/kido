//! One query block as written. Names are not yet resolved.

mod lex;

pub(super) use lex::Span;
use lex::{Token, lex};

use super::{Atom, Comparison, Extreme, JoinKind, Predicate, Test};

const RESERVED: [&str; 32] = [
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
];

#[derive(Clone, Copy, Debug)]
pub(super) struct Name<'a> {
    pub qualifier: Option<&'a str>,
    pub name: &'a str,
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Expr<'a> {
    Column(Name<'a>),
    /// `None` is `COUNT(*)`.
    Count(Option<Name<'a>>),
    Sum(Name<'a>),
    Extreme(Extreme, Name<'a>),
}

/// An expression and the bytes of the statement that hold it.
#[derive(Clone, Copy, Debug)]
pub(super) struct Term<'a> {
    pub expr: Expr<'a>,
    pub span: Span,
}

#[derive(Debug)]
pub(super) enum Item<'a> {
    Wildcard(Option<&'a str>),
    Term {
        term: Term<'a>,
        alias: Option<&'a str>,
    },
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Literal<'a> {
    Marker(Option<usize>),
    Null,
    Bool(bool),
    Integer(i64),
    Text(&'a str),
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Table<'a> {
    pub name: &'a str,
    pub alias: Option<&'a str>,
}

#[derive(Debug)]
pub(super) struct Join<'a> {
    pub kind: JoinKind,
    pub table: Table<'a>,
    pub on: [Name<'a>; 2],
}

/// The bounds in the order of the text, which is the order of their parameters.
#[derive(Debug)]
pub(super) enum Bounds<'a> {
    Limit(Literal<'a>),
    LimitOffset(Literal<'a>, Literal<'a>),
    OffsetLimit(Literal<'a>, Literal<'a>),
}

#[derive(Debug)]
pub(super) struct Order<'a> {
    pub term: Term<'a>,
    pub descending: bool,
    pub nulls_first: bool,
}

pub(super) type Filter<'a> = Predicate<Atom<Term<'a>, Literal<'a>>>;

#[derive(Debug)]
pub(super) struct Query<'a> {
    pub distinct: bool,
    pub items: Vec<Item<'a>>,
    pub from: Table<'a>,
    pub joins: Vec<Join<'a>>,
    pub filters: Vec<Filter<'a>>,
    pub group: Vec<Name<'a>>,
    pub having: Vec<Filter<'a>>,
    pub order: Vec<Order<'a>>,
    pub bounds: Option<Bounds<'a>>,
}

#[derive(Debug)]
struct Parser<'a> {
    tokens: std::vec::IntoIter<(Token<'a>, Span)>,
    /// Where the last token that was taken ends.
    end: usize,
}

impl<'a> Parser<'a> {
    fn current(&self) -> Option<Token<'a>> {
        self.tokens.as_slice().first().map(|(token, _)| *token)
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
            Some(Some(self.identifier(false)?))
        } else {
            Some(None)
        }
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
        Some(match self.next()? {
            Token::Marker(number) => Literal::Marker(number),
            Token::Integer(value) => Literal::Integer(value),
            Token::Text(value) => Literal::Text(value),
            _ => return None,
        })
    }

    fn term(&mut self) -> Option<Term<'a>> {
        let start = self.tokens.as_slice().first()?.1.start;
        let expr = if matches!(self.tokens.as_slice(), [_, (Token::Open, _), ..]) {
            self.call()?
        } else {
            Expr::Column(self.name()?)
        };
        let span = Span {
            start,
            end: self.end,
        };
        Some(Term { expr, span })
    }

    fn call(&mut self) -> Option<Expr<'a>> {
        let extreme = if self.keyword("MIN") {
            Some(Extreme::Min)
        } else if self.keyword("MAX") {
            Some(Extreme::Max)
        } else {
            None
        };
        let count = extreme.is_none() && self.keyword("COUNT");
        if extreme.is_none() && !count && !self.keyword("SUM") {
            return None;
        }
        self.take(Token::Open);
        let expr = if let Some(end) = extreme {
            Expr::Extreme(end, self.name()?)
        } else if !count {
            Expr::Sum(self.name()?)
        } else if self.take(Token::Star) {
            Expr::Count(None)
        } else {
            Expr::Count(Some(self.name()?))
        };
        self.take(Token::Close).then_some(expr)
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
            term: self.term()?,
            alias: self.alias()?,
        })
    }

    fn table(&mut self) -> Option<Table<'a>> {
        Some(Table {
            name: self.identifier(true)?,
            alias: self.alias()?,
        })
    }

    fn joins(&mut self) -> Option<Vec<Join<'a>>> {
        let mut joins = Vec::new();
        loop {
            let kind = if self.keyword("LEFT") {
                self.keyword("OUTER");
                JoinKind::Left
            } else if self.keyword("INNER") || self.is_keyword("JOIN") {
                JoinKind::Inner
            } else {
                return Some(joins);
            };
            if !self.keyword("JOIN") || joins.len() >= 3 {
                return None;
            }
            let table = self.table()?;
            self.keyword("ON").then_some(())?;
            let left = self.name()?;
            self.take(Token::Compare(Comparison::Equal)).then_some(())?;
            joins.push(Join {
                kind,
                table,
                on: [left, self.name()?],
            });
        }
    }

    fn predicate(&mut self, keyword: &str) -> Option<Vec<Filter<'a>>> {
        if !self.keyword(keyword) {
            return Some(Vec::new());
        }
        Some(match self.or(0)? {
            Predicate::And(terms) => terms,
            term => vec![term],
        })
    }

    fn or(&mut self, depth: usize) -> Option<Filter<'a>> {
        let mut terms = vec![self.and(depth)?];
        while self.keyword("OR") {
            terms.push(self.and(depth)?);
        }
        if terms.len() == 1 {
            terms.pop()
        } else {
            Some(Predicate::Or(terms))
        }
    }

    fn and(&mut self, depth: usize) -> Option<Filter<'a>> {
        let mut terms = vec![self.atom(depth)?];
        while self.keyword("AND") {
            terms.push(self.atom(depth)?);
        }
        if terms.len() == 1 {
            terms.pop()
        } else {
            Some(Predicate::And(terms))
        }
    }

    fn atom(&mut self, depth: usize) -> Option<Filter<'a>> {
        if depth > 16 {
            return None;
        }
        if self.take(Token::Open) {
            let inner = self.or(depth.checked_add(1)?)?;
            return self.take(Token::Close).then_some(inner);
        }
        let column = self.term()?;
        let test = if self.keyword("IS") {
            let negated = self.keyword("NOT");
            self.keyword("NULL").then_some(())?;
            Test::Null { negated }
        } else if self.keyword("IN") {
            self.take(Token::Open).then_some(())?;
            let values = self.list(Self::literal)?;
            self.take(Token::Close).then_some(())?;
            Test::In(values)
        } else {
            let Token::Compare(op) = self.next()? else {
                return None;
            };
            Test::Compare(op, self.literal()?)
        };
        Some(Predicate::Atom(Atom { column, test }))
    }

    fn order(&mut self) -> Option<Order<'a>> {
        let term = self.term()?;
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
            term,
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

    fn bounds(&mut self) -> Option<Option<Bounds<'a>>> {
        if !self.keyword("LIMIT") {
            return Some(None);
        }
        let first = self.literal()?;
        Some(Some(if self.keyword("OFFSET") {
            Bounds::LimitOffset(first, self.literal()?)
        } else if self.take(Token::Comma) {
            Bounds::OffsetLimit(first, self.literal()?)
        } else {
            Bounds::Limit(first)
        }))
    }
}

pub(super) fn parse(sql: &str) -> Option<Query<'_>> {
    let mut p = Parser {
        tokens: lex(sql)?.into_iter(),
        end: 0,
    };
    p.keyword("SELECT").then_some(())?;
    let distinct = p.keyword("DISTINCT");
    let items = p.list(Parser::item)?;
    p.keyword("FROM").then_some(())?;
    let query = Query {
        distinct,
        items,
        from: p.table()?,
        joins: p.joins()?,
        filters: p.predicate("WHERE")?,
        group: p.by("GROUP", Parser::name)?,
        having: p.predicate("HAVING")?,
        order: p.by("ORDER", Parser::order)?,
        bounds: p.bounds()?,
    };
    p.take(Token::Semicolon);
    p.current().is_none().then_some(query)
}

#[cfg(test)]
mod tests {
    use super::parse;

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
