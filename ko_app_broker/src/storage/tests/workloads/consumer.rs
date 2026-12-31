use crate::storage::tests::js;
use std::collections::BTreeSet;

use ko_wire::protocol::tools::data::{Cell, Item, Key, Outcome, Row, Version, Watch};
use rusqlite::types::Value;

use super::Rows;

#[derive(Debug)]
pub(in crate::storage) struct Consumer {
    pub(in crate::storage) watch: Watch,
    pub(in crate::storage) version: Version,
    columns: Vec<String>,
    ordered: Vec<Item>,
}

impl Consumer {
    pub(in crate::storage) fn new(outcome: Outcome) -> Self {
        outcome.validate().unwrap();
        let Outcome::Reset {
            watch,
            version,
            columns,
            items,
        } = outcome
        else {
            panic!("expected initial reset");
        };
        Self {
            watch,
            version,
            columns,
            ordered: items,
        }
    }

    pub(in crate::storage) fn deliver(&mut self, outcome: Outcome) -> Result<(), &'static str> {
        outcome.validate()?;
        match outcome {
            Outcome::Reset {
                watch,
                version,
                columns,
                items,
            } if watch == self.watch && version >= self.version => {
                self.version = version;
                self.columns = columns;
                self.ordered = items;
            }
            Outcome::Idle { watch, version } if (watch, version) == (self.watch, self.version) => {}
            Outcome::Patch {
                watch,
                from,
                to,
                remove,
                put,
            } if (watch, from) == (self.watch, self.version) => {
                let mut keys: BTreeSet<_> = self.ordered.iter().map(|item| item.key).collect();
                let removed: BTreeSet<_> = remove.into_iter().collect();
                if !removed.iter().all(|key| keys.remove(key)) {
                    return Err("removal of an unknown key");
                }
                for edit in &put {
                    if edit.row.0.len() != self.columns.len() {
                        return Err("wrong patch row width");
                    }
                    if edit.after.is_some_and(|after| !keys.contains(&after)) {
                        return Err("unknown patch predecessor");
                    }
                    if !keys.insert(edit.key) {
                        return Err("put of a live key");
                    }
                }
                self.ordered.retain(|item| !removed.contains(&item.key));
                for edit in put {
                    let index = edit.after.map_or(0, |after| {
                        self.ordered
                            .iter()
                            .position(|item| item.key == after)
                            .unwrap()
                            .saturating_add(1)
                    });
                    self.ordered.insert(
                        index,
                        Item {
                            key: edit.key,
                            row: edit.row,
                        },
                    );
                }
                self.version = to;
            }
            _ => return Err("unexpected watch outcome or version"),
        }
        Ok(())
    }

    pub(in crate::storage) fn rows(&self) -> Vec<Row> {
        self.ordered.iter().map(|item| item.row.clone()).collect()
    }

    pub(in crate::storage) fn keys(&self) -> Vec<Key> {
        self.ordered.iter().map(|item| item.key).collect()
    }

    pub(super) fn verify(&self, columns: &[&str], expected: &Rows, label: &str) {
        assert_eq!(self.columns, columns, "{label}");
        let actual: Rows = self
            .ordered
            .iter()
            .map(|item| {
                item.row
                    .0
                    .iter()
                    .map(|cell| match cell {
                        Cell::Null {} => Value::Null,
                        Cell::Text { value } | Cell::Json { value } => Value::Text(value.clone()),
                        Cell::Integer { value } => Value::Integer(value.as_ref().parse().unwrap()),
                        Cell::Real { value } => Value::Real(f64::from_bits(
                            u64::from_str_radix(value.as_ref(), 16).unwrap(),
                        )),
                        Cell::Bool { .. } => panic!("unexpected Boolean in sales result: {label}"),
                    })
                    .collect()
            })
            .collect();
        assert_eq!(js::table(&actual), js::table(expected), "{label}");
    }
}

#[test]
fn rejects_inconsistent_patches_without_advancing() {
    use ko_wire::protocol::tools::data::Put;
    let watch = "1".to_owned().try_into().unwrap();
    let from = "2".to_owned().try_into().unwrap();
    let to = "3".to_owned().try_into().unwrap();
    let key: Key = "1".to_owned().try_into().unwrap();
    let unknown: Key = "2".to_owned().try_into().unwrap();
    let row = Row(vec![Cell::Null {}]);
    let mut consumer = Consumer::new(Outcome::Reset {
        watch,
        version: from,
        columns: vec!["x".to_owned()],
        items: vec![Item {
            key,
            row: row.clone(),
        }],
    });
    for (remove, put, error) in [
        (vec![unknown], vec![], "removal of an unknown key"),
        (
            vec![],
            vec![Put {
                key,
                after: None,
                row: row.clone(),
            }],
            "put of a live key",
        ),
        (
            vec![],
            vec![Put {
                key: unknown,
                after: None,
                row: Row(vec![]),
            }],
            "wrong patch row width",
        ),
        (
            vec![],
            vec![Put {
                key,
                after: Some(unknown),
                row: row.clone(),
            }],
            "unknown patch predecessor",
        ),
    ] {
        assert_eq!(
            consumer.deliver(Outcome::Patch {
                watch,
                from,
                to,
                remove,
                put
            }),
            Err(error)
        );
        assert_eq!(consumer.version, from);
        assert_eq!(
            consumer.ordered,
            [Item {
                key,
                row: row.clone()
            }]
        );
    }
    assert_eq!(
        consumer.deliver(Outcome::Idle { watch, version: to }),
        Err("unexpected watch outcome or version")
    );
}
