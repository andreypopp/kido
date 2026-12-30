//! A watch whose SQL runs on read connections. The registry starts no SQL: it
//! numbers each read, and the caller reports what the reader did.

use std::collections::BTreeSet;
use std::num::NonZeroU64;
use std::ops::ControlFlow;

use ko_wire::protocol::tools::{Service, data::Watch};
use rusqlite::Transaction;

use crate::ivm_plan::SourceSpec;

use super::super::{
    function_error,
    sql::{Compiled, Projection, QueryContext, QueryResult, Scalar, Statement},
};
use super::{
    Caller, Fallback, MAX_PEER_SUBSCRIPTIONS, MAX_SUBSCRIPTIONS, Peer, Registry, State, View,
    WatchError, incremental, same_result, same_values, statement_bytes, unsupported,
};

/// One read of one view. A number is never used again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::storage) struct Run(NonZeroU64);

/// The work of a reader.
#[derive(Debug)]
pub(in crate::storage) struct Read {
    pub(in crate::storage) run: Run,
    pub(in crate::storage) statement: Statement,
    /// In the order to read them. Without scans the run is only the query.
    pub(in crate::storage) scans: Vec<Scan>,
}

#[derive(Debug)]
pub(in crate::storage) enum Opened {
    /// Take the rows at once with [`Registry::outcome`].
    Ready,
    /// Start this read.
    Read(Read),
    /// Join this run.
    Wait(Run),
    /// Call [`Registry::refresh`] after this run has ended.
    Later(Run),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::storage) enum Progress {
    Continue,
    Live,
    Sqlite,
    Again,
    Gone,
}

/// The rows of one source of a plan.
#[derive(Debug)]
pub(in crate::storage) struct Scan {
    slot: usize,
    source: SourceSpec,
}

/// A portion ends at the first of these two bounds.
const PORTION_ROWS: usize = 4_096;
const PORTION_BYTES: usize = 256 * 1024;

#[derive(Debug, Default)]
struct RowList {
    rows: Vec<Vec<Scalar>>,
    bytes: usize,
}

impl RowList {
    fn push(&mut self, row: Vec<Scalar>) {
        self.bytes = self.bytes.saturating_add(row_bytes(&row));
        self.rows.push(row);
    }

    /// Takes the first `rows` rows.
    fn split(&mut self, rows: usize) -> Self {
        let rest = self.rows.split_off(rows.min(self.rows.len()));
        let mut first = Self::default();
        for row in std::mem::replace(&mut self.rows, rest) {
            first.push(row);
        }
        self.bytes = self.bytes.saturating_sub(first.bytes);
        first
    }
}

fn row_bytes(row: &[Scalar]) -> usize {
    row.iter().fold(128, |bytes, value| {
        bytes.saturating_add(64).saturating_add(match value {
            Scalar::Text(text) => text.len(),
            _ => 0,
        })
    })
}

/// Rows of one scan, with the columns of its source.
#[derive(Debug)]
pub(in crate::storage) struct Portion {
    slot: usize,
    list: RowList,
}

impl Portion {
    pub(in crate::storage) fn rows(&self) -> usize {
        self.list.rows.len()
    }

    pub(in crate::storage) fn bytes(&self) -> usize {
        self.list.bytes
    }

    /// Takes the first `rows` rows out of this portion.
    pub(in crate::storage) fn split(&mut self, rows: usize) -> Self {
        Self {
            slot: self.slot,
            list: self.list.split(rows),
        }
    }
}

/// Rows of the second run of the query.
#[derive(Debug)]
pub(in crate::storage) struct CheckRows(RowList);

impl CheckRows {
    pub(in crate::storage) fn new(rows: Vec<Vec<Scalar>>) -> Self {
        let mut list = RowList::default();
        for row in rows {
            list.push(row);
        }
        Self(list)
    }

    pub(in crate::storage) fn rows(&self) -> usize {
        self.0.rows.len()
    }

    pub(in crate::storage) fn bytes(&self) -> usize {
        self.0.bytes
    }

    pub(in crate::storage) fn split(&mut self, rows: usize) -> Self {
        Self(self.0.split(rows))
    }
}

const _: fn() = || {
    fn send<T: Send>() {}
    send::<Read>();
    send::<Scan>();
    send::<Portion>();
    send::<CheckRows>();
};

#[derive(Debug)]
pub(in crate::storage) enum ScanError {
    Storage(rusqlite::Error),
    /// A stored value does not fit its column.
    Value,
}

impl From<rusqlite::Error> for ScanError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error)
    }
}

impl Scan {
    pub(in crate::storage) fn new(slot: usize, source: SourceSpec) -> Self {
        Self { slot, source }
    }

    /// Runs on a reader. `context` is from the transaction of the snapshot.
    /// The call sets the authorizer of a watch on the connection and removes it
    /// at its end, so the caller can have none of its own there. `Break` from
    /// `sink` stops the scan.
    pub(in crate::storage) fn read(
        &self,
        context: &QueryContext<'_, '_>,
        mut sink: impl FnMut(Portion) -> ControlFlow<()>,
    ) -> Result<ControlFlow<()>, ScanError> {
        let portion = |list| Portion {
            slot: self.slot,
            list,
        };
        context.with_projections([Some(&self.source)], Projection::Scan, |statements| {
            let Some(Some(statement)) = statements.first_mut() else {
                return Err(function_error("missing watch projection"));
            };
            let mut rows = statement.raw_query();
            let mut list = RowList::default();
            while let Some(row) = rows.next()? {
                let Some(values) = incremental::cells(row, &self.source, incremental::scalar)?
                else {
                    return Ok(Err(ScanError::Value));
                };
                list.push(values);
                if (list.rows.len() >= PORTION_ROWS || list.bytes >= PORTION_BYTES)
                    && sink(portion(std::mem::take(&mut list))).is_break()
                {
                    return Ok(Ok(ControlFlow::Break(())));
                }
            }
            if list.rows.is_empty() {
                return Ok(Ok(ControlFlow::Continue(())));
            }
            Ok(Ok(sink(portion(list))))
        })?
    }
}

/// A run that owes an answer.
#[derive(Debug)]
pub(super) struct Owed {
    key: Watch,
    /// The reader has its snapshot.
    acknowledged: bool,
    /// The tables that commits changed since then.
    changed: BTreeSet<String>,
}

impl Owed {
    pub(super) fn committed<'a>(&mut self, tables: impl Iterator<Item = &'a String>) {
        if self.acknowledged {
            self.changed.extend(tables.cloned());
        }
    }

    pub(super) fn key(&self) -> Watch {
        self.key
    }

    /// Whether a commit since the snapshot can have changed the rows.
    fn stale(&self, view: &View) -> bool {
        match &view.state {
            State::Sqlite { result, .. } => self
                .changed
                .iter()
                .any(|table| result.sources.contains(table)),
            State::Incremental { .. } | State::Recover => !self.changed.is_empty(),
        }
    }
}

impl Registry {
    pub(in crate::storage) fn open(
        &mut self,
        compiled: &Compiled,
        peer: Peer,
        service: &Service,
        statement: Statement,
    ) -> Result<(Watch, Opened), WatchError> {
        self.caller(Caller::Readers)?;
        if self
            .peers
            .get(&peer)
            .is_some_and(|subs| subs.len() >= MAX_PEER_SUBSCRIPTIONS)
            || self
                .peers
                .values()
                .map(std::collections::BTreeMap::len)
                .sum::<usize>()
                >= MAX_SUBSCRIPTIONS
        {
            return Err(WatchError::Limit);
        }
        let token = match self.last_token {
            None => NonZeroU64::MIN,
            Some(last) => last.checked_add(1).ok_or(WatchError::Exhausted)?,
        };
        let watch = token.into();
        self.observe(compiled)?;
        let existing = self.views.iter().find_map(|(&key, view)| {
            (view.service == *service
                && view.statement.sql == statement.sql
                && same_values(&view.statement.params, &statement.params))
            .then_some(key)
        });
        let key = if let Some(key) = existing {
            key
        } else {
            let view = View {
                service: service.clone(),
                statement_bytes: statement_bytes(&statement),
                state_bytes: 0,
                statement,
                version: NonZeroU64::MIN,
                keys: 0,
                answered: false,
                members: 0,
                state: State::Recover,
                kept: None,
            };
            if view.retained_bytes() > self.room() {
                return Err(WatchError::Limit);
            }
            self.views.insert(watch, view);
            watch
        };
        let opened = self.join(key);
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        // A run that cannot start leaves no view without a member.
        let opened = match opened {
            Ok(opened) => opened,
            Err(error) => {
                if view.members == 0 {
                    self.views.remove(&key);
                }
                return Err(error);
            }
        };
        view.members = view.members.saturating_add(1);
        self.peers.entry(peer).or_default().insert(watch, key);
        self.last_token = Some(token);
        self.account();
        Ok((watch, opened))
    }

    pub(in crate::storage) fn refresh(
        &mut self,
        peer: Peer,
        watch: Watch,
        compiled: &Compiled,
    ) -> Result<Opened, WatchError> {
        self.caller(Caller::Readers)?;
        let key = self.view_id(peer, watch)?;
        self.observe(compiled)?;
        self.join(key)
    }

    fn join(&mut self, key: Watch) -> Result<Opened, WatchError> {
        let view = self.view(key)?;
        if let Some((&run, owed)) = self.runs.iter().find(|(_, owed)| owed.key == key) {
            return Ok(if owed.stale(view) {
                Opened::Later(run)
            } else {
                Opened::Wait(run)
            });
        }
        if !view.state.is_dirty() {
            return Ok(Opened::Ready);
        }
        let statement = view.statement.clone();
        let run = match self.last_run {
            None => NonZeroU64::MIN,
            Some(last) => last.checked_add(1).ok_or(WatchError::Exhausted)?,
        };
        self.last_run = Some(run);
        let run = Run(run);
        self.runs.insert(
            run,
            Owed {
                key,
                acknowledged: false,
                changed: BTreeSet::new(),
            },
        );
        Ok(Opened::Read(Read {
            run,
            statement,
            scans: Vec::new(),
        }))
    }

    /// The reader has its snapshot, and there was no commit since.
    pub(in crate::storage) fn acknowledged(&mut self, run: Run) -> Progress {
        let Some(owed) = self.runs.get_mut(&run) else {
            return Progress::Gone;
        };
        owed.acknowledged = true;
        Progress::Continue
    }

    /// The rows of the query, from the snapshot of the run. On an error the
    /// caller calls `unwatch` for each waiter; a view without rows is gone.
    pub(in crate::storage) fn answered(
        &mut self,
        run: Run,
        answer: QueryResult,
    ) -> Result<Progress, WatchError> {
        let Some(owed) = self.runs.remove(&run) else {
            return Ok(Progress::Gone);
        };
        let room = self.room();
        let view = self.views.get_mut(&owed.key).ok_or(WatchError::Unknown)?;
        let changed = !matches!(
            &view.state,
            State::Sqlite { result, .. } if same_result(result, &answer)
        );
        let dirty = !owed.acknowledged
            || owed
                .changed
                .iter()
                .any(|table| answer.sources.contains(table));
        let available = room.saturating_add(view.state_bytes);
        let version = if changed && view.answered {
            view.version.checked_add(1).ok_or(WatchError::Exhausted)
        } else {
            Ok(view.version)
        };
        let next = version.and_then(|version| {
            let state = State::Sqlite {
                result: answer,
                dirty,
                fallback: readers_fallback(),
            };
            Ok((version, state.bounded(available)?))
        });
        self.stats.sqlite_queries = self.stats.sqlite_queries.saturating_add(1);
        match next {
            Ok((version, (state, bytes))) => {
                view.keep_keys();
                view.version = version;
                view.answered = true;
                view.state = state;
                view.state_bytes = bytes;
                self.account();
                Ok(Progress::Sqlite)
            }
            Err(error) => {
                self.drop_unanswered(owed.key);
                Err(error)
            }
        }
    }

    /// The rows for a watch that a run or [`Opened::Ready`] served.
    pub(in crate::storage) fn outcome(
        &mut self,
        peer: Peer,
        watch: Watch,
        after: Option<super::Version>,
    ) -> Result<super::Next, WatchError> {
        let key = self.view_id(peer, watch)?;
        self.view(key)?.check_version(after)?;
        self.deliver(key, watch, after)
    }

    /// The reader failed. A view that has rows stays and is dirty.
    pub(in crate::storage) fn cancel(&mut self, run: Run) {
        if let Some(owed) = self.runs.remove(&run) {
            self.drop_unanswered(owed.key);
        }
    }

    /// The broker ended the read. The view stays.
    pub(in crate::storage) fn stopped(&mut self, run: Run) {
        self.runs.remove(&run);
    }

    fn drop_unanswered(&mut self, key: Watch) {
        if self.views.get(&key).is_some_and(|view| !view.answered) {
            self.views.remove(&key);
            self.peers.retain(|_, subs| {
                subs.retain(|_, view| *view != key);
                !subs.is_empty()
            });
            self.account();
        }
    }

    #[cfg(test)]
    pub(super) fn keys(&self, peer: Peer, watch: Watch) -> Result<u64, WatchError> {
        Ok(self.view(self.view_id(peer, watch)?)?.keys)
    }

    /// The runs that the registry ended.
    pub(in crate::storage) fn take_ended(&mut self) -> Vec<Run> {
        std::mem::take(&mut self.ended)
    }

    pub(super) fn end_runs(&mut self, key: Option<Watch>) {
        let ended = &mut self.ended;
        self.runs.retain(|&run, owed| {
            let end = key.is_none_or(|key| owed.key() == key);
            if end {
                ended.push(run);
            }
            !end
        });
    }

    #[expect(clippy::unused_self, reason = "a later step reads the rows of a plan")]
    pub(in crate::storage) fn portion(
        &mut self,
        _run: Run,
        _slot: usize,
        _portion: Portion,
    ) -> Progress {
        Progress::Gone
    }

    #[expect(clippy::unused_self, reason = "a later step checks a plan")]
    pub(in crate::storage) fn check(&mut self, _run: Run, _rows: CheckRows) -> Progress {
        Progress::Gone
    }

    #[expect(clippy::unused_self, reason = "a later step finishes a plan")]
    pub(in crate::storage) fn finish(
        &mut self,
        _run: Run,
        _tx: &Transaction<'_>,
        _compiled: &Compiled,
    ) -> Result<Progress, WatchError> {
        Ok(Progress::Gone)
    }
}

/// A view of the readers has no plan yet.
fn readers_fallback() -> Fallback {
    unsupported()
}
