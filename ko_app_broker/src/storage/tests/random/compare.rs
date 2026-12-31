//! Whether the rows of a client are a result of the query, with any order among
//! rows that ORDER BY does not tell apart.

use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroU64,
};

use crate::storage::hooks::Transaction;
use ko_wire::protocol::tools::data::{Cell, Item, Outcome, Version, Watch};

use super::ties::Full;
use super::watched::Watched;
use super::{End, Failure, Kind, failure, invalid};
use crate::storage::{
    sql::{self, Scalar},
    tests::js::{self, Js},
    watch::Next,
};

pub(super) type Row = Vec<Cell>;

/// The values of the ORDER BY terms of a row, and the row. Without ORDER BY the
/// key is empty.
pub(super) type Keyed = (Row, Row);

#[derive(Debug, Clone, Copy)]
pub(super) struct Bounds {
    pub offset: usize,
    pub limit: Option<usize>,
}

impl Bounds {
    pub(super) fn of<'a, T>(&self, rows: &'a [T]) -> &'a [T] {
        let start = self.offset.min(rows.len());
        let end = self.limit.map_or(rows.len(), |limit| {
            start.saturating_add(limit).min(rows.len())
        });
        &rows[start..end]
    }
}

/// The number of cells of `client` that are equal to a cell of SQLite in number
/// and differ from it in kind.
fn kinds(client: &[Row], full: &[Keyed]) -> u64 {
    client
        .iter()
        .filter(|row| !full.iter().any(|other| other.1 == **row))
        .filter_map(|row| {
            let same = full
                .iter()
                .find(|other| js::row(&other.1) == js::row(row))?;
            Some(row.iter().zip(&same.1).filter(|(a, b)| a != b).count() as u64)
        })
        .sum()
}

/// `Ok` if `client` is the window of `full` in one of the orders that the keys
/// permit: in each run of equal keys, the rows of the client are distinct rows
/// of the run.
pub(super) fn check<T: PartialEq + std::fmt::Debug>(
    client: &[T],
    full: &[(T, T)],
    bounds: Bounds,
) -> Result<(), String> {
    let window = bounds.of(full);
    if client.len() != window.len() {
        return Err(format!(
            "{} rows where SQLite has {}",
            client.len(),
            window.len()
        ));
    }
    let start = bounds.offset.min(full.len());
    let mut group = 0;
    while group < full.len() {
        let end = group
            + full[group..]
                .iter()
                .take_while(|(key, _)| *key == full[group].0)
                .count();
        let (from, to) = (group.max(start), end.min(start + window.len()));
        if from < to {
            let mut left: Vec<&T> = full[group..end].iter().map(|(_, row)| row).collect();
            for (at, row) in client
                .iter()
                .enumerate()
                .take(to - start)
                .skip(from - start)
            {
                let Some(found) = left.iter().position(|&other| other == row) else {
                    return Err(format!("row {at} is {row:?}; SQLite permits {left:?}"));
                };
                left.swap_remove(found);
            }
        }
        group = end;
    }
    Ok(())
}

fn cells(row: &[Scalar]) -> Option<Row> {
    row.iter().map(|value| Cell::try_from(value).ok()).collect()
}

/// The whole result of SQLite on this snapshot, with the sort values, or why the
/// case ends here.
pub(super) fn oracle(tx: &Transaction<'_>, query: &Watched) -> Result<Result<Full, End>, Failure> {
    let run = |statement| match sql::execute(tx, &statement, sql::Mode::Watch) {
        Ok(result) => Ok(Ok(result.rows)),
        // An expression can fail on a value, and then the watch must fail too.
        Err(error)
            if query.tree().is_none()
                && ["overflow", "malformed JSON"]
                    .iter()
                    .any(|text| error.to_string().contains(text)) =>
        {
            Ok(Err(End::Errored))
        }
        // A sum of integers can overflow in SQLite.
        Err(error) if error.to_string().contains("overflow") => Ok(Err(End::Unrepresentable)),
        Err(error) => Err(invalid(format!("oracle: {error}"))),
    };
    let (full, native) = match (run(query.full())?, run(query.statement())?) {
        (Ok(full), Ok(native)) => (full, native),
        (Err(end), _) | (_, Err(end)) => return Ok(Err(end)),
    };
    let mut ties = Vec::new();
    for (tie, statement) in query.ties() {
        match run(statement)? {
            Ok(rows) => match rows.iter().map(|row| cells(row)).collect() {
                Some(rows) => ties.push((tie, rows)),
                None => return Ok(Err(End::Unrepresentable)),
            },
            Err(end) => return Ok(Err(end)),
        }
    }
    let cut_tie = match query.probe() {
        Some(statement) => match sql::execute(tx, &statement, sql::Mode::Watch) {
            Ok(rows) => super::nested::observe(&rows),
            Err(error) => return Err(invalid(format!("probe: {error}"))),
        },
        None => false,
    };
    let other_ties = match query.tie_probe() {
        Some(statement) => match run(statement)? {
            Ok(rows) => rows.first().and_then(|row| cells(row)).is_some_and(|row| {
                row.first() != Cell::try_from(&Scalar::Integer(0)).ok().as_ref()
            }),
            Err(end) => return Ok(Err(end)),
        },
        None => false,
    };
    let has_ties = cut_tie || other_ties;
    let native = if query.tied() {
        native
            .iter()
            .map(|row| cells(row))
            .collect::<Option<_>>()
            .map(Some)
    } else {
        Some(None)
    };
    let rows = full
        .iter()
        .map(|row| {
            let mut row = cells(row)?;
            let key = row.split_off(row.len() - query.sorted());
            Some((key, row))
        })
        .collect::<Option<_>>();
    Ok(match (rows, native) {
        (Some(rows), Some(native)) => Ok(Full {
            rows,
            native,
            ties,
            has_ties,
        }),
        _ => Err(End::Unrepresentable),
    })
}

pub(super) fn bounds(query: &Watched) -> Bounds {
    let (offset, limit) = query.window();
    Bounds { offset, limit }
}

/// What a client holds: the rows that it built from the outcomes.
#[derive(Debug)]
pub(super) struct Client {
    pub watch: Watch,
    pub version: Version,
    pub items: Vec<Item>,
    /// Its view is on SQLite.
    pub sqlite: bool,
}

impl Client {
    pub(super) fn new(outcome: Outcome) -> Self {
        let Outcome::Reset {
            watch,
            version,
            items,
            ..
        } = outcome
        else {
            unreachable!("a new watch gives a reset")
        };
        Self {
            watch,
            version,
            items,
            sqlite: false,
        }
    }

    pub(super) fn apply(&mut self, next: Next) -> Result<(), Failure> {
        let broken = |what: &str| failure(Kind::Rows, format!("broken patch: {what}"));
        match next {
            Next::Current(version) if version == self.version => {}
            Next::Ready(Outcome::Reset { version, items, .. }) => {
                self.version = version;
                self.items = items;
            }
            Next::Ready(Outcome::Patch {
                from,
                to,
                remove,
                put,
                ..
            }) if from == self.version => {
                for key in remove {
                    let at = self.items.iter().position(|item| item.key == key);
                    self.items
                        .remove(at.ok_or_else(|| broken("removes no row"))?);
                }
                for put in put {
                    if self.items.iter().any(|item| item.key == put.key) {
                        return Err(broken("puts a key twice"));
                    }
                    let at = match put.after {
                        Some(after) => {
                            let at = self.items.iter().position(|item| item.key == after);
                            at.ok_or_else(|| broken("puts after no row"))? + 1
                        }
                        None => 0,
                    };
                    self.items.insert(
                        at,
                        Item {
                            key: put.key,
                            row: put.row,
                        },
                    );
                }
                self.version = to;
            }
            other => return Err(broken(&format!("{other:?} at {:?}", self.version))),
        }
        Ok(())
    }

    pub(super) fn rows(&self) -> Vec<Row> {
        self.items.iter().map(|item| item.row.0.clone()).collect()
    }
}

pub(super) fn rows_match(client: &Client, full: &Full, query: &Watched) -> Result<(), Failure> {
    let mut rows = client.rows();
    if client.sqlite && full.is_native(&rows) {
        // The cells that SQLite numbers or takes in another way.
        let other = rows
            .iter()
            .zip(bounds(query).of(full))
            .flat_map(|(row, oracle)| row.iter().zip(&oracle.1))
            .filter(|(a, b)| js::row(std::slice::from_ref(*a)) != js::row(std::slice::from_ref(*b)))
            .count();
        super::heavy::seen(|seen| seen.tie_cells += other as u64);
        return Ok(());
    }
    let settled = full.settle(&mut rows, client.sqlite);
    super::heavy::seen(|seen| seen.tie_cells += settled);
    let skipped = query.skipped();
    // A column of which SQL does not decide the value counts as `NULL`.
    let decided = |row: &Row| -> Row {
        row.iter()
            .enumerate()
            .map(|(at, cell)| {
                if at < 64 && skipped >> at & 1 == 1 {
                    Cell::Null {}
                } else {
                    cell.clone()
                }
            })
            .collect()
    };
    let rows: Vec<Row> = rows.iter().map(decided).collect();
    let full: Vec<Keyed> = full
        .iter()
        .map(|(key, row)| (key.clone(), decided(row)))
        .collect();
    matches(&rows, &full, bounds(query))
}

fn matches(client: &[Row], full: &[Keyed], bounds: Bounds) -> Result<(), Failure> {
    let rows: Vec<Vec<Js>> = client.iter().map(|row| js::row(row)).collect();
    let values: Vec<(Vec<Js>, Vec<Js>)> = full
        .iter()
        .map(|(key, row)| (js::row(key), js::row(row)))
        .collect();
    check(&rows, &values, bounds).map_err(|difference| {
        failure(
            Kind::Rows,
            format!(
                "{difference}\nclient: {client:?}\nSQLite (sort values, row): {:?}",
                bounds.of(full)
            ),
        )
    })?;
    let cells = kinds(client, bounds.of(full));
    super::heavy::seen(|seen| seen.kind_cells += cells);
    Ok(())
}

/// The rows of the window with their sort values and, for the last one, the key
/// that the client has for each.
pub(super) type Held = Vec<(Keyed, Option<NonZeroU64>)>;

pub(super) fn remember(client: &Client, full: &[Keyed], query: &Watched) -> Held {
    bounds(query)
        .of(full)
        .iter()
        .zip(&client.items)
        .map(|(row, item)| (row.clone(), Some(item.key.into())))
        .collect()
}

/// A row of the whole result: its values of ORDER BY, its visible cells and its
/// hidden values, each as text.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Identity {
    sort: String,
    cells: String,
    hidden: String,
    /// The values of ORDER BY with their kinds.
    exact: String,
}

/// The whole result with the identity of each row, from a query of our own.
pub(super) fn identities(tx: &Transaction<'_>, query: &Watched) -> Result<Vec<Identity>, Failure> {
    let result = sql::execute(tx, &query.identity(), sql::Mode::Watch)
        .map_err(|error| invalid(format!("identity: {error}")))?;
    let sorted = query.sorted();
    let hidden = query.hidden_count();
    let moving = query.moving_count();
    result
        .rows
        .iter()
        .map(|row| {
            let row = cells(row).ok_or_else(|| invalid("identity: a value has no cell"))?;
            let outputs = row.len() - sorted - hidden;
            Ok(Identity {
                cells: format!("{:?}", js::row(&row[..outputs])),
                sort: format!("{:?}", js::row(&row[outputs..outputs + sorted])),
                hidden: format!("{:?}", js::row(&row[outputs + sorted + moving..])),
                // A hidden value that can change while its row stays is like a
                // kind: a new version, and the row can keep its key.
                exact: format!("{:?}", &row[outputs..outputs + sorted + moving]),
            })
        })
        .collect()
}

/// One version as a client has it: the whole result, the offset of its window,
/// and the key and cells of each visible row.
#[derive(Debug, Clone, Default)]
pub(super) struct Shown {
    full: Vec<Identity>,
    offset: usize,
    rows: Vec<(NonZeroU64, String)>,
    /// The cells of each visible row as the client has them: a row of which
    /// only a kind changed is a new one for the view.
    exact: Vec<String>,
}

impl Shown {
    pub(super) fn new(client: &Client, full: Vec<Identity>, query: &Watched) -> Self {
        let rows = client
            .items
            .iter()
            .map(|item| (item.key.into(), format!("{:?}", js::row(&item.row.0))))
            .collect();
        Self {
            offset: bounds(query).offset.min(full.len()),
            full,
            rows,
            exact: client.rows().iter().map(|r| format!("{r:?}")).collect(),
        }
    }

    /// The key of each visible row with its set of equal rows: the values of
    /// ORDER BY at its position and its cells.
    fn keys(&self) -> impl Iterator<Item = (NonZeroU64, (&str, &str))> {
        self.rows.iter().enumerate().map(|(at, (key, cells))| {
            let sort = self.full[self.offset + at].sort.as_str();
            (*key, (sort, cells.as_str()))
        })
    }

    /// The visible rows of `set` with the kinds of their cells and sort
    /// values.
    fn kinds_of(&self, set: (&str, &str)) -> Vec<(&str, &str)> {
        self.keys()
            .enumerate()
            .filter(|(_, row)| row.1 == set)
            .map(|(at, _)| self.kinds_at(at))
            .collect()
    }

    /// The kinds of the cells and sort values of the visible row `at`.
    fn kinds_at(&self, at: usize) -> (&str, &str) {
        (
            self.exact[at].as_str(),
            self.full[self.offset + at].exact.as_str(),
        )
    }

    /// The rows of `set` of which a kind changed: there is no row before with
    /// the same kinds.
    fn changed_kinds(&self, before: &Self, set: (&str, &str)) -> usize {
        let mut was = before.kinds_of(set);
        let now = self.kinds_of(set);
        let same = now
            .iter()
            .filter(|row| {
                let found = was.iter().position(|other| other == *row);
                found.map(|at| was.swap_remove(at)).is_some()
            })
            .count();
        let unmatched = now.len().min(before.kinds_of(set).len()) - same;
        // Other rows of the set can have the kinds that such a row had, so
        // also match by the hidden terms.
        let turned = (0..self.rows.len())
            .filter(|&at| {
                let row = &self.visible()[at];
                let had: Vec<usize> = (0..before.rows.len())
                    .filter(|&was| {
                        let other = &before.visible()[was];
                        (&other.sort, &other.cells) == (&row.sort, &row.cells)
                            && (row.sort.as_str(), row.cells.as_str()) == set
                            && other.hidden == row.hidden
                    })
                    .collect();
                !had.is_empty()
                    && had
                        .iter()
                        .all(|&was| before.kinds_at(was) != self.kinds_at(at))
            })
            .count();
        unmatched.max(turned)
    }

    /// Each group of equal values of ORDER BY that the window touches: its
    /// visible positions in the group and its identities.
    fn window(&self) -> Vec<(&str, usize, usize, Vec<&Identity>)> {
        let end = self.offset + self.rows.len();
        let mut groups = Vec::new();
        let mut at = 0;
        while at < self.full.len() {
            let sort = self.full[at].sort.as_str();
            let next = at
                + self.full[at..]
                    .iter()
                    .take_while(|row| row.sort == sort)
                    .count();
            let (from, to) = (at.max(self.offset), next.min(end));
            if from < to {
                let mut rows: Vec<&Identity> = self.full[at..next].iter().collect();
                rows.sort();
                groups.push((sort, from - at, to - at, rows));
            }
            at = next;
        }
        groups
    }

    /// The visible tie groups of two rows or more, each with whether an edge of
    /// the window cuts it.
    pub(super) fn ties(&self) -> impl Iterator<Item = (bool, impl PartialEq + '_)> {
        self.window()
            .into_iter()
            .filter(|group| group.3.len() > 1)
            .map(|group| (group.1 > 0 || group.2 < group.3.len(), group))
    }

    fn visible(&self) -> &[Identity] {
        &self.full[self.offset..self.offset + self.rows.len()]
    }

    fn hidden_of(&self, set: (&str, &str)) -> Vec<&str> {
        self.full
            .iter()
            .filter(|row| (row.sort.as_str(), row.cells.as_str()) == set)
            .map(|row| row.hidden.as_str())
            .collect()
    }
}

/// The keys that a view has had.
#[derive(Debug, Default)]
pub(super) struct History {
    all: BTreeSet<NonZeroU64>,
}

impl History {
    pub(super) fn record(&mut self, shown: &Shown) {
        self.all.extend(shown.rows.iter().map(|row| row.0));
    }

    /// The keys of the first version of a new seed: each is above all before.
    pub(super) fn seeded(&self, after: &Shown) -> Result<(), (Kind, String)> {
        let highest = self.all.last();
        match after.rows.iter().find(|row| Some(&row.0) <= highest) {
            Some((key, cells)) => Err((
                Kind::Keys,
                format!("a new seed gives {cells} the key {key}, not above {highest:?}"),
            )),
            None => Ok(()),
        }
    }

    /// Two versions of one plan with a step in parts between them: a row can
    /// have left and returned, so it can get a new key, above all before.
    pub(super) fn stepped(
        &self,
        before: &Shown,
        after: &Shown,
        unchanged: bool,
    ) -> Result<(), (Kind, String)> {
        if unchanged && before.rows != after.rows {
            return Err((Kind::Version, "other rows without a new version".to_owned()));
        }
        let old: BTreeMap<_, _> = before.keys().collect();
        let highest = self.all.last();
        let mut kept: BTreeMap<(&str, &str), usize> = BTreeMap::new();
        for (key, set) in after.keys() {
            match old.get(&key) {
                Some(&had) if had == set => *kept.entry(set).or_default() += 1,
                None if Some(&key) > highest => {}
                had => {
                    return Err((
                        Kind::Keys,
                        format!("after a step, key {key} went from {had:?} to {set:?}"),
                    ));
                }
            }
        }
        for (set, count) in kept {
            let mut left = after.hidden_of(set);
            let common = before
                .hidden_of(set)
                .iter()
                .filter(|hidden| {
                    let found = left.iter().position(|other| other == *hidden);
                    found.map(|at| left.swap_remove(at)).is_some()
                })
                .count();
            if count > common {
                return Err((
                    Kind::Keys,
                    format!("{set:?} keeps {count} keys, and {common} rows stay"),
                ));
            }
        }
        Ok(())
    }

    /// Two versions of one plan. `unchanged` says that there was no new one.
    pub(super) fn follows(
        &self,
        before: &Shown,
        after: &Shown,
        unchanged: bool,
    ) -> Result<(), (Kind, String)> {
        if !unchanged && before.visible() == after.visible() && before.exact == after.exact {
            return Err((
                Kind::Version,
                "a new version, and no visible identity changed".to_owned(),
            ));
        }
        let old: BTreeMap<_, _> = before.keys().collect();
        let mut kept: BTreeMap<(&str, &str), usize> = BTreeMap::new();
        // The kept keys of rows of which no kind changed.
        let mut same: BTreeMap<(&str, &str), usize> = BTreeMap::new();
        let had_kinds: BTreeMap<_, _> = before
            .keys()
            .enumerate()
            .map(|(at, row)| (row.0, before.kinds_at(at)))
            .collect();
        for (at, (key, set)) in after.keys().enumerate() {
            match old.get(&key) {
                Some(&had) if had == set => {
                    *kept.entry(set).or_default() += 1;
                    if had_kinds[&key] == after.kinds_at(at) {
                        *same.entry(set).or_default() += 1;
                    }
                }
                Some(had) => {
                    return Err((
                        Kind::Keys,
                        format!("key {key} went from {had:?} to {set:?}"),
                    ));
                }
                None if self.all.contains(&key) => {
                    return Err((Kind::Keys, format!("key {key} of {set:?} was used before")));
                }
                None if Some(&key) <= self.all.last() && after.changed_kinds(before, set) > 0 => {
                    return Err((
                        Kind::Keys,
                        format!("key {key} of {set:?} with another kind is not above all before"),
                    ));
                }
                None => {}
            }
        }
        // Rows that keep their key keep their order.
        let now: BTreeSet<_> = after.rows.iter().map(|row| row.0).collect();
        let was: Vec<_> = before.rows.iter().map(|row| row.0).collect();
        let stays = was.iter().filter(|key| now.contains(key));
        if !stays.eq(after
            .rows
            .iter()
            .map(|row| &row.0)
            .filter(|key| old.contains_key(key)))
        {
            return Err((Kind::Keys, "kept rows changed their order".to_owned()));
        }
        let sets: BTreeSet<_> = before.keys().chain(after.keys()).map(|row| row.1).collect();
        for set in sets {
            let (was, is) = (before.hidden_of(set), after.hidden_of(set));
            let seen = |shown: &Shown| shown.keys().filter(|row| row.1 == set).count();
            let (seen_before, seen_after) = (seen(before), seen(after));
            let mut left = is.clone();
            let common = was
                .iter()
                .filter(|hidden| {
                    let found = left.iter().position(|other| other == *hidden);
                    found.map(|at| left.swap_remove(at)).is_some()
                })
                .count();
            let out_of_sight = (was.len() - seen_before) + (is.len() - seen_after);
            // A row of which a kind changed can get a new key.
            let low = common.saturating_sub(out_of_sight + after.changed_kinds(before, set));
            let high = common.min(seen_before).min(seen_after);
            let count = kept.get(&set).copied().unwrap_or(0);
            if same.get(&set).copied().unwrap_or(0) < low || count > high {
                return Err((
                    Kind::Keys,
                    format!("{set:?} keeps {count} keys, between {low} and {high} rows stay"),
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(values: &[Scalar]) -> Row {
        values.iter().map(|v| Cell::try_from(v).unwrap()).collect()
    }

    fn int(n: i64) -> Row {
        row(&[Scalar::Integer(n)])
    }

    /// Keys 1, 2, 2, 2, 3 with the rows 10, 20, 21, 22, 30.
    fn full() -> Vec<Keyed> {
        [(1, 10), (2, 20), (2, 21), (2, 22), (3, 30)]
            .map(|(key, value)| (int(key), int(value)))
            .to_vec()
    }

    fn all(client: &[i64], offset: usize, limit: Option<usize>) -> bool {
        let client: Vec<Row> = client.iter().map(|&n| int(n)).collect();
        check(&client, &full(), Bounds { offset, limit }).is_ok()
    }

    /// Rows of one sort value with the cells `x`; `keys` are of the window.
    fn shown(hidden: &[u8], offset: usize, keys: &[u64]) -> Shown {
        Shown {
            full: hidden
                .iter()
                .map(|n| Identity {
                    sort: "s".to_owned(),
                    cells: "x".to_owned(),
                    hidden: n.to_string(),
                    exact: String::new(),
                })
                .collect(),
            offset,
            rows: keys
                .iter()
                .map(|&key| (NonZeroU64::new(key).unwrap(), "x".to_owned()))
                .collect(),
            exact: keys.iter().map(|_| String::new()).collect(),
        }
    }

    fn follows(before: &Shown, after: &Shown, unchanged: bool) -> Option<Kind> {
        let mut history = History::default();
        history.record(&shown(&[9], 0, &[9]));
        history.record(before);
        history.follows(before, after, unchanged).err().map(|e| e.0)
    }

    #[test]
    fn a_tied_row_that_stays_keeps_its_key() {
        let before = shown(&[1, 2], 0, &[1, 2]);
        let after = shown(&[1, 3], 0, &[1, 3]);
        assert_eq!(follows(&before, &after, false), None);
        for keys in [[3, 4], [1, 2]] {
            let after = shown(&[1, 3], 0, &keys);
            assert_eq!(
                follows(&before, &after, false),
                Some(Kind::Keys),
                "{keys:?}"
            );
        }
        assert_eq!(
            follows(&before, &shown(&[1, 2], 0, &[2, 1]), true),
            Some(Kind::Keys)
        );
    }

    #[test]
    fn after_a_step_a_key_stays_or_is_above_all() {
        let before = shown(&[1, 2], 0, &[1, 2]);
        let mut history = History::default();
        history.record(&shown(&[9], 0, &[5]));
        history.record(&before);
        let stepped = |keys: &[u64]| {
            let after = shown(&[1, 3], 0, keys);
            history.stepped(&before, &after, false).err().map(|e| e.0)
        };
        assert_eq!(stepped(&[1, 6]), None);
        assert_eq!(stepped(&[6, 7]), None);
        assert_eq!(stepped(&[1, 5]), Some(Kind::Keys));
        // Only the row 1 stays.
        assert_eq!(stepped(&[1, 2]), Some(Kind::Keys));
        let other = shown(&[1, 2], 0, &[1, 6]);
        assert!(history.stepped(&before, &other, true).is_err());
    }

    #[test]
    fn a_tie_group_that_moved_can_show_other_rows() {
        // A row of an earlier sort value takes the place of the offset.
        let before = shown(&[1, 2, 3], 1, &[1, 2]);
        let mut after = shown(&[0, 1, 2, 3], 1, &[1, 3]);
        after.full[0].sort = "a".to_owned();
        assert_eq!(follows(&before, &after, false), None);
    }

    #[test]
    fn only_a_row_of_which_a_kind_changed_can_get_a_new_key() {
        // Two equal rows of which the first one changes its kind.
        let mut before = shown(&[1, 2], 0, &[1, 2]);
        before.exact = vec!["1.0".to_owned(), "2.0".to_owned()];
        let after = |keys: &[u64], first: &str| {
            let mut after = shown(&[1, 2], 0, keys);
            after.exact = vec![first.to_owned(), "2.0".to_owned()];
            after
        };
        assert_eq!(follows(&before, &after(&[10, 2], "1"), false), None);
        assert_eq!(follows(&before, &after(&[1, 2], "1"), false), None);
        let fails = |after: &Shown| assert_eq!(follows(&before, after, false), Some(Kind::Keys));
        // The other row changes its kind, and this one must keep its key.
        let mut other = after(&[10, 2], "1.0");
        other.exact[1] = "2".to_owned();
        fails(&other);
        // Not above all before, and the other row must keep its key.
        fails(&after(&[5, 2], "1"));
        fails(&after(&[10, 11], "1"));
    }

    #[test]
    fn a_key_is_not_used_again() {
        let before = shown(&[1], 0, &[1]);
        assert_eq!(
            follows(&before, &shown(&[2], 0, &[9]), false),
            Some(Kind::Keys)
        );
        let mut history = History::default();
        history.record(&shown(&[1, 2], 0, &[4, 7]));
        assert!(history.seeded(&shown(&[1], 0, &[8])).is_ok());
        assert!(history.seeded(&shown(&[1], 0, &[7])).is_err());
    }

    #[test]
    fn a_version_follows_the_visible_identities() {
        // The rows 1 and 2 of a group of three are visible.
        let before = shown(&[1, 2, 3], 0, &[1, 2]);
        assert_eq!(follows(&before, &before, true), None);
        assert_eq!(follows(&before, &before, false), Some(Kind::Version));
        // Row 3, out of sight, is now row 4.
        let after = shown(&[1, 2, 4], 0, &[1, 2]);
        assert_eq!(follows(&before, &after, false), Some(Kind::Version));
        assert_eq!(follows(&before, &after, true), None);
        let after = shown(&[0, 1, 2], 0, &[5, 1]);
        assert_eq!(follows(&before, &after, false), None);
        // Three rows of which two are visible keep at most two keys, at least one.
        let after = shown(&[1, 2, 3], 1, &[5, 6]);
        assert_eq!(follows(&before, &after, false), Some(Kind::Keys));
    }

    #[test]
    fn a_permutation_in_a_tie_passes() {
        assert!(all(&[10, 22, 20, 21, 30], 0, None));
    }

    #[test]
    fn a_lost_or_doubled_row_fails() {
        assert!(!all(&[10, 20, 21, 30], 0, None));
        assert!(!all(&[10, 20, 20, 22, 30], 0, None));
        assert!(!all(&[10, 20, 21, 22, 22, 30], 0, None));
    }

    #[test]
    fn rows_of_different_keys_cannot_change_places() {
        assert!(!all(&[20, 10, 21, 22, 30], 0, None));
    }

    #[test]
    fn a_cut_group_takes_any_of_its_rows_once() {
        assert!(all(&[22, 21], 2, Some(2)));
        assert!(all(&[10, 22], 0, Some(2)));
        assert!(!all(&[10, 30], 0, Some(2)));
        assert!(!all(&[22, 22], 2, Some(2)));
    }
}
