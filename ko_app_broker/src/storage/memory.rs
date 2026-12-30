#![deny(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

//! The sizes that depend on the memory of the host.

const MIB: u64 = 1024 * 1024;
/// The sizes if the memory is not known.
const PRIMARY_CACHE: u64 = 2000 * 1024;
const WATCHES: u64 = 256 * MIB;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Sizes {
    /// For `PRAGMA cache_size`: a negative number of KiB.
    pub(super) primary_cache: i64,
    pub(super) watch_bytes: usize,
}

pub(super) fn sizes(memory: Option<u64>) -> Sizes {
    let cache = memory.map_or(PRIMARY_CACHE, |memory| {
        memory.checked_div(64).unwrap_or(0).max(8 * MIB)
    });
    let kib = cache.checked_div(1024).unwrap_or(0);
    Sizes {
        primary_cache: i64::try_from(kib).unwrap_or(i64::MAX).saturating_neg(),
        watch_bytes: watch_bytes(memory),
    }
}

/// The memory that the retained state of all watches can use.
pub(super) fn watch_bytes(memory: Option<u64>) -> usize {
    let bytes = memory.map_or(WATCHES, |memory| {
        memory.checked_div(8).unwrap_or(0).max(64 * MIB)
    });
    usize::try_from(bytes).unwrap_or(usize::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sizes_follow_the_memory_and_have_lower_bounds() {
        let gib = 1024 * MIB;
        let of = |memory| {
            let sizes = sizes(memory);
            (sizes.primary_cache, sizes.watch_bytes)
        };
        assert_eq!(of(None), (-2000, 256 << 20));
        assert_eq!(of(Some(16 * gib)), (-(256 << 10), 2 << 30));
        assert_eq!(of(Some(256 * MIB)), (-(8 << 10), 64 << 20));
    }
}
