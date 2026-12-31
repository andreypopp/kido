use std::num::NonZeroU64;

use ko_wire::protocol::tools::data::{
    Cell, Integer, Item, Outcome, Put, Real, Row, Version, Watch,
};

use crate::ivm_plan::execute::{Edits, Live, Value};

use super::super::sql::{Column, QueryResult, Scalar};
use super::WatchError;

impl TryFrom<&Scalar> for Cell {
    type Error = &'static str;

    fn try_from(value: &Scalar) -> Result<Self, Self::Error> {
        Ok(match value {
            Scalar::Null => Self::Null {},
            Scalar::Boolean(value) => Self::Bool { value: *value },
            Scalar::Integer(value) => integer(*value)?,
            Scalar::Real(value) => Self::Real {
                value: Real::try_from(format!("{:016x}", value.to_bits()))?,
            },
            Scalar::Text(value) => Self::Text {
                value: value.clone(),
            },
        })
    }
}

fn integer(value: i64) -> Result<Cell, &'static str> {
    Ok(Cell::Integer {
        value: Integer::try_from(value.to_string())?,
    })
}

fn engine_row(row: &[Value], columns: &[Column]) -> Result<Row, WatchError> {
    row.iter()
        .zip(columns)
        .map(|(value, column)| {
            Ok(column.mark(match value {
                Value::Null => Cell::Null {},
                Value::Bool(value) => Cell::Bool { value: *value },
                Value::Integer(value) => integer(*value).map_err(|_| WatchError::Rejected)?,
                Value::Real(value) => {
                    Cell::try_from(&Scalar::Real(value.get())).map_err(|_| WatchError::Rejected)?
                }
                Value::Text(value) => Cell::Text {
                    value: value.to_string(),
                },
            }))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Row)
}

pub(super) fn sqlite_items(result: &QueryResult) -> Result<Vec<Item>, WatchError> {
    (1..)
        .zip(&result.rows)
        .map(|(index, row)| {
            let key = NonZeroU64::new(index).ok_or(WatchError::Exhausted)?.into();
            let cells = row
                .iter()
                .zip(&result.columns)
                .map(|(value, column)| Ok::<_, &str>(column.mark(value.try_into()?)))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| WatchError::Rejected)?;
            Ok(Item {
                key,
                row: Row(cells),
            })
        })
        .collect()
}

pub(super) fn live_items(live: &Live, columns: &[Column]) -> Result<Vec<Item>, WatchError> {
    live.rows()
        .map(|(key, row)| {
            Ok(Item {
                key: key.into(),
                row: engine_row(row, columns)?,
            })
        })
        .collect()
}

pub(super) fn patch(
    watch: Watch,
    from: Version,
    to: Version,
    edits: &Edits,
    columns: &[Column],
) -> Result<Outcome, WatchError> {
    let remove = edits.remove.iter().copied().map(Into::into).collect();
    let put = edits
        .put
        .iter()
        .map(|put| {
            Ok(Put {
                key: put.key.into(),
                after: put.after.map(Into::into),
                row: engine_row(&put.row, columns)?,
            })
        })
        .collect::<Result<_, WatchError>>()?;
    Ok(Outcome::Patch {
        watch,
        from,
        to,
        remove,
        put,
    })
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use crate::ivm_plan::execute::Real as Number;

    use super::*;

    #[test]
    fn real_output_keeps_its_bits() {
        for value in [1.0, 0.0, -0.0, 1.5, f64::MAX] {
            let real = Value::Real(Number::new(value).unwrap());
            let cell = Cell::Real {
                value: Real::try_from(format!("{:016x}", value.to_bits())).unwrap(),
            };
            let column = Column {
                name: "x".into(),
                json: false,
            };
            assert_eq!(engine_row(&[real], &[column]).unwrap(), Row(vec![cell]));
        }
    }

    #[test]
    fn sqlite_keeps_negative_zero_in_results_but_not_in_storage() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t (x REAL) STRICT").unwrap();
        db.execute("INSERT INTO t VALUES (?1)", [-0.0]).unwrap();
        let bits = |sql, params: &[f64]| {
            db.query_row(sql, rusqlite::params_from_iter(params), |row| {
                row.get::<_, f64>(0)
            })
            .unwrap()
            .to_bits()
        };
        assert_eq!(bits("SELECT ?1", &[-0.0]), (-0.0f64).to_bits());
        assert_eq!(bits("SELECT x FROM t", &[]), 0.0f64.to_bits());
    }
}
