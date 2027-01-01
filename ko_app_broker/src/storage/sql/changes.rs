use std::collections::{BTreeSet, VecDeque};

use crate::TableName;
use crate::storage::hooks::{Connection, Transaction};
use ko_wire::protocol::json;
use ko_wire::protocol::tools::{
    Service,
    data::{Cell, Row, RowChange, TableChange},
};

use super::super::{cancel::Cancel, function_error};
use super::capture::{Changes, TableChanges, scalar};
use super::query::{QueryError, running};
use super::store::Compiled;

/// The largest change of one table, and the largest arguments of a call: each fits one frame.
pub(in crate::storage) const MAX_CHANGE_BYTES: usize = 16 * 1024 * 1024 - 64 * 1024;

/// The change of a source table, and the service which writes it outside.
#[derive(Debug)]
pub(in crate::storage) struct Change {
    pub(in crate::storage) owner: Service,
    pub(in crate::storage) change: TableChange,
}

/// The source tables which a transaction touched, in name order.
pub(in crate::storage) fn touched(
    compiled: &Compiled,
    changes: Option<&Changes>,
) -> VecDeque<TableName> {
    let tables = compiled.schema.tables.iter();
    tables
        .filter(|(name, table)| {
            table.definition.source
                && match changes {
                    Some(Changes::Tables(changed)) => changed.contains_key(*name),
                    _ => true,
                }
        })
        .map(|(name, _)| name.clone())
        .collect()
}

/// The net change of `name`, from the last commit `before` to the transaction `after`.
pub(in crate::storage) fn collect(
    before: &Connection,
    after: &Transaction<'_>,
    compiled: &Compiled,
    name: &TableName,
    changes: Option<&Changes>,
    cancel: &Cancel,
) -> Result<Option<Change>, QueryError> {
    let storage = QueryError::Storage;
    let invalid = || storage(function_error("invalid row of a source table"));
    let table = compiled.schema.tables.get(name).ok_or_else(invalid)?;
    let columns: Vec<_> = table
        .definition
        .schema
        .properties
        .keys()
        .filter_map(|column| table.column_spec(column))
        .collect();
    let target = format!("main.\"{}\"", name.as_str().replace('"', "\"\""));
    let list: Vec<_> = columns.iter().map(|c| format!("\"{}\"", c.name)).collect();
    let select = format!("SELECT {} FROM {target} WHERE \"id\" = ?1", list.join(", "));
    let mut old = before.prepare(&select).map_err(storage)?;
    let mut new = after.prepare(&select).map_err(storage)?;
    let touched = match changes {
        Some(Changes::Tables(tables)) => tables.get(name),
        _ => None,
    };
    let ids = match touched {
        Some(TableChanges::Keys { keys, .. }) => keys.keys().cloned().collect(),
        _ => {
            let every = format!("SELECT \"id\" FROM {target}");
            let mut ids = BTreeSet::new();
            let mut old = before.prepare(&every).map_err(storage)?;
            let mut new = after.prepare(&every).map_err(storage)?;
            for statement in [&mut old, &mut new] {
                let mut rows = statement.query([]).map_err(storage)?;
                while let Some(row) = rows.next().map_err(storage)? {
                    running(cancel).map_err(QueryError::Statement)?;
                    ids.insert(row.get::<_, String>(0).map_err(storage)?);
                }
            }
            ids
        }
    };
    let read = |statement: &mut rusqlite::Statement<'_>, id: &str| {
        let mut rows = statement.query([id]).map_err(storage)?;
        let Some(row) = rows.next().map_err(storage)? else {
            return Ok(None);
        };
        let cells = columns.iter().enumerate().map(|(index, column)| {
            let value = scalar(row.get_ref(index).map_err(storage)?, column);
            Cell::try_from(&value.ok_or_else(invalid)?).map_err(|_| invalid())
        });
        cells
            .collect::<Result<Vec<_>, _>>()
            .map(|cells| Some(Row(cells)))
    };
    let mut rows = Vec::new();
    let mut bytes = 0_usize;
    for id in ids {
        running(cancel).map_err(QueryError::Statement)?;
        let change = RowChange {
            before: read(&mut old, &id)?,
            after: read(&mut new, &id)?,
        };
        if change.before == change.after {
            continue;
        }
        let size = json(&change).len();
        bytes = bytes.saturating_add(size).saturating_add(1);
        if bytes > MAX_CHANGE_BYTES {
            let name = name.as_str();
            return Err(QueryError::Refused(format!(
                "the change of \"{name}\" is larger than 15.9 MiB; write fewer rows at a time"
            )));
        }
        rows.push(change);
    }
    Ok((!rows.is_empty()).then(|| Change {
        owner: table.owner.clone(),
        change: TableChange {
            table: table.definition.name.clone(),
            columns: columns.iter().map(|c| c.name.to_string()).collect(),
            rows,
        },
    }))
}
