use super::{Batch, Error};

#[derive(Clone, Copy, Debug, Default)]
pub(crate) enum BatchMode {
    #[default]
    Tree,
    #[cfg(test)]
    Sorted,
}

#[cfg(test)]
thread_local! {
    pub(crate) static SORTED_BATCHES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(crate) fn with_sorted_batches<T>(enabled: bool, run: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            SORTED_BATCHES.set(self.0);
        }
    }
    let _restore = Restore(SORTED_BATCHES.replace(enabled));
    run()
}

#[derive(Debug)]
pub(crate) enum BatchBuilder<R: Ord> {
    Tree(Batch<R>),
    #[cfg(test)]
    Sorted(Vec<(R, i64)>),
}

impl<R: Ord> BatchBuilder<R> {
    pub(crate) fn new(mode: BatchMode) -> Self {
        match mode {
            BatchMode::Tree => Self::Tree(Batch::new()),
            #[cfg(test)]
            BatchMode::Sorted => Self::Sorted(Vec::new()),
        }
    }

    pub(crate) fn add(&mut self, row: R, weight: i64) -> Result<(), Error> {
        match self {
            Self::Tree(batch) => batch.add(row, weight),
            #[cfg(test)]
            Self::Sorted(rows) => {
                if weight != 0 {
                    rows.push((row, weight));
                }
                Ok(())
            }
        }
    }

    pub(crate) fn finish(self) -> Result<Batch<R>, Error> {
        match self {
            Self::Tree(batch) => Ok(batch),
            #[cfg(test)]
            Self::Sorted(mut rows) => {
                rows.sort_by(|(left, _), (right, _)| left.cmp(right));
                let mut status = Ok(());
                rows.dedup_by(|next, previous| {
                    if next.0 != previous.0 {
                        return false;
                    }
                    if previous.1 == 0 {
                        std::mem::swap(next, previous);
                    } else if let Some(weight) = previous.1.checked_add(next.1) {
                        previous.1 = weight;
                    } else {
                        status = Err(Error::Overflow);
                    }
                    true
                });
                status?;
                rows.retain(|(_, weight)| *weight != 0);
                Ok(Batch(super::BatchRows::Sorted(rows)))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorted_batches_match_sequential_tree_updates() {
        let build = |mode, rows: &[(i32, i64)]| {
            let mut builder = BatchBuilder::new(mode);
            for &(row, weight) in rows {
                builder.add(row, weight)?;
            }
            builder.finish()
        };
        let rows = [(4, 1), (2, -2), (1, 0), (4, -1), (2, 1), (3, 5), (4, 2)];
        assert_eq!(
            build(BatchMode::Sorted, &rows),
            build(BatchMode::Tree, &rows)
        );
        let overflow = [(5, i64::MAX), (5, 1), (5, -1)];
        assert_eq!(build(BatchMode::Sorted, &overflow), Err(Error::Overflow));
    }
}
