//! The SQL text of a tree and its parameters.

use std::fmt::Write;

use super::Expr;
use crate::storage::sql::{Scalar, Statement};
use crate::storage::tests::random::query::FIELDS;

/// How a column is written.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(super) enum Names {
    #[default]
    Qualified,
    /// Without the input, where a column wins over an alias.
    Bare,
    Quoted,
}

/// The text of a statement and its parameters.
pub(super) struct Out {
    pub names: Names,
    /// Parameters as `$n`, numbered against the order of the text.
    pub numbered: bool,
    pub sql: String,
    params: Vec<Scalar>,
}

impl Out {
    pub(super) fn new() -> Self {
        Self {
            names: Names::default(),
            numbered: false,
            sql: String::new(),
            params: Vec::new(),
        }
    }

    fn param(&mut self, value: &Scalar) {
        if !self.numbered {
            self.params.push(value.clone());
            self.sql.push('?');
            return;
        }
        // One number for equal values, so that a number is used twice.
        let found = self.params.iter().position(|old| old == value);
        let at = found.unwrap_or_else(|| {
            self.params.push(value.clone());
            self.params.len() - 1
        });
        write!(self.sql, "\u{1}{at}\u{1}").unwrap();
    }

    pub(super) fn finish(mut self) -> Statement {
        if self.numbered {
            // The last number first, so that `$2` can come before `$1`.
            let count = self.params.len();
            for at in 0..count {
                let mark = format!("\u{1}{at}\u{1}");
                self.sql = self.sql.replace(&mark, &format!("${}", count - at));
            }
            self.params.reverse();
        }
        Statement {
            sql: self.sql,
            params: self.params,
        }
    }

    fn list(&mut self, exprs: &[Expr]) {
        for (at, expr) in exprs.iter().enumerate() {
            if at > 0 {
                self.sql.push_str(", ");
            }
            self.expr(expr);
        }
    }

    pub(super) fn part(&mut self, before: &str, expr: &Expr) {
        self.sql.push_str(before);
        self.expr(expr);
    }

    /// Every operation is in parentheses, so that the tree is the meaning.
    pub(super) fn expr(&mut self, expr: &Expr) {
        match expr {
            Expr::Literal(text) => self.sql.push_str(text),
            Expr::Column(column) => {
                let name = FIELDS[column.field].name;
                match self.names {
                    Names::Qualified => write!(self.sql, "a{}.{name}", column.input),
                    Names::Bare => write!(self.sql, "{name}"),
                    Names::Quoted => {
                        let name = name.to_ascii_uppercase();
                        write!(self.sql, "(A{}.\"{name}\")", column.input)
                    }
                }
                .unwrap();
            }
            // A NUL would end the statement.
            Expr::Value(operand)
                if operand.bound
                    || matches!(&operand.value, Scalar::Text(v) if v.contains('\0')) =>
            {
                self.param(&operand.value);
            }
            Expr::Value(operand) => match &operand.value {
                Scalar::Null => self.sql.push_str("NULL"),
                Scalar::Boolean(v) => self.sql.push_str(if *v { "TRUE" } else { "FALSE" }),
                Scalar::Integer(v) => write!(self.sql, "{v}").unwrap(),
                Scalar::Real(v) => write!(self.sql, "{v:?}").unwrap(),
                Scalar::Text(v) => write!(self.sql, "'{}'", v.replace('\'', "''")).unwrap(),
            },
            Expr::Unary(op, a) => {
                self.sql.push('(');
                // `--1` is a comment.
                self.part(&format!("{op} "), a);
                self.sql.push(')');
            }
            Expr::Postfix(a, op) => {
                self.part("(", a);
                write!(self.sql, " {op})").unwrap();
            }
            Expr::Binary(a, op, b) => {
                self.part("(", a);
                self.part(&format!(" {op} "), b);
                self.sql.push(')');
            }
            Expr::Between(not, a, b, c) => {
                self.part("(", a);
                self.part(if *not { " NOT BETWEEN " } else { " BETWEEN " }, b);
                self.part(" AND ", c);
                self.sql.push(')');
            }
            Expr::In(not, a, list) => {
                self.part("(", a);
                self.sql.push_str(if *not { " NOT IN (" } else { " IN (" });
                self.list(list);
                self.sql.push_str("))");
            }
            Expr::Like(op, a, b, escape) => {
                self.part("(", a);
                self.part(&format!(" {op} "), b);
                if let Some(escape) = escape {
                    self.part(" ESCAPE ", escape);
                }
                self.sql.push(')');
            }
            Expr::Case(base, arms, last) => {
                self.sql.push_str("CASE");
                if let Some(base) = base {
                    self.part(" ", base);
                }
                for (when, then) in arms {
                    self.part(" WHEN ", when);
                    self.part(" THEN ", then);
                }
                if let Some(last) = last {
                    self.part(" ELSE ", last);
                }
                self.sql.push_str(" END");
            }
            Expr::Cast(a, ty) => {
                self.part("CAST(", a);
                write!(self.sql, " AS {ty})").unwrap();
            }
            Expr::List(sql, args) => {
                // A bare name would be one of the function.
                let names = std::mem::take(&mut self.names);
                let mut parts = sql.split('{');
                self.sql.push_str(parts.next().unwrap_or_default());
                for part in parts {
                    let (at, rest) = part.split_once('}').unwrap();
                    self.expr(&args[at.parse::<usize>().unwrap()]);
                    self.sql.push_str(rest);
                }
                self.names = names;
            }
            Expr::Call(name, args) => {
                write!(self.sql, "{name}(").unwrap();
                self.list(args);
                self.sql.push(')');
            }
            Expr::Aggregate {
                name,
                distinct,
                arg,
                filter,
            } => {
                write!(self.sql, "{name}(").unwrap();
                if *distinct {
                    self.sql.push_str("DISTINCT ");
                }
                match arg {
                    Some(arg) => self.expr(arg),
                    None => self.sql.push('*'),
                }
                self.sql.push(')');
                if let Some(filter) = filter {
                    self.part(" FILTER (WHERE ", filter);
                    self.sql.push(')');
                }
            }
        }
    }
}
