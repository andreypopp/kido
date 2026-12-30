use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use crate::ivm_plan::{ColumnSpec, Kind, SourceSpec, execute::Change};

use super::{ProjectedRows, Scalar};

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

#[derive(Debug, Default)]
pub(super) struct Images {
    slots: BTreeMap<usize, BTreeMap<String, Image>>,
    pub(super) bytes: usize,
    pub(super) count: usize,
}

#[derive(Debug)]
struct Image {
    bytes: usize,
    change: Change,
}

impl Images {
    pub(super) fn changes(&self) -> impl Iterator<Item = (&Change, usize)> {
        self.slots
            .values()
            .flat_map(BTreeMap::values)
            .map(|image| (&image.change, image.bytes))
    }

    pub(super) fn stage(
        &mut self,
        sources: &[SourceSpec],
        changes: &BTreeMap<String, BTreeSet<String>>,
        projected: &ProjectedRows,
        mut available: usize,
        work: &mut usize,
    ) {
        for (slot, spec) in sources.iter().enumerate() {
            let Some(ids) = changes.get(&spec.name) else {
                continue;
            };
            let layout = projected.get(&spec.name).and_then(|projected| {
                let other = &projected.spec;
                let layout_bytes = other.columns.iter().fold(0_usize, |bytes, column| {
                    bytes.saturating_add(64).saturating_add(column.name.len())
                });
                *work = work.checked_sub(layout_bytes)?;
                if other.name != spec.name
                    || primary(other)? != primary(spec)?
                    || !unique_names(other.columns.iter().map(|column| column.name.as_str()))
                {
                    return None;
                }
                let indices = other
                    .columns
                    .iter()
                    .enumerate()
                    .map(|(index, column)| (column.name.as_str(), (index, column)))
                    .collect::<BTreeMap<_, _>>();
                let positions = spec
                    .columns
                    .iter()
                    .map(|column| {
                        let &(index, candidate) = indices.get(column.name.as_str())?;
                        (candidate == column).then_some(index)
                    })
                    .collect::<Option<Vec<_>>>()?;
                Some((projected, positions))
            });
            for id in ids {
                if let Some(old) = self.slots.get_mut(&slot).and_then(|rows| rows.remove(id)) {
                    self.count = self.count.saturating_sub(1);
                    self.bytes = self.bytes.saturating_sub(old.bytes);
                    available = available.saturating_add(old.bytes);
                }
                let Some((projected, positions)) = &layout else {
                    continue;
                };
                let Some(row) = projected.rows.get(id) else {
                    continue;
                };
                let limit = available
                    .min(*work)
                    .min(super::dirty::MAX_BYTES.saturating_sub(self.bytes));
                let mut bytes = 256_usize.saturating_add(id.len().saturating_mul(2));
                if let Some(row) = row {
                    if row.len() != projected.spec.columns.len()
                        || !matches!(row.get(projected.spec.primary_key), Some(Scalar::Text(key)) if key == id)
                    {
                        continue;
                    }
                    let valid = row
                        .iter()
                        .zip(&projected.spec.columns)
                        .all(|(value, column)| {
                            let Some(left) = work.checked_sub(64) else {
                                *work = 0;
                                return false;
                            };
                            *work = left;
                            bytes = bytes.saturating_add(64);
                            let typed = match (value, column.kind) {
                                (Scalar::Null, _) => column.nullable,
                                (Scalar::Boolean(_), Kind::Bool) => true,
                                (
                                    Scalar::Integer(0..=9_007_199_254_740_991),
                                    Kind::NonNegativeInteger,
                                ) => true,
                                (Scalar::Text(text), Kind::Text) => {
                                    bytes = bytes.saturating_add(text.len());
                                    true
                                }
                                _ => false,
                            };
                            typed && bytes <= limit
                        });
                    if !valid {
                        continue;
                    }
                }
                if bytes > limit || bytes > *work {
                    continue;
                }
                let current = match row {
                    None => None,
                    Some(row) => {
                        let Some(values) = positions
                            .iter()
                            .map(|&index| super::incremental::value(row.get(index)?))
                            .collect::<Option<Vec<_>>>()
                        else {
                            continue;
                        };
                        Some(values.into())
                    }
                };
                let change = Change {
                    source: slot,
                    id: Rc::from(id.as_str()),
                    current,
                };
                self.slots
                    .entry(slot)
                    .or_default()
                    .insert(id.clone(), Image { bytes, change });
                self.bytes = self.bytes.saturating_add(bytes);
                self.count = self.count.saturating_add(1);
                available = available.saturating_sub(bytes);
                *work = work.saturating_sub(bytes);
            }
            if self.slots.get(&slot).is_some_and(BTreeMap::is_empty) {
                self.slots.remove(&slot);
            }
        }
    }
}
