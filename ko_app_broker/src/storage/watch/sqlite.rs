use rusqlite::Transaction;
use uuid::Uuid;

use crate::ivm_plan::{ColumnSpec, Kind, SourceSpec};

use super::super::{
    function_error,
    sql::{self, Definition, Field, FieldType, NullableField, QueryResult, Scalar},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Sample {
    pub(super) data: i64,
    pub(super) schema: i64,
}

impl Sample {
    pub(super) fn read(tx: &Transaction<'_>, database: Uuid) -> rusqlite::Result<Self> {
        if sql::check_transaction(tx)? != database {
            return Err(function_error("watch database identity changed"));
        }
        let data = tx.pragma_query_value(Some("main"), "data_version", |r| r.get(0))?;
        let schema = tx.pragma_query_value(Some("main"), "schema_version", |r| r.get(0))?;
        Ok(Self { data, schema })
    }
}

pub(super) fn source_specs<'a>(
    definitions: impl Iterator<Item = (&'a str, &'a Definition)>,
) -> Vec<SourceSpec> {
    definitions
        .filter_map(|(name, definition)| {
            let schema = &definition.schema;
            let primary_key = schema.properties.keys().position(|column| column == "id")?;
            let columns = schema
                .properties
                .iter()
                .map(|(name, field)| {
                    let (field, nullable) = match field {
                        Field::Value(ty) => (ty, !schema.required.contains(name)),
                        Field::Nullable { any_of } => {
                            let ty = match any_of {
                                NullableField::ValueFirst(ty, _)
                                | NullableField::NullFirst(_, ty) => ty,
                            };
                            (ty, true)
                        }
                    };
                    let kind = match field {
                        FieldType::Boolean {} => Kind::Bool,
                        FieldType::Integer {} => Kind::NonNegativeInteger,
                        FieldType::String { .. } => Kind::Text,
                    };
                    ColumnSpec {
                        name: name.clone(),
                        kind,
                        nullable,
                    }
                })
                .collect();
            Some(SourceSpec {
                name: name.to_owned(),
                columns,
                primary_key,
            })
        })
        .collect()
}

pub(super) fn same_result(left: &QueryResult, right: &QueryResult) -> bool {
    left.columns == right.columns
        && left.sources == right.sources
        && left.row_count == right.row_count
        && left.rows.len() == right.rows.len()
        && left
            .rows
            .iter()
            .zip(&right.rows)
            .all(|(left, right)| same_values(left, right))
}

pub(super) fn same_values(left: &[Scalar], right: &[Scalar]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|(left, right)| match (left, right) {
                (Scalar::Real(left), Scalar::Real(right)) => left.to_bits() == right.to_bits(),
                (left, right) => left == right,
            })
}
