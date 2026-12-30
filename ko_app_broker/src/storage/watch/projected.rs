use crate::ivm_plan::{ColumnSpec, INTEGERS, Kind, SourceSpec};
use std::collections::{BTreeMap, BTreeSet};

use super::Scalar;
use crate::storage::sql::{Image, RowChange};

pub(super) fn union<'a>(sources: impl Iterator<Item = &'a SourceSpec>) -> Vec<SourceSpec> {
    #[derive(Debug, Default)]
    struct Union<'a> {
        primary: Option<&'a ColumnSpec>,
        columns: BTreeMap<&'a str, &'a ColumnSpec>,
        invalid: bool,
    }
    let mut union = BTreeMap::<&str, Union<'_>>::new();
    for spec in sources {
        let source = union.entry(&spec.name).or_default();
        let Some(primary) = primary(spec) else {
            source.invalid = true;
            continue;
        };
        source.invalid |= source
            .primary
            .replace(primary)
            .is_some_and(|old| old != primary);
        for column in &spec.columns {
            source.invalid |= source
                .columns
                .insert(&column.name, column)
                .is_some_and(|old| old != column);
        }
    }
    union
        .into_iter()
        .filter_map(|(name, source)| {
            let primary = source.primary?;
            if source.invalid || !unique_names(source.columns.keys().copied()) {
                return None;
            }
            let columns = source.columns.into_values().cloned().collect::<Vec<_>>();
            let primary_key = columns
                .binary_search_by(|column| column.name.cmp(&primary.name))
                .ok()?;
            Some(SourceSpec {
                name: name.to_owned(),
                columns,
                primary_key,
            })
        })
        .collect()
}

fn primary(spec: &SourceSpec) -> Option<&ColumnSpec> {
    spec.columns
        .get(spec.primary_key)
        .filter(|column| column.kind == Kind::Text && !column.nullable)
}

fn unique_names<'a>(names: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = BTreeSet::new();
    names
        .map(str::to_ascii_lowercase)
        .all(|name| seen.insert(name))
}

#[derive(Debug)]
pub(super) struct Layout<'a> {
    spec: &'a SourceSpec,
    keys: &'a BTreeMap<String, RowChange>,
    indices: BTreeMap<&'a str, usize>,
}

impl<'a> Layout<'a> {
    pub(super) fn new(
        name: &str,
        spec: &'a SourceSpec,
        keys: &'a BTreeMap<String, RowChange>,
        work: &mut usize,
    ) -> Option<Self> {
        let bytes = spec.columns.iter().fold(0_usize, |bytes, column| {
            bytes.saturating_add(64).saturating_add(column.name.len())
        });
        *work = work.checked_sub(bytes)?;
        if spec.name != name
            || !unique_names(spec.columns.iter().map(|column| column.name.as_str()))
        {
            return None;
        }
        primary(spec)?;
        let indices = spec
            .columns
            .iter()
            .enumerate()
            .map(|(index, column)| (column.name.as_str(), index))
            .collect();
        Some(Self {
            spec,
            keys,
            indices,
        })
    }

    pub(super) fn positions(&self, spec: &SourceSpec) -> Option<Vec<usize>> {
        if primary(self.spec)? != primary(spec)? {
            return None;
        }
        spec.columns
            .iter()
            .map(|column| {
                let &index = self.indices.get(column.name.as_str())?;
                (self.spec.columns.get(index)? == column).then_some(index)
            })
            .collect()
    }

    pub(super) fn row(&self, id: &str, work: &mut usize) -> Option<Option<&'a [Scalar]>> {
        let row = match self.keys.get(id)? {
            RowChange::Changed {
                after: Image::Row(row),
                ..
            } => row.as_slice(),
            RowChange::Changed {
                after: Image::Absent,
                ..
            } => return Some(None),
            RowChange::Changed {
                after: Image::Unknown,
                ..
            }
            | RowChange::Unchanged => return None,
        };
        let spec = self.spec;
        if row.len() != spec.columns.len() {
            return None;
        }
        // Value types and text lengths can be checked without copying the text.
        *work = work.checked_sub(row.len().saturating_mul(64).saturating_add(id.len()))?;
        if !matches!(row.get(spec.primary_key), Some(Scalar::Text(key)) if key == id)
            || !row
                .iter()
                .zip(&spec.columns)
                .all(|(value, column)| match (value, column.kind) {
                    (Scalar::Null, _) => column.nullable,
                    (Scalar::Boolean(_), Kind::Bool) => true,
                    (Scalar::Integer(n), Kind::Integer) => INTEGERS.contains(n),
                    (Scalar::Real(n), Kind::Real) => n.is_finite(),
                    (Scalar::Text(_), Kind::Text) => true,
                    _ => false,
                })
        {
            return None;
        }
        Some(Some(row))
    }
}
