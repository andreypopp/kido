use std::collections::{BTreeMap, btree_map::Entry};

use super::{Batch, Error};

#[derive(Debug)]
pub struct Ordered<K, R>(BTreeMap<K, R>);

impl<K, R> Default for Ordered<K, R> {
    fn default() -> Self {
        Self::new()
    }
}

impl<K, R> Ordered<K, R> {
    pub fn new() -> Self {
        Self(BTreeMap::new())
    }

    pub fn iter(&self) -> impl Iterator<Item = (&K, &R)> {
        self.0.iter()
    }
}

impl<K: Ord, R> Ordered<K, R> {
    pub(crate) fn get(&self, key: &K) -> Option<&R> {
        self.0.get(key)
    }

    pub fn predecessor(&self, key: &K) -> Option<(&K, &R)> {
        use std::ops::Bound::{Excluded, Unbounded};

        self.0.range::<K, _>((Unbounded, Excluded(key))).next_back()
    }
}

impl<K: Ord, R> Ordered<K, R> {
    pub(crate) fn merge_predecessors<'a>(
        &'a self,
        keys: impl Iterator<Item = &'a K>,
    ) -> impl Iterator<Item = Option<&'a R>> {
        let mut scan = None::<std::collections::btree_map::Range<'a, K, R>>;
        let mut previous = None;
        keys.map(move |key| {
            if let Some(scan) = &mut scan {
                for (current, row) in scan.take(8) {
                    let predecessor = previous.replace(row);
                    if current == key {
                        return predecessor;
                    }
                }
            }
            let predecessor = self.predecessor(key).map(|(_, row)| row);
            let mut range = self.0.range(key..);
            previous = range.next().map(|(_, row)| row);
            scan = Some(range);
            predecessor
        })
    }
}

impl<K: Ord + Clone, R: Ord + Clone> Ordered<K, R> {
    pub fn step(&mut self, delta: &Batch<(K, R)>) -> Result<(), Error> {
        // Each changed key with the row that it had before.
        let mut undo = Vec::new();
        let result = self.apply(delta, &mut undo);
        if result.is_err() {
            for (key, previous) in undo {
                match previous {
                    Some(row) => self.0.insert(key.clone(), row),
                    None => self.0.remove(key),
                };
            }
        }
        result
    }

    fn apply<'a>(
        &mut self,
        delta: &'a Batch<(K, R)>,
        undo: &mut Vec<(&'a K, Option<R>)>,
    ) -> Result<(), Error> {
        let mut rows = delta.iter().peekable();
        while let Some(((key, _), _)) = rows.peek().copied() {
            let mut retract = None;
            let mut insert = None;
            while let Some(((_, row), weight)) = rows.next_if(|((current, _), _)| current == key) {
                let slot = match weight {
                    -1 => &mut retract,
                    1 => &mut insert,
                    _ => return Err(Error::InvalidOrderKey),
                };
                if slot.replace(row).is_some() {
                    return Err(Error::InvalidOrderKey);
                }
            }
            match (retract, insert) {
                (Some(old), Some(new)) => match self.0.get_mut(key) {
                    Some(row) if row == old => {
                        undo.push((key, Some(std::mem::replace(row, new.clone()))));
                    }
                    _ => return Err(Error::InvalidOrderKey),
                },
                (Some(old), None) => {
                    let row = self.0.remove(key).ok_or(Error::InvalidOrderKey)?;
                    let equal = row == *old;
                    undo.push((key, Some(row)));
                    if !equal {
                        return Err(Error::InvalidOrderKey);
                    }
                }
                (None, Some(new)) => match self.0.entry(key.clone()) {
                    Entry::Vacant(entry) => {
                        entry.insert(new.clone());
                        undo.push((key, None));
                    }
                    Entry::Occupied(_) => return Err(Error::InvalidOrderKey),
                },
                (None, None) => {}
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ivm::tests::{batch, changes};

    #[test]
    fn order_book_prefix_and_atomic_replacements() {
        let mut ordered = Ordered::new();
        let first = ("open", (false, Some(1)), 4);
        let second = ("open", (true, None), 2);
        let third = ("open", (true, None), 3);
        let moved = ("done", (true, None), 3);
        let read = |state: &Ordered<_, _>, n| {
            state
                .iter()
                .take(n)
                .map(|(&k, &row)| (k, row))
                .collect::<Vec<_>>()
        };
        ordered
            .step(&batch([
                ((third, "duplicate"), 1),
                ((second, "duplicate"), 1),
                ((first, "first"), 1),
            ]))
            .unwrap();
        assert_eq!(read(&ordered, 2), [(first, "first"), (second, "duplicate")]);
        ordered
            .step(&batch([
                ((third, "duplicate"), -1),
                ((moved, "duplicate"), 1),
                ((second, "duplicate"), -1),
                ((second, "changed"), 1),
            ]))
            .unwrap();
        let expected = [(moved, "duplicate"), (first, "first"), (second, "changed")];
        assert_eq!(read(&ordered, 10), expected);
        assert_eq!(
            ordered.step(&batch([((moved, "duplicate"), -1), ((second, "other"), 1)])),
            Err(Error::InvalidOrderKey)
        );
        assert_eq!(
            ordered.step(&batch([((moved, "missing"), -1)])),
            Err(Error::InvalidOrderKey)
        );
        assert_eq!(read(&ordered, 10), expected);
        assert_eq!(
            ordered.step(&batch([((third, "one"), 1), ((third, "two"), 1)])),
            Err(Error::InvalidOrderKey)
        );
        assert_eq!(
            ordered.step(&batch([((first, "first"), -1), ((first, "other"), -1)])),
            Err(Error::InvalidOrderKey)
        );
        assert_eq!(ordered.predecessor(&moved), None);
        assert_eq!(ordered.predecessor(&first), Some((&moved, &"duplicate")));
        assert_eq!(ordered.predecessor(&third), Some((&second, &"changed")));
        let [head, second_row, third_row] = expected;
        ordered.step(&changes(&[head], &[])).unwrap();
        assert_eq!(ordered.predecessor(&first), None);
        assert_eq!(read(&ordered, 2), [second_row, third_row]);
        ordered
            .step(&changes(&[second_row, third_row], &[]))
            .unwrap();
        assert_eq!(read(&ordered, 2), []);
    }

    #[test]
    fn random_steps_match_a_model_and_errors_change_nothing() {
        let mut state = 1_u64;
        let mut random = move |limit: u64| {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            (state >> 33) % limit
        };
        let mut ordered = Ordered::new();
        let mut model = BTreeMap::new();
        let mut outcomes = [0, 0];
        for round in 0..4000_u64 {
            let mut next = model.clone();
            let mut rows = Vec::new();
            for key in 0..40_u64 {
                if random(3) != 0 {
                    continue;
                }
                if let Some(old) = next.remove(&key) {
                    rows.push(((key, old), -1));
                    if random(3) != 0 {
                        next.insert(key, round);
                        rows.push(((key, round), 1));
                    }
                } else {
                    next.insert(key, round);
                    rows.push(((key, round), 1));
                }
            }
            // Key 100 is last, after all the valid changes.
            let last = model.get(&100).copied();
            let invalid = match random(8) {
                0 => vec![((100, u64::MAX), -1)],
                1 => vec![((100, u64::MAX), -1), ((100, round), 1)],
                2 if last.is_some() => vec![((100, round), 1)],
                3 => vec![((100, round), 2)],
                4 => vec![((100, round), 1), ((100, round + 1), 1)],
                _ => Vec::new(),
            };
            if invalid.is_empty() {
                next.insert(100, round);
                rows.extend(last.map(|old| ((100, old), -1)));
                rows.push(((100, round), 1));
                assert_eq!(ordered.step(&batch(rows)), Ok(()));
                model = next;
                outcomes[0] += 1;
            } else {
                rows.extend(invalid);
                assert_eq!(ordered.step(&batch(rows)), Err(Error::InvalidOrderKey));
                outcomes[1] += 1;
            }
            assert!(ordered.iter().eq(model.iter()), "round {round}");
        }
        assert!(outcomes.iter().all(|&count| count > 1000), "{outcomes:?}");
    }
}
