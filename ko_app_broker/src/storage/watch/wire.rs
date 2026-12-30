use std::num::NonZeroU64;

use ko_wire::protocol::tools::data::{
    Cell, Integer, Item, Outcome, Put, Real, Row, Version, Watch,
};

use crate::ivm_plan::execute::{Edits, Live, Value};

use super::super::sql::{QueryResult, Scalar};
use super::WatchError;

impl TryFrom<&Scalar> for Cell {
    type Error = &'static str;

    fn try_from(value: &Scalar) -> Result<Self, Self::Error> {
        Ok(match value {
            Scalar::Null => Self::Null {},
            Scalar::Boolean(value) => Self::Bool { value: *value },
            Scalar::Integer(value) => Self::Integer {
                value: Integer::try_from(value.to_string())?,
            },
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

fn engine_row(row: &[Value]) -> Result<Row, WatchError> {
    row.iter()
        .map(|value| {
            Ok(match value {
                Value::Null => Cell::Null {},
                Value::Bool(value) => Cell::Bool { value: *value },
                Value::Integer(value) => integer(*value).map_err(|_| WatchError::Rejected)?,
                Value::Text(value) => Cell::Text {
                    value: value.to_string(),
                },
            })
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
                .map(Cell::try_from)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| WatchError::Rejected)?;
            Ok(Item {
                key,
                row: Row(cells),
            })
        })
        .collect()
}

pub(super) fn live_items(live: &Live) -> Result<Vec<Item>, WatchError> {
    live.rows()
        .map(|(key, row)| {
            Ok(Item {
                key: key.into(),
                row: engine_row(row)?,
            })
        })
        .collect()
}

pub(super) fn patch(
    watch: Watch,
    from: Version,
    to: Version,
    edits: &Edits,
) -> Result<Outcome, WatchError> {
    let remove = edits.remove.iter().copied().map(Into::into).collect();
    let put = edits
        .put
        .iter()
        .map(|put| {
            Ok(Put {
                key: put.key.into(),
                after: put.after.map(Into::into),
                row: engine_row(&put.row)?,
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
