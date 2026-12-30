//! One query block as written. Names are not yet resolved.

mod lex;

pub(super) use lex::Span;
use lex::{Token, lex};

use super::{Atom, Comparison, Extreme, JoinKind, Predicate, Test, execute::Real};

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
    Average(Name<'a>),
    Total(Name<'a>),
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
    Real(Real),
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
    /// The bytes of each bound, in the order of the text.
    pub bound_spans: Vec<Span>,
}

/// SQLite's limit on the depth of an expression.
const MAX_DEPTH: usize = 1_000;

/// The one term, or the terms joined.
fn one<T>(mut terms: Vec<T>, join: fn(Vec<T>) -> T) -> Option<T> {
    if terms.len() == 1 {
        terms.pop()
    } else {
        Some(join(terms))
    }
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
            Token::Real(value) => Literal::Real(value),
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
        let folded: Option<fn(Name<'a>) -> Expr<'a>> = if self.keyword("AVG") {
            Some(Expr::Average)
        } else if self.keyword("TOTAL") {
            Some(Expr::Total)
        } else {
            None
        };
        let other = extreme.is_none() && folded.is_none();
        let count = other && self.keyword("COUNT");
        if other && !count && !self.keyword("SUM") {
            return None;
        }
        self.take(Token::Open);
        let expr = if let Some(end) = extreme {
            Expr::Extreme(end, self.name()?)
        } else if let Some(folded) = folded {
            folded(self.name()?)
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
            if !self.keyword("JOIN") {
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
        Some(match self.or()? {
            Predicate::And(terms) => terms,
            term => vec![term],
        })
    }

    /// Reads with a stack of its own, so that no depth overflows the thread's.
    fn or(&mut self) -> Option<Filter<'a>> {
        let mut outer = Vec::new();
        let (mut any, mut all) = (Vec::new(), Vec::new());
        loop {
            while self.take(Token::Open) {
                if outer.len() >= MAX_DEPTH {
                    return None;
                }
                outer.push((std::mem::take(&mut any), std::mem::take(&mut all)));
            }
            all.push(self.atom()?);
            while !self.keyword("AND") {
                any.push(one(std::mem::take(&mut all), Predicate::And)?);
                if self.keyword("OR") {
                    break;
                }
                let inner = one(std::mem::take(&mut any), Predicate::Or)?;
                let Some(group) = outer.pop() else {
                    return Some(inner);
                };
                self.take(Token::Close).then_some(())?;
                (any, all) = group;
                all.push(inner);
            }
        }
    }

    fn atom(&mut self) -> Option<Filter<'a>> {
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
        let start = self.tokens.as_slice().first()?.1.start;
        let literal = self.literal()?;
        spans.push(Span {
            start,
            end: self.end,
        });
        Some(literal)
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
    let mut bound_spans = Vec::new();
    let mut query = Query {
        distinct,
        items,
        from: p.table()?,
        joins: p.joins()?,
        filters: p.predicate("WHERE")?,
        group: p.by("GROUP", Parser::name)?,
        having: p.predicate("HAVING")?,
        order: p.by("ORDER", Parser::order)?,
        bounds: p.bounds(&mut bound_spans)?,
        bound_spans: Vec::new(),
    };
    query.bound_spans = bound_spans;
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
        match lex(text)?.as_slice() {
            [(Token::Real(value), _)] => Some(value.get()),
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
