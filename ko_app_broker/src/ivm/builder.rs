use super::{Batch, Error};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum BatchMode {
    #[default]
    Tree,
    Sorted,
}

#[cfg(test)]
thread_local! {
    static SORTED_BATCHES: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn with_sorted_batches<T>(enabled: bool, run: impl FnOnce() -> T) -> T {
    struct Restore(Option<bool>);
    impl Drop for Restore {
        fn drop(&mut self) {
            SORTED_BATCHES.set(self.0);
        }
    }
    let _restore = Restore(SORTED_BATCHES.replace(Some(enabled)));
    run()
}

impl BatchMode {
    pub(crate) fn for_dirty_keys(count: usize) -> Self {
        #[cfg(test)]
        if SORTED_BATCHES.get() == Some(false) {
            return Self::Tree;
        }
        if count >= 64 {
            Self::Sorted
        } else {
            Self::Tree
        }
    }
}

#[derive(Debug)]
pub(crate) enum BatchBuilder<R: Ord> {
    Tree(Batch<R>),
    Sorted(Vec<(R, i64, usize)>),
}

impl<R: Ord> BatchBuilder<R> {
    pub(crate) fn new(mode: BatchMode, bytes_per_entry: usize) -> Result<Self, Error> {
        match mode {
            BatchMode::Tree => Ok(Self::Tree(Batch::new())),
            BatchMode::Sorted
                if std::mem::size_of::<(R, i64, usize)>().saturating_mul(3) <= bytes_per_entry =>
            {
                Ok(Self::Sorted(Vec::new()))
            }
            BatchMode::Sorted => Err(Error::WorkLimit),
        }
    }

    pub(crate) fn add(&mut self, row: R, weight: i64) -> Result<(), Error> {
        match self {
            Self::Tree(batch) => batch.add(row, weight),
            Self::Sorted(rows) => {
                if weight != 0 {
                    if rows.len() == rows.capacity() {
                        rows.try_reserve_exact(rows.len().max(1))
                            .map_err(|_| Error::WorkLimit)?;
                    }
                    rows.push((row, weight, rows.len()));
                }
                Ok(())
            }
        }
    }

    pub(crate) fn finish(self) -> Result<Batch<R>, Error> {
        match self {
            Self::Tree(batch) => Ok(batch),
            Self::Sorted(mut rows) => {
                rows.sort_unstable_by(|(left, _, li), (right, _, ri)| {
                    left.cmp(right).then_with(|| li.cmp(ri))
                });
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
                rows.retain(|(_, weight, _)| *weight != 0);
                Ok(Batch(super::BatchRows::Sorted(rows)))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_dirty_batch_threshold_and_vector_budget() {
        assert_eq!(BatchMode::for_dirty_keys(63), BatchMode::Tree);
        assert_eq!(BatchMode::for_dirty_keys(64), BatchMode::Sorted);
        with_sorted_batches(false, || {
            assert_eq!(BatchMode::for_dirty_keys(64), BatchMode::Tree)
        });
        let bytes = std::mem::size_of::<(i32, i64, usize)>().saturating_mul(3);
        assert!(matches!(
            BatchBuilder::<i32>::new(BatchMode::Sorted, bytes.saturating_sub(1)),
            Err(Error::WorkLimit)
        ));
        let mut builder = BatchBuilder::new(BatchMode::Sorted, bytes).unwrap();
        for row in (0..64).rev() {
            builder.add(row, 1).unwrap();
        }
        assert!(
            builder
                .finish()
                .unwrap()
                .iter()
                .map(|(row, _)| *row)
                .eq(0..64)
        );
    }

    #[test]
    fn sorted_batches_match_sequential_tree_updates() {
        let build = |mode, rows: &[(i32, i64)]| {
            let mut builder = BatchBuilder::new(mode, 128)?;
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
