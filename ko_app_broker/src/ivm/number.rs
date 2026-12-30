use std::cmp::Ordering;

/// 2^63, the first real above the integers.
const END: f64 = 9_223_372_036_854_775_808.0;

/// An SQLite number. Order and equality are exact, also between the two types.
#[derive(Debug, Clone, Copy)]
pub struct Number(Repr);

#[derive(Debug, Clone, Copy)]
enum Repr {
    Integer(i64),
    /// Not NaN, and not equal to any `i64`.
    Real(f64),
}

impl Number {
    pub fn from_integer(value: i64) -> Self {
        Self(Repr::Integer(value))
    }

    /// `None` for NaN.
    pub fn from_real(value: f64) -> Option<Self> {
        if value.is_nan() {
            None
        } else if value.fract() == 0.0 && (-END..END).contains(&value) {
            Some(Self::from_integer(value as i64))
        } else {
            Some(Self(Repr::Real(value)))
        }
    }
}

fn integer_to_real(integer: i64, real: f64) -> Ordering {
    if real >= END {
        Ordering::Less
    } else if real < -END {
        Ordering::Greater
    } else if integer <= real.floor() as i64 {
        // The real has a fraction, so it is above its floor.
        Ordering::Less
    } else {
        Ordering::Greater
    }
}

impl Ord for Number {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self.0, other.0) {
            (Repr::Integer(left), Repr::Integer(right)) => left.cmp(&right),
            (Repr::Real(left), Repr::Real(right)) => left.total_cmp(&right),
            (Repr::Integer(left), Repr::Real(right)) => integer_to_real(left, right),
            (Repr::Real(left), Repr::Integer(right)) => integer_to_real(right, left).reverse(),
        }
    }
}

impl PartialOrd for Number {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Number {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for Number {}

#[cfg(test)]
mod tests {
    use rusqlite::types::Value;
    use rusqlite::{Connection, params_from_iter};

    use super::*;
    use crate::ivm::tests::Rng;

    fn number(value: &Value) -> Number {
        match *value {
            Value::Integer(value) => Number::from_integer(value),
            Value::Real(value) => Number::from_real(value).unwrap(),
            _ => panic!("not a number: {value:?}"),
        }
    }

    fn boundaries() -> Vec<Value> {
        let two_53 = 1_i64 << 53;
        let integers = [
            0,
            1,
            -1,
            2,
            two_53 - 1,
            two_53,
            two_53 + 1,
            two_53.wrapping_neg().wrapping_add(1),
            two_53.wrapping_neg(),
            two_53.wrapping_neg().wrapping_sub(1),
            i64::MIN,
            i64::MIN + 1,
            i64::MAX,
            i64::MAX - 1,
        ];
        let reals = [
            0.0,
            0.5,
            1.0,
            1.5,
            two_53 as f64 - 1.0,
            two_53 as f64,
            two_53 as f64 + 2.0,
            END,
            1e300,
            f64::MAX,
            f64::from_bits(1),
        ]
        .into_iter()
        .flat_map(|real| [real.next_down(), real, real.next_up()])
        .flat_map(|real| [Value::Real(real), Value::Real(-real)]);
        integers
            .into_iter()
            .map(Value::Integer)
            .chain(reals)
            .collect()
    }

    #[test]
    fn near_random_pairs_match_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        let mut compare = db.prepare("SELECT ?1 < ?2, ?1 = ?2").unwrap();
        let mut rng = Rng(13);
        for _ in 0..20_000 {
            let high = rng.below(1 << 32).wrapping_shl(32);
            let base = (high | rng.below(1 << 32)) as i64 >> rng.below(64);
            let integer = Value::Integer(base.saturating_add(rng.below(5) as i64 - 2));
            let near = base as f64;
            let near = match rng.below(5) {
                0 => near.next_down(),
                1 => near.next_up(),
                2 => near + 0.5,
                3 => near - 0.5,
                _ => near,
            };
            let near = Value::Real(near);
            for (left, right) in [(&integer, &near), (&near, &integer)] {
                let expected: (bool, bool) = compare
                    .query_row([left, right], |row| Ok((row.get(0)?, row.get(1)?)))
                    .unwrap();
                let (a, b) = (number(left), number(right));
                assert_eq!((a < b, a == b), expected, "{left:?} {right:?}");
            }
        }
    }

    #[test]
    fn order_and_equality_match_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        let values = boundaries();
        let mut compare = db.prepare("SELECT ?1 < ?2, ?1 = ?2").unwrap();
        for left in &values {
            for right in &values {
                let expected: (bool, bool) = compare
                    .query_row([left, right], |row| Ok((row.get(0)?, row.get(1)?)))
                    .unwrap();
                let (a, b) = (number(left), number(right));
                assert_eq!((a < b, a == b), expected, "{left:?} {right:?}");
            }
        }
        let places = vec!["(?)"; values.len()].join(",");
        let sql = format!("SELECT column1 FROM (VALUES {places}) ORDER BY column1");
        let theirs: Vec<Number> = db
            .prepare(&sql)
            .unwrap()
            .query_map(params_from_iter(&values), |row| {
                Ok(number(&row.get::<_, Value>(0)?))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let mut ours: Vec<_> = values.iter().map(number).collect();
        ours.sort();
        assert_eq!(ours, theirs);
        assert_eq!(Number::from_real(f64::NAN), None);
    }
}
