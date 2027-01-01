use std::collections::BTreeMap;
use std::io;
use std::os::fd::AsFd;
use std::path::Path;
use std::time::Instant;

use ko_sys::event::{Events, Interest, Poll, Timer, Token};
use ko_wire::ids::{Instance, PaneId, SessionId};
use ko_wire::protocol::tools::{
    ClientHello, ConnectedAt, ConnectionId, Credential, DatabaseId, Description, EnrollmentSecret,
    ErrorKind, HelloToken, HostGrant, Message, Reply, Request, RequestId, ServerHello, Service,
    ServiceName, ServiceRow, ServiceRowFields, Title, Version, invoke::Operation as InvokeOp,
};
use time::{OffsetDateTime, macros::format_description};

use crate::admission::{Grant, session_directory, session_stem};
use crate::lease::{Lease, Membership};
use crate::storage::data::Command;

mod data;
mod invoke;
mod peer;
mod socket;
mod transaction;

pub(crate) use transaction::{TransactionCall, TransactionResult};

pub use data::PeerKey;
pub(crate) use data::{DataCall, DataOp};
pub use socket::remove_abandoned;

use peer::{Access, FRAME_BYTES, IO_BYTES, Input, LiveOp, PRE_AUTH_BYTES, Peer, Phase, Work};
use socket::Socket;

const PRE_AUTH_PEERS: usize = 32;
const LIVE_PEERS: usize = 128;
const PROOFS: usize = 4;
const TURN_FRAMES: usize = 8;
const SPILL_BYTES: usize = 2 * FRAME_BYTES - (PRE_AUTH_PEERS + LIVE_PEERS) * PRE_AUTH_BYTES;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Ticket {
    epoch: [u8; 16],
    sequence: u64,
}

#[derive(Debug)]
pub struct Proof {
    pub ticket: Ticket,
    pub pane: PaneId,
    pub token: HelloToken,
}

#[derive(Debug)]
pub struct Call {
    pub ticket: Ticket,
    pub op: Operation,
}

#[derive(Debug)]
pub enum Operation {
    Enroll {
        name: ServiceName,
        secret: EnrollmentSecret,
        title: Option<Title>,
        description: Option<Description>,
    },
    Auth {
        credential: Credential,
        title: Option<Title>,
        description: Option<Description>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Metadata {
    pub service: Service,
    pub title: Title,
    pub description: Description,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    Busy,
    Conflict,
    Credential,
}

#[derive(Debug)]
enum Expected {
    Enroll(ServiceName),
    Auth(Service),
}

#[derive(Debug)]
struct Catalog {
    ticket: Ticket,
    expected: Expected,
}

#[derive(Debug)]
pub struct Tools {
    socket: Socket,
    listener: Token,
    timer: Timer,
    armed: Option<Instant>,
    database: DatabaseId,
    instance: Instance,
    session: SessionId,
    owner: PaneId,
    membership: Membership,
    host: Option<HostGrant>,
    epoch: [u8; 16],
    sequence: u64,
    peers: Vec<Peer>,
    retired: Vec<Token>,
    /// The callers of the taken jobs which change tables.
    migrating: BTreeMap<Ticket, PeerKey>,
    data_retired: Vec<PeerKey>,
    proofs: Vec<Ticket>,
    catalog: Option<Catalog>,
    invocations: invoke::Invocations,
    tx: transaction::Transport,
}

impl Tools {
    pub fn start(grant: &mut Grant, database: DatabaseId) -> io::Result<Option<Self>> {
        let Some(lease) = grant.refresh()? else {
            return Ok(None);
        };
        let bound = Self::binding(database, lease)?;
        let stem = session_stem(lease);
        let socket =
            Socket::bind_session(&session_directory(), &stem, &grant.held_lock_metadata()?)?;
        Ok(Some(Self::watch(bound, socket, grant.poll())))
    }

    /// Call after completions and before the next poll wait to arm reply writes.
    pub fn turn(&mut self, grant: &mut Grant, events: &Events) -> io::Result<()> {
        let Some(lease) = grant.refresh()? else {
            let now = Instant::now();
            self.prune(|peer| peer.next_deadline().is_none_or(|deadline| now < deadline));
            return self.interests(grant.poll(), false);
        };
        self.advance(lease, events)?;
        self.sync(grant.poll(), events)
    }

    /// Stop before releasing the grant and its session lock.
    pub fn stop(self, grant: &mut Grant) -> io::Result<()> {
        self.unwatch(grant.poll())
    }

    pub(crate) fn path(&self) -> &Path {
        &self.socket.path
    }

    pub fn set_host(&mut self, host: Option<HostGrant>) {
        self.host = host;
        self.prune(|peer| !matches!(peer.access, Some(Access::Host(_))));
    }

    pub fn rows(&mut self, lease: &Lease) -> Vec<ServiceRow> {
        self.sweep(lease);
        self.list(None)
    }

    pub fn current(&mut self, ticket: Ticket, lease: &Lease) -> bool {
        let valid = self.valid(lease);
        self.peers
            .iter_mut()
            .find(|peer| running(peer, ticket))
            .is_some_and(|peer| {
                if valid {
                    peer.quiet(lease)
                } else {
                    peer.revoke();
                    false
                }
            })
    }

    /// Cancel only taken work that has not been dispatched. Drain and complete dispatched work.
    pub fn cancel(&mut self, ticket: Ticket) {
        if let Some(index) = self.proofs.iter().position(|saved| *saved == ticket) {
            self.proofs.swap_remove(index);
        }
        self.catalog.take_if(|job| job.ticket == ticket);
        if let Some(peer) = self.peers.iter_mut().find(|peer| running(peer, ticket)) {
            peer.revoke();
        }
    }

    pub fn take_proof(&mut self, lease: &Lease) -> Option<Proof> {
        if !self.valid(lease) || self.proofs.len() == PROOFS {
            return None;
        }
        let peer = self.queued(lease, |phase| match phase {
            Phase::Proof(Work::Queued(proof)) => Some(proof.ticket),
            _ => None,
        })?;
        let Phase::Proof(Work::Queued(proof)) = std::mem::replace(&mut peer.phase, Phase::Closed)
        else {
            return None;
        };
        peer.phase = Phase::Proof(Work::Running(proof.ticket));
        self.proofs.push(proof.ticket);
        Some(proof)
    }

    pub fn complete_proof(
        &mut self,
        ticket: Ticket,
        instance: Option<Instance>,
        lease: &Lease,
    ) -> io::Result<()> {
        let Some(index) = self.proofs.iter().position(|active| *active == ticket) else {
            return Ok(());
        };
        self.proofs.swap_remove(index);
        if !self.current(ticket, lease) {
            return Ok(());
        }
        let Some(index) = self
            .peers
            .iter()
            .position(|peer| matches!(peer.phase, Phase::Proof(Work::Running(t)) if t == ticket))
        else {
            return Ok(());
        };
        let mut peer = self.peers.swap_remove(index);
        let result = if instance.as_ref() == Some(&self.instance) {
            self.welcome(&mut peer)
        } else {
            self.refuse(&mut peer, ErrorKind::Credential)
        };
        self.finish(peer, result.is_ok());
        result.or_else(peer_backpressure)
    }

    pub fn take_catalog(&mut self, lease: &Lease) -> Option<Call> {
        if !self.valid(lease) || self.catalog.is_some() {
            return None;
        }
        let peer = self.queued(lease, |phase| match phase {
            Phase::Catalog(Work::Queued(call)) => Some(call.ticket),
            _ => None,
        })?;
        let Phase::Catalog(Work::Queued(call)) = std::mem::replace(&mut peer.phase, Phase::Closed)
        else {
            return None;
        };
        let expected = match &call.op {
            Operation::Enroll { name, .. } => Expected::Enroll(name.clone()),
            Operation::Auth { credential, .. } => Expected::Auth(credential.service.clone()),
        };
        peer.phase = Phase::Catalog(Work::Running(call.ticket));
        self.catalog = Some(Catalog {
            ticket: call.ticket,
            expected,
        });
        Some(call)
    }

    pub fn complete_catalog(
        &mut self,
        ticket: Ticket,
        outcome: Result<Metadata, Rejection>,
        lease: &Lease,
    ) -> io::Result<()> {
        let Some(catalog) = self.catalog.take_if(|job| job.ticket == ticket) else {
            return Ok(());
        };
        let current = self.current(ticket, lease);
        if let Ok(metadata) = &outcome {
            let matches = match &catalog.expected {
                Expected::Enroll(name) => *name == metadata.service.name,
                Expected::Auth(service) => *service == metadata.service,
            };
            if !matches {
                return Err(io::ErrorKind::InvalidData.into());
            }
            for peer in &mut self.peers {
                if let Phase::Authenticating(row) | Phase::Live(row) = &mut peer.phase
                    && row.id == metadata.service.id
                {
                    row.title.clone_from(&metadata.title);
                    row.description.clone_from(&metadata.description);
                }
            }
        }
        if !current {
            return Ok(());
        }
        let Some(index) = self.peers.iter().position(|peer| running(peer, ticket)) else {
            return Ok(());
        };
        let mut peer = self.peers.swap_remove(index);
        let result = self.catalog_reply(&mut peer, catalog.expected, outcome);
        self.finish(peer, result.is_ok());
        result.or_else(peer_backpressure)
    }

    fn catalog_reply(
        &self,
        peer: &mut Peer,
        expected: Expected,
        outcome: Result<Metadata, Rejection>,
    ) -> io::Result<()> {
        let id = peer.last.clone().ok_or(io::ErrorKind::InvalidData)?;
        let metadata = match outcome {
            Ok(metadata) => metadata,
            Err(rejection) => {
                return self.reject(
                    peer,
                    id,
                    match rejection {
                        Rejection::Busy => ErrorKind::Busy,
                        Rejection::Conflict => ErrorKind::Conflict,
                        Rejection::Credential => ErrorKind::Credential,
                    },
                );
            }
        };
        let service = metadata.service;
        let budget = self.output_budget(peer);
        match expected {
            Expected::Enroll(_) => {
                peer.reply(
                    &Reply::Enrolled {
                        id,
                        service: service.clone(),
                    },
                    budget,
                )?;
                peer.phase = Phase::Enrolled(service);
            }
            Expected::Auth(_) => {
                let connected_at = OffsetDateTime::now_utc()
                    .format(format_description!(
                        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
                    ))
                    .map_err(io::Error::other)?;
                peer.reply(
                    &Reply::Authenticated {
                        id,
                        service: service.clone(),
                    },
                    budget,
                )?;
                peer.phase = Phase::Authenticating(ServiceRowFields {
                    connection: peer.connection.take().ok_or(io::ErrorKind::InvalidData)?,
                    id: service.id,
                    name: service.name,
                    title: metadata.title,
                    description: metadata.description,
                    connected_at: ConnectedAt::try_from(connected_at).map_err(io::Error::other)?,
                    ready: false,
                    tools: Vec::new(),
                });
            }
        }
        Ok(())
    }

    fn binding(database: DatabaseId, lease: &Lease) -> io::Result<Bound> {
        let instance = lease.instance().clone();
        let session = lease.session();
        let owner = lease.owner();
        let membership = lease
            .membership(owner)
            .ok_or(io::ErrorKind::PermissionDenied)?;
        let epoch = ko_sys::entropy::bytes()?;
        Ok(Bound {
            epoch,
            database,
            instance,
            session,
            owner,
            membership,
        })
    }

    fn watch(bound: Bound, socket: Socket, poll: &mut Poll) -> Self {
        let listener = poll.watch(socket.listener.as_fd(), Interest::Read);
        Self {
            socket,
            listener,
            timer: poll.timer(),
            armed: None,
            database: bound.database,
            instance: bound.instance,
            session: bound.session,
            owner: bound.owner,
            membership: bound.membership,
            host: None,
            epoch: bound.epoch,
            sequence: 0,
            peers: Vec::new(),
            retired: Vec::new(),
            migrating: BTreeMap::new(),
            data_retired: Vec::new(),
            proofs: Vec::new(),
            catalog: None,
            invocations: invoke::Invocations::new(),
            tx: transaction::Transport::new(),
        }
    }

    fn unwatch(mut self, poll: &mut Poll) -> io::Result<()> {
        poll.unwatch(self.listener);
        poll.free(self.timer);
        for token in self
            .retired
            .iter()
            .copied()
            .chain(self.peers.iter().map(|peer| peer.token))
        {
            poll.unwatch(token);
        }
        self.socket.unlink()
    }

    fn valid(&self, lease: &Lease) -> bool {
        lease.instance() == &self.instance
            && lease.session() == self.session
            && lease.owner() == self.owner
            && lease.membership(self.owner) == Some(self.membership)
    }

    fn sweep(&mut self, lease: &Lease) {
        let valid = self.valid(lease);
        self.prune(|peer| valid && peer.current(lease));
    }

    fn queued(&mut self, lease: &Lease, ticket: fn(&Phase) -> Option<Ticket>) -> Option<&mut Peer> {
        let index = loop {
            let (index, _) = self
                .peers
                .iter()
                .enumerate()
                .filter_map(|(index, peer)| Some((index, ticket(&peer.phase)?)))
                .min_by_key(|(_, ticket)| *ticket)?;
            if self.peers.get_mut(index)?.quiet(lease) {
                break index;
            }
        };
        self.peers.get_mut(index)
    }

    fn finish(&mut self, mut peer: Peer, keep: bool) {
        if !keep {
            self.retired.push(peer.token);
            peer.revoke();
        }
        if !peer.mux() {
            self.data_retired.extend(peer.retire_data());
            self.retire_invocations(&mut peer);
        }
        if keep {
            self.peers.push(peer);
        }
    }

    fn prune(&mut self, mut keep: impl FnMut(&Peer) -> bool) {
        let mut removed = Vec::new();
        self.peers.retain_mut(|peer| {
            if keep(peer) {
                return true;
            }
            peer.revoke();
            self.retired.push(peer.token);
            self.data_retired.extend(peer.retire_data());
            removed.extend(peer.key.take());
            false
        });
        while !removed.is_empty() {
            for key in removed.drain(..) {
                self.retire_generation(key);
            }
            self.peers.retain_mut(|peer| {
                if peer.key.is_some() && !peer.mux() {
                    self.retired.push(peer.token);
                    self.data_retired.extend(peer.retire_data());
                    removed.extend(peer.key.take());
                    false
                } else {
                    true
                }
            });
        }
    }

    fn advance(&mut self, lease: &Lease, events: &Events) -> io::Result<()> {
        self.sweep(lease);
        if !self.valid(lease) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut index = 0;
        while let Some(peer) = self.peers.get(index) {
            let event = events
                .ready()
                .iter()
                .find(|event| event.token == peer.token);
            let read = event.is_some_and(|event| event.read);
            let write = event.is_some_and(|event| event.write);
            if !read && !write && !peer.buffered() {
                index = index.saturating_add(1);
                continue;
            }
            let mut peer = self.peers.remove(index);
            let input_budget = budget(self.peers.iter().map(Peer::input_bytes));
            let result = if peer.mux() {
                self.read_live(&mut peer, lease, read, input_budget)
            } else if read && peer.serial() {
                match peer.read(input_budget) {
                    Ok(Some(_)) if !peer.current(lease) => Err(io::ErrorKind::BrokenPipe.into()),
                    Ok(Some(Input::Hello(hello))) => {
                        let result = self.admit(&mut peer, hello, lease);
                        if let Err(error) = &result
                            && error.kind() != io::ErrorKind::WouldBlock
                        {
                            self.finish(peer, false);
                            return result;
                        }
                        result
                    }
                    Ok(Some(Input::Request(request))) => self.request(&mut peer, request),
                    Ok(None) => Ok(()),
                    Err(error) => Err(error),
                }
            } else {
                Ok(())
            };
            let keep = result.is_ok()
                && peer.current(lease)
                && (!write || ((!peer.serial() || peer.quiet(lease)) && peer.write().is_ok()))
                && peer.current(lease)
                && self.connect_invocations(&mut peer).is_ok();
            if keep {
                if !peer.mux() {
                    self.data_retired.extend(peer.retire_data());
                    self.retire_invocations(&mut peer);
                }
                self.peers.insert(index, peer);
                index = index.saturating_add(1);
            } else {
                self.finish(peer, false);
            }
        }
        for _ in 0..TURN_FRAMES {
            self.sweep(lease);
            let Some(index) = self
                .peers
                .iter()
                .position(Peer::rollback_ready)
                .or_else(|| self.peers.iter().position(Peer::dispatchable))
            else {
                break;
            };
            let mut peer = self.peers.remove(index);
            let keep = peer.current(lease)
                && self.dispatch(&mut peer, lease).is_ok()
                && peer.current(lease);
            self.finish(peer, keep);
        }
        self.sweep(lease);
        Ok(())
    }

    fn sync(&mut self, poll: &mut Poll, events: &Events) -> io::Result<()> {
        if events
            .ready()
            .iter()
            .any(|event| event.token == self.listener && event.read)
        {
            let mut pre_auth = self
                .peers
                .iter()
                .filter(|peer| !peer.phase.established())
                .count();
            for _ in 0..16 {
                let stream = match self.socket.listener.accept() {
                    Ok((stream, _)) => stream,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error)
                        if matches!(
                            error.kind(),
                            io::ErrorKind::Interrupted | io::ErrorKind::ConnectionAborted
                        ) =>
                    {
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                if pre_auth >= PRE_AUTH_PEERS
                    || ko_sys::sock::peer_uid(stream.as_fd()).ok() != Some(ko_sys::sock::uid())
                    || stream.set_nonblocking(true).is_err()
                {
                    continue;
                }
                let token = poll.watch(stream.as_fd(), Interest::Read);
                self.peers.push(Peer::new(stream, token));
                pre_auth = pre_auth.saturating_add(1);
            }
        }
        self.interests(poll, true)
    }

    fn interests(&mut self, poll: &mut Poll, active: bool) -> io::Result<()> {
        for token in self.retired.drain(..) {
            poll.unwatch(token);
        }
        poll.interest(
            self.listener,
            if active {
                Interest::Read
            } else {
                Interest::Idle
            },
        );
        for peer in &self.peers {
            poll.interest(
                peer.token,
                if active {
                    peer.interest()
                } else {
                    Interest::Idle
                },
            );
        }
        let deadline = if active
            && self
                .peers
                .iter()
                .any(|peer| peer.buffered() || peer.dispatchable())
        {
            Some(Instant::now())
        } else {
            self.peers.iter().filter_map(Peer::next_deadline).min()
        };
        if deadline != self.armed || deadline.is_some() && !poll.is_active(self.timer) {
            match deadline {
                Some(deadline) => poll.start(
                    self.timer,
                    deadline.saturating_duration_since(Instant::now()),
                    None,
                )?,
                None => poll.stop(self.timer),
            }
            self.armed = deadline;
        }
        Ok(())
    }

    fn ticket(&mut self) -> io::Result<Ticket> {
        self.sequence = self
            .sequence
            .checked_add(1)
            .ok_or(io::ErrorKind::InvalidData)?;
        Ok(Ticket {
            epoch: self.epoch,
            sequence: self.sequence,
        })
    }

    fn output_budget(&self, peer: &Peer) -> usize {
        peer.ordinary_budget(budget(self.peers.iter().map(Peer::output_charge)))
    }

    fn welcome(&self, peer: &mut Peer) -> io::Result<()> {
        let connection =
            ConnectionId::try_from(ko_sys::entropy::hex(16)?).map_err(io::Error::other)?;
        if self.peers.iter().any(|peer| {
            peer.connection.as_ref() == Some(&connection)
                || matches!(&peer.phase, Phase::Authenticating(row) | Phase::Live(row) if row.connection == connection)
        }) {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        peer.hello(
            &ServerHello::Welcome {
                version: Version,
                instance: self.instance.clone(),
                session: self.session,
                database: self.database.clone(),
                connection: connection.clone(),
            },
            self.output_budget(peer),
        )?;
        peer.connection = Some(connection);
        peer.phase = Phase::Fresh;
        Ok(())
    }

    fn refuse(&self, peer: &mut Peer, kind: ErrorKind) -> io::Result<()> {
        peer.phase = Phase::Closed;
        peer.hello(
            &ServerHello::Refused {
                kind,
                message: message(kind)?,
            },
            self.output_budget(peer),
        )
    }

    fn reject(&self, peer: &mut Peer, id: RequestId, kind: ErrorKind) -> io::Result<()> {
        peer.reply(
            &Reply::Error {
                id,
                kind,
                message: message(kind)?,
            },
            self.output_budget(peer),
        )?;
        peer.close_after_reply();
        Ok(())
    }

    fn admit(&mut self, peer: &mut Peer, hello: ClientHello, lease: &Lease) -> io::Result<()> {
        match hello {
            ClientHello::Hello {
                instance,
                session,
                database,
                pane,
                token,
                ..
            } => {
                if instance != self.instance
                    || session != self.session
                    || database.is_some_and(|db| db != self.database)
                {
                    return self.refuse(peer, ErrorKind::Refused);
                }
                let Some(membership) = lease.membership(pane) else {
                    return self.refuse(peer, ErrorKind::Refused);
                };
                peer.access = Some(Access::Pane(pane, membership));
                peer.phase = Phase::Proof(Work::Queued(Proof {
                    ticket: self.ticket()?,
                    pane,
                    token,
                }));
                Ok(())
            }
            ClientHello::HostHello { grant, .. } => {
                if !self.host.as_ref().is_some_and(|host| {
                    host.as_ref()
                        .bytes()
                        .zip(grant.as_ref().bytes())
                        .fold(0, |diff, (a, b)| diff | (a ^ b))
                        == 0
                }) {
                    return self.refuse(peer, ErrorKind::Credential);
                }
                peer.access = Some(Access::Host(self.membership));
                self.welcome(peer)
            }
        }
    }

    fn request(&mut self, peer: &mut Peer, request: Request) -> io::Result<()> {
        let id = request.id().clone();
        if !accept_id(peer, &id) {
            return self.reject(peer, id, ErrorKind::Invalid);
        }
        let op = match request {
            Request::Enroll {
                name,
                secret,
                title,
                description,
                ..
            } if matches!(peer.phase, Phase::Fresh) => Operation::Enroll {
                name,
                secret,
                title,
                description,
            },
            Request::Auth {
                credential,
                title,
                description,
                ..
            } if matches!(&peer.phase, Phase::Fresh)
                || matches!(&peer.phase, Phase::Enrolled(service) if *service == credential.service) =>
            {
                let live = self
                    .peers
                    .iter()
                    .filter(|peer| {
                        matches!(
                            &peer.phase,
                            Phase::Authenticating(_)
                                | Phase::Live(_)
                                | Phase::ClosingLive
                                | Phase::Catalog(Work::Queued(Call {
                                    op: Operation::Auth { .. },
                                    ..
                                }))
                        )
                    })
                    .count();
                let reserved = self
                    .catalog
                    .as_ref()
                    .is_some_and(|job| matches!(job.expected, Expected::Auth(_)));
                if live.saturating_add(usize::from(reserved)) >= LIVE_PEERS {
                    return self.reject(peer, id, ErrorKind::Busy);
                }
                Operation::Auth {
                    credential,
                    title,
                    description,
                }
            }
            _ => return self.reject(peer, id, ErrorKind::Invalid),
        };
        peer.phase = Phase::Catalog(Work::Queued(Call {
            ticket: self.ticket()?,
            op,
        }));
        // The catalog job waits for the write lock as long as a transaction holds it.
        peer.deadline = None;
        Ok(())
    }

    fn read_live(
        &mut self,
        peer: &mut Peer,
        lease: &Lease,
        read: bool,
        budget: usize,
    ) -> io::Result<()> {
        let mut allowance = if read { IO_BYTES } else { 0 };
        for _ in 0..TURN_FRAMES {
            let Some((request, bytes)) = peer.read_live(budget, &mut allowance)? else {
                break;
            };
            if !peer.current(lease) {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            let id = request.id().clone();
            if !accept_id(peer, &id) {
                return self.reject(peer, id, ErrorKind::Invalid);
            }
            let op = match request {
                Request::Ready { .. } => LiveOp::Ready,
                Request::ListServices { .. } => LiveOp::List,
                Request::Data {
                    op: ko_wire::protocol::tools::data::Operation::Execute { statement },
                    tx: Some(tx),
                    ..
                } => LiveOp::Transaction {
                    op: transaction::Request::Execute {
                        tx,
                        command: Command::Statement(statement),
                    },
                    bytes,
                },
                Request::Data {
                    op: ko_wire::protocol::tools::data::Operation::Rows { rows },
                    tx: Some(tx),
                    ..
                } => LiveOp::Transaction {
                    op: transaction::Request::Execute {
                        tx,
                        command: Command::Rows(rows),
                    },
                    bytes,
                },
                Request::Transaction { op, .. } => LiveOp::Transaction {
                    op: transaction::Request::Control(op),
                    bytes,
                },
                Request::Data {
                    op: ko_wire::protocol::tools::data::Operation::Tables { query },
                    ..
                } => LiveOp::Data {
                    op: Box::new(DataOp::Tool(crate::storage::data::ToolOp::Tables { query })),
                    bytes,
                },
                Request::Data {
                    op: ko_wire::protocol::tools::data::Operation::DescribeTable { name },
                    ..
                } => LiveOp::Data {
                    op: Box::new(DataOp::Tool(crate::storage::data::ToolOp::DescribeTable {
                        name,
                    })),
                    bytes,
                },
                Request::Data { op, .. } => LiveOp::Data {
                    op: Box::new(DataOp::Data(op)),
                    bytes,
                },
                Request::Invoke {
                    op:
                        InvokeOp::Return {
                            invocation,
                            outcome,
                        },
                    ..
                } => {
                    self.return_invocation(peer, id, &invocation, outcome)?;
                    continue;
                }
                Request::Invoke {
                    op: InvokeOp::Register { tools },
                    ..
                } => LiveOp::Data {
                    op: Box::new(DataOp::Tool(crate::storage::data::ToolOp::Register {
                        tools,
                        keep: Vec::new(),
                    })),
                    bytes,
                },
                Request::Invoke {
                    op: InvokeOp::Search { query },
                    ..
                } => LiveOp::Data {
                    op: Box::new(DataOp::Tool(crate::storage::data::ToolOp::Search { query })),
                    bytes,
                },
                Request::Invoke {
                    op: InvokeOp::Describe { name },
                    ..
                } => LiveOp::Data {
                    op: Box::new(DataOp::Tool(crate::storage::data::ToolOp::Describe {
                        name,
                    })),
                    bytes,
                },
                Request::Invoke { op, tx, .. } => LiveOp::Invoke {
                    op: Box::new(op),
                    tx,
                    bytes,
                },
                Request::Cancel { target, .. } if target.as_ref() < id.as_ref() => {
                    self.cancel_transaction(peer, &target);
                    peer.cancel(id, target.clone())?;
                    self.cancel_invocation(peer, &target);
                    continue;
                }
                _ => return self.reject(peer, id, ErrorKind::Invalid),
            };
            if self.ordinary(peer) >= peer::ACTIVE {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            peer.admit(id, op)?;
            if !peer.queued_input_fits(budget) {
                return Err(io::ErrorKind::WouldBlock.into());
            }
        }
        Ok(())
    }

    fn dispatch(&mut self, peer: &mut Peer, lease: &Lease) -> io::Result<()> {
        let (id, op) = peer.take_work().ok_or(io::ErrorKind::InvalidData)?;
        let budget = self.output_budget(peer);
        match op {
            LiveOp::Data { .. } => Err(io::ErrorKind::InvalidData.into()),
            LiveOp::Invoke { op, tx, .. } => self.dispatch_invocation(peer, id, *op, tx, lease),
            LiveOp::Transaction { op, .. } => self.stage_transaction(peer, id, op).map(|_| ()),
            LiveOp::Ready if matches!(&peer.phase, Phase::Live(row) if !row.ready) => {
                peer.reply(&Reply::Ready { id }, budget)?;
                self.ready_invocations(peer)
            }
            LiveOp::Ready => peer.reply(
                &Reply::Error {
                    id,
                    kind: ErrorKind::Invalid,
                    message: message(ErrorKind::Invalid)?,
                },
                budget,
            ),
            LiveOp::List => {
                let size = self.listed(Some(peer)).fold(64_usize, |size, row| {
                    let text = row
                        .name
                        .as_ref()
                        .len()
                        .saturating_add(row.title.as_ref().len())
                        .saturating_add(row.description.as_ref().len());
                    let names = row.tools.iter().fold(2usize, |bytes, tool| {
                        bytes.saturating_add(tool.as_ref().len()).saturating_add(3)
                    });
                    size.saturating_add(256)
                        .saturating_add(text.saturating_mul(6))
                        .saturating_add(names)
                });
                let reply = if size <= budget {
                    Reply::Services {
                        id,
                        rows: self.list(Some(peer)),
                    }
                } else {
                    Reply::Error {
                        id,
                        kind: ErrorKind::Busy,
                        message: message(ErrorKind::Busy)?,
                    }
                };
                peer.reply(&reply, budget)
            }
        }
    }

    fn listed<'a>(&'a self, own: Option<&'a Peer>) -> impl Iterator<Item = &'a ServiceRowFields> {
        self.peers
            .iter()
            .chain(own)
            .filter_map(|peer| match &peer.phase {
                Phase::Authenticating(row) | Phase::Live(row) => Some(row),
                _ => None,
            })
    }

    fn list(&self, own: Option<&Peer>) -> Vec<ServiceRow> {
        let mut rows: Vec<_> = self
            .listed(own)
            .filter_map(|row| ServiceRow::try_from(row.clone()).ok())
            .collect();
        rows.sort_unstable_by(|a, b| {
            let (a, b) = (a.as_ref(), b.as_ref());
            (
                a.name.as_ref(),
                a.connected_at.as_ref(),
                a.connection.as_ref(),
            )
                .cmp(&(
                    b.name.as_ref(),
                    b.connected_at.as_ref(),
                    b.connection.as_ref(),
                ))
        });
        rows
    }
}

#[derive(Debug)]
struct Bound {
    epoch: [u8; 16],
    database: DatabaseId,
    instance: Instance,
    session: SessionId,
    owner: PaneId,
    membership: Membership,
}

fn accept_id(peer: &mut Peer, id: &RequestId) -> bool {
    if peer
        .last
        .as_ref()
        .is_some_and(|last| last.as_ref() >= id.as_ref())
    {
        return false;
    }
    peer.last = Some(id.clone());
    true
}

fn running(peer: &Peer, ticket: Ticket) -> bool {
    matches!(peer.phase, Phase::Proof(Work::Running(t)) | Phase::Catalog(Work::Running(t)) if t == ticket)
}

fn budget(used: impl Iterator<Item = usize>) -> usize {
    let spill = used.map(|bytes| bytes.saturating_sub(PRE_AUTH_BYTES)).sum();
    PRE_AUTH_BYTES.saturating_add(SPILL_BYTES.saturating_sub(spill))
}

fn peer_backpressure(error: io::Error) -> io::Result<()> {
    if error.kind() == io::ErrorKind::WouldBlock {
        Ok(())
    } else {
        Err(error)
    }
}

fn message(kind: ErrorKind) -> io::Result<Message> {
    Message::try_from(
        match kind {
            ErrorKind::Invalid => "Invalid request",
            ErrorKind::Refused => "The broker refused the operation",
            ErrorKind::Credential => "Invalid credential",
            ErrorKind::Conflict => "The request conflicts with existing data or a name in use",
            ErrorKind::Busy => "The broker cannot do the operation now",
            ErrorKind::Unavailable => "The service or the tool is not available",
            ErrorKind::Internal => "Broker error",
            ErrorKind::Cancelled => "Request cancelled",
            ErrorKind::UnknownOutcome => "Request outcome unknown",
            ErrorKind::Expired => {
                "The transaction ended because it was idle. Nothing was saved. \
                 Do slow work before transact(), and use tx.execute inside it."
            }
        }
        .to_owned(),
    )
    .map_err(io::Error::other)
}

#[cfg(test)]
mod tests;
