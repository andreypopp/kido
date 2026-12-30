use super::execute::Real;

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
    Real(Real),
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
