//! What the cases exercise. Zero failures say little about cases that change
//! nothing.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::Transaction;

use super::compare::{Bounds, Keyed, bounds};
use super::data::Commit;
use super::query::{Column, Expected, FIELDS, ID, Item, Query, Term, Ty};
use crate::storage::sql::{self, Scalar};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Feature {
    LeftJoin,
    SelfJoin,
    ThreeInputs,
    FourInputs,
    Or,
    In,
    Having,
    Distinct,
    CountRows,
    CountColumn,
    Sum,
    Average,
    Total,
    Min,
    Max,
    RealJoinKey,
    RealGroupKey,
    RealSortKey,
    RealDistinct,
    NullGroupKey,
    Offset,
    HiddenSort,
    /// Incremental, with exactly one join, which is inner.
    InnerPlain,
    InnerGrouped,
    /// A commit that changes both tables of that join changes the result.
    InnerPlainBoth,
    InnerGroupedBoth,
    /// The same for a self-join, where each change is of both inputs.
    InnerSelfBoth,
}

#[derive(Debug, Default)]
pub(super) struct Tally {
    /// Commits of incremental cases.
    changed: u64,
    source_only: u64,
    elsewhere: u64,
    rolled_back: u64,
    results: u64,
    empty: u64,
    sizes: Vec<usize>,
    windows: u64,
    cut: u64,
    full: u64,
    /// The queries with a feature, and those of them with a changed result.
    features: BTreeMap<Feature, (u64, u64)>,
    to_null: (u64, u64),
    to_match: (u64, u64),
    group_returns: (u64, u64),
    extreme_removed: (u64, u64),
}

fn features(query: &Query) -> BTreeSet<Feature> {
    let mut found = BTreeSet::new();
    let mut add = |feature, has: bool| {
        if has {
            found.insert(feature);
        }
    };
    let real = |c: Column| FIELDS[c.field].ty == Ty::Real;
    let tables = query.tables();
    let text = format!("{:?}{:?}", query.filter, query.having);
    add(Feature::LeftJoin, query.joins.iter().any(|j| j.left));
    add(
        Feature::SelfJoin,
        tables.iter().collect::<BTreeSet<_>>().len() < tables.len(),
    );
    add(Feature::ThreeInputs, tables.len() == 3);
    add(Feature::FourInputs, tables.len() == 4);
    add(Feature::Or, text.contains("Or("));
    add(Feature::In, text.contains("In("));
    add(Feature::Having, query.having.is_some());
    add(Feature::Distinct, query.distinct);
    let outputs = query.outputs();
    for term in &outputs {
        add(Feature::CountRows, matches!(term, Term::Count(None)));
        add(Feature::CountColumn, matches!(term, Term::Count(Some(_))));
        add(Feature::Sum, matches!(term, Term::Sum(_)));
        add(Feature::Average, matches!(term, Term::Average(_)));
        add(Feature::Total, matches!(term, Term::Total(_)));
        add(Feature::Min, matches!(term, Term::Min(_)));
        add(Feature::Max, matches!(term, Term::Max(_)));
    }
    add(
        Feature::RealJoinKey,
        query.joins.iter().any(|j| real(j.new)),
    );
    add(Feature::RealGroupKey, query.group.iter().any(|&c| real(c)));
    add(
        Feature::RealSortKey,
        query
            .order
            .iter()
            .any(|o| matches!(o.term, Term::Column(c) if real(c))),
    );
    add(
        Feature::RealDistinct,
        query.distinct
            && outputs
                .iter()
                .any(|t| matches!(t, Term::Column(c) if real(*c))),
    );
    add(
        Feature::Offset,
        query.window.as_ref().is_some_and(|w| w.offset.is_some()),
    );
    if query.expected() == Expected::Incremental && matches!(&query.joins[..], [j] if !j.left) {
        add(
            if query.grouped() {
                Feature::InnerGrouped
            } else {
                Feature::InnerPlain
            },
            true,
        );
    }
    add(
        Feature::HiddenSort,
        query.order.iter().any(|o| !outputs.contains(&o.term)),
    );
    found
}

/// The joined ids and group keys of the rows, and each group with its extremes.
#[derive(Debug)]
pub(super) struct Snapshot {
    rows: Vec<Vec<Scalar>>,
    groups: Vec<Vec<Scalar>>,
}

#[derive(Debug)]
pub(super) struct Observer {
    features: BTreeSet<Feature>,
    rows: Query,
    groups: Option<Query>,
    incremental: bool,
    previous: Vec<Keyed>,
    padded: BTreeMap<String, bool>,
    present: BTreeMap<String, Vec<Scalar>>,
    gone: BTreeSet<String>,
    changed: bool,
    events: [bool; 4],
}

fn bare(query: &Query) -> Query {
    Query {
        distinct: false,
        having: None,
        order: Vec::new(),
        window: None,
        group: Vec::new(),
        form: None,
        ..query.clone()
    }
}

fn column_items(columns: impl Iterator<Item = Column>) -> Vec<Item> {
    columns
        .map(|column| Item::Term {
            term: Term::Column(column),
            alias: true,
        })
        .collect()
}

impl Observer {
    pub(super) fn new(query: &Query) -> Self {
        let inputs = query.joins.len() + 1;
        let mut rows = bare(query);
        rows.items = column_items(
            (0..inputs)
                .map(|input| Column { input, field: ID })
                .chain(query.group.iter().copied()),
        );
        let groups = (!query.group.is_empty()).then(|| {
            let mut groups = bare(query);
            groups.group.clone_from(&query.group);
            groups.items = column_items(query.group.iter().copied());
            groups.items.extend(
                query
                    .outputs()
                    .into_iter()
                    .filter(|t| matches!(t, Term::Min(_) | Term::Max(_)))
                    .map(|term| Item::Term { term, alias: true }),
            );
            groups
        });
        Self {
            features: features(query),
            rows,
            groups,
            incremental: query.expected() == Expected::Incremental,
            previous: Vec::new(),
            padded: BTreeMap::new(),
            present: BTreeMap::new(),
            gone: BTreeSet::new(),
            changed: false,
            events: [false; 4],
        }
    }

    pub(super) fn snapshot(&self, tx: &Transaction<'_>) -> rusqlite::Result<Snapshot> {
        let read = |query: &Query| {
            sql::execute(tx, &query.statement(), sql::Mode::Watch).map(|result| result.rows)
        };
        Ok(Snapshot {
            rows: read(&self.rows)?,
            groups: self
                .groups
                .as_ref()
                .map(read)
                .transpose()?
                .unwrap_or_default(),
        })
    }

    /// The state when the watch opens.
    pub(super) fn open(&mut self, query: &Query, full: &[Keyed], snapshot: Snapshot) {
        self.previous = bounds(query).of(full).to_vec();
        self.follow(None, query, snapshot);
    }

    pub(super) fn commit(
        &mut self,
        tally: &mut Tally,
        query: &Query,
        commit: &Commit,
        full: &[Keyed],
        snapshot: Snapshot,
    ) {
        let window = bounds(query).of(full);
        let changed = !self
            .previous
            .iter()
            .map(|r| &r.1)
            .eq(window.iter().map(|r| &r.1));
        self.changed |= changed;
        if changed && !commit.rollback {
            let touches = |table: usize| {
                let name = format!("sales.t{table}\"");
                commit.statements.iter().any(|s| s.sql.contains(&name))
            };
            let tables = query.tables();
            if self.features.contains(&Feature::InnerPlain)
                || self.features.contains(&Feature::InnerGrouped)
            {
                if tables[0] == tables[1] {
                    self.features.insert(Feature::InnerSelfBoth);
                } else if touches(tables[0]) && touches(tables[1]) {
                    self.features.insert(if query.grouped() {
                        Feature::InnerGroupedBoth
                    } else {
                        Feature::InnerPlainBoth
                    });
                }
            }
        }
        if self.incremental {
            let tables = query.reads();
            let reads = commit.statements.iter().any(|s| {
                tables
                    .iter()
                    .any(|t| s.sql.contains(&format!("sales.t{t}\"")))
            });
            if commit.rollback {
                tally.rolled_back += 1;
            } else if changed {
                tally.changed += 1;
            } else if reads {
                tally.source_only += 1;
            } else {
                tally.elsewhere += 1;
            }
        }
        tally.results += 1;
        tally.empty += u64::from(window.is_empty());
        tally.sizes.push(window.len());
        if query.window.is_some() {
            tally.windows += 1;
            let Bounds { offset, limit } = bounds(query);
            let start = offset.min(full.len());
            let end = start + window.len();
            let split = |at: usize| {
                at > 0 && at < full.len() && full[at - 1].0.first() == full[at].0.first()
            };
            tally.cut += u64::from(split(start) || split(end));
            tally.full += u64::from(limit == Some(window.len()) && end < full.len());
        }
        self.previous = window.to_vec();
        self.follow(Some(tally), query, snapshot);
    }

    fn follow(&mut self, mut tally: Option<&mut Tally>, query: &Query, snapshot: Snapshot) {
        let inputs = query.joins.len() + 1;
        if snapshot
            .rows
            .iter()
            .any(|row| row[inputs..].contains(&Scalar::Null))
        {
            self.features.insert(Feature::NullGroupKey);
        }
        if let Some(at) = query.joins.iter().position(|j| j.left) {
            let mut now = BTreeMap::new();
            for row in &snapshot.rows {
                let prior = format!("{:?}", &row[..=at]);
                now.insert(prior, row[at + 1] == Scalar::Null);
            }
            for (prior, &padded) in &now {
                if let Some(tally) = tally.as_deref_mut() {
                    match (self.padded.get(prior), padded) {
                        (Some(false), true) => {
                            tally.to_null.0 += 1;
                            self.events[0] = true;
                        }
                        (Some(true), false) => {
                            tally.to_match.0 += 1;
                            self.events[1] = true;
                        }
                        _ => {}
                    }
                }
            }
            self.padded = now;
        }
        if self.groups.is_none() {
            return;
        }
        let keys = query.group.len();
        let extremes: Vec<Term> = query
            .outputs()
            .into_iter()
            .filter(|t| matches!(t, Term::Min(_) | Term::Max(_)))
            .collect();
        let now: BTreeMap<String, Vec<Scalar>> = snapshot
            .groups
            .into_iter()
            .map(|row| (format!("{:?}", &row[..keys]), row[keys..].to_vec()))
            .collect();
        if let Some(tally) = tally {
            for (key, values) in &now {
                if self.gone.remove(key) {
                    tally.group_returns.0 += 1;
                    self.events[2] = true;
                }
                let Some(old) = self.present.get(key) else {
                    continue;
                };
                for ((term, old), new) in extremes.iter().zip(old).zip(values) {
                    let worse = if matches!(term, Term::Min(_)) {
                        std::cmp::Ordering::Greater
                    } else {
                        std::cmp::Ordering::Less
                    };
                    if *old != Scalar::Null && (*new == Scalar::Null || order(new, old) == worse) {
                        tally.extreme_removed.0 += 1;
                        self.events[3] = true;
                    }
                }
            }
            self.gone.extend(
                self.present
                    .keys()
                    .filter(|key| !now.contains_key(*key))
                    .cloned(),
            );
        }
        self.present = now;
    }

    pub(super) fn finish(self, tally: &mut Tally) {
        for feature in self.features {
            let entry = tally.features.entry(feature).or_default();
            entry.0 += 1;
            entry.1 += u64::from(self.changed);
        }
        for (event, queries) in self.events.into_iter().zip([
            &mut tally.to_null.1,
            &mut tally.to_match.1,
            &mut tally.group_returns.1,
            &mut tally.extreme_removed.1,
        ]) {
            *queries += u64::from(event);
        }
    }
}

fn order(a: &Scalar, b: &Scalar) -> std::cmp::Ordering {
    match (a, b) {
        (Scalar::Integer(a), Scalar::Integer(b)) => a.cmp(b),
        (Scalar::Real(a), Scalar::Real(b)) => a.total_cmp(b),
        (Scalar::Text(a), Scalar::Text(b)) => a.cmp(b),
        _ => std::cmp::Ordering::Equal,
    }
}

fn percent(part: u64, all: u64) -> f64 {
    part as f64 * 100.0 / all.max(1) as f64
}

impl Tally {
    pub(super) fn report(&mut self) -> String {
        let commits = self.changed + self.source_only + self.elsewhere + self.rolled_back;
        self.sizes.sort_unstable();
        let median = self.sizes.get(self.sizes.len() / 2);
        let mut out = format!(
            "commits of incremental cases {commits}: changed {:.1}%, source only {:.1}%, \
             other tables {:.1}%, rolled back {:.1}%\n\
             results {}: empty {:.1}%, median rows {median:?}, most {:?}\n\
             windows {}: cut a tie of the first term {:.1}%, full {:.1}%\n\
             left to NULL (events, queries) {:?}, NULL to matched {:?}, \
             group returns {:?}, extreme removed {:?}\n",
            percent(self.changed, commits),
            percent(self.source_only, commits),
            percent(self.elsewhere, commits),
            percent(self.rolled_back, commits),
            self.results,
            percent(self.empty, self.results),
            self.sizes.last(),
            self.windows,
            percent(self.cut, self.windows),
            percent(self.full, self.windows),
            self.to_null,
            self.to_match,
            self.group_returns,
            self.extreme_removed,
        );
        for (feature, (queries, changed)) in &self.features {
            out += &format!("{feature:?}: {queries} queries, {changed} changed\n");
        }
        out
    }
}
