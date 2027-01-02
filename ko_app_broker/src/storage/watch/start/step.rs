//! The steps of a live plan of the readers, which run no query of SQLite.

use crate::storage::hooks::Transaction;
use std::time::Instant;

use ko_wire::protocol::tools::data::Watch;

use super::super::super::sql::{Compiled, QueryContext};
use super::{
    Deadline, DirtyKeys, Fallback, Flight, Kept, Opened, Owed, Progress, RESEED_KEYS, Registry,
    Run, STEP_LIMIT, State, WatchError, Why,
};

/// The keys that arrive while others are applied make a new round.
const ROUNDS: u32 = 16;

#[derive(Debug, Default)]
pub(super) struct Stepping {
    /// The staged keys of this round that no call applied.
    current: DirtyKeys,
    rounds: u32,
    /// Whether a part changed a row.
    changed: bool,
}

impl Stepping {
    pub(super) fn retained_bytes(&self) -> usize {
        self.current.retained_bytes()
    }
}

impl Registry {
    /// Serves a dirty view that has a plan. `None`: the view has none, or lost it.
    pub(super) fn live(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: Watch,
    ) -> Result<Option<Opened>, WatchError> {
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        let State::Incremental { plan, dirty, .. } = &mut view.state else {
            return Ok(None);
        };
        let changes = dirty.count();
        if changes > RESEED_KEYS && changes > plan.live.source_rows() / 3 {
            self.stats.changed_reseeds = self.stats.changed_reseeds.saturating_add(1);
            view.recover();
            self.reindex(key);
            return Ok(None);
        }
        if changes > self.step_keys {
            let run = super::next_run(&mut self.last_run)?;
            self.add_run(
                run,
                Flight {
                    key,
                    owes: None::<Owed>,
                    seed: None,
                    step: Some(Box::default()),
                },
            );
            return Ok(Some(Opened::Step(run)));
        }
        let part = std::mem::take(dirty);
        let version = view.version;
        let Some(changed) = self.step_plan(tx, compiled, key, &part, true)? else {
            return Ok(None);
        };
        if changed {
            let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
            view.version = version.checked_add(1).ok_or(WatchError::Exhausted)?;
            self.index.mark(key);
        }
        self.make_room();
        self.account();
        Ok(Some(Opened::Ready))
    }

    /// Applies `part` to the plan of the view, and gives whether rows changed.
    /// `None`: the plan is dropped. `publish` keeps the edits for a patch.
    fn step_plan(
        &mut self,
        tx: &Transaction<'_>,
        compiled: &Compiled,
        key: Watch,
        part: &DirtyKeys,
        publish: bool,
    ) -> Result<Option<bool>, WatchError> {
        let available = self.available_to(key)?;
        let room = self.room_for(available);
        let limit = self.time_limit.map(|limit| limit.min(STEP_LIMIT));
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        view.keep_keys();
        // Stays if the step fails.
        view.kept = view.keeps();
        view.state_bytes = 0;
        let State::Incremental {
            plan,
            columns,
            sources,
            dirty,
            latest,
        } = std::mem::replace(&mut view.state, State::Recover)
        else {
            return Ok(None);
        };
        let (cost, failures, since_work) = (plan.cost, plan.failures, plan.since_work);
        let started = Instant::now();
        let context = if plan.fully_projected(part) {
            Ok(None)
        } else {
            QueryContext::reading(tx, compiled).map(Some)
        };
        let deadline = Deadline::start(limit);
        let stepped = context.and_then(|context| {
            plan.step(
                context.as_ref(),
                part,
                available,
                &deadline,
                &mut self.stats,
            )
        });
        let stepped = match stepped {
            Ok(stepped) => stepped,
            Err(error) => {
                self.reindex(key);
                self.account();
                return Err(error.into());
            }
        };
        let done = stepped.and_then(|(plan, edits)| {
            let changed = !edits.remove.is_empty() || !edits.put.is_empty();
            let latest = match (publish, changed) {
                (false, _) => None,
                (true, false) => latest,
                (true, true) => Some(edits),
            };
            let state = State::Incremental {
                plan: Box::new(plan),
                columns,
                sources,
                dirty,
                latest,
            };
            state
                .bounded(available)
                .map(|state| (state, changed))
                .map_err(|_| Why::Memory)
        });
        let done = match done {
            Ok(((state, bytes), changed)) => {
                view.state = state;
                view.state_bytes = bytes;
                view.kept = None;
                Some(changed)
            }
            Err(Why::Work) if since_work.is_none() => {
                self.stats.work_reseeds = self.stats.work_reseeds.saturating_add(1);
                view.kept = Some(Kept::Plan {
                    failures,
                    since_work: Some(0),
                });
                None
            }
            Err(why) => {
                super::super::count(&mut self.stats, why);
                let cost = room.took(cost.max(started.elapsed()));
                view.kept = Some(Kept::Sqlite(Fallback::new(why, cost, available, failures)));
                None
            }
        };
        self.reindex(key);
        if done.is_none() {
            self.index.mark(key);
        }
        self.account();
        Ok(done)
    }

    /// One call of [`Registry::finish`] for a step in parts.
    pub(super) fn finish_step(
        &mut self,
        run: Run,
        keys: usize,
        tx: &Transaction<'_>,
        compiled: &Compiled,
    ) -> Result<Progress, WatchError> {
        let Some(flight) = self.runs.get_mut(&run) else {
            return Ok(Progress::Gone);
        };
        let key = flight.key;
        let Some(stepping) = &mut flight.step else {
            return Ok(Progress::Gone);
        };
        let view = self.views.get_mut(&key).ok_or(WatchError::Unknown)?;
        let State::Incremental {
            plan,
            dirty,
            latest,
            ..
        } = &mut view.state
        else {
            // A commit dropped the plan.
            return Ok(self.end_step(run, Progress::Again));
        };
        if stepping.current.count() == 0 {
            if dirty.count() == 0 {
                *latest = None;
                if stepping.changed {
                    view.version = view.version.checked_add(1).ok_or(WatchError::Exhausted)?;
                    self.index.mark(key);
                }
                return Ok(self.end_step(run, Progress::Live));
            }
            stepping.rounds = stepping.rounds.saturating_add(1);
            if stepping.rounds > ROUNDS {
                self.stats.seed_restarts = self.stats.seed_restarts.saturating_add(1);
                self.drop_plan(key);
                return Ok(self.end_step(run, Progress::Again));
            }
            view.state_bytes = view.state_bytes.saturating_sub(dirty.retained_bytes());
            stepping.current = std::mem::take(dirty);
        }
        let part = stepping.current.take(keys.max(1), &plan.sources);
        self.reindex(key);
        let changed = match self.step_plan(tx, compiled, key, &part, false) {
            Ok(Some(changed)) => changed,
            Ok(None) => return Ok(self.end_step(run, Progress::Again)),
            Err(error) => {
                self.end_step(run, Progress::Again);
                return Err(error);
            }
        };
        let done = self
            .views
            .get(&key)
            .is_some_and(|view| !view.state.is_dirty());
        let Some(stepping) = self
            .runs
            .get_mut(&run)
            .and_then(|flight| flight.step.as_mut())
        else {
            return Ok(Progress::Gone);
        };
        stepping.changed |= changed;
        if !done || stepping.current.count() != 0 {
            self.make_room();
            return Ok(Progress::Continue);
        }
        // Nothing is staged: the next part of this call ends the run.
        self.finish_step(run, keys, tx, compiled)
    }

    fn end_step(&mut self, run: Run, progress: Progress) -> Progress {
        if let Some(flight) = self.remove_run(run) {
            self.reindex(flight.key);
        }
        self.make_room();
        self.account();
        progress
    }

    /// The plan of a view goes with what it had.
    pub(super) fn drop_plan(&mut self, key: Watch) {
        if let Some(view) = self.views.get_mut(&key) {
            view.recover();
            self.reindex(key);
            self.index.mark(key);
        }
    }
}
