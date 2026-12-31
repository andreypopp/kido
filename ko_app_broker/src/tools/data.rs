use std::collections::BTreeSet;
use std::io;
use std::time::Instant;

use ko_wire::protocol::tools::{
    ErrorKind, Message, Service, ToolName,
    data::{Change, MigratedTable, Operation, Outcome},
    invoke::Definitions,
};

use crate::admission::Grant;
use crate::lease::Lease;
use crate::storage::data::{ToolOp, ToolResult};

/// A refusal has its kind, and the text of the statement if there is one.
pub(crate) type DataReply = Result<Outcome, Refused>;
pub(crate) type Refused = (ErrorKind, Option<Message>);

use super::{
    TURN_FRAMES, Ticket, Tools,
    peer::{Peer, Phase},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct PeerKey(pub(super) Ticket);

#[derive(Debug)]
pub(crate) enum DataOp {
    Data(Operation),
    Tool(ToolOp),
}

#[derive(Debug)]
pub(crate) struct DataCall {
    pub ticket: Ticket,
    pub peer: PeerKey,
    pub actor: Service,
    pub op: DataOp,
}

impl Tools {
    pub(crate) fn take_data(&mut self, lease: &Lease) -> Option<DataCall> {
        self.sweep(lease);
        if !self.data_retired.is_empty() || self.rollback_waiting() {
            return None;
        }
        let index = self.peers.iter().position(Peer::data_ready)?;
        let ticket = self.ticket().ok()?;
        let call = self.peers.get_mut(index)?.take_data(ticket)?;
        if let DataOp::Data(Operation::Migrate { check: false, .. }) = &call.op {
            self.migrating.insert(ticket, call.peer);
        }
        let peer = self.peers.remove(index);
        self.peers.push(peer);
        Some(call)
    }

    pub fn data_current(&mut self, ticket: Ticket, lease: &Lease) -> bool {
        self.sweep(lease);
        self.peers.iter().any(|peer| peer.data_current(ticket))
    }

    pub(crate) fn data_peer_current(&mut self, key: PeerKey, lease: &Lease) -> bool {
        self.sweep(lease);
        self.peers.iter().any(|peer| peer.data_key() == Some(key))
    }

    pub fn take_data_cancel(&mut self) -> Option<Ticket> {
        self.peers.iter_mut().find_map(Peer::take_data_cancel)
    }

    pub fn take_retired(&mut self) -> Option<PeerKey> {
        self.data_retired.pop()
    }

    pub fn retire_data_peer(&mut self, key: PeerKey) {
        if let Some(index) = self
            .peers
            .iter()
            .position(|peer| peer.data_key() == Some(key))
        {
            let peer = self.peers.swap_remove(index);
            self.finish(peer, false);
        }
    }

    pub(crate) fn drain_data_replies(&mut self, grant: &mut Grant) -> io::Result<()> {
        for _ in 0..TURN_FRAMES {
            let Some(lease) = grant.refresh()? else {
                break;
            };
            self.sweep(lease);
            let mut progress = false;
            for peer in &mut self.peers {
                if peer.mux() {
                    match peer.write() {
                        Ok(wrote) => progress |= wrote,
                        Err(_) => peer.revoke(),
                    }
                }
            }
            if !progress {
                break;
            }
        }
        Ok(())
    }

    /// Returns the tools that the connection registered before this batch.
    pub(crate) fn reserve_tool(
        &mut self,
        key: PeerKey,
        ticket: Ticket,
        tools: &Definitions,
    ) -> io::Result<Result<Vec<ToolName>, Refused>> {
        let router = &self.invocations.router;
        let batch = match router.reserve_registration(key, tools) {
            Ok(batch) => batch,
            Err((error, text)) => {
                let text = text.and_then(|text| Message::try_from(text).ok());
                return Ok(Err((super::invoke::error_kind(error), text)));
            }
        };
        let held = router
            .names(key)
            .map_err(|error| io::Error::other(error.to_string()))?;
        let peer = self
            .peers
            .iter_mut()
            .find(|peer| peer.has_data(ticket))
            .ok_or(io::ErrorKind::InvalidData)?;
        peer.hold_registration(ticket, batch)?;
        Ok(Ok(held))
    }

    /// A service which failed on the old definitions stays connected and is not ready. The end
    /// of its connection makes the host start it again.
    fn end_failed(&mut self, caller: PeerKey, tables: &[MigratedTable]) {
        let changed: BTreeSet<_> = tables
            .iter()
            .filter(|table| table.kind != Change::Dropped)
            .filter_map(|table| table.name.as_ref().split_once('.'))
            .map(|(service, _)| service)
            .collect();
        self.prune(|peer| {
            peer.key == Some(caller)
                || !matches!(&peer.phase, Phase::Live(row)
                    if !row.ready && changed.contains(row.name.as_ref().as_str()))
        });
    }

    pub(crate) fn complete_tool(
        &mut self,
        ticket: Ticket,
        result: Result<ToolResult, (ErrorKind, Option<Message>)>,
        lease: &Lease,
    ) -> io::Result<()> {
        self.sweep(lease);
        let Some(index) = self.peers.iter().position(|peer| peer.has_data(ticket)) else {
            return Ok(());
        };
        let mut peer = self.peers.remove(index);
        let room = self.output_budget(&peer);
        let result = peer.complete_tool(ticket, result, room).and_then(|batch| {
            if let Some(batch) = batch {
                let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
                let super::peer::Phase::Live(row) = &mut peer.phase else {
                    return Err(io::ErrorKind::InvalidData.into());
                };
                self.invocations.router.confirm_registration(batch);
                row.tools = self
                    .invocations
                    .router
                    .names(key)
                    .map_err(|error| io::Error::other(error.to_string()))?;
            }
            Ok(())
        });
        self.finish(peer, result.is_ok());
        match result {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(()),
            result => result,
        }
    }

    pub(crate) fn complete_data(
        &mut self,
        ticket: Ticket,
        result: DataReply,
        lease: &Lease,
    ) -> io::Result<bool> {
        self.sweep(lease);
        self.queue_data(ticket, result)
    }

    pub(crate) fn queue_data(&mut self, ticket: Ticket, result: DataReply) -> io::Result<bool> {
        let now = Instant::now();
        self.prune(|peer| {
            (peer.key.is_none() || peer.mux())
                && peer.next_deadline().is_none_or(|deadline| now < deadline)
        });
        // Also when the caller is gone: the migration can be committed.
        if let Some(caller) = self.migrating.remove(&ticket)
            && let Ok(Outcome::Migrated { tables, .. }) = &result
        {
            self.end_failed(caller, tables);
        }
        let Some(index) = self.peers.iter().position(|peer| peer.has_data(ticket)) else {
            return Ok(false);
        };
        let mut peer = self.peers.remove(index);
        let room = self.output_budget(&peer);
        let result = peer.complete_data(ticket, result, room);
        let keep = result.is_ok();
        self.finish(peer, keep);
        match result {
            Ok(deliver) => Ok(keep && deliver),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
            Err(error) => Err(error),
        }
    }
}
