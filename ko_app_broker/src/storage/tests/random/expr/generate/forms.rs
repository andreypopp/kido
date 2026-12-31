//! Aggregates and the forms of dates, JSON, patterns and affinity.

use super::{COMPARISONS, Generator, T, binary, boxed, call, int, lit, text};
use crate::storage::sql::Scalar;
use crate::storage::tests::random::expr::{Expr, Feature};

impl Generator<'_> {
    pub(super) fn aggregate(&mut self, t: T) -> Expr {
        // The arguments are over the rows.
        let groups = self.groups.take();
        // `COUNT(DISTINCT x)` is an integer and the only one with a plan.
        let distinct_percent = match (t == T::Int, self.focus) {
            (true, Some(Feature::DistinctAggregate)) => 80,
            (false, Some(Feature::DistinctAggregate)) => 3,
            (true, _) => 20,
            (false, _) => 1,
        };
        let filter_percent = if self.focus == Some(Feature::Filtered) {
            60
        } else {
            8
        };
        let filter = self
            .rng
            .chance(filter_percent)
            .then(|| self.expr(T::Bool, 1));
        let distinct = self.rng.chance(distinct_percent);
        if distinct && t == T::Int {
            let counted = self.count_distinct(filter);
            self.groups = groups;
            return counted;
        }
        let (name, arg) = match t {
            T::Int => match self.rng.below(4) {
                0 => ("COUNT", None),
                1 => {
                    let t = self.pick(&[T::Int, T::Real, T::Num, T::Text, T::Bool]);
                    ("COUNT", Some(self.expr(t, 1)))
                }
                // Rarely a sum that overflows.
                2 if self.rng.chance(2) => {
                    let condition = binary(self.column(&["i"]), ">", int(0));
                    let arms = vec![(condition, int(i64::MAX))];
                    let arg = Expr::Case(None, arms, Some(boxed(int(0))));
                    ("SUM", Some(arg))
                }
                2 => ("SUM", Some(self.summable(T::Int, 1))),
                _ => {
                    let name = self.pick(&["MIN", "MAX"]);
                    (name, Some(self.expr(T::Int, 1)))
                }
            },
            T::Real => {
                let name = self.pick(&["SUM", "TOTAL", "AVG", "MIN", "MAX"]);
                let of = if ["TOTAL", "AVG"].contains(&name) {
                    self.pick(&[T::Int, T::Real])
                } else {
                    T::Real
                };
                (name, Some(self.summable(of, 1)))
            }
            T::Num | T::Text | T::Bool => {
                let name = self.pick(&["MIN", "MAX"]);
                let of = if t == T::Bool { T::Int } else { t };
                (name, Some(self.expr(of, 1)))
            }
        };
        // Which of 1 and 1.0 a distinct sum keeps decides its type.
        let mixed = arg.as_ref().is_some_and(Expr::mixes);
        let distinct =
            distinct && arg.is_some() && !(mixed && ["SUM", "AVG", "TOTAL"].contains(&name));
        // Without a case, count the rows that a condition keeps.
        let (name, arg) = match &filter {
            Some(filter) if self.rng.chance(35) => {
                let counted = self.rng.chance(50);
                let last = (!counted).then(|| boxed(int(0)));
                let case = Expr::Case(None, vec![(filter.clone(), int(1))], last);
                let name = if counted { "COUNT" } else { "SUM" };
                if t == T::Int {
                    self.groups = groups;
                    return Expr::Aggregate {
                        name,
                        distinct: false,
                        arg: Some(boxed(case)),
                        filter: None,
                    };
                }
                (name, arg)
            }
            _ => (name, arg),
        };
        self.groups = groups;
        Expr::Aggregate {
            name,
            distinct,
            arg: arg.map(boxed),
            filter: filter.map(boxed),
        }
    }

    pub(super) fn count_distinct(&mut self, filter: Option<Expr>) -> Expr {
        // The argument and the filter are over the rows.
        let groups = self.groups.take();
        let filter = filter.or_else(|| self.rng.chance(20).then(|| self.expr(T::Bool, 1)));
        let arg = if self.rng.chance(50) {
            self.column(&["s", "so", "i", "io", "r", "ro", "b", "k"])
        } else {
            let t = self.pick(&[T::Int, T::Real, T::Num, T::Text, T::Bool]);
            self.expr(t, 1)
        };
        self.groups = groups;
        Expr::Aggregate {
            name: "COUNT",
            distinct: true,
            arg: Some(boxed(arg)),
            filter: filter.map(boxed),
        }
    }

    /// Values whose sum does not depend on the order: integers, or multiples
    /// of 1/8.
    pub(super) fn summable(&mut self, t: T, depth: usize) -> Expr {
        let column = |g: &mut Self| match t {
            T::Real => g.column(&["r", "ro"]),
            _ => g.column(&["i", "io", "b"]),
        };
        if depth > 2 || self.rng.chance(50) {
            return column(self);
        }
        let a = self.summable(t, depth + 1);
        match self.rng.below(5) {
            0 => {
                let op = self.pick(&["+", "-"]);
                let b = self.summable(T::Int, depth + 1);
                binary(a, op, b)
            }
            1 => call("abs", vec![a]),
            2 => {
                let b = self.summable(t, depth + 1);
                call("coalesce", vec![a, b])
            }
            3 => {
                let when = self.expr(T::Bool, depth + 1);
                let other = self.summable(t, depth + 1);
                Expr::Case(None, vec![(when, a)], Some(boxed(other)))
            }
            _ => binary(a, "*", int(2)),
        }
    }

    pub(super) fn like(&mut self, d: usize) -> Expr {
        let glob = self.rng.chance(30);
        let patterns: &[&str] = if glob {
            &["a*", "A?", "*é*", "[0-9]*", "[^a]", "日*", "1?"]
        } else {
            &["a%", "A_", "%é%", "É", "日%", "1%", "%\\%%", "%-%", "{%"]
        };
        let pattern = self.pick(patterns);
        let pattern = self.operand(Scalar::Text(pattern.to_owned()));
        let op = match (glob, self.rng.chance(30)) {
            (false, false) => "LIKE",
            (false, true) => "NOT LIKE",
            (true, false) => "GLOB",
            (true, true) => "NOT GLOB",
        };
        let escape = (!glob && self.rng.chance(30)).then(|| boxed(text("\\")));
        Expr::Like(op, boxed(self.expr(T::Text, d)), boxed(pattern), escape)
    }

    /// Conversions of affinity and three-valued logic.
    pub(super) fn probe(&mut self, d: usize) -> Expr {
        let op = self.pick(&["=", "<", "!=", ">="]);
        match self.rng.below(8) {
            0 => binary(self.column(&["i", "io"]), op, text("1")),
            1 => {
                let n = self.pick(&[10, 5, 1]);
                binary(self.column(&["s", "so"]), op, int(n))
            }
            2 => {
                let column = self.column(&["i"]);
                binary(Expr::Unary("+", boxed(column)), "=", text("1"))
            }
            3 => {
                let column = self.column(&["i", "io"]);
                binary(binary(column, "||", text("")), "=", int(1))
            }
            4 => {
                let cast = Expr::Cast(boxed(self.column(&["s", "i"])), "TEXT");
                binary(cast, op, self.constant(T::Int))
            }
            5 => Expr::Unary("NOT ", boxed(self.column(&["bo"]))),
            6 => self.column(&["so", "io", "bo"]),
            _ => {
                let a = self.expr(T::Bool, d);
                let op = self.pick(&["AND", "OR"]);
                binary(a, op, lit(Scalar::Null))
            }
        }
    }

    pub(super) fn date(&mut self, t: T) -> Expr {
        let mut args = vec![self.column(&["s", "so"])];
        for _ in 0..self.rng.below(3) {
            let modifier = self.pick(&[
                "+1 day",
                "-1 month",
                "start of month",
                "start of year",
                "weekday 0",
                "+1.5 hours",
                "unixepoch",
                "bad",
            ]);
            args.push(if self.rng.chance(15) {
                self.column(&["so"])
            } else {
                self.operand(Scalar::Text(modifier.to_owned()))
            });
        }
        match t {
            T::Int => call("unixepoch", args),
            T::Real => call("julianday", args),
            _ => {
                let name = self.pick(&["date", "time", "datetime", "strftime"]);
                if name == "strftime" {
                    let format = self.pick(&["%Y", "%Y-%m-%d %H:%M:%f", "%j %w", "%s"]);
                    args.insert(0, self.operand(Scalar::Text(format.to_owned())));
                }
                call(name, args)
            }
        }
    }

    pub(super) fn json(&mut self, t: T) -> Expr {
        let stored = self.column(&["s", "s", "so"]);
        let path = self.pick(&["$.a", "$.b", "$[0]", "$", "$.b[1]"]);
        let path = self.operand(Scalar::Text(path.to_owned()));
        let value = match t {
            T::Bool => return call("json_valid", vec![stored]),
            T::Int => match self.rng.below(3) {
                0 => return call("json_valid", vec![stored]),
                _ => call("json_array_length", vec![stored.clone()]),
            },
            T::Real | T::Num => {
                if self.rng.chance(50) {
                    binary(stored.clone(), "->>", path)
                } else {
                    call("json_extract", vec![stored.clone(), path])
                }
            }
            T::Text => match self.rng.below(6) {
                0 => binary(stored.clone(), "->", path),
                1 => binary(stored.clone(), "->>", path),
                2 => call("json_type", vec![stored.clone()]),
                3 => call("json_extract", vec![stored.clone(), path]),
                4 => {
                    let inner = call("json", vec![stored.clone()]);
                    call("json_object", vec![text("k"), inner])
                }
                // These read no stored text as JSON.
                _ => {
                    let a = self.column(&["i", "s", "ro"]);
                    let inner = call("json_array", vec![a.clone(), lit(Scalar::Null)]);
                    return if self.rng.chance(50) {
                        inner
                    } else {
                        call("json_object", vec![text("a"), inner, text("b"), a])
                    };
                }
            },
        };
        // Without a guard, one bad text fails the whole statement.
        if self.rng.chance(2) {
            return value;
        }
        let valid = call("json_valid", vec![stored]);
        let last = self.rng.chance(30).then(|| boxed(self.constant(t)));
        Expr::Case(None, vec![(valid, value)], last)
    }

    /// Forms of operators, kinds and numbers beside the common ones.
    pub(super) fn odd(&mut self, t: T, d: usize) -> Expr {
        match t {
            T::Int => {
                if self.rng.chance(50) {
                    return Expr::Literal(self.pick(&["0x1", "0x10", "9007199254740993"]));
                }
                // An overflow gives a real.
                let max = Expr::Literal("9223372036854775807");
                let op = self.pick(&["+", "*"]);
                binary(max, op, self.expr(T::Int, d))
            }
            T::Real => match self.rng.below(4) {
                0 => Expr::Literal(self.pick(&["1e3", "1.5e-1", "2.0e0"])),
                1 => Expr::Unary("-", boxed(self.column(&["r", "ro"]))),
                2 => binary(self.column(&["r", "ro"]), "*", int(-1)),
                _ => {
                    let op = self.pick(&["%", "/"]);
                    let by = if self.rng.chance(50) {
                        int(0)
                    } else {
                        self.column(&["i"])
                    };
                    binary(self.expr(T::Real, d), op, by)
                }
            },
            T::Num => {
                let big = Expr::Literal(self.pick(&["9007199254740993", "-9007199254740993"]));
                call("coalesce", vec![self.column(&["ro"]), big])
            }
            T::Text => {
                let name = self.pick(&["nullif", "min", "max"]);
                let other = self.other_kind();
                call(name, vec![self.expr(T::Text, d), other])
            }
            T::Bool => {
                let t = self.pick(&[T::Int, T::Real, T::Text]);
                match self.rng.below(5) {
                    0 => {
                        let op = self.pick(&COMPARISONS);
                        let other = self.other_kind();
                        binary(self.expr(t, d), op, other)
                    }
                    1 => {
                        let (low, high) = (self.other_kind(), self.other_kind());
                        Expr::Between(false, boxed(self.expr(t, d)), boxed(low), boxed(high))
                    }
                    2 => {
                        let arms = vec![(self.other_kind(), self.expr(T::Bool, d))];
                        Expr::Case(Some(boxed(self.expr(t, d))), arms, None)
                    }
                    3 => {
                        let inner = Expr::Unary("NOT ", boxed(self.expr(T::Bool, d)));
                        Expr::Unary("NOT ", boxed(inner))
                    }
                    _ => Expr::In(self.rng.chance(50), boxed(self.expr(t, d)), Vec::new()),
                }
            }
        }
    }

    fn other_kind(&mut self) -> Expr {
        match self.rng.below(4) {
            0 => text(self.pick(&["1.0", "1", "a"])),
            1 => int(1),
            2 => lit(Scalar::Real(1.0)),
            _ => lit(Scalar::Null),
        }
    }

    /// An aggregate of a constant.
    pub(super) fn constant_aggregate(&mut self) -> Expr {
        let name = self.pick(&["COUNT", "COUNT", "MIN", "MAX", "SUM"]);
        let arg = if name == "COUNT" && self.rng.chance(50) {
            lit(Scalar::Null)
        } else {
            int(2)
        };
        Expr::Aggregate {
            name,
            distinct: false,
            arg: Some(boxed(arg)),
            filter: None,
        }
    }
}
