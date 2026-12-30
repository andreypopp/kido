use rusqlite::types::Value;
use rusqlite::{Connection, Transaction, params_from_iter};

pub(crate) mod edges;
pub(crate) mod trace;

pub(crate) type Rows = Vec<Vec<Value>>;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Statement {
    pub(crate) sql: &'static str,
    pub(crate) args: Vec<Value>,
}

impl Statement {
    pub(crate) fn new(sql: &'static str, args: Vec<Value>) -> Self {
        Self { sql, args }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum End {
    Commit,
    Rollback,
}

#[derive(Debug)]
pub(crate) struct Batch {
    pub(crate) label: &'static str,
    pub(crate) statements: Vec<Statement>,
    pub(crate) end: End,
}

impl Batch {
    pub(crate) fn commit(label: &'static str, statements: Vec<Statement>) -> Self {
        Self {
            label,
            statements,
            end: End::Commit,
        }
    }
}

pub(crate) fn apply(db: &mut Connection, batch: &Batch) -> rusqlite::Result<()> {
    let tx = db.transaction()?;
    for statement in &batch.statements {
        tx.prepare_cached(statement.sql)?
            .execute(params_from_iter(&statement.args))?;
    }
    match batch.end {
        End::Commit => tx.commit(),
        End::Rollback => tx.rollback(),
    }
}

pub(crate) fn read(tx: &Transaction<'_>, query: &Statement) -> rusqlite::Result<Rows> {
    let mut statement = tx.prepare_cached(query.sql)?;
    let width = statement.column_count();
    let rows = statement.query_map(params_from_iter(&query.args), |row| {
        (0..width).map(|column| row.get(column)).collect()
    })?;
    rows.collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkloadKind {
    OrderBook,
    OrdersByStatus,
    CustomerOrders,
    SalesByRegion,
}

#[derive(Debug)]
pub(crate) struct Workload {
    pub(crate) kind: WorkloadKind,
    pub(crate) name: &'static str,
    pub(crate) columns: &'static [&'static str],
    pub(crate) select: &'static str,
    pub(crate) bound: &'static str,
    pub(crate) count: Option<&'static str>,
}

pub(crate) static WORKLOADS: [Workload; 4] = [
    Workload {
        kind: WorkloadKind::OrderBook,
        name: "order-book",
        columns: &["id", "customerId", "amountCents", "status", "dueAt"],
        select: r#"SELECT o.id, o.customerId, o.amountCents, o.status, o.dueAt FROM "sales.order" AS o ORDER BY o.status, o.dueAt NULLS LAST, o.id"#,
        bound: r#"SELECT o.id, o.customerId, o.amountCents, o.status, o.dueAt FROM "sales.order" AS o WHERE o.amountCents >= ? ORDER BY o.status, o.dueAt NULLS LAST, o.id"#,
        count: None,
    },
    Workload {
        kind: WorkloadKind::OrdersByStatus,
        name: "orders-by-status",
        columns: &["status", "n", "cents"],
        select: r#"SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o GROUP BY o.status ORDER BY o.status"#,
        bound: r#"SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o WHERE o.amountCents >= ? GROUP BY o.status ORDER BY o.status"#,
        count: Some(
            r#"SELECT o.status, COUNT(*) AS n FROM "sales.order" AS o WHERE o.amountCents >= ? GROUP BY o.status ORDER BY o.status"#,
        ),
    },
    Workload {
        kind: WorkloadKind::CustomerOrders,
        name: "customer-orders",
        columns: &["id", "region", "status", "amountCents"],
        select: r#"SELECT o.id, c.region, o.status, o.amountCents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id ORDER BY o.id"#,
        bound: r#"SELECT o.id, c.region, o.status, o.amountCents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id WHERE o.amountCents >= ? ORDER BY o.id"#,
        count: None,
    },
    Workload {
        kind: WorkloadKind::SalesByRegion,
        name: "sales-by-region",
        columns: &["region", "n", "cents"],
        select: r#"SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id GROUP BY c.region ORDER BY c.region"#,
        bound: r#"SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id WHERE o.amountCents >= ? GROUP BY c.region ORDER BY c.region"#,
        count: Some(
            r#"SELECT c.region, COUNT(*) AS n FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id WHERE o.amountCents >= ? GROUP BY c.region ORDER BY c.region"#,
        ),
    },
];

pub(crate) fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

pub(crate) fn int(value: i64) -> Value {
    Value::Integer(value)
}
