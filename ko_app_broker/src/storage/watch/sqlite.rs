use crate::TableName;
use crate::ivm_plan::SourceSpec;

use super::super::sql::{self, Definition, QueryResult, Scalar};

pub(super) fn source_specs<'a>(
    definitions: impl Iterator<Item = (&'a TableName, &'a Definition)>,
) -> Vec<SourceSpec> {
    definitions
        .filter_map(|(name, definition)| {
            let schema = &definition.schema;
            let primary_key = schema.properties.keys().position(|column| column == "id")?;
            let columns = schema
                .properties
                .iter()
                .map(|(name, field)| sql::column_spec(name, field, schema.required.contains(name)))
                .collect();
            Some(SourceSpec {
                name: name.clone(),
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
