use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering::SeqCst},
};

const MIN_RESERVE: usize = 16 * 1024 * 1024;

#[derive(Debug)]
struct Shared {
    cap: usize,
    reserve: usize,
    views: AtomicUsize,
    recordings: AtomicUsize,
}

#[derive(Debug, Clone)]
pub(in crate::storage) struct Allowance(Arc<Shared>);

impl Allowance {
    pub(in crate::storage) fn new(cap: usize) -> Self {
        Self::with_reserve(cap, (cap / 16).max(MIN_RESERVE))
    }

    pub(in crate::storage) fn with_reserve(cap: usize, reserve: usize) -> Self {
        Self(Arc::new(Shared {
            cap,
            reserve,
            views: AtomicUsize::new(0),
            recordings: AtomicUsize::new(0),
        }))
    }

    pub(in crate::storage) fn view_limit(&self) -> usize {
        self.0.cap.saturating_sub(self.0.reserve)
    }

    pub(in crate::storage) fn set_views(&self, bytes: usize) {
        self.0.views.store(bytes, SeqCst);
    }

    #[cfg(test)]
    pub(in crate::storage) fn views(&self) -> usize {
        self.0.views.load(SeqCst)
    }

    #[cfg(test)]
    pub(in crate::storage) fn recorded(&self) -> usize {
        self.0.recordings.load(SeqCst)
    }

    pub(in crate::storage) fn charge(&self) -> Charge {
        Charge {
            allowance: self.clone(),
            bytes: 0,
        }
    }
}

#[derive(Debug)]
pub(in crate::storage) struct Charge {
    allowance: Allowance,
    bytes: usize,
}

impl Charge {
    pub(super) fn resize(&mut self, old: usize, new: usize) -> bool {
        let Some(growth) = new.checked_sub(old) else {
            self.release(old.saturating_sub(new));
            return true;
        };
        let shared = &self.allowance.0;
        let views = shared.views.load(SeqCst);
        let granted = shared.recordings.try_update(SeqCst, SeqCst, |held| {
            held.checked_add(growth)
                .filter(|held| held.saturating_add(views) <= shared.cap)
        });
        if granted.is_ok() {
            self.bytes = self.bytes.saturating_add(growth);
        }
        granted.is_ok()
    }

    pub(super) fn release(&mut self, bytes: usize) {
        let bytes = bytes.min(self.bytes);
        self.bytes = self.bytes.saturating_sub(bytes);
        self.allowance.0.recordings.fetch_sub(bytes, SeqCst);
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.release(self.bytes);
    }
}
