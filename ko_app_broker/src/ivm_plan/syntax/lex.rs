use crate::ivm_plan::{Comparison, execute::Real};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::ivm_plan) struct Span {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::ivm_plan) enum Token<'a> {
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
    Real(Real),
    Text(&'a str),
    /// `None` is `?`, `Some(n)` is `$n+1`.
    Marker(Option<usize>),
    /// `-`, `+` and the operators that only SQLite computes.
    Operator(&'a str),
    /// A number or a blob that only SQLite reads.
    Opaque,
}

pub(in crate::ivm_plan) fn lex(text: &str) -> Option<Vec<(Token<'_>, Span)>> {
    if text.contains('\0') {
        return None;
    }
    let mut sql = text;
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
        let compare = |op, tail| (Token::Compare(op), tail);
        let (token, tail) = match first {
            "," => (Token::Comma, rest),
            ";" => (Token::Semicolon, rest),
            "(" => (Token::Open, rest),
            ")" => (Token::Close, rest),
            "*" => (Token::Star, rest),
            "+" | "/" | "%" | "&" | "~" => (Token::Operator(first), rest),
            "-" => match rest.strip_prefix(">>").or_else(|| rest.strip_prefix('>')) {
                Some(tail) => (operator(sql, tail)?, tail),
                None => (Token::Operator(first), rest),
            },
            "|" => match rest.strip_prefix('|') {
                Some(tail) => (operator(sql, tail)?, tail),
                None => (Token::Operator(first), rest),
            },
            "?" => (Token::Marker(None), rest),
            "=" => compare(Comparison::Equal, rest.strip_prefix('=').unwrap_or(rest)),
            "!" => compare(Comparison::NotEqual, rest.strip_prefix('=')?),
            ">" => match (rest.strip_prefix('='), rest.strip_prefix('>')) {
                (Some(tail), _) => compare(Comparison::GreaterOrEqual, tail),
                (None, Some(tail)) => (operator(sql, tail)?, tail),
                (None, None) => compare(Comparison::Greater, rest),
            },
            "<" => {
                if let Some(tail) = rest.strip_prefix('<') {
                    (operator(sql, tail)?, tail)
                } else if let Some(tail) = rest.strip_prefix('=') {
                    compare(Comparison::LessOrEqual, tail)
                } else if let Some(tail) = rest.strip_prefix('>') {
                    compare(Comparison::NotEqual, tail)
                } else {
                    compare(Comparison::Less, rest)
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
            "." if !rest.starts_with(|c: char| c.is_ascii_digit()) => (Token::Dot, rest),
            "." | "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" => number(sql)?,
            "$" => {
                let (number, tail) = rest.split_at_checked(digits(rest))?;
                if number.starts_with('0')
                    || tail.starts_with(|c| c == '$' || u8::try_from(c).is_ok_and(ident_continue))
                {
                    return None;
                }
                let index = number.parse::<usize>().ok()?.checked_sub(1)?;
                (Token::Marker(Some(index)), tail)
            }
            "\"" => {
                let (name, tail) = rest.split_once('"')?;
                if !name.split('.').all(valid_ident) {
                    return None;
                }
                (Token::Quoted(name), tail)
            }
            "x" | "X" if rest.starts_with('\'') => {
                let (_, tail) = rest.get(1..)?.split_once('\'')?;
                (Token::Opaque, tail)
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
        let span = Span {
            start: text.len().checked_sub(sql.len())?,
            end: text.len().checked_sub(tail.len())?,
        };
        tokens.push((token, span));
        sql = tail;
    }
}

/// The text of `sql` before `tail`.
fn operator<'a>(sql: &'a str, tail: &str) -> Option<Token<'a>> {
    Some(Token::Operator(
        sql.get(..sql.len().checked_sub(tail.len())?)?,
    ))
}

/// A number literal without a sign, which the parser folds.
fn number(sql: &str) -> Option<(Token<'_>, &str)> {
    let (whole, tail) = sql.split_at_checked(digits(sql))?;
    if !whole.is_empty()
        && !tail.starts_with(|c| c == '.' || u8::try_from(c).is_ok_and(ident_continue))
        && let Ok(value) = whole.parse()
    {
        return Some((Token::Integer(value), tail));
    }
    if let Some((value, tail)) = real(sql) {
        return Some((Token::Real(value), tail));
    }
    let mut exponent = false;
    let length = sql
        .bytes()
        .take_while(|&byte| {
            let sign = exponent && matches!(byte, b'+' | b'-');
            exponent = matches!(byte, b'e' | b'E');
            sign || byte == b'.' || ident_continue(byte)
        })
        .count();
    Some((Token::Opaque, sql.get(length..)?))
}

/// A decimal literal that Rust and SQLite read to the same bits. Rust is exact.
/// SQLite is not: it differs below 10^-10, and newer versions above 10^19.
fn real(sql: &str) -> Option<(Real, &str)> {
    let (whole, mut tail) = sql.split_at_checked(digits(sql))?;
    let mut fraction = "";
    if let Some(after) = tail.strip_prefix('.') {
        (fraction, tail) = after.split_at_checked(digits(after))?;
        if fraction.is_empty() {
            return None;
        }
    }
    let mut exponent = 0i32;
    if let Some(after) = tail.strip_prefix(['e', 'E']) {
        let power = after.strip_prefix(['-', '+']).unwrap_or(after);
        let sign = after.len().checked_sub(power.len())?;
        let (text, rest) = after.split_at_checked(sign.checked_add(digits(power))?)?;
        exponent = text.parse().ok()?;
        tail = rest;
    }
    let significant = whole
        .bytes()
        .chain(fraction.bytes())
        .skip_while(|&digit| digit == b'0')
        .count();
    let scale = exponent.checked_sub(i32::try_from(fraction.len()).ok()?)?;
    if whole.is_empty()
        || significant > 15
        || !(-10..=19).contains(&scale)
        || tail.starts_with(|c| c == '.' || u8::try_from(c).is_ok_and(ident_continue))
    {
        return None;
    }
    let number = sql.get(..sql.len().checked_sub(tail.len())?)?;
    Some((Real::new(number.parse().ok()?)?, tail))
}

fn digits(text: &str) -> usize {
    text.bytes().take_while(u8::is_ascii_digit).count()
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
