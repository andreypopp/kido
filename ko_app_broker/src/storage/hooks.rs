#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

//! The broker's connection. rusqlite sets an authorizer and a progress handler only with
//! `&mut`, which a transaction holds, so one of each stays installed and calls what a slot
//! holds. Setting a slot expires no prepared statement: SQL of an app is prepared only under
//! its authorizer and never comes from the statement cache.

use super::sql::Modules;
use std::ops::Deref;
use std::sync::{Arc, Mutex, PoisonError};

use rusqlite::hooks::{AuthContext, Authorization};
use rusqlite::{DropBehavior, TransactionBehavior};

const STEPS: i32 = 1_000;

pub(in crate::storage) type Authorizer =
    Box<dyn for<'r> FnMut(AuthContext<'r>) -> Authorization + Send>;
pub(in crate::storage) type Stop = Box<dyn FnMut() -> bool + Send>;
type Slot<F> = Arc<Mutex<Option<F>>>;

#[derive(Default)]
pub(in crate::storage) struct Hooks {
    authorizer: Slot<Authorizer>,
    stop: Slot<Stop>,
}

impl std::fmt::Debug for Hooks {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Hooks").finish_non_exhaustive()
    }
}

/// Empties its slot when it ends.
#[must_use]
pub(in crate::storage) struct Guard<'a, F>(&'a Slot<F>);

impl<F> Drop for Guard<'_, F> {
    fn drop(&mut self) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }
}

fn set<F>(slot: &Slot<F>, hook: F) -> Guard<'_, F> {
    *slot.lock().unwrap_or_else(PoisonError::into_inner) = Some(hook);
    Guard(slot)
}

impl Hooks {
    /// Replaces the authorizer. It does not nest.
    pub(in crate::storage) fn authorize(
        &self,
        authorizer: impl for<'r> FnMut(AuthContext<'r>) -> Authorization + Send + 'static,
    ) -> Guard<'_, Authorizer> {
        set(&self.authorizer, Box::new(authorizer))
    }

    /// Replaces the test that stops SQL. It does not nest.
    pub(in crate::storage) fn stop_when(
        &self,
        stop: impl FnMut() -> bool + Send + 'static,
    ) -> Guard<'_, Stop> {
        set(&self.stop, Box::new(stop))
    }

    fn install(&self, db: &mut rusqlite::Connection) -> rusqlite::Result<()> {
        let slot = Arc::clone(&self.authorizer);
        db.authorizer(Some(move |context: AuthContext<'_>| match slot.lock() {
            Ok(mut hook) => hook
                .as_mut()
                .map_or(Authorization::Allow, |hook| hook(context)),
            Err(_) => Authorization::Deny,
        }))?;
        self.install_stop(db, STEPS)
    }

    fn install_stop(&self, db: &mut rusqlite::Connection, steps: i32) -> rusqlite::Result<()> {
        let slot = Arc::clone(&self.stop);
        db.progress_handler(
            steps,
            Some(move || match slot.lock() {
                Ok(mut stop) => stop.as_mut().is_some_and(|stop| stop()),
                Err(_) => true,
            }),
        )
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Connection {
    db: rusqlite::Connection,
    hooks: Hooks,
    functions: Modules,
}

impl Deref for Connection {
    type Target = rusqlite::Connection;

    fn deref(&self) -> &Self::Target {
        &self.db
    }
}

impl Connection {
    pub(in crate::storage) fn new(mut db: rusqlite::Connection) -> rusqlite::Result<Self> {
        let hooks = Hooks::default();
        hooks.install(&mut db)?;
        Ok(Self {
            db,
            hooks,
            functions: Modules::default(),
        })
    }

    #[cfg(test)]
    pub(in crate::storage) fn open(path: impl AsRef<std::path::Path>) -> rusqlite::Result<Self> {
        Self::new(rusqlite::Connection::open(path)?)
    }

    #[cfg(test)]
    pub(in crate::storage) fn open_in_memory() -> rusqlite::Result<Self> {
        Self::new(rusqlite::Connection::open_in_memory()?)
    }

    pub(in crate::storage) fn hooks(&self) -> &Hooks {
        &self.hooks
    }

    pub(in crate::storage) fn functions(&self) -> &Modules {
        &self.functions
    }

    pub(in crate::storage) fn transaction(&mut self) -> rusqlite::Result<Transaction<'_>> {
        Transaction::new_unchecked(self, TransactionBehavior::Deferred)
    }

    pub(in crate::storage) fn close(self) -> rusqlite::Result<()> {
        self.db.close().map_err(|(_, error)| error)
    }

    #[cfg(test)]
    pub(in crate::storage) fn steps(&mut self, steps: i32) {
        #[allow(clippy::unwrap_used)]
        self.hooks.install_stop(&mut self.db, steps).unwrap();
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Transaction<'a> {
    tx: rusqlite::Transaction<'a>,
    hooks: &'a Hooks,
    functions: &'a Modules,
}

impl<'a> Deref for Transaction<'a> {
    type Target = rusqlite::Transaction<'a>;

    fn deref(&self) -> &Self::Target {
        &self.tx
    }
}

impl<'a> Transaction<'a> {
    pub(in crate::storage) fn new_unchecked(
        db: &'a Connection,
        behavior: TransactionBehavior,
    ) -> rusqlite::Result<Self> {
        Ok(Self {
            tx: rusqlite::Transaction::new_unchecked(&db.db, behavior)?,
            hooks: &db.hooks,
            functions: &db.functions,
        })
    }

    pub(in crate::storage) fn functions(&self) -> &'a Modules {
        self.functions
    }

    pub(in crate::storage) fn hooks(&self) -> &'a Hooks {
        self.hooks
    }

    pub(in crate::storage) fn set_drop_behavior(&mut self, behavior: DropBehavior) {
        self.tx.set_drop_behavior(behavior);
    }

    pub(in crate::storage) fn commit(self) -> rusqlite::Result<()> {
        self.tx.commit()
    }

    pub(in crate::storage) fn finish(self) -> rusqlite::Result<()> {
        self.tx.finish()
    }
}
