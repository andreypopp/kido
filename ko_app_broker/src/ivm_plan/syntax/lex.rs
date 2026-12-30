use crate::ivm_plan::{Comparison, scalar};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::ivm_plan) struct Span {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Token<'a> {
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
    /// `None` is `?`, `Some(n)` is `$n+1`.
    Marker(Option<usize>),
}

pub(super) fn lex(text: &str) -> Option<Vec<(Token<'_>, Span)>> {
    if text.len() > 8192 || text.contains('\0') {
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
        if tokens.len() == 512 {
            return None;
        }
        let compare = |op, tail| (Token::Compare(op), tail);
        let (token, tail) = match first {
            "," => (Token::Comma, rest),
            ";" => (Token::Semicolon, rest),
            "." => (Token::Dot, rest),
            "(" => (Token::Open, rest),
            ")" => (Token::Close, rest),
            "*" => (Token::Star, rest),
            "?" => (Token::Marker(None), rest),
            "=" => compare(Comparison::Equal, rest.strip_prefix('=').unwrap_or(rest)),
            "!" => compare(Comparison::NotEqual, rest.strip_prefix('=')?),
            ">" => match rest.strip_prefix('=') {
                Some(tail) => compare(Comparison::GreaterOrEqual, tail),
                None => compare(Comparison::Greater, rest),
            },
            "<" => {
                if let Some(tail) = rest.strip_prefix('=') {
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
            "-" | "+" | "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" => {
                let len = digits(rest).checked_add(1)?;
                let (integer, tail) = sql.split_at_checked(len)?;
                (Token::Integer(integer.parse().ok()?), tail)
            }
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
        let span = Span {
            start: text.len().checked_sub(sql.len())?,
            end: text.len().checked_sub(tail.len())?,
        };
        tokens.push((token, span));
        sql = tail;
    }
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
