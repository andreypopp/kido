use super::{Atom, Comparison, Extreme, Predicate, Test, scalar};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Token<'a> {
    Word(&'a str),
    Quoted(&'a str),
    Comma,
    Semicolon,
    Dot,
    Open,
    Close,
    Star,
    Compare(Comparison),
    Integer(i64),
    Text(&'a str),
    Param,
    Named(usize),
}

fn lex(mut sql: &str) -> Option<Vec<(Token<'_>, &str)>> {
    if sql.len() > 8192 || sql.contains('\0') {
        return None;
    }
    let mut tokens = Vec::new();
    loop {
        sql = sql.trim_start_matches([' ', '\t', '\n', '\r', '\x0c']);
        if let Some(comment) = sql.strip_prefix("--") {
            sql = comment.split_once('\n').map_or("", |(_, tail)| tail);
            continue;
        }
        if let Some(comment) = sql.strip_prefix("/*") {
            sql = comment.split_once("*/")?.1;
            continue;
        }
        let Some((first, rest)) = sql.split_at_checked(1) else {
            return sql.is_empty().then_some(tokens);
        };
        if tokens.len() == 512 {
            return None;
        }
        let (token, tail) = match first {
            "," => (Token::Comma, rest),
            ";" => (Token::Semicolon, rest),
            "." => (Token::Dot, rest),
            "(" => (Token::Open, rest),
            ")" => (Token::Close, rest),
            "*" => (Token::Star, rest),
            "=" => (
                Token::Compare(Comparison::Equal),
                rest.strip_prefix('=').unwrap_or(rest),
            ),
            "?" => (Token::Param, rest),
            "!" => (
                Token::Compare(Comparison::NotEqual),
                rest.strip_prefix('=')?,
            ),
            ">" => rest
                .strip_prefix('=')
                .map_or((Token::Compare(Comparison::Greater), rest), |tail| {
                    (Token::Compare(Comparison::GreaterOrEqual), tail)
                }),
            "<" => {
                if let Some(tail) = rest.strip_prefix('=') {
                    (Token::Compare(Comparison::LessOrEqual), tail)
                } else if let Some(tail) = rest.strip_prefix('>') {
                    (Token::Compare(Comparison::NotEqual), tail)
                } else {
                    (Token::Compare(Comparison::Less), rest)
                }
            }
            "'" => {
                let mut tail = rest;
                loop {
                    let (_, suffix) = tail.split_once('\'')?;
                    if let Some(next) = suffix.strip_prefix('\'') {
                        tail = next;
                    } else {
                        let end = rest.len().checked_sub(suffix.len())?.checked_sub(1)?;
                        break (Token::Text(rest.get(..end)?), suffix);
                    }
                }
            }
            _ if first == "-" || first == "+" || first.bytes().all(|b| b.is_ascii_digit()) => {
                let len = rest
                    .bytes()
                    .take_while(|b| b.is_ascii_digit())
                    .count()
                    .checked_add(1)?;
                let (integer, tail) = sql.split_at_checked(len)?;
                (Token::Integer(integer.parse().ok()?), tail)
            }
            "$" => {
                let len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
                let (digits, tail) = rest.split_at_checked(len)?;
                if digits.starts_with('0')
                    || tail
                        .bytes()
                        .next()
                        .is_some_and(|b| ident_continue(b) || b == b'$')
                {
                    return None;
                }
                let index = digits.parse::<usize>().ok()?.checked_sub(1)?;
                (Token::Named(index), tail)
            }
            "\"" => {
                let (name, tail) = rest.split_once('"')?;
                if !name.split('.').all(valid_ident) {
                    return None;
                }
                (Token::Quoted(name), tail)
            }
            _ if first.bytes().all(ident_start) => {
                let len = sql.bytes().take_while(|&b| ident_continue(b)).count();
                let (word, tail) = sql.split_at_checked(len)?;
                if tail.starts_with('$') {
                    return None;
                }
                (Token::Word(word), tail)
            }
            _ => return None,
        };
        if let Token::Word(name) | Token::Quoted(name) = token
            && name
                .get(..scalar::ALIAS.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(scalar::ALIAS))
        {
            return None;
        }
        tokens.push((token, sql));
        sql = tail;
    }
}

fn ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn ident_continue(b: u8) -> bool {
    ident_start(b) || b.is_ascii_digit()
}

fn valid_ident(s: &str) -> bool {
    let mut bytes = s.bytes();
    bytes.next().is_some_and(ident_start) && bytes.all(ident_continue)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Column<'a> {
    pub qualifier: Option<&'a str>,
    pub name: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Expr<'a> {
    Wildcard(Option<&'a str>),
    Direct(Column<'a>),
    Count(Option<Column<'a>>),
    Sum(Column<'a>),
    Extreme(Extreme, Column<'a>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Projection<'a> {
    pub expr: Expr<'a>,
    pub alias: Option<&'a str>,
    pub label: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Source<'a> {
    pub name: &'a str,
    pub alias: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Join<'a> {
    pub kind: super::JoinKind,
    pub source: Source<'a>,
    pub lhs: Column<'a>,
    pub rhs: Column<'a>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Value<'a> {
    Param,
    Named(usize),
    Null,
    Bool(bool),
    Int(i64),
    Text(&'a str),
}

impl Value<'_> {
    pub(super) fn marker(self) -> Option<Option<usize>> {
        match self {
            Self::Param => Some(None),
            Self::Named(index) => Some(Some(index)),
            _ => None,
        }
    }
}

pub(super) type Filter<'a> = Predicate<Atom<Expr<'a>, Value<'a>>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Order<'a> {
    pub expr: Expr<'a>,
    pub descending: bool,
    pub nulls_first: bool,
}

#[derive(Debug)]
pub(super) struct Select<'a> {
    pub distinct: bool,
    pub projection: Vec<Projection<'a>>,
    pub source: Source<'a>,
    pub joins: Vec<Join<'a>>,
    pub filters: Vec<Filter<'a>>,
    pub group: Vec<Column<'a>>,
    pub having: Vec<Filter<'a>>,
    pub order: Vec<Order<'a>>,
    pub window: Option<Window<'a>>,
}

#[derive(Debug)]
pub(super) enum Window<'a> {
    Limit(Value<'a>),
    Offset { limit: Value<'a>, offset: Value<'a> },
    Comma { offset: Value<'a>, limit: Value<'a> },
}

#[derive(Debug)]
struct Parser<'a> {
    tokens: std::vec::IntoIter<(Token<'a>, &'a str)>,
}

impl<'a> Parser<'a> {
    fn current(&self) -> Option<Token<'a>> {
        self.tokens.as_slice().first().map(|(token, _)| *token)
    }

    fn take(&mut self, token: Token<'a>) -> bool {
        if self.current() == Some(token) {
            self.tokens.next();
            true
        } else {
            false
        }
    }

    fn keyword(&mut self, keyword: &str) -> bool {
        if matches!(self.current(), Some(Token::Word(word)) if word.eq_ignore_ascii_case(keyword)) {
            self.tokens.next();
            true
        } else {
            false
        }
    }

    fn name(&mut self, physical: bool) -> Option<&'a str> {
        match self.tokens.next()?.0 {
            Token::Quoted(name) if physical || !name.contains('.') => Some(name),
            Token::Word(name)
                if ![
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
                ]
                .iter()
                .any(|keyword| name.eq_ignore_ascii_case(keyword)) =>
            {
                Some(name)
            }
            _ => None,
        }
    }

    fn alias(&mut self) -> Option<Option<&'a str>> {
        if self.keyword("AS") {
            Some(Some(self.name(false)?))
        } else {
            Some(None)
        }
    }

    fn column(&mut self) -> Option<Column<'a>> {
        let first = self.name(true)?;
        if self.take(Token::Dot) {
            Some(Column {
                qualifier: Some(first),
                name: self.name(false)?,
            })
        } else {
            (!first.contains('.')).then_some(Column {
                qualifier: None,
                name: first,
            })
        }
    }

    fn value(&mut self) -> Option<Value<'a>> {
        match self.current()? {
            Token::Word(_) if self.keyword("TRUE") => return Some(Value::Bool(true)),
            Token::Word(_) if self.keyword("FALSE") => return Some(Value::Bool(false)),
            Token::Word(_) if self.keyword("NULL") => return Some(Value::Null),
            _ => (),
        }
        Some(match self.tokens.next()?.0 {
            Token::Param => Value::Param,
            Token::Named(index) => Value::Named(index),
            Token::Integer(value) => Value::Int(value),
            Token::Text(value) => Value::Text(value),
            _ => return None,
        })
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
        let first = self.and(depth)?;
        if !self.keyword("OR") {
            return Some(first);
        }
        let mut terms = vec![first];
        loop {
            terms.push(self.and(depth)?);
            if !self.keyword("OR") {
                return Some(Predicate::Or(terms));
            }
        }
    }

    fn and(&mut self, depth: usize) -> Option<Filter<'a>> {
        let first = self.atom(depth)?;
        if !self.keyword("AND") {
            return Some(first);
        }
        let mut terms = vec![first];
        loop {
            terms.push(self.atom(depth)?);
            if !self.keyword("AND") {
                return Some(Predicate::And(terms));
            }
        }
    }

    fn atom(&mut self, depth: usize) -> Option<Filter<'a>> {
        if depth > 16 {
            return None;
        }
        if self.take(Token::Open) {
            let term = self.or(depth.checked_add(1)?)?;
            return self.take(Token::Close).then_some(term);
        }
        let (column, _) = self.expression()?;
        let test = if self.keyword("IS") {
            let negated = self.keyword("NOT");
            self.keyword("NULL").then_some(())?;
            Test::Null { negated }
        } else if self.keyword("IN") {
            self.take(Token::Open).then_some(())?;
            let mut values = Vec::new();
            loop {
                values.push(self.value()?);
                if !self.take(Token::Comma) {
                    break;
                }
            }
            self.take(Token::Close).then_some(())?;
            Test::In(values)
        } else {
            let Token::Compare(op) = self.tokens.next()?.0 else {
                return None;
            };
            Test::Compare(op, self.value()?)
        };
        Some(Predicate::Atom(Atom { column, test }))
    }

    fn source(&mut self) -> Option<Source<'a>> {
        Some(Source {
            name: self.name(true)?,
            alias: self.alias()?,
        })
    }

    fn projection(&mut self) -> Option<Projection<'a>> {
        if self.take(Token::Star) {
            return Some(Projection {
                expr: Expr::Wildcard(None),
                alias: None,
                label: None,
            });
        }
        if matches!(
            self.tokens.as_slice(),
            [_, (Token::Dot, _), (Token::Star, _), ..]
        ) {
            let qualifier = self.name(true)?;
            self.take(Token::Dot);
            self.take(Token::Star);
            return Some(Projection {
                expr: Expr::Wildcard(Some(qualifier)),
                alias: None,
                label: None,
            });
        }
        let (expr, label) = self.expression()?;
        Some(Projection {
            expr,
            alias: self.alias()?,
            label,
        })
    }

    fn expression(&mut self) -> Option<(Expr<'a>, Option<&'a str>)> {
        let mut label = None;
        let expr = if self
            .tokens
            .as_slice()
            .get(1)
            .is_some_and(|(token, _)| *token == Token::Open)
        {
            let start = self.tokens.as_slice().first()?.1;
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
                Expr::Extreme(end, self.column()?)
            } else if !count {
                Expr::Sum(self.column()?)
            } else if self.take(Token::Star) {
                Expr::Count(None)
            } else {
                Expr::Count(Some(self.column()?))
            };
            let end = self.tokens.as_slice().first()?.1.strip_prefix(')')?;
            label = start.get(..start.len().checked_sub(end.len())?);
            self.take(Token::Close).then_some(expr)?
        } else {
            Expr::Direct(self.column()?)
        };
        Some((expr, label))
    }

    fn order(&mut self) -> Option<Order<'a>> {
        let (expr, _) = self.expression()?;
        let descending = self.keyword("DESC");
        if !descending {
            self.keyword("ASC");
        }
        let nulls_first = if self.keyword("NULLS") {
            if self.keyword("FIRST") {
                true
            } else if self.keyword("LAST") {
                false
            } else {
                return None;
            }
        } else {
            !descending
        };
        Some(Order {
            expr,
            descending,
            nulls_first,
        })
    }
}

pub(super) fn parse(sql: &str) -> Option<Select<'_>> {
    let mut p = Parser {
        tokens: lex(sql)?.into_iter(),
    };
    p.keyword("SELECT").then_some(())?;
    let distinct = p.keyword("DISTINCT");
    let mut projection = Vec::new();
    loop {
        projection.push(p.projection()?);
        if !p.take(Token::Comma) {
            break;
        }
    }
    p.keyword("FROM").then_some(())?;
    let source = p.source()?;
    let mut joins = Vec::new();
    loop {
        let kind = if p.keyword("LEFT") {
            p.keyword("OUTER");
            super::JoinKind::Left
        } else if p.keyword("INNER")
            || matches!(p.current(), Some(Token::Word(word)) if word.eq_ignore_ascii_case("JOIN"))
        {
            super::JoinKind::Inner
        } else {
            break;
        };
        p.keyword("JOIN").then_some(())?;
        if joins.len() >= 3 {
            return None;
        }
        let source = p.source()?;
        p.keyword("ON").then_some(())?;
        let lhs = p.column()?;
        p.take(Token::Compare(Comparison::Equal)).then_some(())?;
        let rhs = p.column()?;
        joins.push(Join {
            kind,
            source,
            lhs,
            rhs,
        });
    }
    let filters = p.predicate("WHERE")?;
    let mut group = Vec::new();
    if p.keyword("GROUP") {
        p.keyword("BY").then_some(())?;
        loop {
            group.push(p.column()?);
            if !p.take(Token::Comma) {
                break;
            }
        }
    }
    let having = p.predicate("HAVING")?;
    let mut order = Vec::new();
    if p.keyword("ORDER") {
        p.keyword("BY").then_some(())?;
        loop {
            order.push(p.order()?);
            if !p.take(Token::Comma) {
                break;
            }
        }
    }
    let window = if p.keyword("LIMIT") {
        let first = p.value()?;
        Some(if p.keyword("OFFSET") {
            Window::Offset {
                limit: first,
                offset: p.value()?,
            }
        } else if p.take(Token::Comma) {
            Window::Comma {
                offset: first,
                limit: p.value()?,
            }
        } else {
            Window::Limit(first)
        })
    } else {
        None
    };
    p.take(Token::Semicolon);
    p.current().is_none().then_some(Select {
        distinct,
        projection,
        source,
        joins,
        filters,
        group,
        having,
        order,
        window,
    })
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
