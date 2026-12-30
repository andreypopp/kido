use std::cmp::Ordering;

use super::Error;

/// An exact sum of `f64` values with signed weights.
#[derive(Debug, Clone, Default)]
pub struct RealSum(Parts);

/// Shewchuk's partials, as in Python's `math.fsum`: they do not overlap, none is
/// zero and their magnitudes increase. Up to three need no heap allocation.
#[derive(Debug, Clone)]
enum Parts {
    Inline { len: u8, values: [f64; 3] },
    Heap(Box<[f64]>),
}

impl Default for Parts {
    fn default() -> Self {
        Self::Inline {
            len: 0,
            values: [0.0; 3],
        }
    }
}

/// The work space of the usual `add`.
const SMALL: usize = 8;

/// Room for a capped list, and for the partials that one operation adds: an
/// `add` adds four, `eq` and `compress` at most `MAX_PARTS`.
const ROOM: usize = 2 * RealSum::MAX_PARTS + 4;

#[derive(Debug, Clone, Copy)]
struct Buffer<const N: usize> {
    values: [f64; N],
    len: usize,
}

impl<const N: usize> Buffer<N> {
    fn new(partials: &[f64]) -> Self {
        let mut values = [0.0; N];
        for (slot, &partial) in values.iter_mut().zip(partials) {
            *slot = partial;
        }
        Self {
            values,
            len: partials.len(),
        }
    }

    fn partials(&self) -> &[f64] {
        self.values.get(..self.len).unwrap_or_default()
    }

    fn push(&mut self, value: f64) -> Result<(), Error> {
        *self.values.get_mut(self.len).ok_or(Error::Overflow)? = value;
        self.len = self.len.checked_add(1).ok_or(Error::Overflow)?;
        Ok(())
    }

    fn grow(&mut self, mut x: f64) -> Result<(), Error> {
        let len = std::mem::take(&mut self.len);
        for at in 0..len {
            let mut y = self.values.get(at).copied().unwrap_or_default();
            if x.abs() < y.abs() {
                std::mem::swap(&mut x, &mut y);
            }
            let high = x + y;
            if !high.is_finite() {
                return Err(Error::Overflow);
            }
            let low = y - (high - x);
            if low != 0.0 {
                self.push(low)?;
            }
            x = high;
        }
        if x != 0.0 {
            self.push(x)?;
        }
        Ok(())
    }

    /// Takes the rounded sum out until nothing remains. Each part is then at most
    /// half an ulp of the part before it.
    fn compress(&mut self) -> Result<(), Error> {
        let mut parts = Self::new(&[]);
        while self.len > 0 {
            let part = rounded(self.partials())?;
            parts.push(part)?;
            self.grow(-part)?;
        }
        if let Some(values) = parts.values.get_mut(..parts.len) {
            values.reverse();
        }
        *self = parts;
        Ok(())
    }
}

/// The sum of the partials, rounded half to even.
fn rounded(partials: &[f64]) -> Result<f64, Error> {
    let mut rest = partials.iter().rev().copied();
    let mut high = rest.next().unwrap_or(0.0);
    let mut low = 0.0;
    for y in rest.by_ref() {
        let x = high;
        high = x + y;
        low = y - (high - x);
        if low != 0.0 {
            break;
        }
    }
    // A half-way case rounds away if the next partial has the sign of `low`.
    if let Some(next) = rest.next()
        && ((low < 0.0 && next < 0.0) || (low > 0.0 && next > 0.0))
    {
        let y = low * 2.0;
        let x = high + y;
        if y == x - high {
            high = x;
        }
    }
    if high.is_finite() {
        Ok(high)
    } else {
        Err(Error::Overflow)
    }
}

impl PartialEq for RealSum {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for RealSum {}

impl Ord for RealSum {
    /// Equal exact values can have different partials, so subtract.
    fn cmp(&self, other: &Self) -> Ordering {
        let (left, right) = (self.partials(), other.partials());
        let bits = |values: &f64| values.to_bits();
        if left.iter().map(bits).eq(right.iter().map(bits)) {
            return Ordering::Equal;
        }
        let mut difference = Buffer::<ROOM>::new(left);
        if right.iter().all(|&y| difference.grow(-y).is_ok()) {
            // The largest part has the sign of the whole.
            let top = difference.partials().last();
            top.map_or(Ordering::Equal, |top| top.total_cmp(&0.0))
        } else {
            // Only values of opposite sign can overflow the difference.
            let top = |values: &[f64]| values.last().copied().unwrap_or(0.0);
            top(left).total_cmp(&top(right))
        }
    }
}

impl PartialOrd for RealSum {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl RealSum {
    /// A longer list is compressed. Parts that are half an ulp apart have
    /// exponents at least 53 apart, and `f64` has 2098 exponents: 40 parts.
    pub const MAX_PARTS: usize = 40;

    fn partials(&self) -> &[f64] {
        match &self.0 {
            Parts::Inline { len, values } => values.get(..usize::from(*len)).unwrap_or_default(),
            Parts::Heap(values) => values,
        }
    }

    pub fn add(&mut self, value: f64, weight: i64) -> Result<(), Error> {
        if !value.is_finite() {
            return Err(Error::InvalidValue);
        }
        if value == 0.0 || weight == 0 {
            return Ok(());
        }
        let value = if weight < 0 { -value } else { value };
        let magnitude = weight.unsigned_abs();
        // Each grow adds at most one partial.
        let grows = if magnitude == 1 { 1 } else { 4 };
        if self.partials().len().saturating_add(grows) <= SMALL {
            self.add_in::<SMALL>(value, magnitude)
        } else {
            self.add_in::<ROOM>(value, magnitude)
        }
    }

    /// Adds `weight` times the exact value of `other`. An error leaves `self`
    /// unchanged.
    pub fn add_sum(&mut self, other: &Self, weight: i64) -> Result<(), Error> {
        let mut next = self.clone();
        for &part in other.partials() {
            next.add(part, weight)?;
        }
        *self = next;
        Ok(())
    }

    fn add_in<const N: usize>(&mut self, value: f64, magnitude: u64) -> Result<(), Error> {
        let mut partials = Buffer::<N>::new(self.partials());
        if magnitude == 1 {
            partials.grow(value)?;
        } else {
            // Each half of the magnitude is exact in f64. Halves of one sign do
            // not overflow unless the whole product does.
            let low = (magnitude & 0xffff_ffff) as f64;
            let high = magnitude.wrapping_shr(32) as f64 * 4_294_967_296.0;
            for part in [low, high] {
                if part == 0.0 {
                    continue;
                }
                let product = value * part;
                if !product.is_finite() {
                    return Err(Error::Overflow);
                }
                // The error is exact: `part` is an integer, so it cannot underflow.
                let error = value.mul_add(part, -product);
                if error != 0.0 {
                    partials.grow(error)?;
                }
                partials.grow(product)?;
            }
        }
        // One pass that merges partials, so that the list stays short.
        partials.grow(0.0)?;
        if partials.len > Self::MAX_PARTS {
            partials.compress()?;
        }
        let partials = partials.partials();
        let mut values = [0.0; 3];
        self.0 = if partials.len() <= values.len() {
            for (slot, &partial) in values.iter_mut().zip(partials) {
                *slot = partial;
            }
            Parts::Inline {
                len: partials.len() as u8,
                values,
            }
        } else {
            Parts::Heap(partials.into())
        };
        Ok(())
    }

    /// The exact sum, rounded half to even.
    pub fn total(&self) -> Result<f64, Error> {
        rounded(self.partials())
    }

    pub fn is_zero(&self) -> bool {
        self.partials().is_empty()
    }

    pub fn heap_bytes(&self) -> usize {
        match &self.0 {
            Parts::Inline { .. } => 0,
            Parts::Heap(values) => size_of_val::<[f64]>(values),
        }
    }

    #[cfg(test)]
    fn parts(&self) -> usize {
        self.partials().len()
    }
}

/// SQLite's `AVG` from a sum and the count of values that are not null.
pub fn average_real(sum: f64, values: i64) -> Option<f64> {
    (values > 0).then(|| sum / values as f64)
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::ivm::tests::{Rng, mutate};

    const LIMBS: usize = 36;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Tie {
        Exact,
        /// Above half-way only by bits at least 8 places below the guard bit.
        Near,
    }

    /// A two's complement fixed-point number in units of 2^-1074.
    #[derive(Debug)]
    struct Fixed([u64; LIMBS]);

    impl Fixed {
        fn sum(rows: &[(f64, i64)]) -> Self {
            let mut sum = Self([0; LIMBS]);
            for &(value, weight) in rows {
                sum.add(value, weight);
            }
            sum
        }

        fn add(&mut self, value: f64, weight: i64) {
            let bits = value.to_bits();
            let exponent = bits.wrapping_shr(52) & 0x7ff;
            let fraction = bits & 0x000f_ffff_ffff_ffff;
            let (mantissa, shift) = if exponent == 0 {
                (fraction, 0)
            } else {
                (fraction | (1 << 52), exponent.wrapping_sub(1) as usize)
            };
            let product = u128::from(mantissa)
                .checked_mul(u128::from(weight.unsigned_abs()))
                .unwrap();
            let negative = value.is_sign_negative() != (weight < 0);
            for bit in 0..128 {
                if product.wrapping_shr(bit) & 1 == 1 {
                    self.add_bit(shift.checked_add(bit as usize).unwrap(), negative);
                }
            }
        }

        fn add_bit(&mut self, at: usize, negative: bool) {
            let mut change = 1_u64.wrapping_shl((at % 64) as u32);
            for limb in self.0.iter_mut().skip(at / 64) {
                let (next, carry) = if negative {
                    limb.overflowing_sub(change)
                } else {
                    limb.overflowing_add(change)
                };
                *limb = next;
                if !carry {
                    break;
                }
                change = 1;
            }
        }

        fn bit(&self, at: usize) -> u64 {
            self.0.get(at / 64).unwrap().wrapping_shr((at % 64) as u32) & 1
        }

        /// The value rounded half to even, and how near it was to half-way.
        fn round(mut self) -> (f64, Option<Tie>) {
            let negative = self.bit(LIMBS * 64 - 1) == 1;
            if negative {
                let mut carry = true;
                for limb in &mut self.0 {
                    (*limb, carry) = (!*limb).overflowing_add(u64::from(carry));
                }
            }
            let Some(top) = (0..LIMBS * 64).rev().find(|&at| self.bit(at) == 1) else {
                return (0.0, None);
            };
            let mut shift = top.saturating_sub(52);
            let mut mantissa = (shift..=top).rev().fold(0_u64, |mantissa, at| {
                mantissa.wrapping_shl(1) | self.bit(at)
            });
            let mut tie = None;
            if shift > 0 {
                let guard = self.bit(shift.saturating_sub(1)) == 1;
                let sticky = (0..shift.saturating_sub(1)).any(|at| self.bit(at) == 1);
                let far = shift.saturating_sub(8);
                let gap = (far..shift.saturating_sub(1)).all(|at| self.bit(at) == 0);
                tie = match (guard, sticky) {
                    (true, false) => Some(Tie::Exact),
                    (true, true) if shift > 8 && gap => Some(Tie::Near),
                    _ => None,
                };
                if guard && (sticky || mantissa & 1 == 1) {
                    mantissa = mantissa.checked_add(1).unwrap();
                }
            }
            if mantissa == 1 << 53 {
                mantissa = 1 << 52;
                shift = shift.checked_add(1).unwrap();
            }
            let bits = (shift as u64)
                .wrapping_shl(52)
                .checked_add(mantissa)
                .unwrap();
            let value = f64::from_bits(bits);
            (if negative { -value } else { value }, tie)
        }
    }

    const TWO_53: f64 = 9_007_199_254_740_992.0;

    fn value(rng: &mut Rng) -> f64 {
        let tiny = f64::from_bits(1);
        let values = [
            0.1,
            0.2,
            -0.3,
            1.0,
            -1.0,
            1e16,
            -1e16,
            1e300,
            -1e300,
            1e-300,
            -1e-300,
            tiny,
            -tiny,
            2.2e-308,
            TWO_53,
            TWO_53 + 2.0,
            -TWO_53,
            1.0 / 1_152_921_504_606_846_976.0,
        ];
        let at = rng.below(values.len() as u64);
        *values.get(at as usize).unwrap()
    }

    fn seed(values: impl IntoIterator<Item = f64>) -> RealSum {
        let mut sum = RealSum::default();
        for value in values {
            sum.add(value, 1).unwrap();
        }
        sum
    }

    #[test]
    fn histories_match_the_exact_sum() {
        let (mut exact_ties, mut near_ties) = (0_usize, 0_usize);
        for history in 0..8 {
            let mut rng = Rng(history);
            let mut rows: Vec<f64> = Vec::new();
            let mut sum = RealSum::default();
            for _ in 0..600 {
                let previous = rows.clone();
                mutate(&mut rng, &mut rows, 8, value);
                for &old in &previous {
                    sum.add(old, -1).unwrap();
                }
                for &new in &rows {
                    sum.add(new, 1).unwrap();
                }
                let weighted: Vec<_> = rows.iter().map(|&value| (value, 1)).collect();
                let (expected, tie) = Fixed::sum(&weighted).round();
                exact_ties += usize::from(tie == Some(Tie::Exact));
                near_ties += usize::from(tie == Some(Tie::Near));
                assert_eq!(
                    sum.total().map(f64::to_bits),
                    Ok(expected.to_bits()),
                    "{rows:?}"
                );
                let fresh = seed(rows.iter().copied());
                let reversed = seed(rows.iter().rev().copied());
                assert_eq!(sum, fresh);
                assert_eq!(fresh, reversed);
                assert_eq!(reversed.total().map(f64::to_bits), Ok(expected.to_bits()));
            }
            for &old in &rows {
                sum.add(old, -1).unwrap();
            }
            assert!(sum.is_zero() && sum.parts() == 0);
            assert_eq!(sum.total().map(f64::to_bits), Ok(0));
        }
        assert!(
            exact_ties > 20 && near_ties > 20,
            "{exact_ties} {near_ties}"
        );
    }

    fn exact(rows: &[(f64, i64)]) -> Ordering {
        let sum = Fixed::sum(rows);
        if sum.bit(LIMBS * 64 - 1) == 1 {
            Ordering::Less
        } else if sum.0 == [0; LIMBS] {
            Ordering::Equal
        } else {
            Ordering::Greater
        }
    }

    #[test]
    fn merged_sums_match_one_sum_of_all_values() {
        for history in 0..6 {
            let mut rng = Rng(history);
            let mut merged = RealSum::default();
            let mut single = RealSum::default();
            let mut rows = Vec::new();
            for _ in 0..300 {
                let mut parts = [RealSum::default(), RealSum::default()];
                let mut values = Vec::new();
                for _ in 0..rng.below(6) {
                    let value = value(&mut rng);
                    let part = parts.get_mut(rng.below(2) as usize).unwrap();
                    part.add(value, 1).unwrap();
                    values.push(value);
                }
                let [mut part, other] = parts;
                part.add_sum(&other, 1).unwrap();
                let weight = *[1, -1, 3, -3].get(rng.below(4) as usize).unwrap();
                // Large values of one sign can leave the range.
                if merged.add_sum(&part, weight).is_err() {
                    continue;
                }
                for value in values {
                    single.add(value, weight).unwrap();
                    rows.push((value, weight));
                }
                assert_eq!(merged, single);
                assert_eq!(
                    merged.total().map(f64::to_bits),
                    single.total().map(f64::to_bits)
                );
                assert_eq!(merged.total(), Ok(Fixed::sum(&rows).round().0));
            }
            let all = merged.clone();
            merged.add_sum(&all, -1).unwrap();
            assert!(merged.is_zero());
        }
    }

    #[test]
    fn a_merge_that_fails_leaves_the_sum() {
        let mut sum = seed([1e308, 0.1]);
        let before = sum.clone();
        // The small part fits, then the large part does not.
        assert_eq!(
            sum.add_sum(&seed([1.0, 1e308]), 1),
            Err(Error::Overflow)
        );
        assert_eq!(sum, before);
        assert_eq!(sum.parts(), before.parts());
    }

    #[test]
    fn the_order_is_that_of_the_exact_values() {
        let mut rng = Rng(5);
        let mut equal_with_other_parts = 0;
        for _ in 0..4000 {
            let mut draw = || -> Vec<f64> { (0..rng.below(4)).map(|_| value(&mut rng)).collect() };
            let (left, mut right) = (draw(), draw());
            if rng.below(2) == 0 {
                right.clone_from(&left);
                right.reverse();
                if rng.below(2) == 0 {
                    right.push(value(&mut rng));
                }
            }
            let (Some(a), Some(b)) = (sum_of(&left), sum_of(&right)) else {
                continue;
            };
            let rows: Vec<_> = left
                .iter()
                .map(|&v| (v, 1))
                .chain(right.iter().map(|&v| (v, -1)))
                .collect();
            assert_eq!(a.cmp(&b), exact(&rows), "{left:?} {right:?}");
            assert_eq!(b.cmp(&a), exact(&rows).reverse());
            assert_eq!(a == b, exact(&rows).is_eq());
            let bits = |sum: &RealSum| sum.partials().iter().map(|p| p.to_bits()).collect::<Vec<_>>();
            equal_with_other_parts += usize::from(a == b && bits(&a) != bits(&b));
        }
        // Closer than one ulp of the total, and the two ends of the range.
        let one = seed([1.0]);
        for tiny in [power(-60), f64::from_bits(1)] {
            let above = seed([1.0, tiny]);
            assert_eq!(above.total(), one.total());
            assert_eq!(above.cmp(&one), Ordering::Greater);
            assert_eq!(seed([-1.0, -tiny]).cmp(&seed([-1.0])), Ordering::Less);
        }
        let (high, low) = (seed([f64::MAX, -0.1]), seed([-f64::MAX, 0.1]));
        assert_eq!(high.cmp(&low), Ordering::Greater);
        assert_eq!(low.cmp(&high), Ordering::Less);
        // Parts that another sequence of changes can leave.
        let split = RealSum(Parts::Inline {
            len: 2,
            values: [1.0, 2.0, 0.0],
        });
        let mut map = std::collections::BTreeMap::from([(seed([3.0]), 'a')]);
        assert_eq!(map.insert(split, 'b'), Some('a'));
        assert_eq!(map.len(), 1);
        assert!(equal_with_other_parts > 0);
    }

    fn sum_of(values: &[f64]) -> Option<RealSum> {
        let mut sum = RealSum::default();
        values.iter().try_for_each(|&v| sum.add(v, 1)).ok()?;
        Some(sum)
    }

    #[test]
    fn half_way_cases() {
        let small = 1.0 / 1_152_921_504_606_846_976.0;
        for (values, expected) in [
            (&[TWO_53, 1.0][..], TWO_53),
            (&[TWO_53, 1.0, small], TWO_53 + 2.0),
            (&[TWO_53, 1.0, -small], TWO_53),
            (&[TWO_53 + 2.0, 1.0], TWO_53 + 4.0),
            (&[TWO_53 + 2.0, 1.0, -small], TWO_53 + 2.0),
            (&[-TWO_53, -1.0, -small], -TWO_53 - 2.0),
        ] {
            assert_eq!(
                seed(values.iter().copied()).total(),
                Ok(expected),
                "{values:?}"
            );
        }
        assert_ne!(seed([TWO_53, 1.0]), seed([TWO_53]));
        assert_ne!(seed([f64::MAX]), seed([-f64::MAX]));
    }

    #[test]
    fn weights_are_exact() {
        let mut once = RealSum::default();
        once.add(0.1, 1000).unwrap();
        assert_eq!(once, seed(std::iter::repeat_n(0.1, 1000)));
        for weight in [i64::MAX, i64::MIN, i64::MAX - 12_345, -(1 << 32) - 1] {
            for value in [0.1, -1e-300, f64::from_bits(1), 1e200] {
                let mut sum = RealSum::default();
                sum.add(value, weight).unwrap();
                let expected = Fixed::sum(&[(value, weight)]).round().0;
                assert_eq!(sum.total(), Ok(expected), "{value} {weight}");
            }
        }
        let mut sum = RealSum::default();
        for weight in [i64::MAX, i64::MIN, 1] {
            sum.add(0.1, weight).unwrap();
        }
        assert!(sum.is_zero());
    }

    #[test]
    fn a_weight_of_one_gives_the_sums_of_the_general_path() {
        let mut rng = Rng(17);
        let mut ones = RealSum::default();
        let mut general = RealSum::default();
        let mut exact = Fixed([0; LIMBS]);
        for _ in 0..4000 {
            let value = value(&mut rng);
            let sign = if rng.below(2) == 0 { 1 } else { -1 };
            ones.add(value, sign).unwrap();
            general.add(value, 3_i64.wrapping_mul(sign)).unwrap();
            general.add(value, (-2_i64).wrapping_mul(sign)).unwrap();
            exact.add(value, sign);
            assert_eq!(ones, general);
            let expected = Fixed(exact.0).round().0;
            assert_eq!(ones.total().map(f64::to_bits), Ok(expected.to_bits()));
            assert_eq!(general.total().map(f64::to_bits), Ok(expected.to_bits()));
        }
    }

    #[test]
    fn overflow_and_invalid_values_do_not_commit() {
        let mut sum = seed([f64::MAX, 0.1]);
        let before = sum.clone();
        for (value, weight, error) in [
            (1e308, 10, Error::Overflow),
            (f64::MAX, 1, Error::Overflow),
            (f64::INFINITY, 1, Error::InvalidValue),
            (f64::NAN, 0, Error::InvalidValue),
        ] {
            assert_eq!(sum.add(value, weight), Err(error));
            assert_eq!(sum, before);
            assert_eq!(sum.parts(), before.parts());
        }
    }

    /// 2^exponent, for -1074 and above.
    fn power(exponent: i64) -> f64 {
        if exponent >= -1022 {
            f64::from_bits((exponent.checked_add(1023).unwrap() as u64).wrapping_shl(52))
        } else {
            f64::from_bits(1_u64.wrapping_shl(exponent.checked_add(1074).unwrap() as u32))
        }
    }

    #[test]
    fn the_number_of_parts_is_bounded() {
        let ascending: Vec<f64> = (-1074..1000)
            .step_by(2)
            .map(|exponent| {
                let value = power(exponent);
                if exponent % 6 == 0 { -value } else { value }
            })
            .collect();
        let descending: Vec<f64> = ascending.iter().rev().copied().collect();
        let mut rng = Rng(11);
        let mut random = ascending.clone();
        for at in (1..random.len()).rev() {
            random.swap(at, rng.below(at as u64) as usize);
        }
        let mut sums = Vec::new();
        for values in [&ascending, &descending, &random] {
            let mut sum = RealSum::default();
            let mut exact = Fixed([0; LIMBS]);
            let mut largest = 0;
            for (at, &value) in values.iter().enumerate() {
                sum.add(value, 1).unwrap();
                exact.add(value, 1);
                largest = largest.max(sum.parts());
                assert!(sum.parts() <= RealSum::MAX_PARTS);
                if at % 37 == 0 {
                    assert_eq!(sum.total(), Ok(Fixed(exact.0).round().0), "{at}");
                }
            }
            assert!(largest > 30, "{largest}");
            sums.push(sum);
        }
        for sum in &sums {
            assert_eq!(Some(sum), sums.first());
        }
        let mut sum = sums.pop().unwrap();
        for &value in &random {
            sum.add(value, -1).unwrap();
            assert!(sum.parts() <= RealSum::MAX_PARTS);
        }
        assert!(sum.is_zero() && sum.heap_bytes() == 0);
    }

    #[test]
    fn a_general_weight_compresses_a_long_list() {
        let mut sum = RealSum::default();
        let mut exact = Fixed([0; LIMBS]);
        let mut compressed = 0_usize;
        for exponent in (-1074..1000).step_by(2) {
            let value = power(exponent);
            // Mixed signs keep neighbours from merging.
            let value = if exponent % 6 == 0 { -value } else { value };
            // Three times a power of two is exact, so this is the list of the add.
            let mut list = Buffer::<ROOM>::new(sum.partials());
            list.grow(3.0 * value).unwrap();
            list.grow(0.0).unwrap();
            sum.add(value, 3).unwrap();
            exact.add(value, 3);
            assert!(sum.parts() <= RealSum::MAX_PARTS);
            if list.len > RealSum::MAX_PARTS {
                compressed = compressed.checked_add(1).unwrap();
                let mut difference = Fixed(exact.0);
                for &part in sum.partials() {
                    difference.add(part, -1);
                }
                assert_eq!(difference.0, [0; LIMBS], "{exponent}");
            }
        }
        assert!(compressed > 0);
    }

    /// 4u|SUM| + 4(nu)^2 T, with u = 2^-53, n rows and T the sum of their
    /// magnitudes.
    fn bound(sum: f64, rows: &[f64]) -> f64 {
        let magnitudes: f64 = rows.iter().map(|row| row.abs()).sum();
        4.0 * UNIT * sum.abs() + 4.0 * (rows.len() as f64 * UNIT).powi(2) * magnitudes
    }

    #[test]
    fn a_cancellation_that_sqlite_loses() {
        let rows = [1e300, 1e200, 1.0, -1e300, -1e200];
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(x REAL)").unwrap();
        for row in rows {
            db.execute("INSERT INTO t VALUES (?)", [row]).unwrap();
        }
        let theirs: f64 = db
            .query_row("SELECT SUM(x) FROM t", [], |row| row.get(0))
            .unwrap();
        let ours = seed(rows).total().unwrap();
        assert_eq!((ours, theirs), (1.0, 0.0));
        assert!((ours - theirs).abs() <= bound(theirs, &rows));
    }

    #[test]
    fn up_to_three_parts_need_no_heap() {
        let mut sum = seed([1.0, power(-60), power(-120)]);
        assert_eq!((sum.parts(), sum.heap_bytes()), (3, 0));
        sum.add(power(-180), 1).unwrap();
        assert_eq!((sum.parts(), sum.heap_bytes()), (4, 32));
        assert_eq!(size_of::<RealSum>(), 32);
    }

    #[test]
    fn large_values_and_their_order() {
        let mut sum = seed([1e308, -1e308, 1e308]);
        assert_eq!(sum.total(), Ok(1e308));
        assert_eq!(sum.add(1e308, 1), Err(Error::Overflow));
        let mut sum = seed([-1e308]);
        // The exact result fits, but the product of one step does not.
        assert_eq!(sum.add(1e308, 2), Err(Error::Overflow));
        sum.add(1e308, 1).unwrap();
        sum.add(1e308, 1).unwrap();
        assert_eq!(sum.total(), Ok(1e308));
    }

    const UNIT: f64 = 1.0 / 9_007_199_254_740_992.0;

    fn moderate(rng: &mut Rng) -> f64 {
        rng.below(100_000).checked_add(1).unwrap() as f64 / 10.0
    }

    fn mixed(rng: &mut Rng) -> f64 {
        let digits = rng.below(1_000_000) as f64 - 500_000.0;
        digits * 10_f64.powi((rng.below(10) as i32).saturating_sub(6))
    }

    fn cancelling(rng: &mut Rng) -> f64 {
        let values = [1e16, 1.0, -1e16, -1.0, 1e-300, -1e-300, 1e-7, 0.1];
        *values.get(rng.below(values.len() as u64) as usize).unwrap()
    }

    fn money(rng: &mut Rng) -> f64 {
        (rng.below(2_000_000) as f64 - 1_000_000.0) / 100.0
    }

    /// The largest difference from SQLite, as a part of the bound, for `SUM`
    /// and `AVG`. The bound of `AVG` is that of `SUM` / n + u|AVG|.
    fn against_sqlite(
        value: fn(&mut Rng) -> f64,
        limit: usize,
        steps: usize,
        each: usize,
    ) -> [f64; 2] {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(x REAL)").unwrap();
        let mut rng = Rng(9);
        let mut rows: Vec<f64> = Vec::new();
        let mut largest = [0.0_f64; 2];
        for _ in 0..steps {
            for _ in 0..each {
                mutate(&mut rng, &mut rows, limit, value);
            }
            db.execute("DELETE FROM t", []).unwrap();
            let mut insert = db.prepare("INSERT INTO t VALUES (?)").unwrap();
            for &row in &rows {
                insert.execute([row]).unwrap();
            }
            let (theirs, average): (Option<f64>, Option<f64>) = db
                .query_row("SELECT SUM(x), AVG(x) FROM t", [], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .unwrap();
            let total = seed(rows.iter().copied()).total().unwrap();
            let count = rows.len() as f64;
            let ours = average_real(total, i64::try_from(rows.len()).unwrap());
            assert_eq!(theirs.is_none(), rows.is_empty());
            assert_eq!(ours.is_none(), average.is_none());
            let (Some(theirs), Some(average), Some(ours)) = (theirs, average, ours) else {
                continue;
            };
            let bound = bound(theirs, &rows);
            let ratio = |difference: f64, bound: f64| {
                if difference == 0.0 {
                    0.0
                } else {
                    difference / bound
                }
            };
            let [sums, averages] = &mut largest;
            *sums = sums.max(ratio((total - theirs).abs(), bound));
            let bound = bound / count + UNIT * average.abs();
            *averages = averages.max(ratio((ours - average).abs(), bound));
        }
        largest
    }

    type Class = (&'static str, fn(&mut Rng) -> f64, usize, usize, usize);

    const CLASSES: [Class; 6] = [
        ("moderate", moderate, 40, 600, 1),
        ("mixed", mixed, 40, 600, 1),
        ("cancelling", cancelling, 40, 600, 1),
        ("large mixed", mixed, 1000, 200, 20),
        ("large money", money, 1000, 200, 20),
        ("large cancelling", cancelling, 1000, 200, 20),
    ];

    #[test]
    fn sums_and_averages_are_within_the_bound_of_sqlite() {
        for (name, value, limit, steps, each) in CLASSES {
            let [sum, average] = against_sqlite(value, limit, steps, each);
            assert!(sum <= 1.0 && average <= 1.0, "{name} {sum} {average}");
        }
        let tenth: f64 = Connection::open_in_memory()
            .unwrap()
            .query_row(
                "SELECT SUM(0.1) FROM (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10))",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(seed([0.1; 10]).total(), Ok(1.0));
        assert_eq!(tenth, 1.0);
    }

    #[test]
    fn sqlite_drops_the_sign_of_a_stored_zero() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t(x REAL) STRICT").unwrap();
        db.execute("INSERT INTO t VALUES (?)", [-0.0_f64]).unwrap();
        let stored: f64 = db
            .query_row("SELECT x FROM t", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored.to_bits(), 0);
        db.execute("INSERT INTO t VALUES (?)", [0.0_f64]).unwrap();
        let groups: (i64, i64) = db
            .query_row(
                "SELECT COUNT(*), MAX(n) FROM (SELECT COUNT(*) AS n FROM t GROUP BY x)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(groups, (1, 2));
    }
}
