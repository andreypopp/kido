use rusqlite::{Connection, params_from_iter};

use super::*;

pub(super) struct Rng(pub(super) u64);

impl Rng {
    pub(super) fn below(&mut self, limit: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0.wrapping_shr(33).checked_rem(limit).unwrap()
    }

    /// `None` or a value below `values`.
    pub(super) fn nullable(&mut self, values: u64) -> Option<i64> {
        i64::try_from(self.below(values.checked_add(1).unwrap()))
            .unwrap()
            .checked_sub(1)
            .filter(|value| *value >= 0)
    }
}

/// Random inserts, deletes and updates of a bag of at most `limit` rows.
pub(super) fn mutate<R: Clone>(
    rng: &mut Rng,
    rows: &mut Vec<R>,
    limit: usize,
    mut row: impl FnMut(&mut Rng) -> R,
) {
    for _ in 0..rng.below(4) {
        let kind = rng.below(4);
        if !rows.is_empty() && (kind == 0 || rows.len() >= limit) {
            let at = rng.below(rows.len() as u64);
            rows.swap_remove(usize::try_from(at).unwrap());
        } else if !rows.is_empty() && kind == 1 {
            let at = rng.below(rows.len() as u64);
            *rows.get_mut(usize::try_from(at).unwrap()).unwrap() = row(rng);
        } else if rows.len() < limit {
            let next = match rows.first() {
                Some(first) if kind == 2 => first.clone(),
                _ => row(rng),
            };
            rows.push(next);
        }
    }
}

pub(super) fn fill<const N: usize>(db: &Connection, table: &str, rows: &[[Option<i64>; N]]) {
    db.execute(&format!("DELETE FROM {table}"), []).unwrap();
    let places = ["?"; N].join(",");
    let mut insert = db
        .prepare(&format!("INSERT INTO {table} VALUES ({places})"))
        .unwrap();
    for row in rows {
        insert.execute(params_from_iter(row)).unwrap();
    }
}

pub(super) fn select<const N: usize>(db: &Connection, sql: &str) -> Vec<[Option<i64>; N]> {
    let mut rows = query(db, sql);
    rows.sort_unstable();
    rows
}

/// The rows in the order that SQLite returns them.
pub(super) fn query<const N: usize>(db: &Connection, sql: &str) -> Vec<[Option<i64>; N]> {
    let mut query = db.prepare(sql).unwrap();
    query
        .query_map([], |row| {
            Ok(std::array::from_fn(|column| row.get(column).unwrap()))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

pub(super) fn copies<R: Ord + Clone>(batch: &Batch<R>) -> Vec<R> {
    batch
        .iter()
        .flat_map(|(row, weight)| {
            std::iter::repeat_n(row.clone(), usize::try_from(weight).unwrap())
        })
        .collect()
}

pub(super) fn batch<R: Ord>(rows: impl IntoIterator<Item = (R, i64)>) -> Batch<R> {
    let mut batch = Batch::new();
    for (row, weight) in rows {
        batch.add(row, weight).unwrap();
    }
    batch
}

pub(super) fn changes<R: Ord + Clone>(before: &[R], after: &[R]) -> Batch<R> {
    batch(
        before
            .iter()
            .cloned()
            .map(|r| (r, -1))
            .chain(after.iter().cloned().map(|r| (r, 1))),
    )
}

#[test]
fn consolidation_projection_and_distinct() {
    let mut source = batch([(0, i64::MAX), (1, 1), (2, -1), (3, 5), (3, -5), (4, 8)]);
    assert_eq!(source.add(0, 1), Err(Error::Overflow));
    assert_eq!(
        source.iter().map(|(&r, w)| (r, w)).collect::<Vec<_>>(),
        [(0, i64::MAX), (1, 1), (2, -1), (4, 8)]
    );
    assert_eq!(
        Batch::consolidate([("same", i64::MAX), ("same", 1), ("same", -1), ("zero", 0)]),
        Ok(batch([("same", i64::MAX)]))
    );
    assert_eq!(
        Batch::consolidate([("same", i64::MAX), ("same", 1)]),
        Err(Error::Overflow)
    );
    let projected = source
        .filter_map(|row| Ok((*row != 4).then_some("same")))
        .unwrap();
    assert_eq!(projected, batch([("same", i64::MAX)]));
    assert_eq!(
        source.filter_map(|_| Ok(Some("same"))),
        Err(Error::Overflow)
    );
    assert_eq!(
        source.filter_map::<()>(|_| Err(Error::InvalidValue)),
        Err(Error::InvalidValue)
    );

    let mut distinct = Distinct::new();
    assert_eq!(distinct.step(&projected), Ok(batch([("same", 1)])));
    assert_eq!(
        distinct.step(&batch([("before", 1), ("same", 1)])),
        Err(Error::Overflow)
    );
    assert_eq!(
        distinct.step(&batch([("before", -1)])),
        Err(Error::Underflow)
    );
    assert_eq!(
        distinct.step(&batch([("same", 1_i64.checked_sub(i64::MAX).unwrap())])),
        Ok(Batch::new())
    );
    assert_eq!(
        distinct.step(&batch([("same", -1)])),
        Ok(batch([("same", -1)]))
    );
}

#[test]
fn generated_self_join_history_matches_full_recomputation() {
    let mut join = Join::new();
    let mut distinct = Distinct::new();
    let mut previous = Vec::new();
    let mut previous_pairs = Vec::new();
    let mut previous_unique = Vec::new();
    for phase in 0_i32..81 {
        let current: Vec<_> = (0..4)
            .flat_map(|i| {
                let count = phase.checked_div(3_i32.pow(i)).unwrap().rem_euclid(3);
                (0..count).map(move |_| (i.rem_euclid(2), i))
            })
            .collect();
        let pairs: Vec<_> = current
            .iter()
            .flat_map(|&(key, l)| {
                current
                    .iter()
                    .filter_map(move |&(on, r)| (key == on).then_some((l, r)))
            })
            .collect();
        let mut unique = pairs.clone();
        unique.sort_unstable();
        unique.dedup();
        let delta = changes(&previous, &current);
        let output = join.step(&delta, &delta).unwrap();
        assert_eq!(output, changes(&previous_pairs, &pairs));
        assert_eq!(
            distinct.step(&output),
            Ok(changes(&previous_unique, &unique))
        );
        previous = current;
        previous_pairs = pairs;
        previous_unique = unique;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Customer {
    id: u8,
    region: Option<&'static str>,
    name: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Order {
    id: u8,
    customer_id: Option<u8>,
    amount: i64,
    status: &'static str,
    due_at: Option<u8>,
}

#[test]
fn sales_queries_match_full_recomputation() {
    let east = Customer {
        id: 1,
        region: Some("east"),
        name: "East",
    };
    let west = Customer {
        id: 1,
        region: Some("west"),
        name: "West",
    };
    let east_other = Customer {
        id: 2,
        name: "Other East",
        ..east
    };
    let west_other = Customer {
        id: 3,
        name: "Other West",
        ..west
    };
    let unknown = Customer {
        id: 4,
        region: None,
        name: "Unknown",
    };
    let a = Order {
        id: 0,
        customer_id: Some(1),
        amount: 100,
        status: "open",
        due_at: None,
    };
    let b = Order {
        id: 1,
        due_at: Some(6),
        ..a
    };
    let c = Order {
        id: 2,
        customer_id: None,
        ..a
    };
    let z = Order {
        id: 3,
        customer_id: Some(2),
        amount: 300,
        ..a
    };
    let w = Order {
        id: 4,
        customer_id: Some(3),
        amount: 400,
        ..a
    };
    let moved = Order {
        customer_id: Some(2),
        amount: 150,
        status: "done",
        ..a
    };
    let u = Order {
        id: 5,
        amount: 200,
        ..a
    };
    let p = Order {
        id: 6,
        customer_id: Some(4),
        amount: 75,
        ..a
    };
    let q = Order { id: 7, ..p };
    let history: &[(&[Order], &[Customer])] = &[
        (&[], &[]),
        (&[w, a, b, c, z], &[west_other, east, east_other]),
        (&[moved, c, z, w, u], &[west, east_other, west_other]),
        (&[c, u, w], &[west, east_other, west_other]),
        (&[w, c, p, q, u], &[unknown, west, east_other, west_other]),
        (&[c, u, w], &[west, east_other, west_other]),
        (&[], &[]),
    ];
    let mut join = Join::new();
    let mut regions = Group::new();
    let mut statuses = Group::new();
    let mut book = Ordered::new();
    let mut customer_orders = Ordered::new();
    let mut ordered_regions = Ordered::new();
    let mut ordered_statuses = Ordered::new();
    let mut previous_orders: &[Order] = &[];
    let mut previous_customers: &[Customer] = &[];
    for &(orders, customers) in history {
        let order_delta = changes(previous_orders, orders);
        let customer_delta = changes(previous_customers, customers);
        let book_delta = order_delta
            .filter_map(|o| Ok(Some(((o.status, o.due_at.is_none(), o.due_at, o.id), *o))))
            .unwrap();
        book.step(&book_delta).unwrap();
        let mut expected_book = orders.to_vec();
        expected_book.sort_by_key(|o| (o.status, o.due_at.unwrap_or(u8::MAX), o.id));
        assert_eq!(
            book.iter().map(|(_, &o)| o).collect::<Vec<_>>(),
            expected_book
        );

        let input = order_delta
            .filter_map(|o| Ok(Some((o.status, Some(o.amount)))))
            .unwrap();
        ordered_statuses
            .step(&statuses.step(&input).unwrap())
            .unwrap();
        assert_eq!(
            ordered_statuses
                .iter()
                .map(|(&k, &t)| (k, t))
                .collect::<Vec<_>>(),
            sum_oracle(orders.iter().map(|o| (o.status, o.amount)))
        );

        let left = order_delta
            .filter_map(|o| Ok(o.customer_id.map(|id| (id, *o))))
            .unwrap();
        let right = customer_delta.filter_map(|c| Ok(Some((c.id, *c)))).unwrap();
        let joined = join.step(&left, &right).unwrap();
        customer_orders
            .step(
                &joined
                    .filter_map(|&(o, c)| Ok(Some((o.id, (o, c)))))
                    .unwrap(),
            )
            .unwrap();
        let mut expected_join = orders
            .iter()
            .flat_map(|&o| {
                customers
                    .iter()
                    .filter_map(move |&c| (o.customer_id == Some(c.id)).then_some((o.id, (o, c))))
            })
            .collect::<Vec<_>>();
        expected_join.sort_by_key(|(id, _)| *id);
        assert_eq!(
            customer_orders
                .iter()
                .map(|(&id, &pair)| (id, pair))
                .collect::<Vec<_>>(),
            expected_join
        );
        let amounts = joined
            .filter_map(|(o, c)| Ok(Some((c.region, Some(o.amount)))))
            .unwrap();
        ordered_regions
            .step(&regions.step(&amounts).unwrap())
            .unwrap();
        assert_eq!(
            ordered_regions
                .iter()
                .map(|(&k, &t)| (k, t))
                .collect::<Vec<_>>(),
            sum_oracle(expected_join.iter().map(|(_, (o, c))| (c.region, o.amount)))
        );
        previous_orders = orders;
        previous_customers = customers;
    }
}

fn sum_oracle<K: Ord>(rows: impl IntoIterator<Item = (K, i64)>) -> Vec<(K, Totals)> {
    let mut result = BTreeMap::<_, Vec<_>>::new();
    for (key, amount) in rows {
        result.entry(key).or_default().push(amount);
    }
    result
        .into_iter()
        .map(|(key, amounts)| {
            (
                key,
                Totals {
                    count: i64::try_from(amounts.len()).unwrap(),
                    sum: Some(amounts.into_iter().sum()),
                },
            )
        })
        .collect()
}
