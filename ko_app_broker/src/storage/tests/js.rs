//! The values that an app receives: tests compare rows as the SDK decodes them
//! (`webview/app/tools/data-values.ts`). Equality is that of `===`.

use ko_wire::protocol::tools::data::Cell;

use crate::storage::sql::Scalar;

/// `Number.MAX_SAFE_INTEGER`.
const SAFE: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Js {
    Null,
    Boolean(bool),
    String(String),
    Number(f64),
    /// An integer that the SDK refuses.
    Refused(i64),
}

impl From<&Scalar> for Js {
    fn from(value: &Scalar) -> Self {
        match value {
            Scalar::Null => Self::Null,
            Scalar::Boolean(value) => Self::Boolean(*value),
            Scalar::Text(value) => Self::String(value.clone()),
            Scalar::Integer(n) if n.unsigned_abs() <= SAFE => Self::Number(*n as f64),
            Scalar::Integer(n) => Self::Refused(*n),
            // Without the sign of zero, so that the text is one too.
            Scalar::Real(n) => Self::Number(*n + 0.0),
        }
    }
}

impl From<&Cell> for Js {
    fn from(cell: &Cell) -> Self {
        Self::from(&Scalar::try_from(cell.clone()).expect("a cell of the broker"))
    }
}

pub(crate) fn row<'a, T>(values: &'a [T]) -> Vec<Js>
where
    Js: From<&'a T>,
{
    values.iter().map(Js::from).collect()
}

#[test]
fn values_compare_as_in_javascript() {
    let same = |a: Scalar, b: Scalar| Js::from(&a) == Js::from(&b);
    let (int, real) = (Scalar::Integer, Scalar::Real);
    let text = |t: &str| Scalar::Text(t.to_owned());
    assert!(same(int(2), real(2.0)) && same(int(0), real(-0.0)));
    assert!(same(int((1 << 53) - 1), real(9_007_199_254_740_991.0)));
    assert!(!same(int(1 << 53), real(9_007_199_254_740_992.0)));
    assert!(same(int(i64::MAX), int(i64::MAX)) && !same(int(i64::MAX), int(i64::MIN)));
    assert!(!same(int(1), real(1.5)) && !same(text("2"), text("2.0")));
    assert!(!same(Scalar::Boolean(true), int(1)) && !same(Scalar::Null, int(0)));
}
