use super::{Column, Expr, Kind, Output, ParameterKind, Scope, resolve, spec, sql};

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

pub(super) fn compile(
    raw: Vec<sql::Filter<'_>>,
    params: &[ParameterKind],
    outputs: &[Output],
    scopes: &mut [Scope<'_>],
) -> Option<Vec<Predicate<Atom<Column, Operand>>>> {
    let mut seen = vec![false; params.len()];
    let mut binding = Binding::Unset;
    let terms = raw
        .into_iter()
        .map(|term| {
            term.map(&mut |raw| {
                let column = resolve(scopes, raw.column)?;
                if raw.column.qualifier.is_none()
                    && outputs.iter().any(|out| {
                        out.name.eq_ignore_ascii_case(raw.column.name)
                            && out.expr != Expr::Column(column)
                    })
                {
                    return None;
                }
                let kind = spec(scopes, column)?.kind;
                let expected = match kind {
                    Kind::Text => ParameterKind::Text,
                    Kind::Bool => ParameterKind::Bool,
                    Kind::NonNegativeInteger => ParameterKind::Integer,
                };
                let test = raw.test.map(|value| {
                    let index = match (binding, value) {
                        (Binding::Unset | Binding::Named, sql::Value::Named(index)) => {
                            binding = Binding::Named;
                            index
                        }
                        (Binding::Unset, sql::Value::Param) => {
                            binding = Binding::Positional(1);
                            0
                        }
                        (Binding::Positional(index), sql::Value::Param) => {
                            binding = Binding::Positional(index.checked_add(1)?);
                            index
                        }
                        (_, sql::Value::Null) => return Some(Operand::Null),
                        (_, sql::Value::Int(value)) => {
                            return (kind == Kind::NonNegativeInteger)
                                .then_some(Operand::Integer(value));
                        }
                        (_, sql::Value::Text(value)) => {
                            return (kind == Kind::Text).then(|| Operand::Text(value.into()));
                        }
                        (_, sql::Value::Bool(value)) => {
                            let name = if value { "true" } else { "false" };
                            if scopes
                                .iter()
                                .flat_map(|scope| &scope.spec.columns)
                                .any(|column| column.name.eq_ignore_ascii_case(name))
                                || outputs
                                    .iter()
                                    .any(|out| out.name.eq_ignore_ascii_case(name))
                            {
                                return None;
                            }
                            return (kind == Kind::Bool).then_some(Operand::Bool(value));
                        }
                        _ => return None,
                    };
                    *seen.get_mut(index)? = true;
                    match *params.get(index)? {
                        kind if kind == expected => Some(Operand::Parameter(index)),
                        ParameterKind::Null => Some(Operand::Null),
                        _ => None,
                    }
                })?;
                Some(Atom { column, test })
            })
        })
        .collect::<Option<_>>()?;
    seen.into_iter().all(|used| used).then_some(terms)
}
