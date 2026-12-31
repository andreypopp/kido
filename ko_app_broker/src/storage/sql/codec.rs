use ko_wire::protocol::tools::data::{Cell, Query, Row, RowCount};

use super::{Column, QueryResult, Scalar, Statement};

impl TryFrom<Cell> for Scalar {
    type Error = &'static str;

    fn try_from(cell: Cell) -> Result<Self, Self::Error> {
        Ok(match cell {
            Cell::Null {} => Self::Null,
            Cell::Bool { value } => Self::Boolean(value),
            Cell::Integer { value } => {
                Self::Integer(value.as_ref().parse().map_err(|_| "invalid integer")?)
            }
            Cell::Real { value } => Self::Real(f64::from_bits(
                u64::from_str_radix(value.as_ref(), 16).map_err(|_| "invalid real")?,
            )),
            Cell::Text { value } => Self::Text(value),
            Cell::Json { .. } => return Err("a parameter cannot be a JSON cell"),
        })
    }
}

impl TryFrom<ko_wire::protocol::tools::data::Statement> for Statement {
    type Error = &'static str;

    fn try_from(statement: ko_wire::protocol::tools::data::Statement) -> Result<Self, Self::Error> {
        Ok(Self {
            sql: statement.sql,
            params: statement
                .params
                .into_iter()
                .map(Scalar::try_from)
                .collect::<Result<_, _>>()?,
        })
    }
}

impl Column {
    /// The cell of a value of this column.
    pub(in crate::storage) fn mark(&self, cell: Cell) -> Cell {
        match cell {
            Cell::Text { value } if self.json => Cell::Json { value },
            cell => cell,
        }
    }
}

impl TryFrom<QueryResult> for Query {
    type Error = &'static str;

    fn try_from(result: QueryResult) -> Result<Self, Self::Error> {
        let rows = result
            .rows
            .iter()
            .map(|row| {
                row.iter()
                    .zip(&result.columns)
                    .map(|(value, column)| Ok(column.mark(value.try_into()?)))
                    .collect::<Result<_, Self::Error>>()
                    .map(Row)
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            columns: result
                .columns
                .into_iter()
                .map(|column| column.name)
                .collect(),
            rows,
            row_count: RowCount::try_from(result.row_count.to_string())?,
        })
    }
}
