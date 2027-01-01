//! The random choices of an expression query. Each case leans on one form, and
//! its text columns hold the values of one domain.

use super::{COMPARISONS, Expr, ExprQuery, Feature, Join, JoinKind, Order};
use crate::storage::sql::Scalar;
use crate::storage::tests::random::data::{Domain, Rng, value};
use crate::storage::tests::random::query::{Column, FIELDS, ID, Operand, TABLES, Ty};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum T {
    Int,
    Real,
    /// An integer in some rows and a real in others.
    Num,
    Text,
    Bool,
}

mod assemble;
mod lists;

use super::rules::decided;
mod forms;

pub(in crate::storage::tests::random) use assemble::generate;

struct Generator<'a> {
    rng: &'a mut Rng,
    inputs: usize,
    focus: Option<Feature>,
    /// The group keys, while the expression is over the groups.
    groups: Option<Vec<(Expr, T)>>,
    /// No parameters: a group key must have the same text in every clause.
    fixed: bool,
    /// Values are often queries over a list of the row.
    lists: bool,
}

fn boxed(expr: Expr) -> Box<Expr> {
    Box::new(expr)
}

fn lit(value: Scalar) -> Expr {
    Expr::Value(Operand {
        value,
        bound: false,
    })
}

fn int(n: i64) -> Expr {
    lit(Scalar::Integer(n))
}

fn text(s: &str) -> Expr {
    lit(Scalar::Text(s.to_owned()))
}

fn binary(a: Expr, op: &'static str, b: Expr) -> Expr {
    Expr::Binary(boxed(a), op, boxed(b))
}

fn call(name: &'static str, args: Vec<Expr>) -> Expr {
    Expr::Call(name, args)
}

impl Generator<'_> {
    fn pick<V: Copy>(&mut self, values: &[V]) -> V {
        values[self.rng.below(values.len())]
    }

    fn column(&mut self, names: &[&str]) -> Expr {
        let name = self.pick(names);
        // A bare column is not over the groups.
        if self.groups.is_some() {
            let t = match FIELDS.iter().find(|f| f.name == name).unwrap().ty {
                Ty::Int => T::Int,
                Ty::Real => T::Real,
                Ty::Bool => T::Bool,
                Ty::Text | Ty::Ref => T::Text,
            };
            return self.leaf(t);
        }
        Expr::Column(Column {
            input: self.rng.below(self.inputs),
            field: FIELDS.iter().position(|f| f.name == name).unwrap(),
        })
    }

    fn operand(&mut self, value: Scalar) -> Expr {
        let bound = !self.fixed && self.rng.chance(20);
        Expr::Value(Operand { value, bound })
    }

    fn constant(&mut self, t: T) -> Expr {
        let value = match t {
            T::Int => value(self.rng, Ty::Int),
            T::Real => value(self.rng, Ty::Real),
            T::Num => {
                let ty = self.pick(&[Ty::Int, Ty::Real]);
                value(self.rng, ty)
            }
            // A group key has one text in each clause, and a literal no NUL.
            T::Text => match value(self.rng, Ty::Text) {
                Scalar::Text(text) if self.fixed && text.contains('\0') => {
                    Scalar::Text("a".to_owned())
                }
                text => text,
            },
            T::Bool => value(self.rng, Ty::Bool),
        };
        if self.rng.chance(4) {
            self.operand(Scalar::Null)
        } else {
            self.operand(value)
        }
    }

    fn leaf(&mut self, t: T) -> Expr {
        if let Some(groups) = &self.groups {
            let fit: Vec<Expr> = groups
                .iter()
                .filter(|group| group.1 == t)
                .map(|group| group.0.clone())
                .collect();
            if !fit.is_empty() && self.rng.chance(45) {
                return fit[self.rng.below(fit.len())].clone();
            }
            if self.rng.chance(25) {
                return self.constant(t);
            }
            return self.aggregate(t);
        }
        if self.rng.chance(18) {
            return self.constant(t);
        }
        match t {
            T::Int => self.column(&["i", "i", "io", "bo", "b"]),
            T::Real => self.column(&["r", "ro"]),
            T::Num => {
                let (a, b) = (self.column(&["ro"]), self.column(&["i"]));
                call("coalesce", vec![a, b])
            }
            T::Text => self.column(&["s", "s", "so", "k"]),
            T::Bool => self.column(&["b", "bo"]),
        }
    }

    /// A constant that SQLite reads as no column number, so that it can be a
    /// term of every clause.
    fn fixed_term(&mut self) -> (Expr, T) {
        let boolean = |v| lit(Scalar::Boolean(v));
        match self.rng.below(9) {
            0 | 7 => (boolean(true), T::Bool),
            1 | 8 => (boolean(false), T::Bool),
            2 => (lit(Scalar::Null), T::Int),
            3 => (text("x"), T::Text),
            4 => (lit(Scalar::Real(1.5)), T::Real),
            5 => (binary(int(1), "+", int(1)), T::Int),
            _ => (binary(text("a"), "||", text("b")), T::Text),
        }
    }

    /// A constant term of ORDER BY, also one that SQLite folds to column 1 or
    /// to a number up to `columns`.
    fn order_constant(&mut self, columns: usize) -> Expr {
        let number = int(i64::try_from(1 + self.rng.below(columns)).unwrap());
        match self.rng.below(6) {
            0 => call("likely", vec![number]),
            1 => call("unlikely", vec![number]),
            2 => call("likelihood", vec![number, lit(Scalar::Real(0.5))]),
            3 => Expr::Postfix(boxed(text("x")), "IS NOT NULL"),
            _ => self.fixed_term().0,
        }
    }

    fn likely(&mut self, expr: Expr) -> Expr {
        match self.rng.below(3) {
            0 => call("likely", vec![expr]),
            1 => call("unlikely", vec![expr]),
            _ => call("likelihood", vec![expr, lit(Scalar::Real(0.5))]),
        }
    }

    /// A list with values of several kinds.
    fn mixed_list(&mut self) -> Vec<Expr> {
        (0..2 + self.rng.below(3))
            .map(|_| match self.rng.below(6) {
                0 => self.constant(T::Int),
                1 => self.constant(T::Real),
                2 => text("1.0"),
                3 => text("1"),
                4 => int(2),
                _ => lit(Scalar::Null),
            })
            .collect()
    }

    /// An expression with a column or an aggregate.
    fn expr(&mut self, t: T, depth: usize) -> Expr {
        let deeper = match depth {
            0 => 75,
            1 => 45,
            2 => 20,
            _ => 0,
        };
        if self.rng.chance(3) {
            let inner = self.expr(t, depth + 1);
            return self.likely(inner);
        }
        if self.lists && self.rng.chance(30) {
            return self.list(t);
        }
        if self.rng.chance(4) {
            return self.odd(t, depth + 1);
        }
        if !self.rng.chance(deeper) {
            return self.leaf(t);
        }
        let d = depth + 1;
        let form = match self.focus {
            Some(form) if self.rng.chance(60) => Some(form),
            _ => None,
        };
        match (form, t) {
            (Some(Feature::Date), T::Int | T::Real | T::Text) => return self.date(t),
            (Some(Feature::Json), _) => return self.json(t),
            (Some(Feature::Mixed), T::Num) => return self.mixed(d),
            (Some(Feature::Logic), T::Bool) => return self.probe(d),
            _ => {}
        }
        match t {
            T::Int => self.integer(d),
            T::Real => self.real(d),
            T::Num => self.mixed(d),
            T::Text => self.string(d),
            T::Bool => self.condition(d),
        }
    }

    /// A value of the row for a list. Over groups it is a key or a constant.
    fn element(&mut self, t: T) -> Expr {
        let Some(groups) = &self.groups else {
            return self.leaf(t);
        };
        let keys: Vec<Expr> = groups
            .iter()
            .filter(|group| matches!(group.0, Expr::Column(_)))
            .map(|group| group.0.clone())
            .collect();
        if !keys.is_empty() && self.rng.chance(80) {
            return keys[self.rng.below(keys.len())].clone();
        }
        self.constant(t)
    }

    /// A query over a list of the row with a value of type `t`.
    fn list(&mut self, t: T) -> Expr {
        let templates: &[&'static str] = match t {
            T::Int => &lists::INT,
            T::Real | T::Num => &lists::NUMBER,
            T::Text => &lists::TEXT,
            T::Bool => &lists::BOOL,
        };
        let sql = self.pick(templates);
        let mut args: Vec<Expr> = (0..3).map(|_| self.element(t)).collect();
        // A limit or an offset.
        let number = i64::try_from(self.rng.below(3)).unwrap();
        args.push(Expr::Value(Operand {
            value: Scalar::Integer(number),
            bound: !self.fixed && self.rng.chance(50),
        }));
        // The rules read the columns of the tree, so it has no unused one.
        for (at, arg) in args.iter_mut().enumerate() {
            if !sql.contains(&format!("{{{at}}}")) {
                *arg = lit(Scalar::Null);
            }
        }
        Expr::List(sql, args)
    }

    fn case(&mut self, t: T, d: usize) -> Expr {
        if self.rng.chance(30) {
            let base_type = self.pick(&[T::Int, T::Text]);
            let base = self.expr(base_type, d);
            let arms = (0..1 + self.rng.below(2))
                .map(|_| (self.constant(base_type), self.expr(t, d)))
                .collect();
            let last = self.rng.chance(60).then(|| boxed(self.expr(t, d)));
            return Expr::Case(Some(boxed(base)), arms, last);
        }
        let arms = (0..1 + self.rng.below(2))
            .map(|_| (self.expr(T::Bool, d), self.expr(t, d)))
            .collect();
        let last = self.rng.chance(60).then(|| boxed(self.expr(t, d)));
        Expr::Case(None, arms, last)
    }

    fn general(&mut self, t: T, d: usize) -> Expr {
        match self.rng.below(5) {
            0 => {
                let name = self.pick(&["coalesce", "ifnull"]);
                call(name, vec![self.expr(t, d), self.expr(t, d)])
            }
            1 => call("nullif", vec![self.expr(t, d), self.expr(t, d)]),
            2 => call(
                "iif",
                vec![self.expr(T::Bool, d), self.expr(t, d), self.expr(t, d)],
            ),
            _ => self.case(t, d),
        }
    }

    fn integer(&mut self, d: usize) -> Expr {
        match self.rng.below(12) {
            0..=2 => {
                let op = self.pick(&["+", "-", "*", "/", "%", "+", "-", "&", "|", "<<", ">>"]);
                binary(self.expr(T::Int, d), op, self.expr(T::Int, d))
            }
            3 => {
                let op = self.pick(&["-", "+", "~"]);
                Expr::Unary(op, boxed(self.expr(T::Int, d)))
            }
            4 => call("abs", vec![self.expr(T::Int, d)]),
            5 => call("length", vec![self.expr(T::Text, d)]),
            6 => call("instr", vec![self.expr(T::Text, d), self.expr(T::Text, d)]),
            7 => {
                let t = self.pick(&[T::Text, T::Real]);
                Expr::Cast(boxed(self.expr(t, d)), "INTEGER")
            }
            8 => {
                let name = self.pick(&["min", "max"]);
                call(name, vec![self.expr(T::Int, d), self.expr(T::Int, d)])
            }
            // A comparison as a value.
            9 => self.condition(d),
            _ => self.general(T::Int, d),
        }
    }

    fn real(&mut self, d: usize) -> Expr {
        match self.rng.below(8) {
            0..=2 => {
                let op = self.pick(&["+", "-", "*", "/"]);
                let other = self.pick(&[T::Int, T::Real]);
                binary(self.expr(T::Real, d), op, self.expr(other, d))
            }
            3 => {
                let places = i64::try_from(self.rng.below(3)).unwrap();
                call("round", vec![self.expr(T::Real, d), int(places)])
            }
            4 => Expr::Cast(boxed(self.expr(T::Int, d)), "REAL"),
            5 => call("abs", vec![self.expr(T::Real, d)]),
            _ => self.general(T::Real, d),
        }
    }

    fn mixed(&mut self, d: usize) -> Expr {
        let (real, integer) = (self.expr(T::Real, d), self.expr(T::Int, d));
        match self.rng.below(4) {
            0 => call("coalesce", vec![real, integer]),
            1 => call("iif", vec![self.expr(T::Bool, d), integer, real]),
            2 => {
                let when = self.expr(T::Bool, d);
                Expr::Case(None, vec![(when, integer)], Some(boxed(real)))
            }
            // Equal integers and reals, which are one key.
            _ => {
                let when = self.column(&["b"]);
                let same = self.column(&["i"]);
                let cast = Expr::Cast(boxed(same.clone()), "REAL");
                Expr::Case(None, vec![(when, same)], Some(boxed(cast)))
            }
        }
    }

    fn string(&mut self, d: usize) -> Expr {
        match self.rng.below(10) {
            0 => binary(self.expr(T::Text, d), "||", self.expr(T::Text, d)),
            1 => {
                let name = self.pick(&["upper", "lower", "trim"]);
                call(name, vec![self.expr(T::Text, d)])
            }
            2 => {
                let start = i64::try_from(self.rng.below(5)).unwrap() - 2;
                let mut args = vec![self.expr(T::Text, d), int(start)];
                if self.rng.chance(50) {
                    args.push(self.expr(T::Int, d));
                }
                call("substr", args)
            }
            3 => {
                let (from, to) = (self.constant(T::Text), self.constant(T::Text));
                call("replace", vec![self.expr(T::Text, d), from, to])
            }
            4 => {
                let t = self.pick(&[T::Int, T::Real]);
                Expr::Cast(boxed(self.expr(t, d)), "TEXT")
            }
            5 if self.rng.chance(30) => self.date(T::Text),
            _ => self.general(T::Text, d),
        }
    }

    fn condition(&mut self, d: usize) -> Expr {
        let t = self.pick(&[T::Int, T::Int, T::Real, T::Num, T::Text, T::Bool]);
        let not = self.rng.chance(30);
        match self.rng.below(13) {
            12 => {
                let op = self.pick(&["IS", "IS NOT"]);
                let truth = lit(Scalar::Boolean(self.rng.chance(50)));
                binary(self.expr(t, d), op, truth)
            }
            0..=2 => {
                let op = self.pick(&COMPARISONS);
                binary(self.expr(t, d), op, self.expr(t, d))
            }
            3 => {
                let op = self.pick(&["IS", "IS NOT", "IS DISTINCT FROM", "IS NOT DISTINCT FROM"]);
                binary(self.expr(t, d), op, self.expr(t, d))
            }
            4 => {
                let ops: &[&str] = if not {
                    &["IS NOT NULL", "NOTNULL"]
                } else {
                    &["IS NULL", "ISNULL"]
                };
                let op = self.pick(ops);
                Expr::Postfix(boxed(self.expr(t, d)), op)
            }
            5 => Expr::Between(
                not,
                boxed(self.expr(t, d)),
                boxed(self.constant(t)),
                boxed(self.expr(t, d)),
            ),
            6 => {
                let list = if self.rng.chance(40) {
                    self.mixed_list()
                } else {
                    (0..1 + self.rng.below(3))
                        .map(|_| self.constant(t))
                        .collect()
                };
                Expr::In(not, boxed(self.expr(t, d)), list)
            }
            7 => self.like(d),
            8 => {
                let op = self.pick(&["AND", "OR"]);
                binary(self.expr(T::Bool, d), op, self.expr(T::Bool, d))
            }
            9 => Expr::Unary("NOT ", boxed(self.expr(T::Bool, d))),
            // A column alone.
            10 => self.column(&["so", "io", "bo", "b", "i"]),
            _ => self.probe(d),
        }
    }

    /// An expression that is valid as a term of GROUP BY or ORDER BY, where a
    /// constant would name a column of the result.
    fn term(&mut self, t: T) -> Expr {
        loop {
            let expr = self.expr(t, 1);
            if expr.has_column() || expr.aggregated() {
                return expr;
            }
        }
    }

    fn any_type(&mut self) -> T {
        match self.focus {
            Some(Feature::Mixed) if self.rng.chance(60) => T::Num,
            Some(Feature::Logic) if self.rng.chance(40) => T::Bool,
            _ => self.pick(&[T::Int, T::Int, T::Real, T::Num, T::Text, T::Text, T::Bool]),
        }
    }

    fn join(&mut self, at: usize, from: usize) -> Join {
        // Often one table two or three times.
        let table = if self.rng.chance(35) {
            from
        } else {
            self.rng.below(TABLES)
        };
        let new = |field: &str| {
            Expr::Column(Column {
                input: at,
                field: FIELDS.iter().position(|f| f.name == field).unwrap(),
            })
        };
        let kind = match self.rng.below(100) {
            0..=29 => JoinKind::Inner,
            30..=61 => JoinKind::Left,
            62..=71 => JoinKind::Right,
            72..=83 => JoinKind::Full,
            84..=92 => JoinKind::Comma,
            _ => JoinKind::Cross,
        };
        let bare = match kind {
            JoinKind::Comma | JoinKind::Cross => 70,
            _ => 6,
        };
        self.inputs = at;
        let mut on = match self.rng.below(14) {
            0..=5 => binary(self.column(&["k", "ko"]), "=", new("id")),
            6..=8 => {
                let prior = Expr::Column(Column {
                    input: self.rng.below(at),
                    field: ID,
                });
                binary(prior, "=", new("k"))
            }
            // NULL keys on both sides.
            9 => binary(self.column(&["ko"]), "=", new("ko")),
            10 => {
                let prior = self.column(&["s", "so"]);
                binary(
                    call("lower", vec![prior]),
                    "=",
                    call("lower", vec![new("s")]),
                )
            }
            11 => {
                let op = self.pick(&["<", ">=", "!="]);
                let prior = self.column(&["i", "io"]);
                binary(prior, op, new("i"))
            }
            12 => lit(Scalar::Boolean(self.rng.chance(70))),
            _ => {
                let prior = self.term(T::Num);
                let field = self.pick(&["i", "r"]);
                binary(prior, "=", new(field))
            }
        };
        // A term of one side, or of both.
        if self.rng.chance(30) {
            let more = match self.rng.below(3) {
                0 => self.term(T::Bool),
                1 => {
                    self.inputs = at + 1;
                    let flag = new(["b", "bo"][self.rng.below(2)]);
                    self.inputs = at;
                    flag
                }
                _ => {
                    self.inputs = at + 1;
                    let term = self.term(T::Bool);
                    self.inputs = at;
                    term
                }
            };
            let op = self.pick(&["AND", "AND", "AND", "OR"]);
            on = binary(on, op, more);
        }
        self.inputs = at + 1;
        Join {
            kind,
            parens: self.rng.chance(30),
            table,
            on: (!self.rng.chance(bare)).then_some(on),
        }
    }
}
