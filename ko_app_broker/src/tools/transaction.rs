use std::{collections::VecDeque, io};

use ko_wire::protocol::tools::{
    ErrorKind, Message, Reply, RequestId, Service, data,
    transaction::{Handle, Operation, Outcome},
};

use crate::{
    lease::Lease,
    transactions::{Ack, Error, Job, Operation as JobOp, Reply as TxReply, Transactions},
};

use std::time::Instant;

use super::{
    PeerKey, Ticket, Tools, message,
    peer::{LiveOp, Peer, Phase},
};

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
    /// The worker refused the job and confirmed there is no live transaction slot.
    Rejected(ErrorKind, Option<Message>),
    Unconfirmed,
}

#[derive(Debug)]
pub(super) enum Request {
    Control(Operation),
    Execute {
        tx: Handle,
        statement: data::Statement,
    },
}

#[derive(Debug)]
struct Pending {
    /// `None` is an end which needs no storage job of its own.
    job: Option<Job>,
    ticket: Ticket,
    peer: PeerKey,
    id: RequestId,
    /// The text of the own statement which closed the transaction before this request.
    text: Option<Message>,
}

#[derive(Debug)]
pub(super) struct Transport {
    pub(super) engine: Transactions<PeerKey, Ticket>,
    pending: Vec<Pending>,
    rollbacks: VecDeque<Job>,
    cancels: VecDeque<Job>,
}

impl Transport {
    pub(super) fn new() -> Self {
        Self {
            engine: Transactions::new(),
            pending: Vec::new(),
            rollbacks: VecDeque::new(),
            cancels: VecDeque::new(),
        }
    }

    pub(super) fn count(&self, key: Option<PeerKey>) -> usize {
        self.pending
            .iter()
            .filter(|pending| Some(pending.peer) == key)
            .count()
    }
}

impl Tools {
    pub(crate) fn take_transaction(&mut self, lease: &Lease) -> Option<TransactionCall> {
        for _ in 0..self.peers.len().max(1) {
            self.sweep(lease);
            if self.rollback_waiting() || !self.data_retired.is_empty() {
                return None;
            }
            let index = self.peers.iter().position(Peer::transaction_ready)?;
            let mut peer = self.peers.remove(index);
            let result = match peer.take_work() {
                Some((id, LiveOp::Transaction { op, .. })) => {
                    self.stage_transaction(&mut peer, id, op)
                }
                _ => Err(io::ErrorKind::InvalidData.into()),
            };
            let keep = result.is_ok() && peer.mux();
            self.finish(peer, keep);
            if let Ok(Some(call)) = result {
                return Some(call);
            }
        }
        None
    }

    /// The next request which the memory limit of the storage link does not hold: the end of a
    /// transaction, or a statement or call of the one which holds the write lock. It passes the
    /// requests which wait before it.
    pub(crate) fn take_holder_transaction(&mut self, lease: &Lease) -> Option<TransactionCall> {
        // Each pass takes one queued request.
        loop {
            self.sweep(lease);
            if !self.data_retired.is_empty() {
                return None;
            }
            let (index, at) = self.peers.iter().enumerate().find_map(|(index, peer)| {
                let key = peer.key.filter(|_| peer.idle())?;
                let at = peer.passing(|op| match op {
                    LiveOp::Transaction { op, .. } => match op {
                        Request::Control(_) => true,
                        Request::Execute { tx, .. } => self.tx.engine.writes(key, tx),
                    },
                    LiveOp::Invoke { tx: Some(tx), .. } => self.tx.engine.writes(key, tx),
                    _ => false,
                })?;
                Some((index, at))
            })?;
            let mut peer = self.peers.remove(index);
            let result = match peer.take_at(at) {
                Some((id, LiveOp::Transaction { op, .. })) => {
                    self.stage_transaction(&mut peer, id, op)
                }
                Some((id, LiveOp::Invoke { op, tx, .. })) => self
                    .dispatch_invocation(&mut peer, id, *op, tx, lease)
                    .map(|()| None),
                _ => Err(io::ErrorKind::InvalidData.into()),
            };
            let keep = result.is_ok() && peer.mux();
            self.finish(peer, keep);
            if let Ok(Some(call)) = result {
                return Some(call);
            }
            if self.rollback_queued() {
                return None;
            }
        }
    }

    pub(super) fn rollback_waiting(&self) -> bool {
        self.rollback_queued() || self.peers.iter().any(Peer::rollback_ready)
    }

    pub(super) fn rollback_queued(&self) -> bool {
        self.tx
            .rollbacks
            .iter()
            .any(|&job| self.rollback_current(job))
    }

    pub(crate) fn take_transaction_cancel(&mut self) -> Option<Job> {
        self.tx.cancels.pop_front()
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
        job.operation() == JobOp::Rollback && self.tx.engine.current(job)
    }

    pub(crate) fn transaction_current(&mut self, job: Job, lease: &Lease) -> bool {
        self.sweep(lease);
        self.tx.engine.current(job)
            && self.tx.pending.iter().any(|pending| {
                pending.job == Some(job)
                    && self
                        .peers
                        .iter()
                        .any(|peer| peer.key == Some(pending.peer) && peer.mux())
            })
    }

    pub(crate) fn transaction_dispatched(&mut self, job: Job) -> io::Result<()> {
        self.tx.engine.dispatched(job).map_err(invalid_ack)
    }

    pub(crate) fn transaction_is_dispatched(&self, job: Job) -> bool {
        self.tx.engine.is_dispatched(job)
    }

    pub(crate) fn reject_unsent(&mut self, job: Job) -> io::Result<()> {
        let effects = self.tx.engine.reject_unsent(job).map_err(invalid_ack)?;
        let settled = self.apply_transaction_effects(None, effects, None);
        self.prune(|peer| peer.key.is_none() || peer.mux());
        settled
    }

    pub(crate) fn complete_transaction(
        &mut self,
        job: Job,
        result: TransactionResult,
    ) -> io::Result<()> {
        let now = Instant::now();
        self.prune(|peer| {
            (peer.key.is_none() || peer.mux())
                && peer.next_deadline().is_none_or(|deadline| now < deadline)
        });
        let ack = match (job.operation(), &result) {
            (JobOp::Begin, TransactionResult::Begun) => Ack::Began,
            (JobOp::Execute(_), TransactionResult::Executed(_)) => Ack::Executed,
            (JobOp::Commit, TransactionResult::Committed) => Ack::Committed,
            (JobOp::Rollback, TransactionResult::RolledBack) => Ack::RolledBack,
            (JobOp::Begin, TransactionResult::Rejected(..)) => Ack::BeginRefused,
            (JobOp::Execute(_), TransactionResult::Rejected(kind, _)) => {
                Ack::ExecuteRejected(*kind)
            }
            (JobOp::Commit, TransactionResult::Rejected(..)) => Ack::EndRejected,
            (JobOp::Rollback, TransactionResult::Rejected(..))
            | (_, TransactionResult::Unconfirmed) => Ack::Unconfirmed,
            _ => return Err(invalid_ack(Error::UnexpectedAck)),
        };
        let result = self
            .tx
            .pending
            .iter()
            .find(|pending| pending.job == Some(job))
            .map(|pending| (pending.ticket, result));
        if let (JobOp::Execute(_), Some((_, TransactionResult::Rejected(_, Some(text))))) =
            (job.operation(), &result)
        {
            self.tx.engine.keep_text(job, text.clone());
        }
        let effects = self.tx.engine.acknowledge(job, ack).map_err(invalid_ack)?;
        let settled = self.apply_transaction_effects(None, effects, result);
        self.prune(|peer| peer.key.is_none() || peer.mux());
        settled
    }

    pub(super) fn stage_transaction(
        &mut self,
        peer: &mut Peer,
        id: RequestId,
        op: Request,
    ) -> io::Result<Option<TransactionCall>> {
        let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
        let Phase::Live(row) = &peer.phase else {
            return Err(io::ErrorKind::BrokenPipe.into());
        };
        let ticket = self.ticket()?;
        let alone = |job: Result<Job, Error>| job.map(|job| (Some(job), Vec::new()));
        // The text of the own statement which closed the transaction, if the request is for it.
        let text = match &op {
            Request::Control(Operation::Commit { tx }) | Request::Execute { tx, .. } => {
                self.tx.engine.text(key, tx).cloned()
            }
            _ => None,
        };
        let (staged, execute) = match op {
            Request::Control(Operation::Begin {
                invocation,
                read_only,
            }) => (
                alone(self.begin_transaction(key, ticket, invocation, read_only)),
                None,
            ),
            Request::Control(Operation::Commit { tx }) => {
                (self.tx.engine.commit(key, &tx, ticket), None)
            }
            Request::Control(Operation::Rollback { tx }) => {
                (self.tx.engine.rollback(key, &tx, ticket), None)
            }
            Request::Execute { tx, statement } => {
                let actor = Service {
                    id: row.id.clone(),
                    name: row.name.clone(),
                };
                let job = self.tx.engine.execute(key, &tx, ticket);
                if job == Err(Error::MustAbort) {
                    let effects = self.tx.engine.fail(key, &tx);
                    self.apply_transaction_effects(Some(peer), effects, None)?;
                }
                (alone(job), Some((actor, statement)))
            }
        };
        let (job, effects) = match staged {
            Ok(staged) => staged,
            Err(error) => {
                let kind = error_kind(error);
                let message = match (error, text) {
                    (Error::Closed(_), Some(text)) => text,
                    _ => message(kind)?,
                };
                peer.data_reply(
                    &Reply::Error { id, kind, message },
                    self.output_budget(peer),
                )?;
                return Ok(None);
            }
        };
        self.tx.pending.push(Pending {
            job,
            ticket,
            peer: key,
            id,
            text,
        });
        self.apply_transaction_effects(Some(peer), effects, None)?;
        let Some(job) = job else { return Ok(None) };
        if job.operation() == JobOp::Rollback {
            self.tx.rollbacks.push_back(job);
            Ok(None)
        } else {
            Ok(Some(TransactionCall { job, execute }))
        }
    }

    pub(super) fn cancel_transaction(&mut self, peer: &mut Peer, id: &RequestId) {
        if let Some((key, op)) = peer.key.zip(peer.queued(id)) {
            let effects = match op {
                LiveOp::Transaction {
                    op: Request::Control(Operation::Commit { tx }),
                    ..
                } => self.tx.engine.veto_commit(key, tx),
                LiveOp::Transaction {
                    op: Request::Execute { tx, .. },
                    ..
                }
                | LiveOp::Invoke { tx: Some(tx), .. } => self.tx.engine.fail_active(key, tx),
                _ => Vec::new(),
            };
            let _ = self.apply_transaction_effects(Some(peer), effects, None);
        }
        let ticket = self.tx.pending.iter().find_map(|pending| {
            (Some(pending.peer) == peer.key
                && &pending.id == id
                && pending
                    .job
                    .is_some_and(|job| job.operation() != JobOp::Rollback))
            .then_some(pending.ticket)
        });
        if let Some(ticket) = ticket {
            let effects = self.tx.engine.cancel_request(ticket);
            let _ = self.apply_transaction_effects(Some(peer), effects, None);
        }
    }

    pub(super) fn apply_transaction_reply(
        &mut self,
        own: Option<&mut Peer>,
        ticket: Ticket,
        outcome: Result<TxReply, Error>,
        result: Option<TransactionResult>,
    ) -> io::Result<()> {
        let index = self
            .tx
            .pending
            .iter()
            .position(|pending| pending.ticket == ticket)
            .ok_or_else(|| invalid_ack(Error::UnexpectedAck))?;
        let Pending {
            id,
            peer: key,
            text,
            ..
        } = self.tx.pending.swap_remove(index);
        let reply = match outcome {
            Ok(TxReply::Begun(tx)) => Reply::Transaction {
                id,
                outcome: Outcome::Begun { tx },
            },
            Ok(TxReply::Committed) => Reply::Transaction {
                id,
                outcome: Outcome::Committed {},
            },
            Ok(TxReply::RolledBack) => Reply::Transaction {
                id,
                outcome: Outcome::RolledBack {},
            },
            Ok(TxReply::Executed) => {
                let Some(TransactionResult::Executed(result)) = result else {
                    return Err(invalid_ack(Error::UnexpectedAck));
                };
                Reply::Data {
                    id,
                    outcome: data::Outcome::Executed { result },
                }
            }
            Err(error) => {
                let (kind, text) = match (error, result) {
                    (Error::Storage, Some(TransactionResult::Rejected(kind, text))) => (kind, text),
                    (Error::Storage, _) => return Err(invalid_ack(Error::UnexpectedAck)),
                    (Error::Closed(_), _) => (error_kind(error), text),
                    _ => (error_kind(error), None),
                };
                let message = match text {
                    Some(text) => text,
                    None => message(kind)?,
                };
                Reply::Error { id, kind, message }
            }
        };
        if let Some(peer) = own.filter(|peer| peer.key == Some(key) && peer.mux()) {
            if peer.data_reply(&reply, self.output_budget(peer)).is_err() {
                peer.revoke();
            }
        } else if let Some(index) = self
            .peers
            .iter()
            .position(|peer| peer.key == Some(key) && peer.mux())
        {
            let mut peer = self.peers.remove(index);
            if peer.data_reply(&reply, self.output_budget(&peer)).is_err() {
                peer.revoke();
            }
            self.peers.insert(index, peer);
        }
        Ok(())
    }

    pub(super) fn enqueue_rollback(&mut self, job: Job) {
        self.tx.rollbacks.push_back(job);
    }

    pub(super) fn enqueue_cancel(&mut self, job: Job) {
        self.tx.cancels.push_back(job);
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
        Error::Closed(kind) => kind,
    }
}
