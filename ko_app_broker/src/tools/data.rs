use std::io;
use std::time::Instant;

use ko_wire::protocol::tools::{
    ErrorKind, Service,
    data::{Operation, Outcome},
};

use crate::admission::Grant;
use crate::lease::Lease;

use super::{TURN_FRAMES, Ticket, Tools, peer::Peer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct PeerKey(pub(super) Ticket);

#[derive(Debug)]
pub struct DataCall {
    pub ticket: Ticket,
    pub peer: PeerKey,
    pub actor: Service,
    pub op: Operation,
    pub deadline: Instant,
}

impl Tools {
    pub fn take_data(&mut self, lease: &Lease) -> Option<DataCall> {
        self.expire_and_sweep(lease);
        if !self.data_retired.is_empty() || self.rollback_waiting() {
            return None;
        }
        let index = self.peers.iter().position(Peer::data_ready)?;
        let ticket = self.ticket().ok()?;
        let call = self.peers.get_mut(index)?.take_data(ticket)?;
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

    pub fn complete_data(
        &mut self,
        ticket: Ticket,
        result: Result<Outcome, ErrorKind>,
        lease: &Lease,
    ) -> io::Result<bool> {
        self.sweep(lease);
        self.queue_data(ticket, result)
    }

    pub(crate) fn queue_data(
        &mut self,
        ticket: Ticket,
        result: Result<Outcome, ErrorKind>,
    ) -> io::Result<bool> {
        let now = Instant::now();
        self.prune(|peer| {
            (peer.key.is_none() || peer.mux())
                && peer.next_deadline().is_none_or(|deadline| now < deadline)
        });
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
