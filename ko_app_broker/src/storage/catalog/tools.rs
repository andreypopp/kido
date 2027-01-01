use crate::storage::hooks::Transaction;
use std::{collections::HashSet, time::Instant};

use ko_wire::protocol::{
    self,
    tools::{
        Description, FrameLimit, Message, Service, ServiceId, ToolName,
        invoke::{Contract, SchemaText, Summaries, Summary},
    },
};
use rusqlite::{Connection, OptionalExtension, Row, params};

use super::bounded_text;
use crate::storage::{
    function_error,
    worker::data::{Failure, ToolOp, ToolResult},
};

pub(in crate::storage) const TOOLS_DDL: &str = "CREATE TABLE koapp_tools (
    name TEXT PRIMARY KEY NOT NULL,
    service_id TEXT NOT NULL REFERENCES koapp_services(id),
    description TEXT NOT NULL,
    input TEXT NOT NULL,
    output TEXT NOT NULL
) STRICT";

const READ: &str = "SELECT tool.name, tool.service_id, tool.description, tool.input, tool.output, owner.name
    FROM main.koapp_tools AS tool LEFT JOIN main.koapp_services AS owner ON owner.id = tool.service_id";

fn contract(row: &Row<'_>) -> rusqlite::Result<Contract> {
    let name = ToolName::try_from(bounded_text(row, 0, 305)?).map_err(function_error)?;
    ServiceId::try_from(bounded_text(row, 1, 36)?).map_err(function_error)?;
    let owner = bounded_text(row, 5, 256)?;
    if !name
        .as_ref()
        .rsplit_once('.')
        .is_some_and(|(service, _)| service == owner)
    {
        return Err(function_error("invalid tool owner"));
    }
    Ok(Contract {
        name,
        description: Description::try_from(bounded_text(row, 2, 4096)?).map_err(function_error)?,
        input: SchemaText::try_from(bounded_text(row, 3, 64 * 1024)?).map_err(function_error)?,
        output: SchemaText::try_from(bounded_text(row, 4, 64 * 1024)?).map_err(function_error)?,
    })
}

pub(super) fn validate_contents(db: &Connection) -> rusqlite::Result<()> {
    let mut statement = db.prepare(READ)?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        contract(row)?;
    }
    Ok(())
}

fn plain(failure: Failure) -> (Failure, Option<Message>) {
    (failure, None)
}

pub(in crate::storage) fn tool_operation(
    tx: &Transaction<'_>,
    actor: Option<&Service>,
    op: ToolOp,
    deadline: Instant,
) -> rusqlite::Result<Result<ToolResult, (Failure, Option<Message>)>> {
    let Some(actor) = actor else {
        return Ok(match op {
            ToolOp::Tables { query } => super::tables::list(tx, &query, deadline)?
                .map(|tables| ToolResult::Tables { tables })
                .map_err(plain),
            _ => Err(plain(Failure::Refused)),
        });
    };
    let result = match op {
        ToolOp::Register { tools, keep } => {
            let mut equal = tx.prepare(
                "SELECT 1 FROM main.koapp_tools WHERE name = ?1 AND service_id = ?2
                 AND description = ?3 AND input = ?4 AND output = ?5",
            )?;
            let mut kept: HashSet<String> = keep.iter().map(|name| name.as_ref().clone()).collect();
            for definition in tools.as_ref() {
                let name = format!("{}.{}", actor.name.as_ref(), definition.name.as_ref());
                let Ok(name) = ToolName::try_from(name) else {
                    return Ok(Err(plain(Failure::Invalid)));
                };
                let values = params![
                    name.as_ref(),
                    actor.id.as_ref(),
                    definition.description.as_ref(),
                    definition.input.as_ref(),
                    definition.output.as_ref()
                ];
                if !equal.exists(values)?
                    && tx.execute(
                        "INSERT INTO main.koapp_tools VALUES (?1, ?2, ?3, ?4, ?5)
                         ON CONFLICT(name) DO UPDATE SET description = excluded.description,
                             input = excluded.input, output = excluded.output
                         WHERE service_id = excluded.service_id",
                        values,
                    )? == 0
                {
                    let text = format!("Tool \"{}\" belongs to another service.", name.as_ref());
                    return Ok(Err((Failure::Conflict, Message::try_from(text).ok())));
                }
                kept.insert(name.as_ref().clone());
            }
            let owned = tx
                .prepare("SELECT name FROM main.koapp_tools WHERE service_id = ?1")?
                .query_map([actor.id.as_ref()], |row| bounded_text(row, 0, 305))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for name in owned.iter().filter(|name| !kept.contains(*name)) {
                tx.execute("DELETE FROM main.koapp_tools WHERE name = ?1", [name])?;
            }
            ToolResult::Registered {}
        }
        ToolOp::Search { query } => {
            let query = query.as_ref().to_lowercase();
            let mut statement = tx.prepare(&format!("{READ} ORDER BY tool.name"))?;
            let mut rows = statement.query([])?;
            let mut tools = Vec::new();
            let mut bytes = 0usize;
            while let Some(row) = rows.next()? {
                if Instant::now() >= deadline {
                    return Ok(Err(plain(Failure::Refused)));
                }
                let Contract {
                    name, description, ..
                } = contract(row)?;
                if name.as_ref().to_lowercase().contains(&query)
                    || description.as_ref().to_lowercase().contains(&query)
                {
                    let summary = Summary { name, description };
                    bytes = bytes
                        .saturating_add(protocol::json(&summary).len())
                        .saturating_add(1);
                    if bytes > FrameLimit::Established.bytes() {
                        return Ok(Err(plain(Failure::Busy)));
                    }
                    tools.push(summary);
                }
            }
            let Ok(tools) = Summaries::try_from(tools) else {
                return Ok(Err(plain(Failure::Busy)));
            };
            ToolResult::Found { tools }
        }
        ToolOp::Describe { name } => {
            let Some(contract) = tx
                .query_row(
                    &format!("{READ} WHERE tool.name = ?1"),
                    [name.as_ref()],
                    contract,
                )
                .optional()?
            else {
                return Ok(Err(plain(Failure::Unavailable)));
            };
            ToolResult::Described { contract }
        }
        ToolOp::Tables { query } => {
            return Ok(super::tables::list(tx, &query, deadline)?
                .map(|tables| ToolResult::Tables { tables })
                .map_err(plain));
        }
        ToolOp::DescribeTable { name } => {
            return Ok(super::tables::describe(tx, &name)?
                .map(|table| ToolResult::Table { table })
                .map_err(plain));
        }
    };
    Ok(Ok(result))
}
