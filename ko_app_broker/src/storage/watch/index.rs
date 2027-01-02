//! What finds a view, a run or a number without a walk over all views.

use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet};

use ko_wire::protocol::tools::{Service, data::Watch};

use crate::{TableName, ivm_plan::SourceSpec};

use super::super::sql::{Scalar, Statement};
use super::{Peer, State, View, start::Run};

/// The service, the text and the parameters of a statement. Views of the same
/// key still compare their values.
type StatementKey = (String, String, String);

fn statement_key(service: &Service, sql: &str, params: &[Scalar]) -> StatementKey {
    (
        format!("{service:?}"),
        sql.to_owned(),
        format!("{params:?}"),
    )
}

/// What the index holds of one view.
#[derive(Debug)]
struct Entry {
    bytes: usize,
    staged: usize,
    tables: Vec<TableName>,
    statement: StatementKey,
}

#[derive(Debug, Default)]
pub(super) struct Index {
    views: BTreeMap<Watch, Entry>,
    statements: BTreeMap<StatementKey, BTreeSet<Watch>>,
    /// The views that a commit to a table concerns.
    tables: BTreeMap<TableName, BTreeSet<Watch>>,
    subscribers: BTreeMap<Watch, BTreeSet<(Peer, Watch)>>,
    runs: BTreeMap<Watch, BTreeSet<Run>>,
    /// The runs that have a snapshot.
    acknowledged: BTreeSet<Run>,
    /// The runs that seed or step, which hold memory.
    working: BTreeSet<Run>,
    /// The subscriptions that changed since the last [`Index::take_changed`].
    changed: BTreeSet<(Peer, Watch)>,
    /// The bytes of all views, and those of their staged keys.
    held: usize,
    staged: usize,
    /// The views that have a plan, and what their plans read. Each plan of a
    /// view reads the same until the view loses it.
    live: BTreeSet<Watch>,
    specs: OnceCell<Vec<SourceSpec>>,
    /// The answered views without a result which wait for the rows of a call.
    waiting: BTreeSet<Watch>,
}

impl Index {
    /// Takes what a view is now, or `None` if it is gone.
    pub(super) fn set(&mut self, key: Watch, view: Option<&View>) {
        let live = view.is_some_and(|view| matches!(view.state, State::Incremental { .. }));
        let changed = if live {
            self.live.insert(key)
        } else {
            self.live.remove(&key)
        };
        if changed {
            self.specs.take();
        }
        if view
            .is_some_and(|view| view.waits && view.answered && matches!(view.state, State::Recover))
        {
            self.waiting.insert(key);
        } else {
            self.waiting.remove(&key);
        }
        let statement = if let Some(entry) = self.views.remove(&key) {
            self.held = self.held.saturating_sub(entry.bytes);
            self.staged = self.staged.saturating_sub(entry.staged);
            for table in &entry.tables {
                remove(&mut self.tables, table, &key);
            }
            Some(entry.statement)
        } else {
            None
        };
        let Some(view) = view else {
            if let Some(statement) = statement {
                remove(&mut self.statements, &statement, &key);
            }
            return;
        };
        let statement = statement.unwrap_or_else(|| {
            let statement =
                statement_key(&view.service, &view.statement.sql, &view.statement.params);
            self.statements
                .entry(statement.clone())
                .or_default()
                .insert(key);
            statement
        });
        let (tables, staged) = match &view.state {
            State::Sqlite { result, .. } => (result.sources.iter().cloned().collect(), 0),
            State::Incremental { sources, dirty, .. } => {
                (sources.iter().cloned().collect(), dirty.retained_bytes())
            }
            State::Recover => (Vec::new(), 0),
        };
        for table in &tables {
            self.tables
                .entry(TableName::clone(table))
                .or_default()
                .insert(key);
        }
        let bytes = view.retained_bytes();
        self.held = self.held.saturating_add(bytes);
        self.staged = self.staged.saturating_add(staged);
        self.views.insert(
            key,
            Entry {
                bytes,
                staged,
                tables,
                statement,
            },
        );
    }

    /// The sources of the live plans, which `union` makes from their views.
    pub(super) fn specs(
        &self,
        union: impl FnOnce(&BTreeSet<Watch>) -> Vec<SourceSpec>,
    ) -> &[SourceSpec] {
        self.specs.get_or_init(|| union(&self.live))
    }

    pub(super) fn waiting(&self) -> Vec<Watch> {
        self.waiting.iter().copied().collect()
    }

    pub(super) fn held(&self) -> usize {
        self.held
    }

    /// The staged keys of the other views.
    pub(super) fn staged_beside(&self, key: Watch) -> usize {
        let own = self.views.get(&key).map_or(0, |entry| entry.staged);
        self.staged.saturating_sub(own)
    }

    /// The views of a statement with this text and these parameters.
    pub(super) fn statement<'a>(
        &'a self,
        service: &Service,
        statement: &Statement,
    ) -> impl Iterator<Item = Watch> + 'a {
        self.statements
            .get(&statement_key(service, &statement.sql, &statement.params))
            .into_iter()
            .flatten()
            .copied()
    }

    pub(super) fn readers<'a>(
        &self,
        tables: impl Iterator<Item = &'a TableName>,
    ) -> BTreeSet<Watch> {
        tables
            .filter_map(|table| self.tables.get(table))
            .flatten()
            .copied()
            .collect()
    }

    pub(super) fn subscribe(&mut self, key: Watch, peer: Peer, watch: Watch) {
        self.subscribers
            .entry(key)
            .or_default()
            .insert((peer, watch));
    }

    pub(super) fn unsubscribe(&mut self, key: Watch, peer: Peer, watch: Watch) {
        remove(&mut self.subscribers, &key, &(peer, watch));
        self.changed.remove(&(peer, watch));
    }

    pub(super) fn subscribers(&self, key: Watch) -> impl Iterator<Item = (Peer, Watch)> + '_ {
        self.subscribers.get(&key).into_iter().flatten().copied()
    }

    /// The view has other rows, or is dirty.
    pub(super) fn mark(&mut self, key: Watch) {
        if let Some(subscribers) = self.subscribers.get(&key) {
            self.changed.extend(subscribers.iter().copied());
        }
    }

    pub(super) fn take_changed(&mut self) -> Vec<(Peer, Watch)> {
        std::mem::take(&mut self.changed).into_iter().collect()
    }

    pub(super) fn add_run(&mut self, key: Watch, run: Run, working: bool) {
        self.runs.entry(key).or_default().insert(run);
        if working {
            self.working.insert(run);
        }
    }

    pub(super) fn remove_run(&mut self, key: Watch, run: Run) {
        remove(&mut self.runs, &key, &run);
        self.acknowledged.remove(&run);
        self.working.remove(&run);
    }

    pub(super) fn runs(&self, key: Watch) -> impl Iterator<Item = Run> + '_ {
        self.runs.get(&key).into_iter().flatten().copied()
    }

    pub(super) fn acknowledge(&mut self, run: Run) {
        self.acknowledged.insert(run);
    }

    pub(super) fn acknowledged(&self) -> impl Iterator<Item = Run> + '_ {
        self.acknowledged.iter().copied()
    }

    /// The seed of the run ended, and the run goes on.
    pub(super) fn rest(&mut self, run: Run) {
        self.working.remove(&run);
    }

    pub(super) fn working(&self) -> impl Iterator<Item = Run> + '_ {
        self.working.iter().copied()
    }
}

fn remove<K: Ord + Clone, V: Ord>(map: &mut BTreeMap<K, BTreeSet<V>>, key: &K, value: &V) {
    if let Some(set) = map.get_mut(key) {
        set.remove(value);
        if set.is_empty() {
            map.remove(key);
        }
    }
}
