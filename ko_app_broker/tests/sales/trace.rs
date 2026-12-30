use std::rc::Rc;

use rusqlite::types::Value;

use super::{Batch, End, Rows, Statement, WorkloadKind, int, text};

pub(crate) const AMOUNT_INDEX: &str =
    r#"CREATE INDEX sales_order_amount ON "sales.order" (amountCents)"#;
const EARLY: &str = "2026-01-01T00:00:00.000000Z";
const LATE: &str = "2026-01-02T00:00:00.000000Z";
const INSERT_ORDER: &str = r#"INSERT INTO "sales.order" (id, customerId, amountCents, status, dueAt) VALUES (?, ?, ?, ?, ?)"#;
const DELETE_ORDER: &str = r#"DELETE FROM "sales.order" WHERE id = ?"#;
const MOVE_CUSTOMER: &str = r#"UPDATE "sales.customer" SET region = ? WHERE id = ?"#;

pub(crate) fn schema() -> Batch {
    Batch::commit(
        "schema",
        vec![
            Statement::new(
                r#"CREATE TABLE "sales.customer" (id TEXT PRIMARY KEY NOT NULL, region TEXT NOT NULL, name TEXT NOT NULL) STRICT"#,
                vec![],
            ),
            Statement::new(
                r#"CREATE TABLE "sales.order" (id TEXT PRIMARY KEY NOT NULL, customerId TEXT NOT NULL REFERENCES "sales.customer" (id), amountCents INTEGER NOT NULL CHECK (amountCents BETWEEN -9007199254740991 AND 9007199254740991), status TEXT NOT NULL, dueAt TEXT) STRICT"#,
                vec![],
            ),
        ],
    )
}

pub(crate) fn customer_id(number: u32) -> Value {
    row_id("customer", number)
}

pub(crate) fn order_id(number: u32) -> Value {
    row_id("order", number)
}

fn row_id(table: &str, number: u32) -> Value {
    text(&format!("{table}_00000000{number:012x}"))
}

fn customer(number: u32, region: &str, name: &str) -> Statement {
    Statement::new(
        r#"INSERT INTO "sales.customer" (id, region, name) VALUES (?, ?, ?)"#,
        vec![customer_id(number), text(region), text(name)],
    )
}

#[derive(Debug, Clone, Copy)]
struct Order(u32, u32, i64, &'static str, Option<&'static str>);

impl Order {
    fn row(self) -> Vec<Value> {
        let Self(number, owner, amount, status, due) = self;
        vec![
            order_id(number),
            customer_id(owner),
            int(amount),
            text(status),
            due.map_or(Value::Null, text),
        ]
    }

    fn insert(self) -> Statement {
        Statement::new(INSERT_ORDER, self.row())
    }
}

#[derive(Debug, Default)]
pub(crate) struct Snapshot {
    book: Rows,
    customers: Rows,
    status: Groups,
    regions: Groups,
}

impl Snapshot {
    pub(crate) fn rows(&self, kind: WorkloadKind) -> &Rows {
        match kind {
            WorkloadKind::OrderBook => &self.book,
            WorkloadKind::CustomerOrders => &self.customers,
            WorkloadKind::OrdersByStatus => &self.status.totals,
            WorkloadKind::SalesByRegion => &self.regions.totals,
        }
    }

    pub(crate) fn counts(&self, kind: WorkloadKind) -> Option<&Rows> {
        match kind {
            WorkloadKind::OrderBook | WorkloadKind::CustomerOrders => None,
            WorkloadKind::OrdersByStatus => Some(&self.status.counts),
            WorkloadKind::SalesByRegion => Some(&self.regions.counts),
        }
    }
}

#[derive(Debug, Default)]
struct Groups {
    totals: Rows,
    counts: Rows,
}

fn groups(groups: &[(&str, i64, i64)]) -> Groups {
    Groups {
        totals: groups
            .iter()
            .map(|(key, n, cents)| vec![text(key), int(*n), int(*cents)])
            .collect(),
        counts: groups
            .iter()
            .map(|(key, n, _)| vec![text(key), int(*n)])
            .collect(),
    }
}

fn snapshot(
    book: &[Order],
    customers: &[(Order, &str)],
    status: &[(&str, i64, i64)],
    regions: &[(&str, i64, i64)],
) -> Rc<Snapshot> {
    Rc::new(Snapshot {
        book: book.iter().map(|order| order.row()).collect(),
        customers: customers
            .iter()
            .map(|(Order(number, _, amount, status, _), region)| {
                vec![order_id(*number), text(region), text(status), int(*amount)]
            })
            .collect(),
        status: groups(status),
        regions: groups(regions),
    })
}

#[derive(Debug)]
pub(crate) struct Step {
    pub(crate) batch: Batch,
    pub(crate) expected: Rc<Snapshot>,
    pub(crate) bound: [(i64, Rc<Snapshot>); 3],
}

#[derive(Debug)]
pub(crate) struct Trace {
    pub(crate) seed: Step,
    pub(crate) changes: Vec<Step>,
}

pub(crate) fn small() -> Trace {
    let x = Order(11, 1, 100, "open", Some(EARLY));
    let y = Order(12, 1, 100, "open", Some(EARLY));
    let z = Order(13, 2, 300, "closed", None);
    let w = Order(14, 3, 400, "open", None);
    let moved_x = Order(11, 2, 150, "open", Some(EARLY));
    let u = Order(15, 1, 200, "open", Some(LATE));
    let sorted_u = Order(15, 1, 200, "open", None);
    let d1 = Order(16, 4, 75, "pending", None);
    let d2 = Order(17, 4, 75, "pending", None);
    let seed = snapshot(
        &[z, x, y, w],
        &[(x, "East"), (y, "East"), (z, "East"), (w, "West")],
        &[("closed", 1, 300), ("open", 3, 600)],
        &[("East", 3, 500), ("West", 1, 400)],
    );
    let moved = snapshot(
        &[z, moved_x, u, w],
        &[(moved_x, "East"), (z, "East"), (w, "West"), (u, "West")],
        &[("closed", 1, 300), ("open", 3, 750)],
        &[("East", 2, 450), ("West", 2, 600)],
    );
    let west = snapshot(
        &[u, w],
        &[(w, "West"), (u, "West")],
        &[("open", 2, 600)],
        &[("West", 2, 600)],
    );
    let north = snapshot(
        &[u, w, d1, d2],
        &[(w, "West"), (u, "West"), (d1, "North"), (d2, "North")],
        &[("open", 2, 600), ("pending", 2, 150)],
        &[("North", 2, 150), ("West", 2, 600)],
    );
    let sorted = snapshot(
        &[w, sorted_u],
        &[(w, "West"), (sorted_u, "West")],
        &[("open", 2, 600)],
        &[("West", 2, 600)],
    );
    let zero = Order(19, 2, 0, "open", None);
    let one = Order(20, 2, 1, "open", None);
    let numeric = snapshot(
        &[w, sorted_u, zero, one],
        &[
            (w, "West"),
            (sorted_u, "West"),
            (zero, "East"),
            (one, "East"),
        ],
        &[("open", 4, 601)],
        &[("East", 2, 1), ("West", 2, 600)],
    );
    let empty = Rc::new(Snapshot::default());
    let [seed, changes @ ..] = [
        (
            Batch::commit(
                "seed",
                vec![
                    customer(1, "East", "A"),
                    customer(2, "East", "B"),
                    customer(3, "West", "C"),
                    x.insert(),
                    y.insert(),
                    z.insert(),
                    w.insert(),
                ],
            ),
            &seed,
            &seed,
        ),
        (
            Batch::commit(
                "move and replace",
                vec![
                    Statement::new(MOVE_CUSTOMER, vec![text("West"), customer_id(1)]),
                    Statement::new(
                        r#"UPDATE "sales.order" SET customerId = ?, amountCents = ? WHERE id = ?"#,
                        vec![customer_id(2), int(150), order_id(11)],
                    ),
                    Statement::new(DELETE_ORDER, vec![order_id(12)]),
                    u.insert(),
                ],
            ),
            &moved,
            &moved,
        ),
        (
            Batch::commit(
                "remove East and closed",
                vec![
                    Statement::new(DELETE_ORDER, vec![order_id(13)]),
                    Statement::new(DELETE_ORDER, vec![order_id(11)]),
                ],
            ),
            &west,
            &west,
        ),
        (
            Batch::commit(
                "add North",
                vec![customer(4, "North", "D"), d1.insert(), d2.insert()],
            ),
            &north,
            &west,
        ),
        (
            Batch::commit(
                "remove North",
                vec![
                    Statement::new(DELETE_ORDER, vec![order_id(16)]),
                    Statement::new(DELETE_ORDER, vec![order_id(17)]),
                    Statement::new(
                        r#"DELETE FROM "sales.customer" WHERE id = ?"#,
                        vec![customer_id(4)],
                    ),
                ],
            ),
            &west,
            &west,
        ),
        (
            Batch::commit(
                "sort-only move",
                vec![Statement::new(
                    r#"UPDATE "sales.order" SET dueAt = ? WHERE id = ?"#,
                    vec![Value::Null, order_id(15)],
                )],
            ),
            &sorted,
            &sorted,
        ),
        (
            Batch::commit(
                "no-op",
                vec![Statement::new(
                    MOVE_CUSTOMER,
                    vec![text("West"), customer_id(1)],
                )],
            ),
            &sorted,
            &sorted,
        ),
        (
            Batch {
                label: "roll back writes",
                statements: vec![
                    Statement::new(MOVE_CUSTOMER, vec![text("North"), customer_id(1)]),
                    Statement::new(DELETE_ORDER, vec![order_id(14)]),
                ],
                end: End::Rollback,
            },
            &sorted,
            &sorted,
        ),
        (
            Batch::commit(
                "cancel insert",
                vec![
                    Order(18, 2, 999, "pending", None).insert(),
                    Statement::new(DELETE_ORDER, vec![order_id(18)]),
                ],
            ),
            &sorted,
            &sorted,
        ),
        (
            Batch::commit("integer zero and one", vec![zero.insert(), one.insert()]),
            &numeric,
            &sorted,
        ),
    ]
    .map(|(batch, expected, at_least_100)| Step {
        batch,
        expected: Rc::clone(expected),
        bound: [
            (0, Rc::clone(expected)),
            (100, Rc::clone(at_least_100)),
            (401, Rc::clone(&empty)),
        ],
    });
    Trace {
        seed,
        changes: changes.into(),
    }
}

pub(crate) fn scalable(blocks: u16) -> (Batch, [Batch; 2]) {
    assert!(blocks > 0);
    let mut seed = vec![customer(1, "East", "A")];
    for block in 0..u32::from(blocks) {
        for offset in 0..5 {
            let number = block * 5 + offset;
            let owner = if offset == 0 { 1 } else { number + 2 };
            if offset != 0 {
                seed.push(customer(
                    owner,
                    if offset <= 2 { "East" } else { "West" },
                    "Cold",
                ));
            }
            let amount = if (offset == 0 && block % 20 == 0) || number == 1 {
                500
            } else {
                100
            };
            seed.push(Order(1_000_000 + number, owner, amount, "open", None).insert());
        }
    }
    (
        Batch::commit("scale seed", seed),
        [
            Batch::commit(
                "cold region move",
                vec![Statement::new(
                    MOVE_CUSTOMER,
                    vec![text("West"), customer_id(3)],
                )],
            ),
            Batch::commit(
                "hot region move",
                vec![Statement::new(
                    MOVE_CUSTOMER,
                    vec![text("West"), customer_id(1)],
                )],
            ),
        ],
    )
}
