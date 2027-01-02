use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io;
use std::os::fd::AsFd;
use std::time::Instant;

use ko_sys::event::{Events, Interest, Token};
use ko_wire::protocol::tools::{
    ErrorKind, Message,
    data::{Operation, Outcome, Watch},
    invoke::InvocationId,
    tables::TableSummaries,
};

use crate::admission::Grant;
use crate::storage::data::{
    DataLink, Dispatch, Failure, FunctionCall, PeerHandle, Receipt, SourceWrite, ToolOp,
    ToolResult, TxOp, TxResult,
};
use crate::tools::{DataOp, PeerKey, Ticket, Tools, TransactionCall, TransactionResult};
use crate::transactions::{Job as TxJob, Operation as TxOperation};

#[derive(Debug, Clone, Copy)]
enum Work {
    Client { ticket: Ticket, initial_watch: bool },
    Tool { ticket: Ticket },
    Reclaim,
}

#[derive(Debug)]
struct Job {
    peer: PeerKey,
    work: Work,
}

#[derive(Debug)]
enum Loss {
    Control(io::Error),
    Data(io::Error),
}

/// The services of one job which wrote source tables.
#[derive(Debug)]
struct Writing {
    receipt: Receipt,
    /// The services which were asked to write, without those which refused. The last one
    /// can be without an answer.
    services: Vec<PeerKey>,
}

#[derive(Debug)]
pub(super) struct Data {
    link: DataLink,
    watch: Option<Token>,
    peers: BTreeMap<PeerKey, PeerHandle>,
    jobs: BTreeMap<Receipt, Job>,
    reclaim: VecDeque<(PeerKey, Watch)>,
    transactions: BTreeMap<Receipt, TxJob>,
    rollback: Option<TxJob>,
    writing: Option<Writing>,
    /// A `Write` of the link which waits for the lease.
    write: Option<SourceWrite>,
    /// Calls of table functions which wait for a place of their service.
    calls: VecDeque<FunctionCall>,
    fetching: BTreeMap<Receipt, InvocationId>,
    prefer_transaction: bool,
    loss: Option<Loss>,
    /// The supervisor's peer and its reads of the tables, which no client sees.
    own: Option<PeerHandle>,
    own_jobs: BTreeSet<Receipt>,
    tables: Option<(Receipt, Result<TableSummaries, Failure>)>,
}

impl Data {
    pub(super) fn new(link: DataLink, grant: &mut Grant) -> Self {
        let watch = grant.poll().watch(link.as_fd(), link.interest());
        Self {
            link,
            watch: Some(watch),
            peers: BTreeMap::new(),
            jobs: BTreeMap::new(),
            reclaim: VecDeque::new(),
            transactions: BTreeMap::new(),
            rollback: None,
            writing: None,
            write: None,
            calls: VecDeque::new(),
            fetching: BTreeMap::new(),
            prefer_transaction: true,
            loss: None,
            own: None,
            own_jobs: BTreeSet::new(),
            tables: None,
        }
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        if self.failed() {
            None
        } else {
            self.link.deadline()
        }
    }

    pub(super) fn watch_catalog(&mut self, outstanding: bool) {
        self.link.watch_catalog(outstanding);
    }

    pub(super) fn failed(&self) -> bool {
        self.loss.is_some()
    }

    pub(super) fn stop(&mut self, grant: &mut Grant) -> io::Result<()> {
        if let Some(watch) = self.watch.take() {
            grant.poll().unwatch(watch);
        }
        self.jobs.clear();
        self.writing = None;
        self.write = None;
        self.calls.clear();
        self.fetching.clear();
        self.reclaim.clear();
        for (_, peer) in std::mem::take(&mut self.peers) {
            self.link.retire_peer(peer)?;
        }
        self.own_jobs.clear();
        if let Some(peer) = self.own.take() {
            self.link.retire_peer(peer)?;
        }
        Ok(())
    }

    /// `None`: the link takes no read now.
    pub(super) fn request_tables(&mut self) -> Option<Receipt> {
        if self.failed() {
            return None;
        }
        if self.own.is_none() {
            self.own = self.link.open_own_peer().ok();
        }
        let query = String::new().try_into().ok()?;
        let receipt = self
            .link
            .submit_tool(self.own?, ToolOp::Tables { query })
            .ok()?;
        self.own_jobs.insert(receipt);
        Some(receipt)
    }

    pub(super) fn take_tables(
        &mut self,
        receipt: Receipt,
    ) -> Option<Result<TableSummaries, Failure>> {
        let (done, tables) = self.tables.take()?;
        (done == receipt).then_some(tables)
    }

    pub(super) fn cancel_tables(&mut self, receipt: Receipt) -> io::Result<()> {
        self.link.cancel(receipt)
    }

    fn retire(&mut self, key: PeerKey) -> io::Result<()> {
        self.reclaim.retain(|(peer, _)| *peer != key);
        if let Some(peer) = self.peers.remove(&key) {
            self.link.retire_peer(peer)?;
        }
        Ok(())
    }

    fn local(&mut self, tools: &mut Tools) -> io::Result<bool> {
        let mut changed = false;
        while let Some(peer) = tools.take_retired() {
            self.retire(peer)?;
            changed = true;
        }
        if let Some(answer) = tools.take_written()
            && let Some(writing) = &mut self.writing
        {
            if answer.is_err() {
                writing.services.pop();
            }
            self.link.settle(writing.receipt, answer.err());
            changed = true;
        }
        while let Some((invocation, answer)) = tools.take_fetched() {
            let receipt = self.fetching.iter().find(|(_, sent)| **sent == invocation);
            if let Some(receipt) = receipt.map(|(receipt, _)| *receipt) {
                self.fetching.remove(&receipt);
                self.link.called(receipt, answer);
                changed = true;
            }
        }
        while let Some(job) = tools.take_transaction_cancel() {
            if let Some((receipt, _)) = self.transactions.iter().find(|(_, sent)| **sent == job) {
                self.link.cancel(*receipt)?;
                changed = true;
            }
        }
        while let Some(ticket) = tools.take_data_cancel() {
            if let Some((receipt, _)) = self.jobs.iter().find(|(_, job)| {
                matches!(job.work, Work::Client { ticket: client, .. } | Work::Tool { ticket: client } if client == ticket)
            }) {
                self.link.cancel(*receipt)?;
                changed = true;
            }
        }
        Ok(changed)
    }

    fn advance(&mut self, grant: &mut Grant, tools: &mut Tools) -> io::Result<()> {
        let result = self.link.turn(Instant::now(), |receipt| {
            let transaction = self.transactions.get(&receipt).copied();
            if let Some(job) = transaction {
                if job.operation() == TxOperation::Rollback {
                    return Ok(if tools.rollback_current(job) {
                        Dispatch::Live
                    } else {
                        Dispatch::Stale
                    });
                }
                // It must not hold back the rollback of its transaction.
                if self.transactions.values().any(|other| {
                    other.key() == job.key() && other.operation() == TxOperation::Rollback
                }) {
                    return Ok(Dispatch::Stale);
                }
            }
            if grant.refresh()?.is_none() {
                return Ok(Dispatch::Pending);
            }
            grant.verify()?;
            let Some(lease) = grant.refresh()? else {
                return Ok(Dispatch::Pending);
            };
            let current = if self.own_jobs.contains(&receipt) {
                true
            } else if let Some(job) = transaction {
                tools.transaction_current(job, lease)
            } else {
                let job = self.jobs.get(&receipt).ok_or(io::ErrorKind::InvalidData)?;
                match job.work {
                    Work::Client { ticket, .. } | Work::Tool { ticket } => {
                        tools.data_current(ticket, lease)
                    }
                    Work::Reclaim => tools.data_peer_current(job.peer, lease),
                }
            };
            Ok(if current {
                Dispatch::Live
            } else {
                Dispatch::Stale
            })
        });
        while let Some(receipt) = self.link.take_dispatched() {
            let job = *self
                .transactions
                .get(&receipt)
                .ok_or(io::ErrorKind::InvalidData)?;
            tools.transaction_dispatched(job)?;
        }
        if let Err(error) = result {
            self.loss = Some(Loss::Data(error));
        }
        Ok(())
    }

    fn settle(&mut self, grant: &mut Grant, tools: &mut Tools) -> io::Result<bool> {
        let mut changed = false;
        loop {
            if let Some(completion) = self.link.take_tx_completion() {
                let failed = completion.result.is_err();
                let receipt = completion.receipt;
                let job = self
                    .transactions
                    .remove(&completion.receipt)
                    .ok_or(io::ErrorKind::InvalidData)?;
                if let Err(error) =
                    self.complete_transaction(tools, job, completion.result, completion.message)
                    && !self.failed()
                {
                    self.loss = Some(Loss::Control(error));
                }
                self.wrote(tools, receipt, failed);
                changed = true;
                continue;
            }
            let mut held = false;
            if self.link.tool_completion_ready() {
                let lease = match grant.refresh() {
                    Ok(None) if !self.failed() => {
                        held = true;
                        None
                    }
                    Ok(lease) => lease,
                    Err(error) => {
                        if !self.failed() {
                            self.loss = Some(Loss::Control(error));
                        }
                        None
                    }
                };
                if !held && let Some(completion) = self.link.take_tool_completion() {
                    changed = true;
                    if self.own_jobs.remove(&completion.receipt) {
                        let tables = completion.result.and_then(|result| match result {
                            ToolResult::Tables { tables } => Ok(tables),
                            _ => Err(Failure::Refused),
                        });
                        self.tables = Some((completion.receipt, tables));
                        continue;
                    }
                    let job = self
                        .jobs
                        .remove(&completion.receipt)
                        .ok_or(io::ErrorKind::InvalidData)?;
                    let Work::Tool { ticket } = job.work else {
                        return Err(io::ErrorKind::InvalidData.into());
                    };
                    if let Some(lease) = lease {
                        let text = completion.message;
                        let result = completion
                            .result
                            .map_err(|failure| (error_kind(failure), text));
                        tools.complete_tool(ticket, result, lease)?;
                    }
                    continue;
                }
            }
            // A tool result that waits for the lease does not hold back the other results.
            self.link.hold_tools(held);
            let Some(completion) = self.link.take_completion() else {
                break;
            };
            changed = true;
            let failed = completion.result.is_err();
            let receipt = completion.receipt;
            let job = self
                .jobs
                .remove(&completion.receipt)
                .ok_or(io::ErrorKind::InvalidData)?;
            self.calls.retain(|call| call.receipt != receipt);
            if let Some(invocation) = self.fetching.remove(&receipt) {
                tools.stop_fetch(&invocation);
            }
            match job.work {
                Work::Client {
                    ticket,
                    initial_watch,
                } => {
                    let watch = match &completion.result {
                        Ok(Outcome::Reset { watch, .. }) if initial_watch => Some(*watch),
                        _ => None,
                    };
                    let text = completion.message;
                    let result = completion
                        .result
                        .map_err(|failure| (error_kind(failure), text));
                    let delivered = match grant.refresh() {
                        Ok(Some(lease)) => tools.complete_data(ticket, result, lease)?,
                        Ok(None) => tools.queue_data(ticket, result)?,
                        Err(error) => {
                            if !self.failed() {
                                self.loss = Some(Loss::Control(error));
                            }
                            tools.queue_data(ticket, result)?
                        }
                    };
                    if !delivered
                        && let Some(watch) = watch
                        && self.peers.contains_key(&job.peer)
                    {
                        self.reclaim.push_back((job.peer, watch));
                    }
                }
                Work::Reclaim if completion.result.is_err() => {
                    tools.retire_data_peer(job.peer);
                    self.retire(job.peer)?;
                }
                Work::Reclaim => {}
                Work::Tool { .. } => return Err(io::ErrorKind::InvalidData.into()),
            }
            self.wrote(tools, receipt, failed);
        }
        // After the completions: a job which ended takes no write, and a service which has to
        // start again runs no more.
        changed |= self.ask(grant, tools);
        changed |= self.fetch(grant, tools);
        Ok(changed)
    }

    /// Gives each call of a table function to its service.
    fn fetch(&mut self, grant: &mut Grant, tools: &mut Tools) -> bool {
        while let Some(call) = self.link.take_call() {
            // A call of a job goes before those of views.
            let view = self.calls.iter().position(|call| call.receipt.of_watch());
            let at = view.filter(|_| !call.receipt.of_watch());
            self.calls.insert(at.unwrap_or(self.calls.len()), call);
        }
        // After the calls: a call can be in both.
        while let Some(receipt) = self.link.take_stopped() {
            self.calls.retain(|call| call.receipt != receipt);
            if let Some(invocation) = self.fetching.remove(&receipt) {
                tools.stop_fetch(&invocation);
            }
        }
        let mut changed = false;
        // The services which have no place.
        let mut full = Vec::new();
        for _ in 0..self.calls.len() {
            let lease = match grant.refresh() {
                Ok(Some(lease)) => lease,
                Ok(None) => break,
                Err(error) => {
                    self.loss = Some(Loss::Control(error));
                    break;
                }
            };
            let Some(call) = self.calls.pop_front() else {
                break;
            };
            // Its job can have ended while it waited.
            if !call.receipt.of_watch() && !self.jobs.contains_key(&call.receipt) {
                continue;
            }
            if full.contains(&call.owner) {
                self.calls.push_back(call);
                continue;
            }
            match tools.fetch(&call.owner, &call.function, &call.args, &call.caller, lease) {
                Ok(Some(invocation)) => {
                    self.fetching.insert(call.receipt, invocation);
                }
                Ok(None) => {
                    full.push(call.owner.clone());
                    self.calls.push_back(call);
                    continue;
                }
                Err(refused) => self.link.called(call.receipt, Err(refused)),
            }
            changed = true;
        }
        changed
    }

    /// Gives the next change of a source table to its service.
    fn ask(&mut self, grant: &mut Grant, tools: &mut Tools) -> bool {
        if self.write.is_none() {
            self.write = self.link.take_write();
        }
        let Some(receipt) = self.write.as_ref().map(|write| write.receipt) else {
            return false;
        };
        // Its job can have ended while it waited for the lease.
        if !self.jobs.contains_key(&receipt) && !self.transactions.contains_key(&receipt) {
            self.write = None;
            return false;
        }
        let lease = match grant.refresh() {
            Ok(Some(lease)) => lease,
            Ok(None) => return false,
            Err(error) => {
                self.loss = Some(Loss::Control(error));
                return false;
            }
        };
        let Some(write) = self.write.take() else {
            return false;
        };
        let writing = match &mut self.writing {
            Some(writing) if writing.receipt == receipt => writing,
            writing => writing.insert(Writing {
                receipt,
                services: Vec::new(),
            }),
        };
        match tools.write(&write.owner, write.change, lease) {
            Ok(service) => writing.services.push(service),
            Err(refused) => self.link.settle(receipt, Some(refused)),
        }
        true
    }

    /// The job of `receipt` got its reply. If it failed after a service wrote outside, that
    /// service is ahead of its table: it starts again and reads all.
    fn wrote(&mut self, tools: &mut Tools, receipt: Receipt, failed: bool) {
        if self
            .writing
            .as_ref()
            .is_none_or(|writing| writing.receipt != receipt)
        {
            return;
        }
        if let Some(writing) = self.writing.take()
            && failed
        {
            for service in writing.services {
                tools.restart(service);
            }
        }
    }

    fn complete_transaction(
        &mut self,
        tools: &mut Tools,
        job: TxJob,
        result: Result<TxResult, Failure>,
        message: Option<Message>,
    ) -> io::Result<()> {
        let rollback = job.operation() == TxOperation::Rollback;
        let result = match result {
            Ok(TxResult::Begun) => TransactionResult::Begun,
            Ok(TxResult::Executed { outcome }) => TransactionResult::Executed(outcome),
            Ok(TxResult::Committed) => TransactionResult::Committed,
            Ok(TxResult::RolledBack) => TransactionResult::RolledBack,
            // A dispatched job that was cancelled closed its transaction.
            Err(Failure::Cancelled) if !rollback && !tools.transaction_is_dispatched(job) => {
                return tools.reject_unsent(job);
            }
            Err(failure) if rollback => {
                if !self.failed() {
                    self.loss = Some(Loss::Control(io::ErrorKind::InvalidData.into()));
                }
                if failure == Failure::Cancelled {
                    return tools.reject_unsent(job);
                }
                TransactionResult::Unconfirmed
            }
            Err(Failure::UnknownOutcome) => TransactionResult::Unconfirmed,
            Err(failure) => TransactionResult::Rejected(error_kind(failure), message),
        };
        tools.complete_transaction(job, result)
    }

    fn reserve_rollback(&mut self, tools: &mut Tools) -> bool {
        if self.rollback.is_some() {
            return false;
        }
        self.rollback = tools.take_rollback();
        self.rollback.is_some()
    }

    pub(super) fn turn(
        &mut self,
        grant: &mut Grant,
        tools: &mut Tools,
        control_failure: Option<io::Error>,
    ) -> io::Result<bool> {
        let result = self.pump(grant, tools, control_failure).and_then(|resume| {
            if self.failed() {
                return Ok(resume);
            }
            tools.turn(grant, &Events::default())?;
            let changed = self.local(tools)?;
            Ok(self.reserve_rollback(tools) || changed || resume)
        });
        if let Some(watch) = self.watch {
            let interest = if self.failed() {
                Interest::Idle
            } else {
                self.link.interest()
            };
            grant.poll().interest(watch, interest);
        }
        result
    }

    fn pump(
        &mut self,
        grant: &mut Grant,
        tools: &mut Tools,
        control_failure: Option<io::Error>,
    ) -> io::Result<bool> {
        let mut resume = self.local(tools)?;
        if let Some(error) = control_failure {
            self.loss = Some(Loss::Control(error));
        }
        if self.failed() {
            return self.drain(grant, tools);
        }
        self.reserve_rollback(tools);
        let capacity = self.link.capacity();
        self.advance(grant, tools)?;
        if self.failed() {
            return self.drain(grant, tools);
        }
        resume |= !capacity && self.link.capacity();
        resume |= self.settle(grant, tools)?;
        if self.failed() {
            return self.drain(grant, tools);
        }
        let changed = self.local(tools)?;
        resume |= changed;
        let mut reserved = self.reserve_rollback(tools);
        let admitted = if self.link.capacity() || self.rollback.is_some() {
            self.admit(grant, tools)?
        } else if let Some(lease) = grant.refresh()? {
            match tools.take_holder_transaction(lease) {
                Some(call) => self.submit_transaction(tools, call)?,
                None => false,
            }
        } else {
            false
        };
        let after_admission = self.local(tools)?;
        if self.failed() {
            return self.drain(grant, tools);
        }
        reserved |= self.reserve_rollback(tools);
        if changed || admitted || after_admission || reserved {
            let capacity = self.link.capacity();
            self.advance(grant, tools)?;
            if self.failed() {
                return self.drain(grant, tools);
            }
            resume |= !capacity && self.link.capacity();
            resume |= self.settle(grant, tools)?;
            if self.failed() {
                return self.drain(grant, tools);
            }
            resume |= self.local(tools)?;
        }
        Ok(resume || admitted || after_admission || self.rollback.is_some())
    }

    fn drain(&mut self, grant: &mut Grant, tools: &mut Tools) -> io::Result<bool> {
        for _ in 0..16 {
            self.settle(grant, tools)?;
            self.local(tools)?;
            if matches!(self.loss, Some(Loss::Control(_))) {
                if matches!(self.link.receive_available(), Ok(true)) {
                    continue;
                }
                if let Some(Loss::Control(error)) = self.loss.take() {
                    self.link.fail();
                    self.loss = Some(Loss::Data(error));
                }
                continue;
            }
            if let Some(job) = self.rollback.take() {
                tools.reject_unsent(job)?;
            }
            if self.jobs.is_empty()
                && self.transactions.is_empty()
                && let Some(Loss::Data(error)) = self.loss.take()
            {
                return Err(error);
            }
            return Ok(false);
        }
        Ok(true)
    }

    fn admit(&mut self, grant: &mut Grant, tools: &mut Tools) -> io::Result<bool> {
        if let Some(job) = self.rollback.take() {
            if tools.rollback_current(job) {
                match self.link.submit_tx(job.key(), TxOp::Rollback) {
                    Ok(receipt) => {
                        self.transactions.insert(receipt, job);
                    }
                    Err(error) => {
                        self.loss = Some(Loss::Control(error));
                        tools.reject_unsent(job)?;
                    }
                }
            } else {
                tools.reject_unsent(job)?;
            }
            return Ok(true);
        }
        let Some(lease) = grant.refresh()? else {
            return Ok(false);
        };
        if let Some((key, watch)) = self.reclaim.pop_front() {
            let current = tools.data_peer_current(key, lease);
            if self.reserve_rollback(tools) {
                self.reclaim.push_front((key, watch));
                return Ok(true);
            }
            if current && let Some(peer) = self.peers.get(&key) {
                match self.link.submit(*peer, Operation::Unwatch { watch }) {
                    Ok(receipt) => {
                        self.jobs.insert(
                            receipt,
                            Job {
                                peer: key,
                                work: Work::Reclaim,
                            },
                        );
                    }
                    Err(_) => {
                        tools.retire_data_peer(key);
                        self.retire(key)?;
                    }
                }
            }
            return Ok(true);
        }
        if self.prefer_transaction && self.admit_transaction(tools, lease)? {
            return Ok(true);
        }
        let Some(mut call) = tools.take_data(lease) else {
            return Ok(
                (!self.prefer_transaction && self.admit_transaction(tools, lease)?)
                    || self.local(tools)?,
            );
        };
        self.prefer_transaction = true;
        if let DataOp::Tool(ToolOp::Register {
            tools: definitions,
            keep,
        }) = &mut call.op
        {
            match tools.reserve_tool(call.peer, call.ticket, definitions)? {
                Ok(held) => *keep = held,
                Err(refused) => {
                    tools.complete_tool(call.ticket, Err(refused), lease)?;
                    return Ok(true);
                }
            }
        }
        let peer = if let Some(peer) = self.peers.get(&call.peer) {
            *peer
        } else {
            match self.link.open_peer(call.actor) {
                Ok(peer) => {
                    self.peers.insert(call.peer, peer);
                    peer
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    match call.op {
                        DataOp::Data(_) => {
                            tools.complete_data(
                                call.ticket,
                                Err((ErrorKind::Busy, None)),
                                lease,
                            )?;
                        }
                        DataOp::Tool(_) => {
                            tools.complete_tool(call.ticket, Err((ErrorKind::Busy, None)), lease)?
                        }
                    }
                    return Ok(true);
                }
                Err(error) => return Err(error),
            }
        };
        let (receipt, work) = match call.op {
            DataOp::Data(op) => {
                let initial_watch = matches!(&op, Operation::Watch { .. });
                (
                    self.link.submit(peer, op)?,
                    Work::Client {
                        ticket: call.ticket,
                        initial_watch,
                    },
                )
            }
            DataOp::Tool(op) => (
                self.link.submit_tool(peer, op)?,
                Work::Tool {
                    ticket: call.ticket,
                },
            ),
        };
        self.jobs.insert(
            receipt,
            Job {
                peer: call.peer,
                work,
            },
        );
        Ok(true)
    }

    fn admit_transaction(
        &mut self,
        tools: &mut Tools,
        lease: &crate::lease::Lease,
    ) -> io::Result<bool> {
        let Some(call) = tools.take_transaction(lease) else {
            return Ok(self.reserve_rollback(tools));
        };
        self.submit_transaction(tools, call)
    }

    fn submit_transaction(&mut self, tools: &mut Tools, call: TransactionCall) -> io::Result<bool> {
        let job = call.job;
        self.prefer_transaction = false;
        let op = match (job.operation(), call.execute) {
            (TxOperation::Begin, None) => TxOp::Begin {
                read_only: job.read_only(),
            },
            (TxOperation::Execute(_), Some((actor, command))) => TxOp::Execute { actor, command },
            (TxOperation::Commit, None) => TxOp::Commit,
            _ => return Err(io::ErrorKind::InvalidData.into()),
        };
        match self.link.submit_tx(job.key(), op) {
            Ok(receipt) => {
                self.transactions.insert(receipt, job);
            }
            Err(_) => tools.reject_unsent(job)?,
        }
        Ok(true)
    }
}

fn error_kind(failure: Failure) -> ErrorKind {
    match failure {
        Failure::Invalid => ErrorKind::Invalid,
        Failure::Busy => ErrorKind::Busy,
        Failure::Conflict => ErrorKind::Conflict,
        Failure::Unavailable => ErrorKind::Unavailable,
        Failure::Refused => ErrorKind::Refused,
        Failure::Cancelled => ErrorKind::Cancelled,
        Failure::UnknownOutcome => ErrorKind::UnknownOutcome,
        Failure::Expired => ErrorKind::Expired,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::{BufRead, BufReader, PipeWriter, Write};
    use std::net::Shutdown;
    use std::os::unix::fs::DirBuilderExt;
    use std::os::unix::net::UnixStream;
    use std::path::{Path, PathBuf};

    use ko_sys::event::{Events, Mode};
    use ko_wire::ids::Instance;
    use ko_wire::protocol::{
        self,
        tools::{
            DatabaseId, Reply, RequestId, ServerHello, Service,
            data::{Cell, Query, Row},
        },
    };
    use serde::{Deserialize, Serialize, de::DeserializeOwned};

    use std::time::Duration;

    use crate::admission::tests::{SIGNAL_TEST, tools_fixture};
    use crate::ipc::{GUARD, until};
    use crate::lease::tests::LAYOUT;
    use crate::tools::Metadata;

    const SERVICE: &str = "{\"id\":\"55555555-5555-4555-8555-555555555555\",\"name\":\"notes\"}";

    #[derive(Debug)]
    struct Harness {
        grant: Grant,
        tools: Tools,
        data: Data,
        worker: BufReader<UnixStream>,
        observer: PipeWriter,
        _observer_keep: PipeWriter,
        root: PathBuf,
        lock: PathBuf,
    }

    #[derive(Debug, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case")]
    enum WorkerRequest {
        Prepare {
            sequence: u64,
            peer: u64,
            actor: Service,
            op: Operation,
        },
        Retire {
            peer: u64,
        },
        Go {
            sequence: u64,
        },
        Cancel {
            target: u64,
        },
        PrepareTool {
            sequence: u64,
            peer: u64,
            actor: Option<Service>,
            op: ToolOp,
        },
        PrepareTx {
            sequence: u64,
            key: u64,
            op: TxOp,
        },
        Settle {
            sequence: u64,
            refused: Option<crate::storage::data::Refused>,
        },
        Called {
            sequence: u64,
            answer:
                Result<ko_wire::protocol::tools::data::FunctionRows, crate::storage::data::Refused>,
        },
    }

    fn send(stream: &UnixStream, frame: &str) {
        writeln!(&*stream, "{frame}").unwrap();
    }

    fn read<T: Serialize + DeserializeOwned>(stream: &mut BufReader<UnixStream>) -> T {
        let mut line = String::new();
        assert_ne!(stream.read_line(&mut line).unwrap(), 0);
        protocol::decode(line.as_bytes()).unwrap()
    }

    fn id(n: u32) -> RequestId {
        n.try_into().unwrap()
    }

    fn request(id: u32, kind: &str) -> String {
        format!(
            r#"{{"type":"data","id":{id},"op":{{"type":"{kind}","statement":{{"sql":"SELECT 1","params":[]}}}}}}"#
        )
    }

    fn result(sequence: u64, outcome: &Outcome) -> String {
        format!(
            r#"{{"type":"result","sequence":{sequence},"outcome":{}}}"#,
            protocol::json(outcome)
        )
    }

    fn executed() -> Outcome {
        protocol::decode(
            br#"{"type":"executed","result":{"columns":[],"rows":[],"row_count":"1"}}"#,
        )
        .unwrap()
    }

    fn prepare(worker: &mut BufReader<UnixStream>) -> (u64, u64, Service, Operation) {
        let WorkerRequest::Prepare {
            sequence,
            peer,
            actor,
            op,
        } = read(worker)
        else {
            panic!("expected data preparation")
        };
        (sequence, peer, actor, op)
    }

    impl Harness {
        fn new() -> Self {
            let root = Path::new("/tmp")
                .canonicalize()
                .unwrap()
                .join(Instance::mint().unwrap().to_string());
            fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
            let (mut grant, observer_keep, observer, lock) = tools_fixture(&root);
            let database =
                DatabaseId::try_from("55555555-5555-4555-8555-555555555555".to_owned()).unwrap();
            let mut tools = Tools::start(&mut grant, database).unwrap().unwrap();
            tools.set_host(Some("1".repeat(64).try_into().unwrap()));
            let (link, worker) = UnixStream::pair().unwrap();
            link.set_nonblocking(true).unwrap();
            ko_sys::sock::set_send_buffer(worker.as_fd(), 64 * 1024).unwrap();
            worker.set_read_timeout(Some(GUARD)).unwrap();
            worker.set_write_timeout(Some(GUARD)).unwrap();
            let data = Data::new(DataLink::fixture(link).unwrap(), &mut grant);
            Self {
                grant,
                tools,
                data,
                worker: BufReader::new(worker),
                observer,
                _observer_keep: observer_keep,
                root,
                lock,
            }
        }

        fn peer_turn(&mut self) {
            let mut events = Events::default();
            self.grant.poll().turn(Mode::Peek, &mut events).unwrap();
            self.tools.turn(&mut self.grant, &events).unwrap();
        }

        fn turn(&mut self) -> io::Result<bool> {
            self.turn_with_loss(None)
        }

        fn turn_with_loss(&mut self, loss: Option<io::Error>) -> io::Result<bool> {
            self.peer_turn();
            let result = self.data.turn(&mut self.grant, &mut self.tools, loss);
            if result.is_err() {
                self.tools.drain_data_replies(&mut self.grant).unwrap();
            } else {
                self.tools
                    .turn(&mut self.grant, &Events::default())
                    .unwrap();
                self.peer_turn();
            }
            result
        }

        fn connect(&mut self) -> BufReader<UnixStream> {
            self.connect_as(SERVICE)
        }

        fn connect_as(&mut self, service: &str) -> BufReader<UnixStream> {
            let stream = UnixStream::connect(self.lock.with_extension("sock")).unwrap();
            stream.set_read_timeout(Some(GUARD)).unwrap();
            stream.set_write_timeout(Some(GUARD)).unwrap();
            send(
                &stream,
                &format!(
                    r#"{{"type":"host_hello","version":1,"grant":"{}"}}"#,
                    "1".repeat(64)
                ),
            );
            self.peer_turn();
            self.peer_turn();
            self.peer_turn();
            let mut peer = BufReader::new(stream);
            assert!(matches!(
                read::<ServerHello>(&mut peer),
                ServerHello::Welcome { .. }
            ));
            send(
                peer.get_ref(),
                &format!(
                    r#"{{"type":"auth","id":1,"credential":{{"service":{service},"secret":"{}"}}}}"#,
                    "2".repeat(64)
                ),
            );
            let end = until(GUARD).unwrap();
            let call = loop {
                self.peer_turn();
                let lease = self.grant.refresh().unwrap().unwrap();
                if let Some(call) = self.tools.take_catalog(lease) {
                    break call;
                }
                assert!(Instant::now() < end);
            };
            let lease = self.grant.refresh().unwrap().unwrap();
            self.tools
                .complete_catalog(
                    call.ticket,
                    Ok(Metadata {
                        service: protocol::decode(service.as_bytes()).unwrap(),
                        title: "Notes".to_owned().try_into().unwrap(),
                        description: String::new().try_into().unwrap(),
                    }),
                    lease,
                )
                .unwrap();
            self.tools
                .turn(&mut self.grant, &Events::default())
                .unwrap();
            self.peer_turn();
            assert!(matches!(
                read::<Reply>(&mut peer),
                Reply::Authenticated { .. }
            ));
            peer
        }

        fn go(&mut self) {
            assert!(matches!(
                read::<WorkerRequest>(&mut self.worker),
                WorkerRequest::Go { .. }
            ));
        }

        fn discard(&mut self) {
            assert!(matches!(
                read::<WorkerRequest>(&mut self.worker),
                WorkerRequest::Cancel { .. }
            ));
        }

        fn prepare_tx(&mut self) -> (u64, u64, TxOp) {
            let WorkerRequest::PrepareTx { sequence, key, op } = read(&mut self.worker) else {
                panic!("expected transaction preparation")
            };
            (sequence, key, op)
        }

        fn tx_result(&mut self, sequence: u64, outcome: &TxResult) {
            send(
                self.worker.get_ref(),
                &format!(
                    r#"{{"type":"tx_result","sequence":{sequence},"outcome":{}}}"#,
                    protocol::json(outcome)
                ),
            );
            self.turn().unwrap();
        }

        fn begin(
            &mut self,
            peer: &mut BufReader<UnixStream>,
        ) -> (u64, ko_wire::protocol::tools::transaction::Handle) {
            use ko_wire::protocol::tools::transaction::Outcome as TxOutcome;

            send(
                peer.get_ref(),
                r#"{"type":"transaction","id":2,"op":{"type":"begin"}}"#,
            );
            self.turn().unwrap();
            let (sequence, key, op) = self.prepare_tx();
            assert!(matches!(op, TxOp::Begin { .. }));
            self.go();
            self.tx_result(sequence, &TxResult::Begun);
            let Reply::Transaction {
                id: reply,
                outcome: TxOutcome::Begun { tx },
            } = read(peer)
            else {
                panic!("expected transaction handle")
            };
            assert_eq!(reply, id(2));
            (key, tx)
        }

        fn pending(&mut self) {
            self.observer.write_all(b"{").unwrap();
            assert!(self.grant.refresh().unwrap().is_none());
        }

        fn live(&mut self) {
            writeln!(self.observer, "{}", &LAYOUT[1..]).unwrap();
            assert!(self.grant.refresh().unwrap().is_some());
        }

        fn stop(mut self) {
            self.data.stop(&mut self.grant).unwrap();
            assert!(self.data.peers.is_empty());
            self.tools.stop(&mut self.grant).unwrap();
            self.grant.stop().unwrap();
            fs::remove_file(self.lock).unwrap();
            fs::remove_dir_all(self.root).unwrap();
        }
    }

    #[test]
    fn the_supervisor_reads_tables_with_a_peer_of_its_own() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut harness = Harness::new();
        let ask = |harness: &mut Harness| {
            let receipt = harness.data.request_tables().unwrap();
            harness.turn().unwrap();
            let WorkerRequest::PrepareTool {
                sequence,
                actor,
                op,
                ..
            } = read(&mut harness.worker)
            else {
                panic!("expected tool preparation")
            };
            assert_eq!(actor, None);
            assert!(matches!(op, ToolOp::Tables { .. }));
            (receipt, sequence)
        };
        let (receipt, sequence) = ask(&mut harness);
        harness.go();
        assert!(harness.data.take_tables(receipt).is_none());
        send(
            harness.worker.get_ref(),
            &format!(
                r#"{{"type":"tool_result","sequence":{sequence},"outcome":{{"type":"tables","tables":[]}}}}"#
            ),
        );
        harness.turn().unwrap();
        let tables = harness.data.take_tables(receipt).unwrap().unwrap();
        assert!(tables.as_ref().is_empty());

        let (receipt, sequence) = ask(&mut harness);
        harness.go();
        send(
            harness.worker.get_ref(),
            &format!(r#"{{"type":"error","sequence":{sequence},"kind":"busy"}}"#),
        );
        harness.turn().unwrap();
        let busy = harness.data.take_tables(receipt).unwrap();
        assert_eq!(busy.err(), Some(Failure::Busy));

        let (receipt, sequence) = ask(&mut harness);
        harness.go();
        harness.data.cancel_tables(receipt).unwrap();
        harness.turn().unwrap();
        harness.discard();
        send(
            harness.worker.get_ref(),
            &format!(r#"{{"type":"error","sequence":{sequence},"kind":"cancelled"}}"#),
        );
        harness.turn().unwrap();
        harness.stop();
    }

    #[test]
    fn durable_registration_waits_for_current_lease_before_live_confirmation() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        send(
            peer.get_ref(),
            r#"{"type":"invoke","id":2,"op":{"type":"register","tools":[{"name":"Run","description":"","input":"true","output":"true"}]}}"#,
        );
        h.peer_turn();
        assert!(h.data.admit(&mut h.grant, &mut h.tools).unwrap());
        h.pending();
        h.data.advance(&mut h.grant, &mut h.tools).unwrap();
        let WorkerRequest::PrepareTool {
            sequence,
            actor,
            op,
            ..
        } = read(&mut h.worker)
        else {
            panic!("expected a tool registration");
        };
        assert_eq!(actor, protocol::decode(SERVICE.as_bytes()).unwrap());
        assert!(matches!(op, ToolOp::Register { .. }));
        assert!(h.worker.buffer().is_empty());
        h.live();
        h.data.advance(&mut h.grant, &mut h.tools).unwrap();
        h.go();
        send(peer.get_ref(), r#"{"type":"ready","id":3}"#);
        h.pending();
        send(
            h.worker.get_ref(),
            &format!(
                r#"{{"type":"tool_result","sequence":{sequence},"outcome":{{"type":"registered"}}}}"#
            ),
        );
        h.turn().unwrap();
        assert_eq!(h.data.jobs.len(), 1);
        assert!(h.data.link.tool_completion_ready());
        h.live();
        h.turn().unwrap();
        assert!(h.data.jobs.is_empty());
        assert!(
            matches!(read::<Reply>(&mut peer), Reply::Invoke { id: reply, outcome: ko_wire::protocol::tools::invoke::Outcome::Registered {} } if reply == id(2))
        );
        h.turn().unwrap();
        assert_eq!(read::<Reply>(&mut peer), Reply::Ready { id: id(3) });
        h.stop();
    }

    #[test]
    fn a_later_registration_of_a_connection_keeps_the_tools_of_the_earlier_one() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        for (n, name) in [(2, "Run"), (3, "More")] {
            send(
                peer.get_ref(),
                &format!(
                    r#"{{"type":"invoke","id":{n},"op":{{"type":"register","tools":[{{"name":"{name}","description":"","input":"true","output":"true"}}]}}}}"#
                ),
            );
        }
        for (n, expected) in [(2, vec![]), (3, vec!["notes.Run"])] {
            h.turn().unwrap();
            let WorkerRequest::PrepareTool {
                sequence,
                op: ToolOp::Register { keep, .. },
                ..
            } = read(&mut h.worker)
            else {
                panic!("expected a tool registration");
            };
            let keep: Vec<_> = keep.iter().map(|name| name.as_ref().as_str()).collect();
            assert_eq!(keep, expected);
            h.go();
            send(
                h.worker.get_ref(),
                &format!(
                    r#"{{"type":"tool_result","sequence":{sequence},"outcome":{{"type":"registered"}}}}"#
                ),
            );
            h.turn().unwrap();
            assert!(
                matches!(read::<Reply>(&mut peer), Reply::Invoke { id: reply, .. } if reply == id(n))
            );
        }
        h.stop();
    }

    fn execute(id: u32, tx: Option<&ko_wire::protocol::tools::transaction::Handle>) -> String {
        let tx = tx.map_or_else(String::new, |tx| format!(r#""tx":{},"#, protocol::json(tx)));
        format!(
            r#"{{"type":"data","id":{id},{tx}"op":{{"type":"execute","statement":{{"sql":"SELECT 1","params":[]}}}}}}"#
        )
    }

    fn end(id: u32, kind: &str, tx: &ko_wire::protocol::tools::transaction::Handle) -> String {
        format!(
            r#"{{"type":"transaction","id":{id},"op":{{"type":"{kind}","tx":{}}}}}"#,
            protocol::json(tx)
        )
    }

    #[test]
    fn the_holder_passes_the_memory_limit_and_the_writes_which_wait() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let other = h.connect();
        let mut peer = h.connect();
        let (key, tx) = h.begin(&mut peer);
        h.data.link.hold_at_most(1);
        // The write of another connection fills the limit; one more of each connection waits.
        send(other.get_ref(), &execute(2, None));
        h.turn().unwrap();
        prepare(&mut h.worker);
        h.go();
        send(other.get_ref(), &execute(3, None));
        send(peer.get_ref(), &execute(3, None));
        h.turn().unwrap();
        send(peer.get_ref(), &execute(4, Some(&tx)));
        h.turn().unwrap();
        let (sequence, sent, op) = h.prepare_tx();
        assert_eq!(sent, key);
        assert!(matches!(op, TxOp::Execute { .. }));
        h.go();
        h.tx_result(
            sequence,
            &TxResult::Executed {
                outcome: Outcome::Executed {
                    result: ko_wire::protocol::tools::data::Query {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        row_count: "0".to_owned().try_into().unwrap(),
                    },
                },
            },
        );
        assert!(matches!(read::<Reply>(&mut peer), Reply::Data { .. }));
        send(peer.get_ref(), &end(5, "commit", &tx));
        h.turn().unwrap();
        let (sequence, _, op) = h.prepare_tx();
        assert!(matches!(op, TxOp::Commit));
        h.go();
        h.tx_result(sequence, &TxResult::Committed);
        assert!(matches!(
            read::<Reply>(&mut peer),
            Reply::Transaction { .. }
        ));
        drop(other);
        h.stop();
    }

    #[test]
    fn a_waiting_registration_does_not_hold_back_its_open_transaction() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        let (_, tx) = h.begin(&mut peer);
        send(
            peer.get_ref(),
            r#"{"type":"invoke","id":3,"op":{"type":"register","tools":[{"name":"Run","description":"","input":"true","output":"true"}]}}"#,
        );
        h.turn().unwrap();
        assert!(matches!(
            read::<WorkerRequest>(&mut h.worker),
            WorkerRequest::PrepareTool { .. }
        ));
        h.go();
        send(peer.get_ref(), r#"{"type":"ready","id":4}"#);
        send(peer.get_ref(), &execute(5, Some(&tx)));
        h.turn().unwrap();
        let (_, _, op) = h.prepare_tx();
        assert!(matches!(op, TxOp::Execute { .. }));
        h.go();
        h.stop();
    }

    #[test]
    fn a_tool_result_without_a_lease_does_not_hold_back_data() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let a = h.connect();
        let b = h.connect();
        send(
            a.get_ref(),
            r#"{"type":"invoke","id":2,"op":{"type":"register","tools":[{"name":"Run","description":"","input":"true","output":"true"}]}}"#,
        );
        h.turn().unwrap();
        let WorkerRequest::PrepareTool { sequence: tool, .. } = read(&mut h.worker) else {
            panic!("expected a tool registration");
        };
        h.go();
        send(b.get_ref(), &request(2, "execute"));
        h.turn().unwrap();
        let (sequence, _, _, _) = prepare(&mut h.worker);
        h.go();
        h.pending();
        send(
            h.worker.get_ref(),
            &format!(
                r#"{{"type":"tool_result","sequence":{tool},"outcome":{{"type":"registered"}}}}"#
            ),
        );
        send(h.worker.get_ref(), &result(sequence, &executed()));
        h.turn().unwrap();
        assert_eq!(h.data.jobs.len(), 1);
        assert!(h.data.link.tool_completion_ready());
        let later = Instant::now() + Duration::from_secs(1);
        assert!(h.data.link.deadline().is_none_or(|end| end > later));
        h.live();
        h.turn().unwrap();
        assert!(h.data.jobs.is_empty());
        h.stop();
    }

    #[test]
    fn lease_recovery_rechecks_dispatch_and_settlement() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        for (request_id, decision) in [(2, b'+'), (3, b'-')] {
            send(peer.get_ref(), &request(request_id, "execute"));
            h.peer_turn();
            assert!(h.data.admit(&mut h.grant, &mut h.tools).unwrap());
            h.pending();
            h.data.advance(&mut h.grant, &mut h.tools).unwrap();
            let (sequence, worker_peer, _, _) = prepare(&mut h.worker);
            assert!(h.worker.buffer().is_empty());
            assert_eq!(h.data.link.interest(), ko_sys::event::Interest::Read);
            if decision == b'-' {
                h.tools.set_host(None);
            }
            h.live();
            h.data.advance(&mut h.grant, &mut h.tools).unwrap();
            if decision == b'+' {
                h.go();
            } else {
                h.discard();
            }
            if decision == b'+' {
                h.pending();
                send(h.worker.get_ref(), &result(sequence, &executed()));
                h.turn().unwrap();
                assert!(h.data.jobs.is_empty());
                h.live();
                h.turn().unwrap();
                assert_eq!(
                    read::<Reply>(&mut peer),
                    Reply::Data {
                        id: id(request_id),
                        outcome: executed()
                    }
                );
            } else {
                send(
                    h.worker.get_ref(),
                    &format!(r#"{{"type":"error","sequence":{sequence},"kind":"cancelled"}}"#),
                );
                h.turn().unwrap();
                assert!(
                    matches!(read::<WorkerRequest>(&mut h.worker), WorkerRequest::Retire { peer } if peer == worker_peer)
                );
                assert_eq!(peer.read_line(&mut String::new()).unwrap(), 0);
            }
        }
        h.stop();
    }

    #[test]
    fn rollback_passes_a_prepare_while_the_observer_is_pending() {
        use ko_wire::protocol::tools::transaction::Outcome as TxOutcome;

        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        let (key, tx) = h.begin(&mut peer);
        send(peer.get_ref(), &request(3, "execute"));
        h.peer_turn();
        assert!(h.data.admit(&mut h.grant, &mut h.tools).unwrap());
        send(
            peer.get_ref(),
            &format!(
                r#"{{"type":"transaction","id":4,"op":{{"type":"rollback","tx":{}}}}}"#,
                protocol::json(&tx)
            ),
        );
        h.peer_turn();
        assert!(h.data.reserve_rollback(&mut h.tools));
        h.pending();
        h.turn().unwrap();
        // The rollback passes the job that waits for the lease.
        let (waiting, _, _, _) = prepare(&mut h.worker);
        let (sequence, rollback_key, op) = h.prepare_tx();
        assert!(sequence > waiting);
        assert_eq!(rollback_key, key);
        assert!(matches!(op, TxOp::Rollback));
        h.go();
        h.tx_result(sequence, &TxResult::RolledBack);
        assert!(h.data.transactions.is_empty());
        h.live();
        h.turn().unwrap();
        h.go();
        send(h.worker.get_ref(), &result(waiting, &executed()));
        h.turn().unwrap();
        h.peer_turn();
        assert_eq!(
            read::<Reply>(&mut peer),
            Reply::Transaction {
                id: id(4),
                outcome: TxOutcome::RolledBack {}
            }
        );
        assert_eq!(
            read::<Reply>(&mut peer),
            Reply::Data {
                id: id(3),
                outcome: executed()
            }
        );
        h.stop();
    }

    #[test]
    fn a_lost_connection_cancels_its_running_statement_of_a_transaction() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        let (key, tx) = h.begin(&mut peer);
        send(
            peer.get_ref(),
            &format!(
                r#"{{"type":"data","id":3,"tx":{},"op":{{"type":"execute","statement":{{"sql":"SELECT 1","params":[]}}}}}}"#,
                protocol::json(&tx)
            ),
        );
        h.turn().unwrap();
        let (sequence, sent, op) = h.prepare_tx();
        assert_eq!(sent, key);
        assert!(matches!(op, TxOp::Execute { .. }));
        h.go();
        drop(peer);
        h.turn().unwrap();
        h.turn().unwrap();
        let cancelled = std::iter::from_fn(|| {
            let mut line = String::new();
            h.worker.read_line(&mut line).ok()?;
            protocol::decode::<WorkerRequest>(line.as_bytes()).ok()
        })
        .any(|request| matches!(request, WorkerRequest::Cancel { target } if target == sequence));
        assert!(cancelled);
        send(
            h.worker.get_ref(),
            &format!(r#"{{"type":"error","sequence":{sequence},"kind":"cancelled"}}"#),
        );
        h.turn().unwrap();
        h.stop();
    }

    #[test]
    fn rejected_transaction_arms_the_reply_without_a_worker_job() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        send(
            peer.get_ref(),
            r#"{"type":"transaction","id":2,"op":{"type":"commit","tx":"00000000000000000000000000000000"}}"#,
        );
        h.peer_turn();
        h.data.turn(&mut h.grant, &mut h.tools, None).unwrap();
        assert!(h.data.transactions.is_empty());
        h.peer_turn();
        assert!(
            matches!(read::<Reply>(&mut peer), Reply::Error { id: reply, kind: ErrorKind::Refused, .. } if reply == id(2))
        );
        h.stop();
    }

    #[test]
    fn committed_result_is_settled_while_the_observer_is_pending() {
        use ko_wire::protocol::tools::transaction::Outcome as TxOutcome;

        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.connect();
        let (key, tx) = h.begin(&mut peer);
        send(
            peer.get_ref(),
            &format!(
                r#"{{"type":"transaction","id":3,"op":{{"type":"commit","tx":{}}}}}"#,
                protocol::json(&tx)
            ),
        );
        h.turn().unwrap();
        let (sequence, commit_key, op) = h.prepare_tx();
        assert_eq!(commit_key, key);
        assert!(matches!(op, TxOp::Commit));
        h.go();
        h.pending();
        h.tx_result(sequence, &TxResult::Committed);
        assert!(h.data.transactions.is_empty());
        h.live();
        h.turn().unwrap();
        assert_eq!(
            read::<Reply>(&mut peer),
            Reply::Transaction {
                id: id(3),
                outcome: TxOutcome::Committed {}
            }
        );
        h.stop();
    }

    #[test]
    fn crossed_watch_reclaims_before_sibling_work_and_failure_retires_one_generation() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut a = h.connect();
        let mut b = h.connect();
        send(a.get_ref(), &request(2, "watch"));
        assert!(h.turn().unwrap());
        let (sequence, a_handle, actor, _) = prepare(&mut h.worker);
        h.go();
        send(a.get_ref(), r#"{"type":"cancel","id":3,"target":2}"#);
        send(b.get_ref(), &request(2, "execute"));
        h.turn().unwrap();
        assert_eq!(read::<Reply>(&mut a), Reply::CancelAck { id: id(3) });
        // The sibling work does not wait for the cancelled job.
        h.discard();
        let (b_sequence, b_handle, b_actor, b_op) = prepare(&mut h.worker);
        h.go();
        let reset = protocol::decode(
            br#"{"type":"reset","watch":"1","version":"1","columns":["n"],"items":[]}"#,
        )
        .unwrap();
        send(h.worker.get_ref(), &result(sequence, &reset));
        assert!(h.turn().unwrap());
        let (sequence, cleanup, _, cleanup_op) = prepare(&mut h.worker);
        h.go();
        assert_eq!(cleanup, a_handle);
        assert_eq!(
            cleanup_op,
            Operation::Unwatch {
                watch: "1".to_owned().try_into().unwrap()
            }
        );
        assert!(matches!(
            read::<Reply>(&mut a),
            Reply::Error {
                kind: ErrorKind::Cancelled,
                ..
            }
        ));
        send(
            h.worker.get_ref(),
            &format!(r#"{{"type":"error","sequence":{sequence},"kind":"refused"}}"#),
        );
        assert!(h.turn().unwrap());
        assert!(
            matches!(read::<WorkerRequest>(&mut h.worker), WorkerRequest::Retire { peer } if peer == a_handle)
        );
        assert!(matches!(b_op, Operation::Execute { .. }));
        assert_eq!(b_actor, actor);
        assert_ne!(b_handle, a_handle);
        send(h.worker.get_ref(), &result(b_sequence, &executed()));
        h.turn().unwrap();
        assert_eq!(a.read_line(&mut String::new()).unwrap(), 0);
        assert_eq!(
            read::<Reply>(&mut b),
            Reply::Data {
                id: id(2),
                outcome: executed()
            }
        );
        let mut again = h.connect();
        send(again.get_ref(), &request(2, "execute"));
        h.turn().unwrap();
        let (sequence, handle, _, _) = prepare(&mut h.worker);
        h.go();
        assert_ne!(handle, a_handle);
        assert_ne!(handle, b_handle);
        send(h.worker.get_ref(), &result(sequence, &executed()));
        h.turn().unwrap();
        assert_eq!(
            read::<Reply>(&mut again),
            Reply::Data {
                id: id(2),
                outcome: executed()
            }
        );
        h.stop();
    }

    #[test]
    fn retirement_found_at_admission_resumes_a_queued_peer() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut a = h.connect();
        let mut b = h.connect();
        send(a.get_ref(), &request(2, "execute"));
        h.turn().unwrap();
        let (sequence, old_handle, _, _) = prepare(&mut h.worker);
        h.go();
        send(h.worker.get_ref(), &result(sequence, &executed()));
        h.turn().unwrap();
        assert_eq!(
            read::<Reply>(&mut a),
            Reply::Data {
                id: id(2),
                outcome: executed()
            }
        );

        let key = *h.data.peers.first_key_value().unwrap().0;
        h.tools.retire_data_peer(key);
        send(b.get_ref(), &request(2, "execute"));
        h.peer_turn();
        assert!(h.data.admit(&mut h.grant, &mut h.tools).unwrap());
        assert!(h.data.jobs.is_empty());
        assert!(h.turn().unwrap());
        assert!(
            matches!(read::<WorkerRequest>(&mut h.worker), WorkerRequest::Retire { peer } if peer == old_handle)
        );
        let (sequence, handle, _, _) = prepare(&mut h.worker);
        h.go();
        assert_ne!(handle, old_handle);
        send(h.worker.get_ref(), &result(sequence, &executed()));
        h.turn().unwrap();
        assert_eq!(
            read::<Reply>(&mut b),
            Reply::Data {
                id: id(2),
                outcome: executed()
            }
        );
        assert_eq!(a.read_line(&mut String::new()).unwrap(), 0);
        h.stop();
    }

    #[test]
    fn worker_loss_drains_known_results_and_unknown_parked_next() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        for control_loss in [false, true] {
            let mut h = Harness::new();
            let mut a = h.connect();
            let mut b = h.connect();
            send(
                a.get_ref(),
                r#"{"type":"data","id":2,"op":{"type":"next","watch":"1","after":"1"}}"#,
            );
            h.turn().unwrap();
            let (sequence, _, _, _) = prepare(&mut h.worker);
            h.go();
            send(
                h.worker.get_ref(),
                &format!(r#"{{"type":"parked","sequence":{sequence}}}"#),
            );
            send(b.get_ref(), &request(2, "execute"));
            h.turn().unwrap();
            let (sequence, _, _, _) = prepare(&mut h.worker);
            h.go();
            let known = Outcome::Executed {
                result: Query {
                    columns: vec!["n".to_owned()],
                    rows: vec![Row(vec![Cell::Text {
                        value: "x".repeat(24 * 1024),
                    }])],
                    row_count: "1".to_owned().try_into().unwrap(),
                },
            };
            send(h.worker.get_ref(), &result(sequence, &known));
            h.worker.get_ref().shutdown(Shutdown::Both).unwrap();
            let mut loss = control_loss.then(|| io::Error::other("lost control"));
            let end = until(GUARD).unwrap();
            loop {
                match h.turn_with_loss(loss.take()) {
                    Ok(_) => assert!(Instant::now() < end),
                    Err(error) => {
                        if control_loss {
                            assert_eq!(error.to_string(), "lost control");
                        } else {
                            assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
                        }
                        break;
                    }
                }
            }
            assert!(matches!(
                read::<Reply>(&mut a),
                Reply::Error {
                    kind: ErrorKind::UnknownOutcome,
                    ..
                }
            ));
            b.get_ref().set_nonblocking(true).unwrap();
            let end = until(GUARD).unwrap();
            let mut line = Vec::new();
            loop {
                match b.read_until(b'\n', &mut line) {
                    Ok(n) => {
                        assert_ne!(n, 0);
                        break;
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        assert!(Instant::now() < end);
                        h.tools.drain_data_replies(&mut h.grant).unwrap();
                    }
                    Err(error) => panic!("read data reply: {error}"),
                }
            }
            assert_eq!(
                protocol::decode::<Reply>(&line).unwrap(),
                Reply::Data {
                    id: id(2),
                    outcome: known
                }
            );
            assert!(h.data.jobs.is_empty());
            h.stop();
        }
    }

    /// How the job of a write ends.
    #[derive(Debug, Clone, Copy)]
    enum End {
        /// `write` throws.
        Throw,
        /// It expires before the answer.
        Expiry,
        /// `write` of the second table throws.
        SecondThrows,
        /// The `COMMIT` after `write` fails.
        BusyCommit,
    }

    #[test]
    fn a_service_which_wrote_restarts_when_its_job_fails() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        for end in [End::Throw, End::Expiry, End::SecondThrows, End::BusyCommit] {
            let mut h = Harness::new();
            let mut peer = h.connect();
            send(peer.get_ref(), r#"{"type":"ready","id":2}"#);
            h.turn().unwrap();
            assert!(matches!(read::<Reply>(&mut peer), Reply::Ready { .. }));
            send(peer.get_ref(), &request(3, "execute"));
            h.turn().unwrap();
            let (sequence, ..) = prepare(&mut h.worker);
            h.go();
            let ask = |h: &mut Harness, peer: &mut BufReader<UnixStream>| {
                send(
                    h.worker.get_ref(),
                    &format!(
                        r#"{{"type":"write","sequence":{sequence},"owner":{SERVICE},"change":{{"table":"Note","columns":["id"],"rows":[]}}}}"#
                    ),
                );
                h.turn().unwrap();
                let Reply::Event {
                    event: ko_wire::protocol::tools::invoke::Event::Write { invocation, .. },
                    ..
                } = read(peer)
                else {
                    panic!("expected a write")
                };
                protocol::json(&invocation)
            };
            let answer = |h: &mut Harness,
                          peer: &mut BufReader<UnixStream>,
                          id: u32,
                          invocation: &str,
                          outcome: &str| {
                send(
                    peer.get_ref(),
                    &format!(
                        r#"{{"type":"invoke","id":{id},"op":{{"type":"return","invocation":{invocation},"outcome":{outcome}}}}}"#
                    ),
                );
                h.turn().unwrap();
                assert!(matches!(read::<Reply>(peer), Reply::Invoke { .. }));
                assert!(matches!(
                    read::<WorkerRequest>(&mut h.worker),
                    WorkerRequest::Settle { .. }
                ));
            };
            const DONE: &str = r#"{"type":"success","result":"null"}"#;
            const FAILED: &str = r#"{"type":"failure","kind":"failed","message":"no"}"#;
            let first = ask(&mut h, &mut peer);
            let kind = match end {
                End::Throw => {
                    answer(&mut h, &mut peer, 4, &first, FAILED);
                    "refused"
                }
                End::Expiry => "expired",
                End::BusyCommit => {
                    answer(&mut h, &mut peer, 4, &first, DONE);
                    "busy"
                }
                End::SecondThrows => {
                    answer(&mut h, &mut peer, 4, &first, DONE);
                    let second = ask(&mut h, &mut peer);
                    answer(&mut h, &mut peer, 5, &second, FAILED);
                    "refused"
                }
            };
            send(
                h.worker.get_ref(),
                &format!(r#"{{"type":"error","sequence":{sequence},"kind":"{kind}"}}"#),
            );
            h.turn().unwrap();
            assert!(matches!(
                read::<Reply>(&mut peer),
                Reply::Error { id: got, .. } if got == id(3)
            ));
            h.turn().unwrap();
            if let End::Throw = end {
                send(peer.get_ref(), &request(6, "execute"));
                h.turn().unwrap();
                prepare(&mut h.worker);
            } else {
                let mut line = String::new();
                assert_eq!(peer.read_line(&mut line).unwrap(), 0, "{end:?}: {line}");
            }
            h.stop();
        }
    }

    const OTHER: &str = "{\"id\":\"66666666-6666-4666-8666-666666666666\",\"name\":\"other\"}";

    impl Harness {
        fn ready_service(&mut self, service: &str) -> BufReader<UnixStream> {
            let mut peer = self.connect_as(service);
            send(peer.get_ref(), r#"{"type":"ready","id":2}"#);
            self.turn().unwrap();
            assert!(matches!(read::<Reply>(&mut peer), Reply::Ready { .. }));
            peer
        }

        /// Gives the sequence of the job of an `execute` of `peer`.
        fn job(&mut self, peer: &BufReader<UnixStream>) -> u64 {
            send(peer.get_ref(), &request(3, "execute"));
            self.turn().unwrap();
            let (sequence, ..) = prepare(&mut self.worker);
            self.go();
            sequence
        }

        /// A record of the worker, which the next turn reads.
        fn write_record(&self, sequence: u64, owner: &str) {
            send(
                self.worker.get_ref(),
                &format!(
                    r#"{{"type":"write","sequence":{sequence},"owner":{owner},"change":{{"table":"Note","columns":["id"],"rows":[]}}}}"#
                ),
            );
        }

        fn error_record(&self, sequence: u64) {
            send(
                self.worker.get_ref(),
                &format!(r#"{{"type":"error","sequence":{sequence},"kind":"expired"}}"#),
            );
        }
    }

    /// Nothing more arrives, or the connection ended.
    fn silent(peer: &mut BufReader<UnixStream>) -> Option<String> {
        peer.get_ref().set_nonblocking(true).unwrap();
        let mut line = String::new();
        match peer.read_line(&mut line) {
            Ok(0) => None,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => None,
            Ok(_) => Some(line),
            Err(error) => panic!("{error}"),
        }
    }

    /// The `Call` record of the worker for the job `sequence`.
    fn call_record(h: &Harness, sequence: u64) {
        send(
            h.worker.get_ref(),
            &format!(
                r#"{{"type":"call","sequence":{sequence},"caller":{SERVICE},"owner":{SERVICE},"function":"ids","args":[]}}"#
            ),
        );
    }

    /// The `Call` record of the worker for the view `number`.
    fn view_record(h: &Harness, number: u64, owner: &str) {
        let sequence = (1u64 << 60) | number;
        send(
            h.worker.get_ref(),
            &format!(
                r#"{{"type":"call","sequence":{sequence},"caller":{owner},"owner":{owner},"function":"ids","args":[]}}"#
            ),
        );
    }

    fn stop_record(h: &Harness, number: u64) {
        let sequence = (1u64 << 60) | number;
        send(
            h.worker.get_ref(),
            &format!(r#"{{"type":"stop_call","sequence":{sequence}}}"#),
        );
    }

    fn fetched(peer: &mut BufReader<UnixStream>) -> InvocationId {
        match read(peer) {
            Reply::Event {
                event: ko_wire::protocol::tools::invoke::Event::Fetch { invocation, .. },
                ..
            } => invocation,
            reply => panic!("expected a fetch: {reply:?}"),
        }
    }

    fn give(h: &mut Harness, peer: &BufReader<UnixStream>, id: u32, invocation: &InvocationId) {
        send(
            peer.get_ref(),
            &format!(
                r#"{{"type":"invoke","id":{id},"op":{{"type":"return","invocation":{},"outcome":{{"type":"rows","rows":{{"columns":[],"rows":[]}}}}}}}}"#,
                protocol::json(invocation)
            ),
        );
        h.turn().unwrap();
        h.turn().unwrap();
    }

    #[test]
    fn the_end_of_a_view_stops_a_call_which_waits_and_one_which_runs() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.ready_service(SERVICE);
        h.pending();
        view_record(&h, 1, SERVICE);
        h.turn().unwrap();
        stop_record(&h, 1);
        h.turn().unwrap();
        h.live();
        h.turn().unwrap();
        assert_eq!(silent(&mut peer), None);
        peer.get_ref().set_nonblocking(false).unwrap();
        view_record(&h, 2, SERVICE);
        h.turn().unwrap();
        let running = fetched(&mut peer);
        stop_record(&h, 2);
        h.turn().unwrap();
        assert!(matches!(
            read::<Reply>(&mut peer),
            Reply::Event {
                event: ko_wire::protocol::tools::invoke::Event::Interrupt { invocation },
                ..
            } if invocation == running
        ));
        h.stop();
    }

    #[test]
    fn a_lost_worker_and_a_stop_leave_no_call_of_a_view() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.ready_service(SERVICE);
        let mut running = Vec::new();
        for number in 1..=8 {
            view_record(&h, number, SERVICE);
            h.turn().unwrap();
            running.push(fetched(&mut peer));
        }
        view_record(&h, 9, SERVICE);
        h.turn().unwrap();
        assert_eq!((h.data.fetching.len(), h.data.calls.len()), (8, 1));
        h.worker.get_ref().shutdown(Shutdown::Both).unwrap();
        let end = until(GUARD).unwrap();
        while h.turn().is_ok() {
            assert!(Instant::now() < end);
        }
        h.data.stop(&mut h.grant).unwrap();
        assert!(h.data.fetching.is_empty() && h.data.calls.is_empty());
        send(
            peer.get_ref(),
            &format!(
                r#"{{"type":"invoke","id":4,"op":{{"type":"return","invocation":{},"outcome":{{"type":"rows","rows":{{"columns":[],"rows":[]}}}}}}}}"#,
                protocol::json(&running[0])
            ),
        );
        h.peer_turn();
        h.peer_turn();
        assert!(matches!(read::<Reply>(&mut peer), Reply::Invoke { .. }));
        h.stop();
    }

    #[test]
    fn a_job_goes_before_waiting_views_and_a_full_service_holds_back_no_other() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut notes = h.ready_service(SERVICE);
        let mut other = h.ready_service(OTHER);
        let job = h.job(&notes);
        let mut running = Vec::new();
        for number in 1..=8 {
            view_record(&h, number, SERVICE);
            h.turn().unwrap();
            running.push(fetched(&mut notes));
        }
        view_record(&h, 9, SERVICE);
        view_record(&h, 10, OTHER);
        call_record(&h, job);
        h.turn().unwrap();
        fetched(&mut other);
        assert_eq!(silent(&mut notes), None);
        notes.get_ref().set_nonblocking(false).unwrap();
        give(&mut h, &notes, 4, &running[0]);
        assert!(matches!(read::<Reply>(&mut notes), Reply::Invoke { .. }));
        let next = fetched(&mut notes);
        give(&mut h, &notes, 5, &next);
        assert!(matches!(
            read::<WorkerRequest>(&mut h.worker),
            WorkerRequest::Called { sequence, .. } if sequence == (1 << 60) | 1
        ));
        assert!(matches!(
            read::<WorkerRequest>(&mut h.worker),
            WorkerRequest::Called { sequence, .. } if sequence == job
        ));
        h.stop();
    }

    #[test]
    fn a_call_whose_job_ended_before_the_lease_is_not_given_to_its_service() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.ready_service(SERVICE);
        let a = h.job(&peer);
        h.pending();
        call_record(&h, a);
        h.turn().unwrap();
        h.error_record(a);
        h.turn().unwrap();
        h.live();
        h.turn().unwrap();
        h.turn().unwrap();
        assert!(matches!(read::<Reply>(&mut peer), Reply::Error { .. }));
        assert_eq!(silent(&mut peer), None);
        h.stop();
    }

    #[test]
    fn a_job_which_ends_while_its_service_reads_interrupts_it() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.ready_service(SERVICE);
        let a = h.job(&peer);
        call_record(&h, a);
        h.turn().unwrap();
        let Reply::Event {
            event: ko_wire::protocol::tools::invoke::Event::Fetch { invocation, .. },
            ..
        } = read(&mut peer)
        else {
            panic!("expected a fetch")
        };
        h.error_record(a);
        h.turn().unwrap();
        h.turn().unwrap();
        let interrupted = |reply: Reply| {
            matches!(reply, Reply::Event {
                event: ko_wire::protocol::tools::invoke::Event::Interrupt { invocation: got },
                ..
            } if got == invocation)
        };
        let (first, second) = (read::<Reply>(&mut peer), read::<Reply>(&mut peer));
        assert!(interrupted(first) || interrupted(second));
        h.stop();
    }

    #[test]
    fn the_return_of_a_fetch_passes_a_request_which_waits_for_a_full_link() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.ready_service(SERVICE);
        let a = h.job(&peer);
        h.data.link.hold_at_most(1);
        call_record(&h, a);
        h.turn().unwrap();
        let Reply::Event {
            event: ko_wire::protocol::tools::invoke::Event::Fetch { invocation, .. },
            ..
        } = read(&mut peer)
        else {
            panic!("expected a fetch")
        };
        assert!(!h.data.link.capacity());
        send(peer.get_ref(), &request(4, "execute"));
        h.turn().unwrap();
        send(
            peer.get_ref(),
            &format!(
                r#"{{"type":"invoke","id":5,"op":{{"type":"return","invocation":{},"outcome":{{"type":"rows","rows":{{"columns":[],"rows":[]}}}}}}}}"#,
                protocol::json(&invocation)
            ),
        );
        h.turn().unwrap();
        h.turn().unwrap();
        assert!(matches!(read::<Reply>(&mut peer), Reply::Invoke { .. }));
        assert!(matches!(
            read::<WorkerRequest>(&mut h.worker),
            WorkerRequest::Called { .. }
        ));
        h.stop();
    }

    #[test]
    fn a_write_whose_job_expired_before_the_lease_is_not_given_to_its_service() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut peer = h.ready_service(SERVICE);
        let a = h.job(&peer);
        h.pending();
        h.write_record(a, SERVICE);
        h.turn().unwrap();
        h.error_record(a);
        h.turn().unwrap();
        h.live();
        h.turn().unwrap();
        h.turn().unwrap();
        assert!(matches!(read::<Reply>(&mut peer), Reply::Error { .. }));
        assert_eq!(silent(&mut peer), None);
        h.stop();
    }

    #[test]
    fn an_error_and_the_next_write_of_one_batch_restart_before_they_ask() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        for same in [true, false] {
            let mut h = Harness::new();
            let mut notes = h.ready_service(SERVICE);
            let mut other = h.ready_service(OTHER);
            let a = h.job(&notes);
            let b = h.job(&other);
            h.write_record(a, SERVICE);
            h.turn().unwrap();
            assert!(matches!(read::<Reply>(&mut notes), Reply::Event { .. }));
            h.error_record(a);
            h.write_record(b, if same { SERVICE } else { OTHER });
            h.turn().unwrap();
            h.turn().unwrap();
            assert!(
                matches!(read::<Reply>(&mut notes), Reply::Error { .. }),
                "{same}"
            );
            assert_eq!(silent(&mut notes), None, "{same}");
            if same {
                let WorkerRequest::Settle { sequence, refused } = read(&mut h.worker) else {
                    panic!("expected a refusal")
                };
                assert_eq!((sequence, refused.unwrap().kind), (b, Failure::Unavailable));
            } else {
                assert!(matches!(read::<Reply>(&mut other), Reply::Event { .. }));
            }
            h.stop();
        }
    }

    #[test]
    fn a_restarted_caller_reads_its_error_beside_the_result_of_another() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        let mut h = Harness::new();
        let mut notes = h.ready_service(SERVICE);
        let mut other = h.ready_service(OTHER);
        let a = h.job(&notes);
        let b = h.job(&other);
        h.write_record(a, SERVICE);
        h.turn().unwrap();
        assert!(matches!(read::<Reply>(&mut notes), Reply::Event { .. }));
        h.error_record(a);
        send(h.worker.get_ref(), &result(b, &executed()));
        h.turn().unwrap();
        h.turn().unwrap();
        assert!(matches!(read::<Reply>(&mut other), Reply::Data { .. }));
        let Reply::Error { kind, .. } = read(&mut notes) else {
            panic!("expected the error")
        };
        assert_eq!(kind, ko_wire::protocol::tools::ErrorKind::Expired);
        assert_eq!(silent(&mut notes), None);
        h.stop();
    }

    #[test]
    fn a_write_settles_when_its_caller_disconnects() {
        let _signals = SIGNAL_TEST.lock().unwrap();
        for commit in [false, true] {
            let mut h = Harness::new();
            let mut notes = h.ready_service(SERVICE);
            // A caller needs no readiness, and `begin` has the request id of `ready`.
            let mut caller = h.connect_as(OTHER);
            let sequence = if commit {
                let (_, tx) = h.begin(&mut caller);
                send(caller.get_ref(), &end(3, "commit", &tx));
                h.turn().unwrap();
                let (sequence, ..) = h.prepare_tx();
                h.go();
                sequence
            } else {
                h.job(&caller)
            };
            h.write_record(sequence, SERVICE);
            h.turn().unwrap();
            let Reply::Event {
                event: ko_wire::protocol::tools::invoke::Event::Write { invocation, .. },
                ..
            } = read(&mut notes)
            else {
                panic!("expected a write")
            };
            drop(caller);
            h.turn().unwrap();
            h.turn().unwrap();
            send(
                notes.get_ref(),
                &format!(
                    r#"{{"type":"invoke","id":4,"op":{{"type":"return","invocation":{},"outcome":{{"type":"success","result":"null"}}}}}}"#,
                    protocol::json(&invocation)
                ),
            );
            h.turn().unwrap();
            let refused = loop {
                match read::<WorkerRequest>(&mut h.worker) {
                    WorkerRequest::Settle { refused, .. } => break refused,
                    WorkerRequest::Retire { .. } | WorkerRequest::Cancel { .. } => (),
                    other => panic!("{other:?}"),
                }
            };
            assert!(refused.is_none(), "{commit}");
            h.stop();
        }
    }
}
