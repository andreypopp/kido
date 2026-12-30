#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::time::Instant;

use ko_wire::protocol::{
    self,
    tools::{
        FrameLimit, Service, ServiceId, ServiceName,
        data::{Definition, Field, FieldType, Format},
        invoke::Query,
        tables::{TableDescription, TableField, TableName, TableSummaries, TableSummary},
    },
};
use rusqlite::{OptionalExtension, Row, Transaction};

use super::bounded_text;
use crate::storage::{
    function_error,
    sql::{column_spec, row_id_table},
    worker::data::Failure,
};

const READ: &str =
    "SELECT source, service_name, service_id, definition FROM main.koapp_definitions";

fn read(row: &Row<'_>) -> rusqlite::Result<TableDescription> {
    let name = TableName::try_from(bounded_text(row, 0, 320)?).map_err(function_error)?;
    let owner = Service {
        name: ServiceName::try_from(bounded_text(row, 1, 256)?).map_err(function_error)?,
        id: ServiceId::try_from(bounded_text(row, 2, 36)?).map_err(function_error)?,
    };
    let json = bounded_text(row, 3, FrameLimit::Established.bytes())?;
    let definition: Definition = protocol::decode(json.as_bytes())
        .map_err(|_| function_error("invalid table definition"))?;
    let declared = format!("{}.{}", owner.name.as_ref(), definition.name);
    if !name.as_ref().eq_ignore_ascii_case(&declared) {
        return Err(function_error("invalid table owner"));
    }
    // Shown as the service declared it, since a source can be lower case. A source with the
    // declared spelling can be given as it is. SQL takes both spellings.
    let name = TableName::try_from(declared).map_err(function_error)?;
    Ok(TableDescription {
        name,
        owner,
        definition,
    })
}

/// The title and the description.
fn annotations(kind: &FieldType) -> [Option<&str>; 2] {
    let (FieldType::Boolean {
        title, description, ..
    }
    | FieldType::Integer {
        title, description, ..
    }
    | FieldType::Number {
        title, description, ..
    }
    | FieldType::String {
        title, description, ..
    }) = kind;
    [title.as_deref(), description.as_deref()]
}

fn field_type(name: &str, field: &Field, required: bool) -> String {
    let mut text = match field.kind() {
        FieldType::Boolean { .. } => "boolean".to_owned(),
        FieldType::Integer { .. } => "integer".to_owned(),
        FieldType::Number { .. } => "number".to_owned(),
        FieldType::String {
            format, pattern, ..
        } => match (format, pattern.as_deref().and_then(row_id_table)) {
            (Some(format), _) => {
                let format = match format {
                    Format::Uuid => "uuid",
                    Format::DateTime => "date-time",
                    Format::Date => "date",
                    Format::Time => "time",
                    Format::Email => "email",
                    Format::Uri => "uri",
                };
                format!("string({format})")
            }
            (None, Some(table)) => format!("string(id:{table})"),
            (None, None) => "string".to_owned(),
        },
    };
    if column_spec(name, field, required).nullable {
        text.push_str(" | null");
    }
    text
}

fn matches(table: &TableDescription, query: &str) -> bool {
    let schema = &table.definition.schema;
    let found = |text: &str| text.to_lowercase().contains(query);
    found(table.name.as_ref())
        || [&schema.title, &schema.description]
            .into_iter()
            .flatten()
            .any(|text| found(text))
        || schema.properties.iter().any(|(name, field)| {
            found(name) || annotations(field.kind()).into_iter().flatten().any(found)
        })
}

fn summary(table: TableDescription) -> TableSummary {
    let schema = table.definition.schema;
    let fields = schema
        .properties
        .iter()
        .map(|(name, field)| TableField {
            name: name.clone(),
            kind: field_type(name, field, schema.required.contains(name)),
        })
        .collect();
    TableSummary {
        name: table.name,
        owner: table.owner,
        title: schema.title,
        description: schema.description,
        fields,
    }
}

/// The caller runs `job::verify` first, in the same transaction.
pub(in crate::storage) fn list(
    tx: &Transaction<'_>,
    query: &Query,
    deadline: Instant,
) -> rusqlite::Result<Result<TableSummaries, Failure>> {
    let query = query.as_ref().to_lowercase();
    let mut statement = tx.prepare(&format!("{READ} ORDER BY source COLLATE NOCASE"))?;
    let mut rows = statement.query([])?;
    let mut tables = Vec::new();
    let mut bytes = 0usize;
    while let Some(row) = rows.next()? {
        if Instant::now() >= deadline {
            return Ok(Err(Failure::Refused));
        }
        let table = read(row)?;
        if matches(&table, &query) {
            let summary = summary(table);
            bytes = bytes
                .saturating_add(protocol::json(&summary).len())
                .saturating_add(1);
            if bytes > FrameLimit::Established.bytes() {
                return Ok(Err(Failure::Busy));
            }
            tables.push(summary);
        }
    }
    Ok(TableSummaries::try_from(tables).map_err(|_| Failure::Busy))
}

/// The caller runs `job::verify` first, in the same transaction.
pub(in crate::storage) fn describe(
    tx: &Transaction<'_>,
    name: &TableName,
) -> rusqlite::Result<Result<TableDescription, Failure>> {
    Ok(tx
        .query_row(
            &format!("{READ} WHERE source = ?1 COLLATE NOCASE"),
            [name.as_ref()],
            read,
        )
        .optional()?
        .ok_or(Failure::Unavailable))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::time::Duration;

    use ko_wire::protocol::tools::EnrollmentSecret;

    use super::*;
    use crate::storage::{Database, sql, tests::Project};

    fn deadline() -> Instant {
        Instant::now().checked_add(Duration::from_secs(8)).unwrap()
    }

    fn owner(db: &mut Database, name: &str) -> Service {
        let name = ServiceName::try_from(name.to_owned()).unwrap();
        let secret = EnrollmentSecret::try_from("1".repeat(64)).unwrap();
        db.enroll(&name, &secret, None, None)
            .unwrap()
            .unwrap()
            .service
    }

    fn define(db: &mut Database, service: &Service, name: &str, title: &str) {
        define_indexed(db, service, name, title, "[]");
    }

    fn define_indexed(
        db: &mut Database,
        service: &Service,
        name: &str,
        title: &str,
        indexes: &str,
    ) {
        let table = name.to_ascii_lowercase();
        let json = format!(
            r#"{{"name":"{name}","schema":{{"title":"{title}","type":"object","properties":{{
                "id":{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}},
                "due":{{"anyOf":[{{"type":"string","format":"date-time","description":"Payment Deadline"}},{{"type":"null"}}]}},
                "paid":{{"type":"boolean"}}}},"required":["id"],"additionalProperties":false}},"indexes":{indexes}}}"#
        );
        let definition = protocol::decode(json.as_bytes()).unwrap();
        db.store
            .transaction(Duration::from_secs(8), |tx| {
                sql::define(tx, service, &definition)
            })
            .unwrap();
    }

    fn names(db: &mut Database, query: &str) -> Vec<String> {
        let query = Query::try_from(query.to_owned()).unwrap();
        db.store
            .transaction(Duration::from_secs(8), |tx| {
                let found = list(tx, &query, deadline())?.unwrap();
                Ok(found
                    .as_ref()
                    .iter()
                    .map(|table| table.name.as_ref().clone())
                    .collect())
            })
            .unwrap()
    }

    /// The title and the indexes which `describe` gives.
    fn described(db: &mut Database) -> (Option<String>, String) {
        let name = TableName::try_from("sales.Order".to_owned()).unwrap();
        db.store
            .transaction(Duration::from_secs(8), |tx| {
                let table = describe(tx, &name)?.unwrap();
                let indexes = protocol::json(&table.definition.indexes);
                Ok((table.definition.schema.title, indexes))
            })
            .unwrap()
    }

    #[test]
    fn list_and_describe_defined_tables() {
        let project = Project::new();
        let mut db = project.open();
        // No connection of either service exists here.
        let sales = owner(&mut db, "sales");
        define(&mut db, &sales, "Order", "Purchases");
        define(&mut db, &sales, "Invoice", "Bills");
        assert_eq!(names(&mut db, ""), ["sales.Invoice", "sales.Order"]);
        assert_eq!(names(&mut db, "purCHASE"), ["sales.Order"]);
        assert_eq!(
            names(&mut db, "payment dead"),
            ["sales.Invoice", "sales.Order"]
        );
        assert!(names(&mut db, "absent").is_empty());
        define(&mut db, &sales, "Order", "Sales orders");
        assert_eq!(names(&mut db, "sales orders"), ["sales.Order"]);

        let index =
            r#"[{"unique":false,"on":[{"field":"paid","desc":false}],"where":"due IS NULL"}]"#;
        define_indexed(&mut db, &sales, "Order", "Sales orders", index);
        assert_eq!(
            described(&mut db),
            (Some("Sales orders".to_owned()), index.to_owned())
        );
        define_indexed(&mut db, &sales, "Order", "Orders", index);
        assert_eq!(
            described(&mut db),
            (Some("Orders".to_owned()), index.to_owned())
        );
        define(&mut db, &sales, "Order", "Sales orders");
        assert_eq!(
            described(&mut db),
            (Some("Sales orders".to_owned()), "[]".to_owned())
        );

        db.store
            .transaction(Duration::from_secs(8), |tx| {
                let all = list(
                    tx,
                    &Query::try_from("orders".to_owned()).unwrap(),
                    deadline(),
                )?
                .unwrap();
                let fields: Vec<_> = all
                    .as_ref()
                    .iter()
                    .flat_map(|table| &table.fields)
                    .map(|field| (field.name.as_str(), field.kind.as_str()))
                    .collect();
                assert_eq!(
                    fields,
                    [
                        ("due", "string(date-time) | null"),
                        ("id", "string(id:order)"),
                        ("paid", "boolean | null"),
                    ]
                );
                let name = |name: &str| TableName::try_from(name.to_owned()).unwrap();
                let order = describe(tx, &name("sales.order"))?.unwrap();
                assert_eq!(order.definition.name, "Order");
                assert_eq!(
                    order.definition.schema.title.as_deref(),
                    Some("Sales orders")
                );
                assert_eq!(
                    order
                        .definition
                        .schema
                        .properties
                        .get("due")
                        .and_then(|field| { annotations(field.kind())[1] }),
                    Some("Payment Deadline")
                );
                for spelling in ["sales.Order", "sales.ORDER"] {
                    assert_eq!(describe(tx, &name(spelling))?.unwrap(), order);
                }
                assert_eq!(order.name.as_ref(), "sales.Order");
                let select = sql::Statement {
                    sql: format!(r#"SELECT id FROM "{}""#, order.name.as_ref()),
                    params: Vec::new(),
                };
                sql::execute_checked(tx, &select, sql::Mode::Execute).unwrap();
                assert!(matches!(
                    describe(tx, &name("sales.absent"))?,
                    Err(Failure::Unavailable)
                ));
                assert!(TableName::try_from("koapp_services".to_owned()).is_err());
                Ok(())
            })
            .unwrap();
        db.close().unwrap();
    }
}
