//! The calls of the table functions that the query of a view reached.

use std::num::NonZeroU64;
use std::sync::Arc;

use ko_wire::protocol::tools::{Message, Service};

use crate::storage::data::{Failure, WATCH_CALL, job};
use crate::storage::sql::{Call, Rows};

use super::super::{KeptCall, Peer, Registry, State, WatchError};
use super::{Run, Watch, next_run};

impl Registry {
    /// The run ended because it does not have the rows of `call`. A refusal leaves the run.
    pub(in crate::storage) fn missing(&mut self, run: Run, call: Call) -> Option<job::Refusal> {
        let key = self.runs.get(&run)?.key;
        let room = self.room();
        if !self
            .views
            .get(&key)?
            .calls
            .iter()
            .any(|kept| kept.call == call)
        {
            if let Some(refusal) = job::too_large(&call) {
                return Some(refusal);
            }
            if call.bytes() > room {
                let text = format!(
                    "The live queries have no memory for the arguments of \"{}\". Ask for fewer arguments.",
                    call.name().as_str()
                );
                return Some((Failure::Busy, Message::try_from(text).ok()));
            }
        }
        let owed = self.remove_run(run)?.owes;
        let view = self.views.get_mut(&key)?;
        // A commit or other rows since the snapshot: the query runs again.
        let stale = owed.is_some_and(|owed| owed.stale(view));
        match view.calls.iter().find(|kept| kept.call == call) {
            // With rows, the answer came while the run worked. Without, a fetch runs or it failed.
            Some(kept) => view.waits = kept.rows.is_none() && !stale,
            None => {
                view.calls.push(KeptCall {
                    call,
                    rows: None,
                    due: true,
                    fetch: None,
                });
                view.waits = !stale;
            }
        }
        self.reindex(key);
        self.account();
        None
    }

    /// Notes each call of the view which the service has to be asked for.
    pub(super) fn ask(&mut self, key: Watch) -> Result<(), WatchError> {
        let Some(view) = self.views.get_mut(&key) else {
            return Ok(());
        };
        for kept in view.calls.iter_mut().filter(|kept| kept.wanted()) {
            let Run(run) = next_run(&mut self.last_run)?;
            let number = run | WATCH_CALL;
            kept.due = false;
            kept.fetch = Some(number);
            self.asked
                .push((number, view.service.clone(), kept.call.clone()));
        }
        Ok(())
    }

    /// The answer to a call of [`Self::take_asked`]. An error is for the subscribers of a view
    /// which never had the rows of that call.
    pub(in crate::storage) fn fetched(
        &mut self,
        number: NonZeroU64,
        answer: Result<Rows, job::Refusal>,
    ) -> Option<(job::Refusal, Vec<(Peer, Watch)>)> {
        let limit = self.allowance.view_limit();
        let held = self.index.held();
        let (&key, view) = self
            .views
            .iter_mut()
            .find(|(_, view)| view.calls.iter().any(|kept| kept.fetch == Some(number)))?;
        let kept = view
            .calls
            .iter_mut()
            .find(|kept| kept.fetch == Some(number))?;
        kept.fetch = None;
        let answer = answer.and_then(|rows| {
            let old = kept.rows.as_ref().map_or(0, |rows| rows.bytes());
            let room = limit.saturating_add(old).saturating_sub(held);
            if rows.bytes() <= room {
                return Ok(rows);
            }
            let text = format!(
                "The live queries have no memory for the rows of \"{}\". Ask for fewer rows.",
                kept.call.name().as_str()
            );
            Err((Failure::Busy, Message::try_from(text).ok()))
        });
        // It wakes the waiters, also for a call that became due meanwhile.
        self.index.mark(key);
        let rows = match answer {
            Ok(rows) => rows,
            Err(refusal) => {
                let tell = matches!(view.state, State::Recover)
                    && kept.rows.is_none()
                    && refusal.0 != Failure::Unavailable
                    && !kept.due;
                return tell.then(|| (refusal, self.index.subscribers(key).collect()));
            }
        };
        let name = kept.call.name();
        kept.rows = Some(Arc::new(rows));
        view.waits = false;
        if let State::Sqlite { dirty, .. } = &mut view.state {
            *dirty = true;
        }
        // These runs had the old rows.
        for run in self.index.runs(key) {
            if let Some(owed) = self
                .runs
                .get_mut(&run)
                .and_then(|flight| flight.owes.as_mut())
            {
                owed.changed.insert(name.clone());
            }
        }
        self.reindex(key);
        self.make_room();
        self.account();
        None
    }

    /// The service says that its functions have other rows.
    pub(in crate::storage) fn changed(&mut self, owner: &Service, functions: &[String]) {
        for (key, view) in &mut self.views {
            for kept in &mut view.calls {
                if kept.call.owner() == owner
                    && functions.iter().any(|name| name == kept.call.function())
                {
                    kept.due = true;
                    self.index.mark(*key);
                }
            }
        }
    }

    pub(in crate::storage) fn take_asked(&mut self) -> Vec<(NonZeroU64, Service, Call)> {
        std::mem::take(&mut self.asked)
    }

    pub(in crate::storage) fn take_stopped(&mut self) -> Vec<NonZeroU64> {
        std::mem::take(&mut self.stopped)
    }
}
