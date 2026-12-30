//! Why a view uses SQLite, and when it tries a plan again.

use std::time::Duration;

use crate::ivm_plan::execute::Failure;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Why {
    /// The planner refused the statement, or the first result differed.
    Unsupported,
    Memory,
    /// A portion of a seed needed more than the work limit.
    Work,
    /// An error that depends on the values.
    Value,
    /// The time limit passed.
    Time,
}

impl Why {
    /// A failure of the storage is an error, not a reason to use SQLite.
    pub(super) fn of(failure: Failure) -> rusqlite::Result<Self> {
        Ok(match failure {
            Failure::Memory => Self::Memory,
            Failure::Work => Self::Work,
            Failure::Time => Self::Time,
            Failure::Value(_) => Self::Value,
            Failure::Storage(error) => {
                let error = std::io::Error::other(error);
                return Err(rusqlite::Error::UserFunctionError(Box::new(error)));
            }
        })
    }
}

/// It holds durations and no clock.
#[derive(Debug, Clone, Copy)]
pub(super) struct Fallback {
    why: Why,
    /// The room that a plan must have again.
    room: usize,
    /// The requeries must cost this much.
    wait: Duration,
    waited: Duration,
    failures: u32,
}

impl Fallback {
    /// `cost` is that of the failed plan's seed, `room` what the plan could
    /// hold, and `failures` the number of plans that failed before this one.
    pub(super) fn new(why: Why, cost: Duration, room: usize, failures: u32) -> Self {
        let twice = cost.saturating_mul(2);
        Self {
            why,
            room: room.saturating_add(room / 4).saturating_add(1),
            wait: twice.saturating_mul(1_u32.checked_shl(failures).unwrap_or(u32::MAX)),
            waited: Duration::ZERO,
            failures: failures.saturating_add(1),
        }
    }

    /// No plan failed yet.
    pub(super) const fn fresh() -> Self {
        Self {
            why: Why::Value,
            room: 0,
            wait: Duration::ZERO,
            waited: Duration::ZERO,
            failures: 0,
        }
    }

    /// The history of a plan that was dropped, which can be seeded at once.
    pub(super) const fn of_plan(failures: u32, after_work: bool) -> Self {
        let why = if after_work { Why::Work } else { Why::Value };
        Self {
            why,
            failures,
            ..Self::fresh()
        }
    }

    pub(super) fn requeried(&mut self, took: Duration) {
        self.waited = self.waited.saturating_add(took);
    }

    /// Whether to seed a plan, which can now hold `room` bytes.
    pub(super) fn due(&self, room: usize) -> bool {
        match self.why {
            Why::Unsupported => false,
            Why::Memory => room >= self.room,
            Why::Work | Why::Value | Why::Time => self.waited >= self.wait,
        }
    }

    pub(super) fn after_work(&self) -> bool {
        self.why == Why::Work
    }

    pub(super) fn failures(&self) -> u32 {
        self.failures
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn an_error_waits_for_twice_the_seed_and_doubles() {
        for why in [Why::Value, Why::Time, Why::Work] {
            for (failures, wait) in [(0, 20), (1, 40), (3, 160)] {
                let mut fallback = Fallback::new(why, 10 * MS, 100, failures);
                fallback.requeried((wait - 1) * MS);
                assert!(!fallback.due(usize::MAX), "{why:?} {failures}");
                fallback.requeried(MS);
                assert!(fallback.due(0), "{why:?} {failures}");
                assert_eq!(fallback.failures(), failures + 1);
            }
        }
        let mut fallback = Fallback::new(Why::Value, Duration::MAX, 0, u32::MAX);
        fallback.requeried(Duration::from_secs(1));
        assert!(!fallback.due(0));
    }

    #[test]
    fn memory_waits_for_room_and_an_unsupported_statement_for_ever() {
        let mut memory = Fallback::new(Why::Memory, MS, 1000, 0);
        memory.requeried(Duration::MAX);
        assert!(!memory.due(1250));
        assert!(memory.due(1251));
        let mut unsupported = Fallback::new(Why::Unsupported, MS, 0, 0);
        unsupported.requeried(Duration::MAX);
        assert!(!unsupported.due(usize::MAX));
    }
}
