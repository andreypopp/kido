use std::{collections::VecDeque, io, time::Instant};

use ko_wire::protocol::tools::{
    ErrorKind, Reply, RequestId, Service, data,
    transaction::{Handle, Operation, Outcome},
};

use crate::{
    lease::Lease,
    transactions::{Ack, Effect, Error, Job, Operation as JobOp, Reply as TxReply, Transactions},
};

use super::{PeerKey, Ticket, Tools, message, peer::{LiveOp, Peer, Phase}};

#[derive(Debug)]
pub(crate) struct TransactionCall {
    pub job: Job,
    pub execute: Option<(Service, data::Statement)>,
}

#[derive(Debug)]
pub(crate) enum TransactionResult {
    Begun,
    Executed(data::Query),
    Committed,
    RolledBack,
    Rejected(ErrorKind),
    Unconfirmed,
}

#[derive(Debug)]
pub(super) enum Request {
    Control(Operation),
    Execute { tx: Handle, statement: data::Statement },
}

#[derive(Debug)]
struct Pending {
    job: Job,
    ticket: Ticket,
    peer: PeerKey,
    id: RequestId,
}

#[derive(Debug)]
pub(super) struct Transport {
    pub(super) engine: Transactions<PeerKey, Ticket>,
    pending: Vec<Pending>,
    rollbacks: VecDeque<Job>,
}

impl Transport {
    pub(super) fn new() -> Self {
        Self {
            engine: Transactions::new(),
            pending: Vec::new(),
            rollbacks: VecDeque::new(),
        }
    }

    pub(super) fn count(&self, key: Option<PeerKey>) -> usize {
        self.pending.iter().filter(|pending| Some(pending.peer) == key).count()
    }
}

impl Tools {
    pub(crate) fn take_transaction(&mut self, lease: &Lease) -> Option<TransactionCall> {
        self.sweep(lease);
        self.expire_transactions(None, Instant::now());
        if self.rollback_queued() || !self.data_retired.is_empty() {
            return None;
        }
        let index = self.peers.iter().position(Peer::transaction_ready)?;
        let mut peer = self.peers.remove(index);
        let (call, keep) = match peer.take_work() {
            Some((id, LiveOp::Transaction { op, .. })) => match self.stage_transaction(&mut peer, id, op) {
                Ok(call) => (call, true),
                Err(_) => (None, false),
            },
            _ => (None, false),
        };
        self.finish(peer, keep);
        call
    }

    pub(super) fn rollback_queued(&self) -> bool {
        self.tx.rollbacks.iter().any(|&job| self.rollback_current(job))
    }

    pub(crate) fn take_rollback(&mut self) -> Option<Job> {
        while let Some(job) = self.tx.rollbacks.pop_front() {
            if self.rollback_current(job) {
                return Some(job);
            }
        }
        None
    }

    pub(crate) fn rollback_current(&self, job: Job) -> bool {
        job.operation() == JobOp::Rollback && self.tx.engine.current(job, Instant::now())
    }

    pub(crate) fn transaction_current(&mut self, job: Job, lease: &Lease) -> bool {
        self.sweep(lease);
        let now = Instant::now();
        self.expire_transactions(None, now);
        self.expire_invocations(None, now);
        self.tx.engine.current(job, now)
            && self.tx.pending.iter().any(|pending| pending.job == job
                && self.peers.iter().any(|peer| peer.key == Some(pending.peer) && peer.mux()))
    }

    pub(crate) fn transaction_dispatched(&mut self, job: Job) -> io::Result<()> {
        self.tx.engine.dispatched(job).map_err(invalid_ack)
    }

    pub(crate) fn reject_unsent(&mut self, job: Job) -> io::Result<()> {
        let effects = self.tx.engine.reject_unsent(job).map_err(invalid_ack)?;
        self.apply_transaction_effects(None, effects, None)
    }

    pub(crate) fn complete_transaction(&mut self, job: Job, result: TransactionResult) -> io::Result<()> {
        let now = Instant::now();
        self.expire_transactions(None, now);
        self.expire_invocations(None, now);
        let ack = match (job.operation(), &result) {
            (JobOp::Begin, TransactionResult::Begun) => Ack::Began,
            (JobOp::Execute(_), TransactionResult::Executed(_)) => Ack::Executed,
            (JobOp::Commit, TransactionResult::Committed) => Ack::Committed,
            (JobOp::Rollback, TransactionResult::RolledBack) => Ack::RolledBack,
            (JobOp::Begin, TransactionResult::Rejected(_)) => Ack::BeginRefused,
            (JobOp::Execute(_), TransactionResult::Rejected(_)) => Ack::ExecuteRejected,
            (JobOp::Commit, TransactionResult::Rejected(_)) => Ack::EndRejected,
            (JobOp::Rollback, TransactionResult::Rejected(_)) | (_, TransactionResult::Unconfirmed) => Ack::Unconfirmed,
            _ => return Err(invalid_ack(Error::UnexpectedAck)),
        };
        let effects = self.tx.engine.acknowledge(job, ack).map_err(invalid_ack)?;
        self.apply_transaction_effects(None, effects, Some(result))
    }

    pub(super) fn stage_transaction(&mut self, peer: &mut Peer, id: RequestId, op: Request) -> io::Result<Option<TransactionCall>> {
        let now = Instant::now();
        self.expire_transactions(Some(peer), now);
        let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
        let Phase::Live(row) = &peer.phase else { return Err(io::ErrorKind::BrokenPipe.into()) };
        let ticket = self.ticket()?;
        let (job, execute) = match op {
            Request::Control(Operation::Begin { invocation }) => (
                self.begin_transaction(key, ticket, invocation, now), None,
            ),
            Request::Control(Operation::Commit { tx }) => (self.tx.engine.commit(key, &tx, ticket), None),
            Request::Control(Operation::Rollback { tx }) => (self.tx.engine.rollback(key, &tx, ticket), None),
            Request::Execute { tx, statement } => {
                let actor = Service { id: row.id.clone(), name: row.name.clone() };
                (self.tx.engine.execute(key, &tx, ticket), Some((actor, statement)))
            }
        };
        let job = match job {
            Ok(job) => job,
            Err(error) => {
                let kind = error_kind(error);
                peer.reply(&Reply::Error { id, kind, message: message(kind)? }, self.output_budget(peer))?;
                return Ok(None);
            }
        };
        self.tx.pending.push(Pending { job, ticket, peer: key, id });
        if job.operation() == JobOp::Rollback {
            self.tx.rollbacks.push_back(job);
            Ok(None)
        } else {
            Ok(Some(TransactionCall { job, execute }))
        }
    }

    pub(super) fn cancel_transaction(&mut self, peer: &mut Peer, id: &RequestId) {
        if let Some((key, handle)) = peer.key.zip(peer.queued_commit(id)) {
            let effects = self.tx.engine.veto_commit(key, handle);
            let _ = self.apply_transaction_effects(Some(peer), effects, None);
        }
        let ticket = self.tx.pending.iter().find_map(|pending| {
            (Some(pending.peer) == peer.key && &pending.id == id
                && pending.job.operation() != JobOp::Rollback)
                .then_some(pending.ticket)
        });
        if let Some(ticket) = ticket {
            let effects = self.tx.engine.cancel_request(ticket);
            let _ = self.apply_transaction_effects(Some(peer), effects, None);
        }
    }

    pub(super) fn expire_transactions(&mut self, peer: Option<&mut Peer>, now: Instant) {
        if self.tx.engine.due(now) {
            let effects = self.tx.engine.expire(now);
            let _ = self.apply_transaction_effects(peer, effects, None);
        }
    }

    pub(super) fn apply_transaction_reply(
        &mut self, own: Option<&mut Peer>, ticket: Ticket, outcome: Result<TxReply, Error>, result: Option<TransactionResult>,
    ) {
        let Some(index) = self.tx.pending.iter().position(|pending| pending.ticket == ticket) else { return };
        let Pending { id, peer: key, .. } = self.tx.pending.swap_remove(index);
        let reply = match outcome {
            Ok(TxReply::Begun(tx)) => Reply::Transaction { id, outcome: Outcome::Begun { tx } },
            Ok(TxReply::Committed) => Reply::Transaction { id, outcome: Outcome::Committed {} },
            Ok(TxReply::RolledBack) => Reply::Transaction { id, outcome: Outcome::RolledBack {} },
            Ok(TxReply::Executed) => {
                let Some(TransactionResult::Executed(result)) = result else { return };
                Reply::Data { id, outcome: data::Outcome::Executed { result } }
            }
            Err(error) => {
                let kind = match (error, result) {
                    (Error::Storage, Some(TransactionResult::Rejected(kind))) => kind,
                    _ => error_kind(error),
                };
                let Ok(message) = message(kind) else { return };
                Reply::Error { id, kind, message }
            }
        };
        if let Some(peer) = own.filter(|peer| peer.key == Some(key) && peer.mux()) {
            if peer.data_reply(&reply, self.output_budget(peer)).is_err() {
                peer.revoke();
            }
        } else if let Some(index) = self.peers.iter().position(|peer| peer.key == Some(key) && peer.mux()) {
            let mut peer = self.peers.remove(index);
            if peer.data_reply(&reply, self.output_budget(&peer)).is_err() {
                peer.revoke();
            }
            self.peers.insert(index, peer);
        }
    }

    pub(super) fn enqueue_rollback(&mut self, job: Job) {
        self.tx.rollbacks.push_back(job);
    }
}

fn invalid_ack(error: Error) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error.to_string())
}

fn error_kind(error: Error) -> ErrorKind {
    match error {
        Error::Busy => ErrorKind::Busy,
        Error::Inactive => ErrorKind::Refused,
        Error::MustAbort | Error::Aborted | Error::Cancelled => ErrorKind::Cancelled,
        Error::UnknownOutcome => ErrorKind::UnknownOutcome,
        Error::Storage | Error::UnexpectedAck => ErrorKind::Internal,
    }
}
