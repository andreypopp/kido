#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Token<'a> {
    Word(&'a str),
    Quoted(&'a str),
    Comma,
    Dot,
    Open,
    Close,
    Star,
    Equal,
    GreaterOrEqual,
    Param,
    Named(usize),
}

fn lex(mut sql: &str) -> Option<Vec<(Token<'_>, &str)>> {
    if sql.len() > 8192 {
        return None;
    }
    let mut tokens = Vec::new();
    loop {
        sql = sql.trim_start_matches([' ', '\t', '\n', '\r', '\x0c']);
        let Some((first, rest)) = sql.split_at_checked(1) else {
            return sql.is_empty().then_some(tokens);
        };
        if tokens.len() == 512 {
            return None;
        }
        let (token, tail) = match first {
            "," => (Token::Comma, rest),
            "." => (Token::Dot, rest),
            "(" => (Token::Open, rest),
            ")" => (Token::Close, rest),
            "*" => (Token::Star, rest),
            "=" => (Token::Equal, rest),
            "?" => (Token::Param, rest),
            ">" => (Token::GreaterOrEqual, rest.strip_prefix('=')?),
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
    Direct(Column<'a>),
    Count,
    Sum(Column<'a>),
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
pub(super) enum Value {
    Param,
    Named(usize),
    False,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Filter<'a> {
    pub column: Column<'a>,
    pub comparison: super::Comparison,
    pub value: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Order<'a> {
    pub column: Column<'a>,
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
    pub order: Vec<Order<'a>>,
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
                    "GROUP",
                    "BY",
                    "ORDER",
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

    fn source(&mut self) -> Option<Source<'a>> {
        Some(Source {
            name: self.name(true)?,
            alias: self.alias()?,
        })
    }

    fn projection(&mut self) -> Option<Projection<'a>> {
        let mut label = None;
        let expr = if self
            .tokens
            .as_slice()
            .get(1)
            .is_some_and(|(token, _)| *token == Token::Open)
        {
            let start = self.tokens.as_slice().first()?.1;
            let count = if self.keyword("COUNT") {
                true
            } else if self.keyword("SUM") {
                false
            } else {
                return None;
            };
            self.take(Token::Open);
            let expr = if count {
                self.take(Token::Star).then_some(Expr::Count)?
            } else {
                Expr::Sum(self.column()?)
            };
            let end = self.tokens.as_slice().first()?.1.strip_prefix(')')?;
            label = start.get(..start.len().checked_sub(end.len())?);
            self.take(Token::Close).then_some(expr)?
        } else {
            Expr::Direct(self.column()?)
        };
        Some(Projection {
            expr,
            alias: self.alias()?,
            label,
        })
    }

    fn order(&mut self) -> Option<Order<'a>> {
        let column = self.column()?;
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
            column,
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
        } else if p.keyword("INNER") {
            super::JoinKind::Inner
        } else if matches!(p.current(), Some(Token::Word(word)) if word.eq_ignore_ascii_case("JOIN"))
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
        p.take(Token::Equal).then_some(())?;
        let rhs = p.column()?;
        joins.push(Join {
            kind,
            source,
            lhs,
            rhs,
        });
    }
    let mut filters = Vec::new();
    if p.keyword("WHERE") {
        loop {
            let column = p.column()?;
            let comparison = if p.take(Token::Equal) {
                super::Comparison::Equal
            } else if p.take(Token::GreaterOrEqual) {
                super::Comparison::GreaterOrEqual
            } else {
                return None;
            };
            let value = match p.current()? {
                Token::Param => {
                    p.tokens.next();
                    Value::Param
                }
                Token::Named(index) => {
                    p.tokens.next();
                    Value::Named(index)
                }
                _ if p.keyword("FALSE") => Value::False,
                _ => return None,
            };
            filters.push(Filter {
                column,
                comparison,
                value,
            });
            if !p.keyword("AND") {
                break;
            }
        }
    }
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
    p.current().is_none().then_some(Select {
        distinct,
        projection,
        source,
        joins,
        filters,
        group,
        order,
    })
}
