//! Random rows and commits over small value domains, so that joins, groups and
//! ties are frequent.

use std::collections::BTreeMap;

use crate::storage::sql::{Scalar, Statement};

use super::query::{FIELDS, ID, TABLES, Ty};

/// The generator of the tests of `ivm`, which this module cannot see, and the
/// number of ids of the case and the domain of its texts.
pub(super) struct Rng(pub(super) u64, pub(super) usize, pub(super) Domain);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Domain {
    Words,
    Dates,
    Json,
    Digits,
    Mixed,
    Lists,
    MixedLists,
}

impl Domain {
    fn texts(self) -> &'static [&'static str] {
        match self {
            Domain::Lists => super::unnest::LISTS,
            Domain::MixedLists => super::unnest::MIXED,
            Domain::Words => &["", "a", "a", "A", "10", "9", "é", "日本"],
            Domain::Dates => &[
                "2024-01-31",
                "2024-02-29",
                "2023-02-29",
                "2024-13-01",
                "2024-03-15 13:45:09.5",
                "2000-01-01T00:00:00Z",
                "12:30",
                "1700000000",
                "",
                "x",
            ],
            Domain::Json => &[
                r#"{"a":1}"#,
                r#"{"a":1.0,"b":[1,2]}"#,
                r#"{"a":"x","b":{}}"#,
                r#"{"a":null}"#,
                "[1,2,3]",
                r#"["x"]"#,
                r#""s""#,
                "1",
                "1.0",
                "{bad",
                "",
            ],
            Domain::Digits => &["1", "1", "10", "9", "007", " 1", "1.0", "-1", "abc", ""],
            Domain::Mixed => &[
                "a",
                "A_",
                "a%",
                "%",
                "10",
                "é",
                "É",
                "2024-01-31",
                "[1]",
                "-",
                "a\0b",
                "a\0c",
                "a\0b",
                "a\0c",
                "A\0",
            ],
        }
    }
}

impl Rng {
    pub(super) fn below(&mut self, limit: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        usize::try_from(self.0 >> 33).unwrap() % limit
    }

    pub(super) fn large(&self) -> bool {
        self.1 > IDS
    }

    pub(super) fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

pub(super) const IDS: usize = 9;
/// With many ids, a case has results of many rows.
pub(super) const MANY_IDS: usize = 40;

fn id(n: usize) -> String {
    format!("t_00000000{n:012}")
}

pub(super) fn value(rng: &mut Rng, ty: Ty) -> Scalar {
    const INTEGERS: [i64; 6] = [0, 1, 1, 2, 2, -1];
    const MAX: i64 = (1 << 53) - 1;
    match ty {
        Ty::Text => {
            let texts = rng.2.texts();
            Scalar::Text(texts[rng.below(texts.len())].to_owned())
        }
        Ty::Int if rng.2 == Domain::Words && rng.chance(2) => {
            Scalar::Integer(if rng.chance(50) { MAX } else { -MAX })
        }
        Ty::Int => Scalar::Integer(INTEGERS[rng.below(INTEGERS.len())]),
        // Multiples of 1/8, some equal to integers of the domain.
        Ty::Real => {
            const REALS: [f64; 7] = [0.0, 1.0, 1.0, 2.0, -1.0, 0.5, 1.125];
            Scalar::Real(REALS[rng.below(REALS.len())])
        }
        Ty::Bool => Scalar::Boolean(rng.chance(50)),
        Ty::Ref => {
            let ids = rng.1;
            Scalar::Text(id(rng.below(ids)))
        }
    }
}

fn random_value(rng: &mut Rng, field: usize) -> Scalar {
    if FIELDS[field].nullable && rng.chance(20) {
        Scalar::Null
    } else {
        value(rng, FIELDS[field].ty)
    }
}

#[derive(Debug, Clone)]
pub(super) struct Commit {
    pub statements: Vec<Statement>,
    pub rollback: bool,
    /// Of the second profile: whether this commit must seed again.
    pub reseed: Option<bool>,
}

/// The rows that each table holds, by id.
#[derive(Debug, Clone, Default)]
pub(super) struct Model([BTreeMap<String, Vec<Scalar>>; TABLES]);

fn statement(sql: String, params: Vec<Scalar>) -> Statement {
    Statement { sql, params }
}

fn insert(table: usize, verb: &str, row: &[Scalar], tail: &str) -> Statement {
    let names = FIELDS.map(|field| field.name).join(", ");
    let marks = vec!["?"; FIELDS.len()].join(", ");
    statement(
        format!(r#"{verb} INTO "s{table}.t" ({names}) VALUES ({marks}){tail}"#),
        row.to_vec(),
    )
}

fn delete(table: usize, id: &str) -> Statement {
    statement(
        format!(r#"DELETE FROM "s{table}.t" WHERE id = ?"#),
        vec![Scalar::Text(id.to_owned())],
    )
}

fn set(table: usize, field: usize, value: Scalar, id: &str) -> Statement {
    statement(
        format!(
            r#"UPDATE "s{table}.t" SET {} = ? WHERE id = ?"#,
            FIELDS[field].name
        ),
        vec![value, Scalar::Text(id.to_owned())],
    )
}

impl Model {
    fn row(&self, rng: &mut Rng, id: String) -> Vec<Scalar> {
        let mut row = vec![Scalar::Text(id)];
        row.extend((1..FIELDS.len()).map(|field| random_value(rng, field)));
        row
    }

    fn present(&self, rng: &mut Rng, table: usize) -> Option<String> {
        let rows = &self.0[table];
        (!rows.is_empty()).then(|| rows.keys().nth(rng.below(rows.len())).unwrap().clone())
    }

    fn absent(&self, rng: &mut Rng, table: usize) -> Option<String> {
        let free: Vec<String> = (0..rng.1)
            .map(id)
            .filter(|id| !self.0[table].contains_key(id))
            .collect();
        (!free.is_empty()).then(|| free[rng.below(free.len())].clone())
    }

    fn put(&mut self, table: usize, row: Vec<Scalar>) {
        let Scalar::Text(id) = &row[ID] else {
            unreachable!()
        };
        self.0[table].insert(id.clone(), row);
    }

    /// The rows of the tables before the watch opens. Some tables stay empty.
    pub(super) fn seed(&mut self, rng: &mut Rng) -> Vec<Statement> {
        let mut statements = Vec::new();
        for table in 0..TABLES {
            let count = if rng.chance(5) {
                0
            } else if rng.large() {
                25 + rng.below(11)
            } else {
                3 + rng.below(7)
            };
            for _ in 0..count {
                if let Some(id) = self.absent(rng, table) {
                    let row = self.row(rng, id);
                    statements.push(insert(table, "INSERT", &row, ""));
                    self.put(table, row);
                }
            }
        }
        statements
    }

    /// `read` are the columns that the query reads; most changes are of them.
    fn change(&mut self, rng: &mut Rng, table: usize, read: &[usize], out: &mut Vec<Statement>) {
        let column = if !read.is_empty() && rng.chance(75) {
            read[rng.below(read.len())]
        } else {
            1 + rng.below(FIELDS.len() - 1)
        };
        match rng.below(17) {
            0..=3 => {
                if let Some(id) = self.absent(rng, table) {
                    let row = self.row(rng, id);
                    out.push(insert(table, "INSERT", &row, ""));
                    self.put(table, row);
                }
            }
            4..=6 => {
                if let Some(id) = self.present(rng, table) {
                    let value = random_value(rng, column);
                    out.push(set(table, column, value.clone(), &id));
                    self.0[table].get_mut(&id).unwrap()[column] = value;
                }
            }
            7 => {
                if let Some(id) = self.present(rng, table) {
                    out.push(delete(table, &id));
                    self.0[table].remove(&id);
                }
            }
            8 => {
                let row = {
                    let ids = rng.1;
                    let id = id(rng.below(ids));
                    self.row(rng, id)
                };
                out.push(insert(table, "INSERT OR REPLACE", &row, ""));
                self.put(table, row);
            }
            9 => {
                let row = {
                    let ids = rng.1;
                    let id = id(rng.below(ids));
                    self.row(rng, id)
                };
                let name = FIELDS[column].name;
                let tail = format!(" ON CONFLICT (id) DO UPDATE SET {name} = excluded.{name}");
                out.push(insert(table, "INSERT", &row, &tail));
                let Scalar::Text(key) = &row[ID] else {
                    unreachable!()
                };
                match self.0[table].get_mut(key) {
                    Some(old) => old[column] = row[column].clone(),
                    None => self.put(table, row),
                }
            }
            10 => {
                if let (Some(old), Some(new)) = (self.present(rng, table), self.absent(rng, table))
                {
                    out.push(set(table, ID, Scalar::Text(new.clone()), &old));
                    let mut row = self.0[table].remove(&old).unwrap();
                    row[ID] = Scalar::Text(new);
                    self.put(table, row);
                }
            }
            // Changes that cancel each other.
            11 => {
                if let Some(id) = self.absent(rng, table) {
                    let row = self.row(rng, id.clone());
                    out.push(insert(table, "INSERT", &row, ""));
                    out.push(delete(table, &id));
                }
            }
            12 => {
                if let Some(id) = self.present(rng, table) {
                    let old = self.0[table][&id][column].clone();
                    out.push(set(table, column, random_value(rng, column), &id));
                    out.push(set(table, column, old, &id));
                }
            }
            // An update without effect.
            13 => {
                if let Some(id) = self.present(rng, table) {
                    let same = self.0[table][&id][column].clone();
                    out.push(set(table, column, same, &id));
                }
            }
            // A whole group goes, and later inserts fill it again.
            14 => {
                if let Some(id) = self.present(rng, table) {
                    let group = self.0[table][&id][column].clone();
                    let name = FIELDS[column].name;
                    out.push(statement(
                        format!(r#"DELETE FROM "s{table}.t" WHERE {name} IS ?"#),
                        vec![group.clone()],
                    ));
                    self.0[table].retain(|_, row| row[column] != group);
                }
            }
            _ => {
                let value = random_value(rng, column);
                out.push(statement(
                    format!(r#"UPDATE "s{table}.t" SET {} = ?"#, FIELDS[column].name),
                    vec![value.clone()],
                ));
                for row in self.0[table].values_mut() {
                    row[column] = value.clone();
                }
            }
        }
    }

    /// Two commits: the rows of one value of `column` go, and then come back.
    pub(super) fn vanish(&self, rng: &mut Rng, table: usize, column: usize) -> Option<[Commit; 2]> {
        let value = self.0[table][&self.present(rng, table)?][column].clone();
        let name = FIELDS[column].name;
        let gone = statement(
            format!(r#"DELETE FROM "s{table}.t" WHERE {name} IS ?"#),
            vec![value.clone()],
        );
        let back = self.0[table]
            .values()
            .filter(|row| row[column] == value)
            .map(|row| insert(table, "INSERT", row, ""))
            .collect();
        Some([vec![gone], back].map(|statements| Commit {
            statements,
            rollback: false,
            reseed: None,
        }))
    }

    /// A commit that deletes some of the first rows of one order of `table`.
    pub(super) fn cut(&mut self, rng: &mut Rng, table: usize, read: &[usize]) -> Option<Commit> {
        let column = *read.get(rng.below(read.len().max(1)))?;
        let mut ids: Vec<(String, String)> = self.0[table]
            .iter()
            .map(|(id, row)| {
                let value = match &row[column] {
                    Scalar::Null => String::new(),
                    Scalar::Integer(value) => format!("{:020}", value + (1 << 62)),
                    value => format!("{value:?}"),
                };
                (value, id.clone())
            })
            .collect();
        ids.sort();
        if rng.chance(50) {
            ids.reverse();
        }
        let statements: Vec<Statement> = ids
            .iter()
            .skip(rng.below(2))
            .take(1 + rng.below(2))
            .map(|(_, id)| delete(table, id))
            .collect();
        for statement in &statements {
            if let Some(Scalar::Text(id)) = statement.params.first() {
                self.0[table].remove(id);
            }
        }
        (!statements.is_empty()).then_some(Commit {
            statements,
            rollback: false,
            reseed: None,
        })
    }

    /// A commit that sets `i` of two rows of `table` to `value`.
    pub(super) fn turn(&mut self, table: usize, value: i64) -> Commit {
        let column = FIELDS.iter().position(|field| field.name == "i");
        let column = column.expect("a column i");
        for row in self.0[table].values_mut().take(2) {
            row[column] = Scalar::Integer(value);
        }
        Commit {
            statements: vec![statement(
                format!(
                    "UPDATE \"s{table}.t\" SET i = ? WHERE id IN \
                     (SELECT id FROM \"s{table}.t\" ORDER BY id LIMIT 2)"
                ),
                vec![Scalar::Integer(value)],
            )],
            rollback: false,
            reseed: None,
        }
    }

    /// A commit that leaves `table` empty.
    pub(super) fn clear(&mut self, table: usize) -> Commit {
        self.0[table].clear();
        Commit {
            statements: vec![statement(
                format!(r#"DELETE FROM "s{table}.t""#),
                Vec::new(),
            )],
            rollback: false,
            reseed: None,
        }
    }

    /// The next commit of a case whose query reads the tables of `used`.
    pub(super) fn commit(&mut self, rng: &mut Rng, used: &[usize], read: &[usize]) -> Commit {
        let unused: Vec<usize> = (0..TABLES).filter(|t| !used.contains(t)).collect();
        let elsewhere =
            (!unused.is_empty() && rng.chance(8)).then(|| unused[rng.below(unused.len())]);
        let rollback = rng.chance(8);
        let mut before = rollback.then(|| self.clone());
        let mut statements = Vec::new();
        // A change can find no row to work on, and a commit needs a statement.
        let mut changes = 1 + rng.below(4);
        while changes > 0 || statements.is_empty() {
            changes = changes.saturating_sub(1);
            let table = elsewhere.unwrap_or_else(|| {
                if rng.chance(85) {
                    used[rng.below(used.len())]
                } else {
                    rng.below(TABLES)
                }
            });
            self.change(rng, table, read, &mut statements);
        }
        if rollback {
            let table = used[0];
            if let Some(id) = self.absent(rng, table) {
                let row = self.row(rng, id);
                statements.push(insert(table, "INSERT", &row, ""));
                statements.push(insert(table, "INSERT", &row, ""));
            } else if let Some(id) = self.present(rng, table) {
                let row = self.row(rng, id);
                statements.push(insert(table, "INSERT", &row, ""));
            }
        }
        if let Some(before) = before.take() {
            *self = before;
        }
        Commit {
            statements,
            rollback,
            reseed: None,
        }
    }
}
