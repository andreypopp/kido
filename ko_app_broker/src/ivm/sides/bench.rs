//! Release benchmarks of the forms of one step. Each test prints one line per
//! result. KO_IVM_SIDES_SIZE is the number of orders.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::hint::black_box;
use std::io::{self, Write as _};
use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, Instant};

use ko_sys::clock::thread_cpu_time;
use rusqlite::{Connection, params};

use super::{JoinIndex, JoinSide, Snapshot, join_sides};
use crate::ivm::{Batch, Error, Group, Join, Ordered, Totals};
use crate::ivm_plan::execute::{Change, Executable, Limits, Live, Value};
use crate::ivm_plan::{ColumnSpec, Kind, Source, SourceSpec};

type Id = Rc<str>;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Order {
    id: Id,
    amount: i64,
    status: Id,
}

/// (order id, region, status, amount)
type Projected = (Id, Id, Id, i64);

/// (rows, sum, sum of absolute values)
type Sum = (i128, i128, i128);

const ORDERS_SQL: &str = r#"SELECT id, amountCents, status FROM "order" WHERE customerId = ?1"#;
const CUSTOMER_SQL: &str = "SELECT region FROM customer WHERE id = ?1";
const PLAIN_SQL: &str = r#"SELECT o.id, c.region, o.status, o.amountCents FROM "order" AS o JOIN customer AS c ON o.customerId = c.id"#;
const GROUP_SQL: &str = r#"SELECT c.region, COUNT(*), SUM(o.amountCents) FROM "order" AS o JOIN customer AS c ON o.customerId = c.id GROUP BY c.region"#;
const PLAN_GROUP_SQL: &str = r#"SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id GROUP BY c.region ORDER BY c.region"#;
const PLAN_PLAIN_SQL: &str = r#"SELECT o.id, c.region, o.status, o.amountCents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id ORDER BY o.id"#;

fn say(line: std::fmt::Arguments<'_>) {
    let mut out = io::stdout().lock();
    writeln!(out, "{line}").unwrap();
    out.flush().unwrap();
}

macro_rules! say {
    ($($arg:tt)*) => { say(format_args!($($arg)*)) };
}

/// KO_IVM_SIDES_FORMS names the parts to run, all without it.
fn runs(part: &str) -> bool {
    std::env::var("KO_IVM_SIDES_FORMS")
        .map_or(true, |parts| parts.split(',').any(|name| name == part))
}

fn size(default: usize) -> usize {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    std::env::var("KO_IVM_SIDES_SIZE").map_or(default, |size| size.parse().unwrap())
}

// Time.

#[derive(Debug, Clone, Copy)]
struct Time {
    wall: Duration,
    cpu: Duration,
}

fn timed<T>(run: impl FnOnce() -> T) -> (T, Time) {
    let wall = Instant::now();
    let cpu = thread_cpu_time();
    let result = black_box(run());
    let time = Time {
        cpu: thread_cpu_time().saturating_sub(cpu),
        wall: wall.elapsed(),
    };
    (result, time)
}

fn percentile(values: impl Iterator<Item = Duration>, percent: usize) -> f64 {
    let mut values: Vec<_> = values.collect();
    values.sort_unstable();
    let rank = values.len().saturating_mul(percent).div_ceil(100);
    values.get(rank.saturating_sub(1)).unwrap().as_secs_f64() * 1e6
}

#[derive(Debug)]
struct Stats {
    samples: usize,
    cpu: [f64; 2],
    wall: [f64; 2],
}

impl Stats {
    fn of(times: &[Time]) -> Self {
        let both =
            |of: fn(&Time) -> Duration| [50, 95].map(|p| percentile(times.iter().map(of), p));
        Self {
            samples: times.len(),
            cpu: both(|time| time.cpu),
            wall: both(|time| time.wall),
        }
    }
}

impl std::fmt::Display for Stats {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let [cpu50, cpu95] = self.cpu;
        let [wall50, wall95] = self.wall;
        write!(
            out,
            "n={} cpu_us={cpu50:.2}/{cpu95:.2} wall_us={wall50:.2}/{wall95:.2}",
            self.samples
        )
    }
}

/// Alternates a change (direction 0) and its reverse (direction 1), so that the
/// state returns. `check` gets the result of one warm-up change.
fn measure<S, T>(
    state: &mut S,
    mut prepare: impl FnMut(&mut S, usize),
    mut step: impl FnMut(&mut S, usize) -> T,
    check: impl FnOnce(&mut S, T),
) -> Stats {
    prepare(state, 0);
    let (result, warm) = timed(|| step(state, 0));
    check(state, result);
    prepare(state, 1);
    drop(step(state, 1));
    let samples = if warm.cpu > Duration::from_millis(20) {
        6
    } else {
        30
    };
    let times: Vec<_> = (0..samples)
        .map(|sample: usize| {
            let direction = sample % 2;
            prepare(state, direction);
            // The result is dropped outside the time.
            let (result, time) = timed(|| step(state, direction));
            drop(result);
            time
        })
        .collect();
    Stats::of(&times)
}

// Data.

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut x = self.0;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        x ^ (x >> 31)
    }

    fn uuid(&mut self) -> Id {
        let high = u128::from(self.next()) << 64;
        uuid::Uuid::from_u128(high | u128::from(self.next()))
            .to_string()
            .into()
    }
}

const REGIONS: [&str; 5] = ["north", "south", "east", "west", "mid"];
const STATUSES: [&str; 4] = ["new", "open", "paid", "done"];

fn pick(values: &[&str], at: usize) -> Id {
    (*values.get(at.checked_rem(values.len()).unwrap()).unwrap()).into()
}

#[derive(Default)]
struct World {
    /// (id, region): more than one row per id in the many-to-many case.
    customers: Vec<(Id, Id)>,
    /// (customer id, order)
    orders: Vec<(Id, Order)>,
    /// (orders of the customer, index in `customers`)
    hot: Vec<(usize, usize)>,
    /// Indexes in `customers` of the ordinary ones.
    small: Vec<usize>,
}

impl World {
    fn customer(&mut self, random: &mut Random, orders: usize, rows: usize) -> usize {
        let id = random.uuid();
        let at = self.customers.len();
        for row in 0..rows {
            let region = pick(&REGIONS, at.saturating_add(row));
            self.customers.push((id.clone(), region));
        }
        for _ in 0..orders {
            let n = self.orders.len();
            let order = Order {
                id: random.uuid(),
                amount: i64::try_from(random.next() % 1000).unwrap(),
                status: pick(&STATUSES, n),
            };
            self.orders.push((id.clone(), order));
        }
        at
    }

    fn fill(&mut self, random: &mut Random, mut orders: usize, each: usize, rows: usize) {
        while orders > 0 {
            let count = each.min(orders);
            let at = self.customer(random, count, rows);
            self.small.push(at);
            orders = orders.saturating_sub(count);
        }
    }

    /// Orders of one customer arrive apart from each other.
    fn shuffle(&mut self, random: &mut Random) {
        for at in (1..self.orders.len()).rev() {
            let other = random
                .next()
                .checked_rem(u64::try_from(at).unwrap().saturating_add(1))
                .unwrap();
            self.orders.swap(at, usize::try_from(other).unwrap());
        }
    }

    /// Most customers have 5 orders. Hot customers of at most a tenth of
    /// `size` are inside it, larger ones add their orders.
    fn sales(size: usize) -> Self {
        let mut random = Random(1);
        let mut world = Self::default();
        let hot: &[usize] = if size >= 100_000 {
            &[5_000, 10_000, 20_000, 50_000, 100_000]
        } else {
            &[]
        };
        let mut rest = size;
        for &count in hot {
            let at = world.customer(&mut random, count, 1);
            world.hot.push((count, at));
            if count <= size / 10 {
                rest = rest.saturating_sub(count);
            }
        }
        world.fill(&mut random, rest, 5, 1);
        world.shuffle(&mut random);
        world
    }

    fn shape(size: usize, each: usize, rows: usize) -> Self {
        let mut random = Random(2);
        let mut world = Self::default();
        world.fill(&mut random, size, each, rows);
        world.shuffle(&mut random);
        world
    }
}

// Changes.

struct Case {
    name: String,
    /// (customer id, old order, new order)
    orders: Vec<(Id, Order, Order)>,
    /// (customer id, old region, new region)
    customers: Vec<(Id, Id, Id)>,
}

struct Deltas {
    orders: Batch<(Id, Order)>,
    customers: Batch<(Id, Id)>,
}

impl Case {
    fn order(world: &World, name: &str, count: usize) -> Self {
        // One order per customer as far as the customers go.
        let mut seen = std::collections::BTreeSet::new();
        let small: std::collections::BTreeSet<&Id> = world
            .small
            .iter()
            .map(|&at| &world.customers.get(at).unwrap().0)
            .collect();
        let orders = world
            .orders
            .iter()
            .filter(|(customer, _)| small.contains(customer) && seen.insert(customer.clone()))
            .take(count)
            .map(|(customer, old)| {
                let new = Order {
                    amount: old.amount.saturating_add(501) % 1000,
                    ..old.clone()
                };
                (customer.clone(), old.clone(), new)
            })
            .collect::<Vec<_>>();
        assert_eq!(orders.len(), count);
        Self {
            name: name.to_owned(),
            orders,
            customers: Vec::new(),
        }
    }

    fn customer(world: &World, name: String, at: usize) -> Self {
        let (id, old) = world.customers.get(at).unwrap().clone();
        let new: Id = if old.as_ref() == "moved" {
            "other".into()
        } else {
            "moved".into()
        };
        Self {
            name,
            orders: Vec::new(),
            customers: vec![(id, old, new)],
        }
    }

    fn deltas(&self, direction: usize) -> Deltas {
        let sign = if direction == 0 { 1 } else { -1 };
        let back: i64 = 0_i64.saturating_sub(sign);
        Deltas {
            orders: Batch::consolidate(self.orders.iter().flat_map(|(key, old, new)| {
                [
                    ((key.clone(), old.clone()), back),
                    ((key.clone(), new.clone()), sign),
                ]
            }))
            .unwrap(),
            customers: Batch::consolidate(self.customers.iter().flat_map(|(key, old, new)| {
                [
                    ((key.clone(), old.clone()), back),
                    ((key.clone(), new.clone()), sign),
                ]
            }))
            .unwrap(),
        }
    }
}

// The sink of the group case.

#[derive(Debug, Default, Clone)]
struct Sums(BTreeMap<Id, Sum>);

fn add(into: &mut BTreeMap<Id, Sum>, region: &Id, value: Sum) {
    let entry = match into.get_mut(region) {
        Some(entry) => entry,
        None => into.entry(region.clone()).or_default(),
    };
    entry.0 = entry.0.checked_add(value.0).unwrap();
    entry.1 = entry.1.checked_add(value.1).unwrap();
    entry.2 = entry.2.checked_add(value.2).unwrap();
}

fn times(value: Sum, weight: i128) -> Sum {
    (
        value.0.checked_mul(weight).unwrap(),
        value.1.checked_mul(weight).unwrap(),
        value.2.checked_mul(weight).unwrap(),
    )
}

fn row(amount: i64) -> Sum {
    let amount = i128::from(amount);
    (1, amount, amount.checked_abs().unwrap())
}

type Changed = Vec<(Id, Option<Sum>, Option<Sum>)>;

impl Sums {
    /// Checks counts and ranges only after the whole step.
    fn commit(&mut self, delta: BTreeMap<Id, Sum>) -> Changed {
        let mut changed = Vec::new();
        for (region, change) in delta {
            let old = self.0.get(&region).copied();
            let mut next = old.unwrap_or_default();
            next.0 = next.0.checked_add(change.0).unwrap();
            next.1 = next.1.checked_add(change.1).unwrap();
            next.2 = next.2.checked_add(change.2).unwrap();
            assert!(next.0 >= 0 && next.2 <= i128::from(i64::MAX));
            let new = (next.0 != 0).then_some(next);
            if old != new {
                match new {
                    Some(new) => self.0.insert(region.clone(), new),
                    None => self.0.remove(&region),
                };
                changed.push((region, old, new));
            }
        }
        changed
    }

    fn view(&self) -> View {
        self.0
            .iter()
            .map(|(region, sum)| {
                (
                    region.to_string(),
                    i64::try_from(sum.0).unwrap(),
                    i64::try_from(sum.1).unwrap(),
                )
            })
            .collect()
    }
}

type View = Vec<(String, i64, i64)>;

// Readers.

fn text(row: &rusqlite::Row<'_>, at: usize) -> Id {
    row.get_ref(at).unwrap().as_str().unwrap().into()
}

struct OrderRows<'a>(&'a Connection);

impl JoinSide<Id, Order, Error> for OrderRows<'_> {
    fn snapshot(&self) -> Snapshot {
        Snapshot::After
    }

    fn read(
        &mut self,
        key: &Id,
        push: &mut dyn FnMut(&Order, i64) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let mut query = self.0.prepare_cached(ORDERS_SQL).unwrap();
        let mut rows = query.query([key.as_ref()]).unwrap();
        while let Some(found) = rows.next().unwrap() {
            let order = Order {
                id: text(found, 0),
                amount: found.get(1).unwrap(),
                status: text(found, 2),
            };
            push(&order, 1)?;
        }
        Ok(())
    }
}

struct CustomerRows<'a>(&'a Connection);

impl JoinSide<Id, Id, Error> for CustomerRows<'_> {
    fn snapshot(&self) -> Snapshot {
        Snapshot::After
    }

    fn read(
        &mut self,
        key: &Id,
        push: &mut dyn FnMut(&Id, i64) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let mut query = self.0.prepare_cached(CUSTOMER_SQL).unwrap();
        let mut rows = query.query([key.as_ref()]).unwrap();
        while let Some(found) = rows.next().unwrap() {
            push(&text(found, 0), 1)?;
        }
        Ok(())
    }
}

/// Keys and rows read.
type Reads = Cell<(u64, u64)>;

struct Counted<'a, S>(&'a mut S, &'a Reads);

impl<K, R, S: JoinSide<K, R, Error>> JoinSide<K, R, Error> for Counted<'_, S> {
    fn snapshot(&self) -> Snapshot {
        self.0.snapshot()
    }

    fn read(
        &mut self,
        key: &K,
        push: &mut dyn FnMut(&R, i64) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let reads = self.1;
        let (keys, rows) = reads.get();
        reads.set((keys.saturating_add(1), rows));
        self.0.read(key, &mut |row, weight| {
            let (keys, rows) = reads.get();
            reads.set((keys, rows.saturating_add(1)));
            push(row, weight)
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sink {
    Plain,
    Group,
}

enum Output {
    Plain(Batch<Projected>),
    /// The output rows of the step, to drop outside the time.
    Group(#[expect(dead_code)] Changed),
}

/// `tree` collects the pairs before the sink.
fn sided(
    deltas: &Deltas,
    left: &mut impl JoinSide<Id, Order, Error>,
    right: &mut impl JoinSide<Id, Id, Error>,
    reads: &Reads,
    sink: Sink,
    tree: bool,
    sums: &mut Sums,
) -> Output {
    let mut left = Counted(left, reads);
    let mut right = Counted(right, reads);
    let mut plain = Batch::new();
    let mut group = BTreeMap::new();
    let mut into = |order: &Order, region: &Id, weight: i128| match sink {
        Sink::Plain => plain.add(
            (
                order.id.clone(),
                region.clone(),
                order.status.clone(),
                order.amount,
            ),
            i64::try_from(weight).unwrap(),
        ),
        Sink::Group => {
            add(&mut group, region, times(row(order.amount), weight));
            Ok(())
        }
    };
    if tree {
        let mut pairs = BTreeMap::<(Order, Id), i128>::new();
        join_sides(
            &deltas.orders,
            &deltas.customers,
            &mut left,
            &mut right,
            |order, region, weight| {
                let entry = pairs.entry((order.clone(), region.clone())).or_default();
                *entry = entry.checked_add(weight).unwrap();
                Ok::<_, Error>(())
            },
        )
        .unwrap();
        for ((order, region), weight) in &pairs {
            if *weight != 0 {
                into(order, region, *weight).unwrap();
            }
        }
    } else {
        join_sides(
            &deltas.orders,
            &deltas.customers,
            &mut left,
            &mut right,
            |order, region, weight| into(order, region, weight),
        )
        .unwrap();
    }
    match sink {
        Sink::Plain => Output::Plain(plain),
        Sink::Group => Output::Group(sums.commit(group)),
    }
}

// Form a.

struct Today {
    join: Join<Id, Order, Id>,
    group: Group<Id>,
    view: BTreeMap<Id, Totals>,
    split: [Vec<Time>; 3],
}

fn all_rows(world: &World) -> Deltas {
    Deltas {
        orders: Batch::consolidate(world.orders.iter().map(|row| (row.clone(), 1))).unwrap(),
        customers: Batch::consolidate(world.customers.iter().map(|row| (row.clone(), 1))).unwrap(),
    }
}

impl Today {
    fn seed(world: &World) -> Self {
        let mut today = Self {
            join: Join::new(),
            group: Group::new(),
            view: BTreeMap::new(),
            split: Default::default(),
        };
        let all = all_rows(world);
        today.group_step(&all);
        today
    }

    fn plain_step(&mut self, deltas: &Deltas) -> Batch<Projected> {
        let pairs = self
            .join
            .step_bounded(&deltas.orders, &deltas.customers, usize::MAX)
            .unwrap();
        pairs
            .filter_map(|(order, region)| {
                Ok(Some((
                    order.id.clone(),
                    region.clone(),
                    order.status.clone(),
                    order.amount,
                )))
            })
            .unwrap()
    }

    fn pairs(&mut self, deltas: &Deltas) -> Batch<(Order, Id)> {
        self.join
            .step_bounded(&deltas.orders, &deltas.customers, usize::MAX)
            .unwrap()
    }

    fn inputs(pairs: &Batch<(Order, Id)>) -> Batch<(Id, Option<i64>)> {
        pairs
            .filter_map(|(order, region)| Ok(Some((region.clone(), Some(order.amount)))))
            .unwrap()
    }

    fn publish(&mut self, output: &Batch<(Id, Totals)>) {
        for ((region, totals), weight) in output.iter() {
            if weight < 0 && self.view.get(region) == Some(totals) {
                self.view.remove(region);
            }
        }
        for ((region, totals), weight) in output.iter() {
            if weight > 0 {
                self.view.insert(region.clone(), *totals);
            }
        }
    }

    fn group_step(&mut self, deltas: &Deltas) {
        let pairs = self.pairs(deltas);
        let output = self.group.step(&Self::inputs(&pairs)).unwrap();
        self.publish(&output);
    }

    /// The same step with a time for each part, for a run of its own.
    fn split_step(&mut self, deltas: &Deltas) {
        let (pairs, join) = timed(|| self.pairs(deltas));
        let (inputs, batch) = timed(|| Self::inputs(&pairs));
        let (output, group) = timed(|| self.group.step(&inputs).unwrap());
        self.publish(&output);
        for (series, time) in self.split.iter_mut().zip([join, batch, group]) {
            series.push(time);
        }
    }

    fn view(&self) -> View {
        self.view
            .iter()
            .map(|(region, totals)| (region.to_string(), totals.count, totals.sum.unwrap()))
            .collect()
    }
}

// Form b.

struct Memory {
    orders: JoinIndex<Id, Order>,
    customers: JoinIndex<Id, Id>,
    sums: Sums,
}

impl Memory {
    fn seed(world: &World) -> Self {
        let mut memory = Self {
            orders: JoinIndex::new(),
            customers: JoinIndex::new(),
            sums: Sums::default(),
        };
        let all = all_rows(world);
        memory.step(&all, &Reads::default(), Sink::Group, false);
        memory
    }

    fn step(&mut self, deltas: &Deltas, reads: &Reads, sink: Sink, tree: bool) -> Output {
        let output = sided(
            deltas,
            &mut self.orders,
            &mut self.customers,
            reads,
            sink,
            tree,
            &mut self.sums,
        );
        self.orders.apply_delta(&deltas.orders).unwrap();
        self.customers.apply_delta(&deltas.customers).unwrap();
        output
    }
}

// Form e.

struct Partial {
    orders: JoinIndex<Id, Sum>,
    customers: JoinIndex<Id, Id>,
    sums: Sums,
}

impl Partial {
    fn seed(world: &World) -> Self {
        let mut partial = Self {
            orders: JoinIndex::new(),
            customers: JoinIndex::new(),
            sums: Sums::default(),
        };
        let all = all_rows(world);
        partial.step(&all, &Reads::default());
        partial
    }

    fn step(&mut self, deltas: &Deltas, reads: &Reads) -> Changed {
        let mut changes = BTreeMap::<&Id, Sum>::new();
        for ((key, order), weight) in deltas.orders.iter() {
            let change = times(row(order.amount), i128::from(weight));
            let entry = changes.entry(key).or_default();
            entry.0 = entry.0.checked_add(change.0).unwrap();
            entry.1 = entry.1.checked_add(change.1).unwrap();
            entry.2 = entry.2.checked_add(change.2).unwrap();
        }
        let mut replaced = Vec::new();
        for (key, change) in changes {
            let mut old = None;
            Counted(&mut self.orders, reads)
                .read(key, &mut |&sum: &Sum, _| {
                    old = Some(sum);
                    Ok(())
                })
                .unwrap();
            let mut next = old.unwrap_or_default();
            next.0 = next.0.checked_add(change.0).unwrap();
            next.1 = next.1.checked_add(change.1).unwrap();
            next.2 = next.2.checked_add(change.2).unwrap();
            replaced.extend(old.map(|old| ((key.clone(), old), -1)));
            if next.0 != 0 {
                replaced.push(((key.clone(), next), 1));
            }
        }
        let replaced = Batch::consolidate(replaced).unwrap();
        let mut group = BTreeMap::new();
        join_sides(
            &replaced,
            &deltas.customers,
            &mut Counted(&mut self.orders, reads),
            &mut Counted(&mut self.customers, reads),
            |&sum, region, weight| {
                add(&mut group, region, times(sum, weight));
                Ok::<_, Error>(())
            },
        )
        .unwrap();
        self.orders.apply_delta(&replaced).unwrap();
        self.customers.apply_delta(&deltas.customers).unwrap();
        self.sums.commit(group)
    }
}

// Form e2: sums are linear, so the step adds differences in place.

struct Linear {
    orders: BTreeMap<Id, Sum>,
    customers: JoinIndex<Id, Id>,
    sums: Sums,
}

impl Linear {
    fn seed(world: &World) -> Self {
        let mut linear = Self {
            orders: BTreeMap::new(),
            customers: JoinIndex::new(),
            sums: Sums::default(),
        };
        linear.step(&all_rows(world), &Reads::default());
        linear
    }

    /// The change is dP x R_old + P_new x dR.
    fn step(&mut self, deltas: &Deltas, reads: &Reads) -> Changed {
        let mut group = BTreeMap::new();
        let mut rows = deltas.orders.iter().peekable();
        while let Some(((key, order), weight)) = rows.next() {
            let mut change = times(row(order.amount), i128::from(weight));
            while let Some(((_, order), weight)) = rows.next_if(|((next, _), _)| next == key) {
                let more = times(row(order.amount), i128::from(weight));
                change.0 = change.0.checked_add(more.0).unwrap();
                change.1 = change.1.checked_add(more.1).unwrap();
                change.2 = change.2.checked_add(more.2).unwrap();
            }
            Counted(&mut self.customers, reads)
                .read(key, &mut |region: &Id, weight| {
                    add(&mut group, region, times(change, i128::from(weight)));
                    Ok(())
                })
                .unwrap();
            if let Some(entry) = self.orders.get_mut(key) {
                entry.0 = entry.0.checked_add(change.0).unwrap();
                entry.1 = entry.1.checked_add(change.1).unwrap();
                entry.2 = entry.2.checked_add(change.2).unwrap();
                if entry.0 == 0 {
                    self.orders.remove(key);
                }
            } else if change.0 != 0 {
                self.orders.insert(key.clone(), change);
            }
        }
        for ((key, region), weight) in deltas.customers.iter() {
            if let Some(&entry) = self.orders.get(key) {
                add(&mut group, region, times(entry, i128::from(weight)));
            }
        }
        self.customers.apply_delta(&deltas.customers).unwrap();
        self.sums.commit(group)
    }
}

/// Times b, e and e2 in turn in each sample, so that noise falls on all three.
/// A sample is `steps` steps, a change and its reverse in turn.
fn interleaved(
    memory: &mut Memory,
    partial: &mut Partial,
    linear: &mut Linear,
    deltas: &[Deltas; 2],
    steps: usize,
) -> [Stats; 3] {
    let mut series: [Vec<Time>; 3] = Default::default();
    let reads = Reads::default();
    for sample in 0..=200_usize {
        for turn in 0..3 {
            let form = sample.saturating_add(turn) % 3;
            let each = deltas.iter().cycle().take(steps);
            let ((), time) = match form {
                0 => timed(|| {
                    each.for_each(|deltas| {
                        drop(memory.step(deltas, &reads, Sink::Group, false));
                    });
                }),
                1 => timed(|| each.for_each(|deltas| drop(partial.step(deltas, &reads)))),
                _ => timed(|| each.for_each(|deltas| drop(linear.step(deltas, &reads)))),
            };
            // The first sample is the warm-up.
            if sample > 0 {
                let steps = u32::try_from(steps).unwrap();
                series.get_mut(form).unwrap().push(Time {
                    cpu: time.cpu.checked_div(steps).unwrap(),
                    wall: time.wall.checked_div(steps).unwrap(),
                });
            }
        }
    }
    assert_eq!(memory.sums.view(), partial.sums.view());
    assert_eq!(memory.sums.view(), linear.sums.view());
    series.map(|times| Stats::of(&times))
}

// Retained bytes, computed from the content: no B-tree node slack.

fn heap(text: &Id) -> usize {
    text.len().saturating_add(16)
}

fn index_bytes<R>(rows: impl Iterator<Item = (Id, R)>, row_heap: impl Fn(&R) -> usize) -> usize {
    let mut keys = std::collections::BTreeSet::new();
    let mut bytes = 0_usize;
    for (key, row) in rows {
        bytes = bytes
            .saturating_add(size_of::<(R, i64)>())
            .saturating_add(row_heap(&row));
        if keys.insert(key.clone()) {
            bytes = bytes
                .saturating_add(size_of::<(Id, BTreeMap<R, i64>)>())
                .saturating_add(heap(&key));
        }
    }
    bytes
}

fn join_bytes(world: &World) -> usize {
    let orders = index_bytes(world.orders.iter().cloned(), |order| {
        heap(&order.id).saturating_add(heap(&order.status))
    });
    orders.saturating_add(index_bytes(world.customers.iter().cloned(), heap))
}

fn partial_bytes(world: &World) -> usize {
    let mut keys = std::collections::BTreeSet::new();
    let partial = index_bytes(
        world
            .orders
            .iter()
            .filter(|(key, _)| keys.insert(key.clone()))
            .map(|(key, _)| (key.clone(), Sum::default())),
        |_| 0,
    );
    partial.saturating_add(index_bytes(world.customers.iter().cloned(), heap))
}

const SUMS_BYTES: usize = 5 * (size_of::<(Id, Sum)>() + 24);

// The plan of production.

fn specs() -> [SourceSpec; 2] {
    let spec = |name: &str, columns: [(&str, Kind); 3], extra: Option<(&str, Kind)>| SourceSpec {
        name: name.to_owned(),
        primary_key: 0,
        columns: columns
            .into_iter()
            .chain(extra)
            .map(|(name, kind)| ColumnSpec {
                name: name.to_owned(),
                kind,
                nullable: false,
            })
            .collect(),
    };
    [
        spec(
            "sales.order",
            [
                ("id", Kind::Text),
                ("customerId", Kind::Text),
                ("amountCents", Kind::Integer),
            ],
            Some(("status", Kind::Text)),
        ),
        spec(
            "sales.customer",
            [
                ("id", Kind::Text),
                ("region", Kind::Text),
                ("name", Kind::Text),
            ],
            None,
        ),
    ]
}

fn raised() -> Limits {
    Limits {
        input_rows: 10_000_000,
        retained_bytes: 64 << 30,
        scratch_bytes: 64 << 30,
        max_pairs: 10_000_000,
        result_rows: 10_000_000,
        result_cells: 100_000_000,
        result_bytes: 64 << 30,
    }
}

fn owned(text: &str) -> Value {
    Value::Text(text.into())
}

fn order_change(inputs: &[Source], customer: &Id, order: &Order) -> Change {
    let (slot, input) = inputs
        .iter()
        .enumerate()
        .find(|(_, input)| input.schema == 0)
        .unwrap();
    let row = input
        .required
        .iter()
        .map(|&column| match column {
            0 => owned(&order.id),
            1 => owned(customer),
            2 => Value::Integer(order.amount),
            _ => owned(&order.status),
        })
        .collect();
    Change {
        source: slot,
        id: order.id.as_ref().into(),
        current: Some(row),
    }
}

fn customer_change(inputs: &[Source], id: &Id, region: &Id) -> Change {
    let (slot, input) = inputs
        .iter()
        .enumerate()
        .find(|(_, input)| input.schema == 1)
        .unwrap();
    let row = input
        .required
        .iter()
        .map(|&column| match column {
            0 => owned(id),
            1 => owned(region),
            _ => owned("name"),
        })
        .collect();
    Change {
        source: slot,
        id: id.as_ref().into(),
        current: Some(row),
    }
}

fn plan_seed(world: &World, sql: &str, limits: Limits) -> Result<(Vec<Source>, Live), Error> {
    let plan = Executable::compile(sql, &[], &specs(), limits).unwrap();
    let inputs = plan.inputs().to_vec();
    let orders = world
        .orders
        .iter()
        .map(|(customer, order)| Ok(order_change(&inputs, customer, order)));
    let customers = world
        .customers
        .iter()
        .map(|(id, region)| Ok(customer_change(&inputs, id, region)));
    let live = plan.seed(orders.chain(customers))?;
    Ok((inputs, live))
}

fn plan_changes(inputs: &[Source], case: &Case, direction: usize) -> Vec<Result<Change, Error>> {
    let orders = case.orders.iter().map(|(customer, old, new)| {
        let order = if direction == 0 { new } else { old };
        Ok(order_change(inputs, customer, order))
    });
    let customers = case.customers.iter().map(|(id, old, new)| {
        let region = if direction == 0 { new } else { old };
        Ok(customer_change(inputs, id, region))
    });
    orders.chain(customers).collect()
}

struct Plan {
    inputs: Vec<Source>,
    live: Option<Live>,
    changes: Vec<Result<Change, Error>>,
}

impl Plan {
    fn view(&self) -> View {
        self.live
            .as_ref()
            .unwrap()
            .rows()
            .map(|(_, row)| {
                let mut values = row.iter();
                match (values.next(), values.next(), values.next()) {
                    (
                        Some(Value::Text(region)),
                        Some(&Value::Integer(n)),
                        Some(&Value::Integer(cents)),
                    ) => (region.to_string(), n, cents),
                    other => panic!("a group row: {other:?}"),
                }
            })
            .collect()
    }

    fn measure(&mut self, case: &Case, check: impl FnOnce(&Self)) -> Stats {
        measure(
            self,
            |plan, direction| plan.changes = plan_changes(&plan.inputs, case, direction),
            |plan, _| {
                let changes = std::mem::take(&mut plan.changes);
                let (live, edits) = plan.live.take().unwrap().step(changes).unwrap();
                plan.live = Some(live);
                edits
            },
            |plan, _| check(plan),
        )
    }
}

// SQLite.

struct Directory(PathBuf);

impl Drop for Directory {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.0));
    }
}

fn database(world: &World) -> (Directory, Connection) {
    let name = format!("ko-ivm-sides-{}", ko_sys::entropy::hex(8).unwrap());
    let directory = Directory(std::env::temp_dir().join(name));
    std::fs::create_dir(&directory.0).unwrap();
    let db = Connection::open(directory.0.join("db")).unwrap();
    db.execute_batch(
        r#"PRAGMA journal_mode = WAL;
           PRAGMA cache_size = -65536;
           CREATE TABLE customer(id TEXT PRIMARY KEY, region TEXT NOT NULL, name TEXT NOT NULL) STRICT;
           CREATE TABLE "order"(id TEXT PRIMARY KEY, customerId TEXT NOT NULL, amountCents INTEGER NOT NULL, status TEXT NOT NULL) STRICT;
           BEGIN"#,
    )
    .unwrap();
    {
        let mut insert = db
            .prepare("INSERT INTO customer VALUES (?1, ?2, ?3)")
            .unwrap();
        for (n, (id, region)) in world.customers.iter().enumerate() {
            let name = format!("name {n}");
            insert
                .execute(params![id.as_ref(), region.as_ref(), name])
                .unwrap();
        }
        let mut insert = db
            .prepare(r#"INSERT INTO "order" VALUES (?1, ?2, ?3, ?4)"#)
            .unwrap();
        for (n, (customer, order)) in world.orders.iter().enumerate() {
            insert
                .execute(params![
                    order.id.as_ref(),
                    customer.as_ref(),
                    order.amount,
                    order.status.as_ref()
                ])
                .unwrap();
            if n % 100_000 == 0 {
                say!("# inserted {n}");
            }
        }
    }
    db.execute_batch("COMMIT").unwrap();
    (directory, db)
}

fn report_database(directory: &Directory, db: &Connection, label: &str) {
    db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
        .unwrap();
    let bytes = std::fs::metadata(directory.0.join("db")).unwrap().len();
    let pragma = |name: &str| -> i64 {
        db.query_row(&format!("PRAGMA {name}"), [], |row| row.get(0))
            .unwrap()
    };
    let mut query = db
        .prepare(&format!("EXPLAIN QUERY PLAN {ORDERS_SQL}"))
        .unwrap();
    let plan: String = query.query_row(["x"], |row| row.get(3)).unwrap();
    say!(
        "database index={label} bytes={bytes} cache_size={} synchronous={} read_plan={plan:?}",
        pragma("cache_size"),
        pragma("synchronous")
    );
}

fn commit(db: &Connection, case: &Case, direction: usize) {
    db.execute_batch("BEGIN").unwrap();
    for (_, old, new) in &case.orders {
        let order = if direction == 0 { new } else { old };
        db.prepare_cached(r#"UPDATE "order" SET amountCents = ?1 WHERE id = ?2"#)
            .unwrap()
            .execute(params![order.amount, order.id.as_ref()])
            .unwrap();
    }
    for (id, old, new) in &case.customers {
        let region = if direction == 0 { new } else { old };
        db.prepare_cached("UPDATE customer SET region = ?1 WHERE id = ?2")
            .unwrap()
            .execute(params![region.as_ref(), id.as_ref()])
            .unwrap();
    }
    db.execute_batch("COMMIT").unwrap();
}

/// Commits of inserted, deleted and moved orders. Each leaves the database as
/// it was.
fn writes_of_keys(db: &Connection, world: &World, size: usize, index: &str) {
    let mut random = Random(9);
    let mut seen = std::collections::BTreeSet::new();
    let customers: std::collections::BTreeSet<&Id> = world
        .small
        .iter()
        .map(|&at| &world.customers.get(at).unwrap().0)
        .collect();
    let chosen: Vec<_> = world
        .orders
        .iter()
        .filter(|(customer, _)| customers.contains(customer) && seen.insert(customer.clone()))
        .take(513)
        .collect();
    for count in [1, 512] {
        let inserted: Vec<_> = chosen
            .iter()
            .take(count)
            .map(|(customer, order)| (random.uuid(), customer.clone(), order.clone()))
            .collect();
        let insert = || {
            db.execute_batch("BEGIN").unwrap();
            let mut statement = db
                .prepare_cached(r#"INSERT INTO "order" VALUES (?1, ?2, ?3, ?4)"#)
                .unwrap();
            for (id, customer, order) in &inserted {
                statement
                    .execute(params![
                        id.as_ref(),
                        customer.as_ref(),
                        order.amount,
                        order.status.as_ref()
                    ])
                    .unwrap();
            }
            db.execute_batch("COMMIT").unwrap();
        };
        let delete = || {
            db.execute_batch("BEGIN").unwrap();
            let mut statement = db
                .prepare_cached(r#"DELETE FROM "order" WHERE id = ?1"#)
                .unwrap();
            for (id, ..) in &inserted {
                statement.execute([id.as_ref()]).unwrap();
            }
            db.execute_batch("COMMIT").unwrap();
        };
        // Each order goes to the customer of the next one, then back.
        let relocate = |back: bool| {
            db.execute_batch("BEGIN").unwrap();
            let mut statement = db
                .prepare_cached(r#"UPDATE "order" SET customerId = ?1 WHERE id = ?2"#)
                .unwrap();
            for (at, (customer, order)) in chosen.iter().take(count).enumerate() {
                let (other, _) = chosen.get(at.saturating_add(1)).unwrap();
                let target = if back { customer } else { other };
                statement
                    .execute(params![target.as_ref(), order.id.as_ref()])
                    .unwrap();
            }
            db.execute_batch("COMMIT").unwrap();
        };
        let mut series: [Vec<Time>; 3] = Default::default();
        let [inserts, deletes, moves] = &mut series;
        for sample in 0..=30 {
            let ((), a) = timed(insert);
            let ((), b) = timed(delete);
            let ((), c) = timed(|| relocate(sample % 2 == 1));
            if sample > 0 {
                inserts.push(a);
                deletes.push(b);
                moves.push(c);
            }
        }
        relocate(true);
        for (name, times) in ["insert", "delete", "move"].into_iter().zip(&series) {
            say!(
                "write size={size} case={name}-{count} index={index} {}",
                Stats::of(times)
            );
        }
    }
}

fn sql_plain(db: &Connection) -> Batch<Projected> {
    let mut query = db.prepare(PLAIN_SQL).unwrap();
    let rows = query
        .query_map([], |row| {
            Ok((text(row, 0), text(row, 1), text(row, 2), row.get(3)?))
        })
        .unwrap()
        .map(|row| (row.unwrap(), 1));
    Batch::consolidate(rows).unwrap()
}

fn sql_group(db: &Connection) -> View {
    let mut query = db.prepare_cached(GROUP_SQL).unwrap();
    query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// Reads all rows and keeps none.
fn requery(db: &Connection, sql: &str) -> u64 {
    let mut query = db.prepare_cached(sql).unwrap();
    let columns = query.column_count();
    let mut rows = query.query([]).unwrap();
    let mut count = 0_u64;
    while let Some(row) = rows.next().unwrap() {
        for column in 0..columns {
            black_box(row.get_ref(column).unwrap());
        }
        count = count.saturating_add(1);
    }
    count
}

struct Expected {
    plain: Batch<Projected>,
    group: View,
}

fn cases(world: &World) -> Vec<Case> {
    let mut cases = vec![
        Case::order(world, "one-order", 1),
        Case::order(world, "512-orders", 512),
        Case::customer(
            world,
            "customer-5".to_owned(),
            *world.small.first().unwrap(),
        ),
    ];
    cases.extend(
        world
            .hot
            .iter()
            .map(|&(count, at)| Case::customer(world, format!("customer-{count}"), at)),
    );
    cases
}

fn hot_orders(case: &Case) -> Option<usize> {
    let count = case.name.strip_prefix("customer-")?;
    count.parse().ok()
}

#[test]
#[ignore = "release benchmark"]
fn release_sides_benchmark() {
    let size = size(10_000);
    let world = World::sales(size);
    say!(
        "fixture size={size} orders={} customers={}",
        world.orders.len(),
        world.customers.len()
    );
    let cases = cases(&world);
    let (directory, db) = database(&world);
    let writes = |label: &str| {
        if runs("writes") {
            writes_of_keys(&db, &world, size, label);
        }
        for case in cases.iter().filter(|_| runs("updates")) {
            let stats = measure(
                &mut (),
                |(), _| (),
                |(), direction| commit(&db, case, direction),
                |(), ()| (),
            );
            say!("write size={size} case={} index={label} {stats}", case.name);
        }
    };
    report_database(&directory, &db, "none");
    writes("none");
    db.execute_batch(r#"CREATE INDEX order_customer ON "order"(customerId)"#)
        .unwrap();
    report_database(&directory, &db, "plain");
    writes("plain");

    let before = sql_plain(&db);
    let expected: Vec<_> = cases
        .iter()
        .map(|case| {
            commit(&db, case, 0);
            let after = sql_plain(&db);
            let group = sql_group(&db);
            commit(&db, case, 1);
            let plain = Batch::consolidate(
                before
                    .iter()
                    .map(|(row, weight)| (row.clone(), 0_i64.saturating_sub(weight)))
                    .chain(after.iter().map(|(row, weight)| (row.clone(), weight))),
            )
            .unwrap();
            say!("# expected {} rows={}", case.name, plain.iter().count());
            Expected { plain, group }
        })
        .collect();
    drop(before);
    let base = sql_group(&db);

    let report = |case: &Case, sink: Sink, form: &str, stats: &Stats, reads: (u64, u64), bytes| {
        let per_order = hot_orders(case).map_or(String::new(), |orders| {
            let [cpu, _] = stats.cpu;
            format!(" ns_per_order={:.0}", cpu * 1e3 / orders as f64)
        });
        say!(
            "step size={size} case={} sink={sink:?} form={form} {stats} keys={} rows={} bytes={bytes}{per_order}",
            case.name,
            reads.0,
            reads.1
        );
    };

    // Form a.
    let (mut today, time) = timed(|| Today::seed(&world));
    say!(
        "seed size={size} form=a cpu_ms={:.1} wall_ms={:.1} bytes={}",
        time.cpu.as_secs_f64() * 1e3,
        time.wall.as_secs_f64() * 1e3,
        join_bytes(&world)
    );
    assert_eq!(today.view(), base);
    for (case, expected) in cases.iter().zip(&expected).filter(|_| runs("a")) {
        let deltas = [case.deltas(0), case.deltas(1)];
        let pairs = u64::try_from(if case.orders.is_empty() {
            expected.plain.iter().count() / 2
        } else {
            case.orders.len().saturating_mul(2)
        })
        .unwrap();
        let keys = u64::try_from(case.orders.len().saturating_add(case.customers.len())).unwrap();
        if runs("a-plain") {
            let stats = measure(
                &mut today,
                |_, _| (),
                |today, direction| today.plain_step(deltas.get(direction).unwrap()),
                |_, output| assert_eq!(output, expected.plain),
            );
            report(
                case,
                Sink::Plain,
                "a",
                &stats,
                (keys, pairs),
                join_bytes(&world),
            );
        }
        let stats = measure(
            &mut today,
            |_, _| (),
            |today, direction| today.group_step(deltas.get(direction).unwrap()),
            |today, ()| assert_eq!(today.view(), expected.group),
        );
        report(
            case,
            Sink::Group,
            "a",
            &stats,
            (keys, pairs),
            join_bytes(&world),
        );
        today.split = Default::default();
        measure(
            &mut today,
            |_, _| (),
            |today, direction| today.split_step(deltas.get(direction).unwrap()),
            |_, ()| (),
        );
        let [join, batch, group] = &today.split;
        for (part, series) in [
            ("join-tree", join),
            ("input-batch", batch),
            ("group", group),
        ] {
            // The first two are the warm-up.
            let stats = Stats::of(series.get(2..).unwrap());
            say!("split size={size} case={} part={part} {stats}", case.name);
        }
    }
    drop(today);

    // Form b.
    let (mut memory, time) = timed(|| Memory::seed(&world));
    say!(
        "seed size={size} form=b cpu_ms={:.1} wall_ms={:.1} bytes={}",
        time.cpu.as_secs_f64() * 1e3,
        time.wall.as_secs_f64() * 1e3,
        join_bytes(&world).saturating_add(SUMS_BYTES)
    );
    assert_eq!(memory.sums.view(), base);
    for (case, expected) in cases.iter().zip(&expected).filter(|_| runs("b")) {
        let deltas = [case.deltas(0), case.deltas(1)];
        for (sink, tree, form) in [
            (Sink::Group, false, "b-stream"),
            (Sink::Group, true, "b-tree"),
            (Sink::Plain, false, "b-stream"),
            (Sink::Plain, true, "b-tree"),
        ] {
            let reads = Reads::default();
            let mut seen = (0, 0);
            let stats = measure(
                &mut memory,
                |_, _| reads.set((0, 0)),
                |memory, direction| memory.step(deltas.get(direction).unwrap(), &reads, sink, tree),
                |memory, output| {
                    seen = reads.get();
                    match output {
                        Output::Plain(output) => assert_eq!(output, expected.plain),
                        Output::Group(_) => assert_eq!(memory.sums.view(), expected.group),
                    }
                },
            );
            let bytes = join_bytes(&world);
            report(case, sink, form, &stats, seen, bytes);
        }
    }
    drop(memory);

    // Form e.
    let (mut partial, time) = timed(|| Partial::seed(&world));
    say!(
        "seed size={size} form=e cpu_ms={:.1} wall_ms={:.1} bytes={}",
        time.cpu.as_secs_f64() * 1e3,
        time.wall.as_secs_f64() * 1e3,
        partial_bytes(&world).saturating_add(SUMS_BYTES)
    );
    assert_eq!(partial.sums.view(), base);
    for (case, expected) in cases.iter().zip(&expected).filter(|_| runs("e")) {
        let deltas = [case.deltas(0), case.deltas(1)];
        let reads = Reads::default();
        let mut seen = (0, 0);
        let stats = measure(
            &mut partial,
            |_, _| reads.set((0, 0)),
            |partial, direction| partial.step(deltas.get(direction).unwrap(), &reads),
            |partial, _| {
                seen = reads.get();
                assert_eq!(partial.sums.view(), expected.group);
            },
        );
        let bytes = partial_bytes(&world).saturating_add(SUMS_BYTES);
        report(case, Sink::Group, "e", &stats, seen, bytes);
    }
    drop(partial);

    // Form e2.
    let (mut linear, time) = timed(|| Linear::seed(&world));
    say!(
        "seed size={size} form=e2 cpu_ms={:.1} wall_ms={:.1} bytes={}",
        time.cpu.as_secs_f64() * 1e3,
        time.wall.as_secs_f64() * 1e3,
        partial_bytes(&world).saturating_add(SUMS_BYTES)
    );
    assert_eq!(linear.sums.view(), base);
    for (case, expected) in cases.iter().zip(&expected).filter(|_| runs("e2")) {
        let deltas = [case.deltas(0), case.deltas(1)];
        let reads = Reads::default();
        let mut seen = (0, 0);
        let stats = measure(
            &mut linear,
            |_, _| reads.set((0, 0)),
            |linear, direction| linear.step(deltas.get(direction).unwrap(), &reads),
            |linear, _| {
                seen = reads.get();
                assert_eq!(linear.sums.view(), expected.group);
            },
        );
        let bytes = partial_bytes(&world).saturating_add(SUMS_BYTES);
        report(case, Sink::Group, "e2", &stats, seen, bytes);
    }

    if runs("interleaved") {
        let mut memory = Memory::seed(&world);
        let mut partial = Partial::seed(&world);
        for (case, steps) in cases.iter().zip([100, 2]) {
            let deltas = [case.deltas(0), case.deltas(1)];
            let stats = interleaved(&mut memory, &mut partial, &mut linear, &deltas, steps);
            for (form, stats) in ["b", "e", "e2"].into_iter().zip(&stats) {
                say!(
                    "interleaved size={size} shape=main case={} form={form} {stats}",
                    case.name
                );
            }
        }
    }
    drop(linear);

    // The full plan step.
    if runs("plan") {
        let (plan, time) = timed(|| plan_seed(&world, PLAN_GROUP_SQL, raised()).unwrap());
        let (inputs, live) = plan;
        say!(
            "seed size={size} form=plan cpu_ms={:.1} wall_ms={:.1} bytes={}",
            time.cpu.as_secs_f64() * 1e3,
            time.wall.as_secs_f64() * 1e3,
            live.retained_bytes()
        );
        let mut plan = Plan {
            inputs,
            live: Some(live),
            changes: Vec::new(),
        };
        for (case, expected) in cases.iter().zip(&expected) {
            let stats = plan.measure(case, |plan| assert_eq!(plan.view(), expected.group));
            let bytes = plan.live.as_ref().unwrap().retained_bytes();
            report(case, Sink::Group, "plan", &stats, (0, 0), bytes);
        }
        drop(plan);
    }

    let lookups = |label: &str| {
        for (case, expected) in cases.iter().zip(&expected).filter(|_| runs(label)) {
            let deltas = [case.deltas(0), case.deltas(1)];
            for (sink, tree, form) in [
                (Sink::Group, false, "stream"),
                (Sink::Group, true, "tree"),
                (Sink::Plain, false, "stream"),
                (Sink::Plain, true, "tree"),
            ] {
                let form = format!("{label}-{form}");
                let mut sums = Sums::default();
                let seed = base
                    .iter()
                    .map(|(region, n, cents)| {
                        let sum = i128::from(*cents);
                        (region.as_str().into(), (i128::from(*n), sum, sum))
                    })
                    .collect();
                sums.commit(seed);
                let reads = Reads::default();
                let mut seen = (0, 0);
                let stats = measure(
                    &mut sums,
                    |_, direction| {
                        commit(&db, case, direction);
                        reads.set((0, 0));
                    },
                    |sums, direction| {
                        // One read transaction for the whole step.
                        db.prepare_cached("BEGIN").unwrap().execute([]).unwrap();
                        let output = sided(
                            deltas.get(direction).unwrap(),
                            &mut OrderRows(&db),
                            &mut CustomerRows(&db),
                            &reads,
                            sink,
                            tree,
                            sums,
                        );
                        db.prepare_cached("COMMIT").unwrap().execute([]).unwrap();
                        output
                    },
                    |sums, output| {
                        seen = reads.get();
                        match output {
                            Output::Plain(output) => assert_eq!(output, expected.plain),
                            Output::Group(_) => assert_eq!(sums.view(), expected.group),
                        }
                    },
                );
                let bytes = if sink == Sink::Group { SUMS_BYTES } else { 0 };
                report(case, sink, &form, &stats, seen, bytes);
            }
        }
    };
    lookups("c");

    for (case, expected) in cases.iter().zip(&expected).filter(|_| runs("f")) {
        for (sink, sql) in [(Sink::Group, GROUP_SQL), (Sink::Plain, PLAIN_SQL)] {
            let mut count = 0;
            let stats = measure(
                &mut (),
                |(), direction| commit(&db, case, direction),
                |(), _| requery(&db, sql),
                |(), rows| {
                    count = rows;
                    if sink == Sink::Group {
                        assert_eq!(sql_group(&db), expected.group);
                    }
                },
            );
            report(case, sink, "f", &stats, (0, count), 0);
        }
    }

    db.execute_batch(
        r#"DROP INDEX order_customer;
           CREATE INDEX order_covering ON "order"(customerId, amountCents, status, id)"#,
    )
    .unwrap();
    report_database(&directory, &db, "covering");
    writes("covering");
    lookups("d");
}

/// The data of the benchmark of `ivm_plan`: a tenth of the orders belongs to
/// one customer, and there is one customer per ten orders.
fn tenth(orders: usize) -> World {
    let customers = (orders / 10).max(1);
    let mut world = World::default();
    for n in 0..customers {
        let region = if n == 0 {
            "east".into()
        } else {
            pick(&REGIONS, n)
        };
        world.customers.push((format!("c{n:05}").into(), region));
    }
    for n in 0..orders {
        let customer = if n % 10 == 0 {
            0
        } else {
            n.checked_rem(customers).unwrap()
        };
        let order = Order {
            id: format!("o{n:06}").into(),
            amount: i64::try_from(n.saturating_mul(7919) % 1000).unwrap(),
            status: pick(&STATUSES, n),
        };
        world.orders.push((format!("c{customer:05}").into(), order));
    }
    world.hot.push((orders / 10, 0));
    world
}

fn hot_case(world: &World) -> Case {
    let (id, old) = world.customers.first().unwrap().clone();
    Case {
        name: "hot".to_owned(),
        orders: Vec::new(),
        customers: vec![(id, old, "west".into())],
    }
}

/// The step of customer-orders in parts, from the public operators.
struct Book {
    join: Join<Id, Order, Id>,
    ordered: Ordered<Id, (u64, Rc<[Value]>)>,
    next: u64,
    split: [Vec<Time>; 4],
}

impl Book {
    fn step(&mut self, deltas: &Deltas) -> (usize, usize) {
        let (pairs, join) = timed(|| {
            self.join
                .step_bounded(&deltas.orders, &deltas.customers, usize::MAX)
                .unwrap()
        });
        let (mut remove, project) = (Vec::new(), Instant::now());
        let cpu = thread_cpu_time();
        let changes = {
            let rows = pairs.iter().map(|((order, region), weight)| {
                let row: Rc<[Value]> = Rc::from([
                    Value::Text(order.id.clone()),
                    Value::Text(region.clone()),
                    Value::Text(order.status.clone()),
                    Value::Integer(order.amount),
                ]);
                let key = if weight < 0 {
                    let key = self.ordered.get(&order.id).unwrap().0;
                    remove.push(key);
                    key
                } else {
                    self.next = self.next.saturating_add(1);
                    self.next
                };
                ((order.id.clone(), (key, row)), weight)
            });
            Batch::consolidate(rows).unwrap()
        };
        let project = Time {
            cpu: thread_cpu_time().saturating_sub(cpu),
            wall: project.elapsed(),
        };
        let ((), ordered) = timed(|| self.ordered.step(&changes).unwrap());
        let (put, edits) = timed(|| {
            changes
                .iter()
                .filter(|(_, weight)| *weight == 1)
                .map(|((id, (key, row)), _)| {
                    let after = self.ordered.predecessor(id).map(|(_, (key, _))| *key);
                    (*key, after, row.clone())
                })
                .collect::<Vec<_>>()
        });
        for (series, time) in self.split.iter_mut().zip([join, project, ordered, edits]) {
            series.push(time);
        }
        (remove.len(), put.len())
    }
}

fn refuses(world: &World, case: Option<&Case>) -> Option<Error> {
    let (inputs, live) = match plan_seed(world, PLAN_GROUP_SQL, Limits::default()) {
        Ok(seeded) => seeded,
        Err(error) => return Some(error),
    };
    let case = case?;
    live.step(plan_changes(&inputs, case, 0)).err()
}

/// The largest value in `low..high` that `accepts`.
fn last(mut low: usize, mut high: usize, accepts: impl Fn(usize) -> bool) -> usize {
    while high.saturating_sub(low) > 1 {
        let middle = low.midpoint(high);
        say!("# probe {middle}");
        if accepts(middle) {
            low = middle;
        } else {
            high = middle;
        }
    }
    low
}

#[test]
#[ignore = "release benchmark"]
fn release_hot_tenth_benchmark() {
    let size = size(10_000);
    let world = tenth(size);
    let case = hot_case(&world);
    let deltas = [case.deltas(0), case.deltas(1)];
    let line = |sink: Sink, form: &str, stats: &Stats| {
        say!("tenth size={size} sink={sink:?} form={form} {stats}");
    };
    for (sink, sql) in [(Sink::Plain, PLAN_PLAIN_SQL), (Sink::Group, PLAN_GROUP_SQL)] {
        let (inputs, live) = plan_seed(&world, sql, raised()).unwrap();
        let mut plan = Plan {
            inputs,
            live: Some(live),
            changes: Vec::new(),
        };
        line(sink, "plan", &plan.measure(&case, |_| ()));
    }
    let mut today = Today::seed(&world);
    line(
        Sink::Plain,
        "a",
        &measure(
            &mut today,
            |_, _| (),
            |today, direction| today.plain_step(deltas.get(direction).unwrap()),
            |_, _| (),
        ),
    );
    line(
        Sink::Group,
        "a",
        &measure(
            &mut today,
            |_, _| (),
            |today, direction| today.group_step(deltas.get(direction).unwrap()),
            |_, ()| (),
        ),
    );
    drop(today);
    let mut memory = Memory::seed(&world);
    for (sink, tree, form) in [
        (Sink::Group, false, "b-stream"),
        (Sink::Group, true, "b-tree"),
        (Sink::Plain, false, "b-stream"),
        (Sink::Plain, true, "b-tree"),
    ] {
        let stats = measure(
            &mut memory,
            |_, _| (),
            |memory, direction| {
                memory.step(
                    deltas.get(direction).unwrap(),
                    &Reads::default(),
                    sink,
                    tree,
                )
            },
            |_, _| (),
        );
        line(sink, form, &stats);
    }
    drop(memory);
    let mut partial = Partial::seed(&world);
    let stats = measure(
        &mut partial,
        |_, _| (),
        |partial, direction| partial.step(deltas.get(direction).unwrap(), &Reads::default()),
        |_, _| (),
    );
    line(Sink::Group, "e", &stats);
    drop(partial);

    let mut book = Book {
        join: Join::new(),
        ordered: Ordered::new(),
        next: 0,
        split: Default::default(),
    };
    book.step(&all_rows(&world));
    book.split = Default::default();
    let stats = measure(
        &mut book,
        |_, _| (),
        |book, direction| book.step(deltas.get(direction).unwrap()),
        |_, edits| assert_eq!(edits, (size / 10, size / 10)),
    );
    line(Sink::Plain, "parts", &stats);
    for (part, series) in ["join-tree", "project", "ordered", "edits"]
        .into_iter()
        .zip(&book.split)
    {
        let stats = Stats::of(series.get(2..).unwrap());
        say!("split size={size} part={part} {stats}");
    }
}

#[test]
#[ignore = "release benchmark"]
fn release_default_limits() {
    size(0);
    let orders = last(1_000, 400_000, |orders| {
        refuses(&tenth(orders), None).is_none()
    });
    let next = orders.saturating_add(1);
    say!(
        "defaults tenth-shape seed accepts orders={orders}, at {next}: {:?}; hot step there: {:?}",
        refuses(&tenth(next), None),
        refuses(&tenth(orders), Some(&hot_case(&tenth(orders))))
    );
    let world = |hot: usize| {
        let mut random = Random(3);
        let mut world = World::default();
        let at = world.customer(&mut random, hot, 1);
        world.fill(&mut random, 200_000_usize.saturating_sub(hot), 5, 1);
        let case = Case::customer(&world, "hot".to_owned(), at);
        (world, case)
    };
    let hot = last(1_000, 200_000, |hot| {
        let (world, case) = world(hot);
        refuses(&world, Some(&case)).is_none()
    });
    let (world, case) = world(hot.saturating_add(1));
    say!(
        "defaults 200000 orders: step accepts a customer of {hot} orders, above: {:?}",
        refuses(&world, Some(&case))
    );
}

#[test]
#[ignore = "release benchmark"]
fn release_shapes_benchmark() {
    let size = size(100_000);
    for (shape, each, rows) in [
        ("100-per-customer", 100, 1),
        ("1-per-customer", 1, 1),
        ("many-to-many-3", 5, 3),
    ] {
        let world = World::shape(size, each, rows);
        let cases = [
            Case::order(&world, "one-order", 1),
            Case::order(&world, "512-orders", 512),
            Case::customer(&world, "customer".to_owned(), *world.small.first().unwrap()),
        ];
        let seeded = |form: &str, time: Time, bytes: usize| {
            say!(
                "shape-seed size={size} shape={shape} form={form} cpu_ms={:.1} bytes={bytes}",
                time.cpu.as_secs_f64() * 1e3
            );
        };
        let (mut today, time) = timed(|| Today::seed(&world));
        seeded("a", time, join_bytes(&world));
        let (mut memory, time) = timed(|| Memory::seed(&world));
        seeded("b", time, join_bytes(&world));
        let (mut partial, time) = timed(|| Partial::seed(&world));
        seeded("e", time, partial_bytes(&world));
        let (mut linear, time) = timed(|| Linear::seed(&world));
        seeded("e2", time, partial_bytes(&world));
        for (case, steps) in cases.iter().zip([100, 2, 2]) {
            let deltas = [case.deltas(0), case.deltas(1)];
            let mut views = Vec::new();
            let a = measure(
                &mut today,
                |_, _| (),
                |today, direction| today.group_step(deltas.get(direction).unwrap()),
                |today, ()| views.push(today.view()),
            );
            say!(
                "shape size={size} shape={shape} case={} form=a {a}",
                case.name
            );
            let stats = interleaved(&mut memory, &mut partial, &mut linear, &deltas, steps);
            for (form, stats) in ["b", "e", "e2"].into_iter().zip(&stats) {
                say!(
                    "interleaved size={size} shape={shape} case={} form={form} {stats}",
                    case.name
                );
            }
        }
    }
}

/// Both sides change in one step: b, e and e2 against SQL.
#[test]
fn partial_aggregates_match_sql_when_both_sides_change() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        r#"CREATE TABLE customer(id TEXT PRIMARY KEY, region TEXT) STRICT;
           CREATE TABLE "order"(customerId TEXT, amountCents INTEGER) STRICT"#,
    )
    .unwrap();
    let mut random = Random(7);
    let mut draw = move |limit: u64| usize::try_from(random.next().checked_rem(limit).unwrap());
    let mut world = World::default();
    let (mut memory, mut partial) = (Memory::seed(&world), Partial::seed(&world));
    let mut linear = Linear::seed(&world);
    let mut both = 0;
    for step in 0..300 {
        let previous = (world.customers.clone(), world.orders.clone());
        for _ in 0..draw(4).unwrap() {
            let key: Id = format!("c{}", draw(4).unwrap()).into();
            world.customers.retain(|(id, _)| *id != key);
            if draw(4).unwrap() != 0 {
                world
                    .customers
                    .push((key, pick(&REGIONS, draw(3).unwrap())));
            }
        }
        for _ in 0..draw(4).unwrap() {
            if !world.orders.is_empty() && draw(3).unwrap() == 0 {
                let at = draw(u64::try_from(world.orders.len()).unwrap()).unwrap();
                world.orders.swap_remove(at);
            } else {
                let order = Order {
                    id: format!("o{step}-{}", draw(1000).unwrap()).into(),
                    amount: i64::try_from(draw(9).unwrap()).unwrap(),
                    status: "open".into(),
                };
                let key: Id = format!("c{}", draw(4).unwrap()).into();
                world.orders.push((key, order));
            }
        }
        let deltas = Deltas {
            orders: Batch::consolidate(
                previous
                    .1
                    .iter()
                    .map(|row| (row.clone(), -1))
                    .chain(world.orders.iter().map(|row| (row.clone(), 1))),
            )
            .unwrap(),
            customers: Batch::consolidate(
                previous
                    .0
                    .iter()
                    .map(|row| (row.clone(), -1))
                    .chain(world.customers.iter().map(|row| (row.clone(), 1))),
            )
            .unwrap(),
        };
        both += u32::from(
            deltas
                .orders
                .iter()
                .any(|((key, _), _)| deltas.customers.iter().any(|((other, _), _)| other == key)),
        );
        memory.step(&deltas, &Reads::default(), Sink::Group, false);
        partial.step(&deltas, &Reads::default());
        linear.step(&deltas, &Reads::default());
        db.execute_batch(r#"DELETE FROM customer; DELETE FROM "order""#)
            .unwrap();
        for (id, region) in &world.customers {
            db.execute(
                "INSERT INTO customer VALUES (?1, ?2)",
                [id.as_ref(), region.as_ref()],
            )
            .unwrap();
        }
        for (customer, order) in &world.orders {
            db.execute(
                r#"INSERT INTO "order" VALUES (?1, ?2)"#,
                params![customer.as_ref(), order.amount],
            )
            .unwrap();
        }
        let expected = sql_group(&db);
        assert_eq!(memory.sums.view(), expected);
        assert_eq!(partial.sums.view(), expected);
        assert_eq!(linear.sums.view(), expected);
    }
    assert!(both > 30, "{both}");
}

#[test]
#[ignore = "release benchmark"]
fn release_apply_benchmark() {
    let size = size(100_000);
    let world = World::sales(size);
    let mut index = JoinIndex::new();
    let all = all_rows(&world);
    let staged = index.stage(&all.orders).unwrap();
    index.apply(staged);
    for (count, repeat) in [(1, 200_usize), (512, 2)] {
        let case = Case::order(&world, "orders", count);
        let deltas = [case.deltas(0).orders, case.deltas(1).orders];
        for single in [false, true, false, true] {
            let times: Vec<_> = (0..40)
                .map(|_| {
                    let ((), time) = timed(|| {
                        for _ in 0..repeat {
                            for delta in &deltas {
                                if single {
                                    index.apply_delta(delta).unwrap();
                                } else {
                                    let staged = index.stage(delta).unwrap();
                                    index.apply(staged);
                                }
                            }
                        }
                    });
                    let steps = u32::try_from(repeat.saturating_mul(2)).unwrap();
                    Time {
                        cpu: time.cpu.checked_div(steps).unwrap(),
                        wall: time.wall.checked_div(steps).unwrap(),
                    }
                })
                .collect();
            let form = if single { "apply_delta" } else { "stage+apply" };
            say!(
                "apply size={size} rows={count} form={form} {}",
                Stats::of(&times)
            );
        }
    }
}
