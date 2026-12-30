use std::collections::BTreeMap;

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

#[cfg(test)]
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
        let mut updates = Vec::new();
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
            if self.0.get(key) != retract {
                return Err(Error::InvalidOrderKey);
            }
            updates.push((key, insert));
        }
        for (key, next) in updates {
            if let Some(row) = next {
                self.0.insert(key.clone(), row.clone());
            } else {
                self.0.remove(key);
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
}
