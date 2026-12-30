use super::{Kind, ParameterKind, sql};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Predicate<A> {
    Atom(A),
    And(Vec<Self>),
    Or(Vec<Self>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Atom<C, V> {
    pub column: C,
    pub test: Test<V>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Test<V> {
    Compare(Comparison, V),
    Null { negated: bool },
    In(Vec<V>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Comparison {
    Equal,
    NotEqual,
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Operand {
    Parameter(usize),
    Null,
    Bool(bool),
    Integer(i64),
    Text(String),
}

impl<A> Predicate<A> {
    pub(super) fn map<B>(self, f: &mut impl FnMut(A) -> Option<B>) -> Option<Predicate<B>> {
        Some(match self {
            Self::Atom(atom) => Predicate::Atom(f(atom)?),
            Self::And(terms) => Predicate::And(
                terms
                    .into_iter()
                    .map(|term| term.map(f))
                    .collect::<Option<_>>()?,
            ),
            Self::Or(terms) => Predicate::Or(
                terms
                    .into_iter()
                    .map(|term| term.map(f))
                    .collect::<Option<_>>()?,
            ),
        })
    }

    pub(super) fn matches<E>(&self, f: &mut impl FnMut(&A) -> Result<bool, E>) -> Result<bool, E> {
        match self {
            Self::Atom(atom) => f(atom),
            Self::And(terms) => {
                for term in terms {
                    if !term.matches(f)? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
            Self::Or(terms) => {
                for term in terms {
                    if term.matches(f)? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
        }
    }
}

impl<V> Test<V> {
    pub(super) fn map<T>(self, mut f: impl FnMut(V) -> Option<T>) -> Option<Test<T>> {
        Some(match self {
            Self::Compare(op, value) => Test::Compare(op, f(value)?),
            Self::Null { negated } => Test::Null { negated },
            Self::In(values) => Test::In(values.into_iter().map(f).collect::<Option<_>>()?),
        })
    }
}

#[derive(Clone, Copy, Debug)]
enum Binding {
    Unset,
    Named,
    Positional(usize),
}

#[derive(Debug)]
pub(super) struct Binder<'a> {
    parameters: &'a [ParameterKind],
    seen: Vec<bool>,
    mode: Binding,
}

impl<'a> Binder<'a> {
    pub(super) fn new(parameters: &'a [ParameterKind]) -> Self {
        Self {
            parameters,
            seen: vec![false; parameters.len()],
            mode: Binding::Unset,
        }
    }

    /// `None` is `?`, `Some(n)` is `$n+1`.
    pub(super) fn bind(&mut self, marker: Option<usize>) -> Option<(usize, ParameterKind)> {
        let index = match (self.mode, marker) {
            (Binding::Unset | Binding::Named, Some(index)) => {
                self.mode = Binding::Named;
                index
            }
            (Binding::Unset, None) => {
                self.mode = Binding::Positional(1);
                0
            }
            (Binding::Positional(index), None) => {
                self.mode = Binding::Positional(index.checked_add(1)?);
                index
            }
            _ => return None,
        };
        *self.seen.get_mut(index)? = true;
        Some((index, *self.parameters.get(index)?))
    }

    pub(super) fn complete(self) -> bool {
        self.seen.into_iter().all(|used| used)
    }
}

pub(super) fn compile<'sql, C>(
    raw: Vec<sql::Filter<'sql>>,
    binder: &mut Binder<'_>,
    shadowed: impl Fn(bool) -> bool,
    mut resolve: impl FnMut(sql::Expr<'sql>) -> Option<(C, Kind)>,
) -> Option<Vec<Predicate<Atom<C, Operand>>>> {
    raw.into_iter()
        .map(|term| {
            term.map(&mut |raw| {
                let (column, kind) = resolve(raw.column)?;
                let expected = match kind {
                    Kind::Text => ParameterKind::Text,
                    Kind::Bool => ParameterKind::Bool,
                    Kind::NonNegativeInteger => ParameterKind::Integer,
                };
                let test = raw.test.map(|value| {
                    match value {
                        sql::Value::Null => return Some(Operand::Null),
                        sql::Value::Int(value) => {
                            return (kind == Kind::NonNegativeInteger)
                                .then_some(Operand::Integer(value));
                        }
                        sql::Value::Text(value) => {
                            return (kind == Kind::Text)
                                .then(|| Operand::Text(value.replace("''", "'")));
                        }
                        sql::Value::Bool(value) => {
                            if shadowed(value) {
                                return None;
                            }
                            return (kind == Kind::Bool).then_some(Operand::Bool(value));
                        }
                        sql::Value::Param | sql::Value::Named(_) => (),
                    }
                    let (index, kind) = binder.bind(value.marker()?)?;
                    match kind {
                        kind if kind == expected => Some(Operand::Parameter(index)),
                        ParameterKind::Null => Some(Operand::Null),
                        _ => None,
                    }
                })?;
                Some(Atom { column, test })
            })
        })
        .collect()
}
