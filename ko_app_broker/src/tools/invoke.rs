use std::collections::{BTreeMap, VecDeque};
use std::io;

use ko_wire::protocol::tools::{
    ErrorKind, Reply, RequestId, Service, ToolName,
    data::{Cell, FunctionRows, TableChange},
    invoke::{Args, Completion, Event, FailureKind, FailureText, InvocationId, Operation, Outcome},
    transaction::Handle,
};

use crate::invocations::{Effect, Error, Router};
use crate::lease::Lease;
use crate::storage::data::{Failure, Refused};
use crate::transactions::{self, Effect as TxEffect};

use super::transaction::TransactionResult;

use super::peer::{Credit, FRAME_BYTES, Peer, Phase};
use super::{PeerKey, Ticket, Tools, message};

const DIRECTION_LIMIT: usize = 8;
const TRAFFIC_BYTES: usize = 64 * 1024 * 1024;
const TERMINAL_BYTES: usize = 2 * 1024 * 1024 + 1024;
const CONTROL_BYTES: usize = 1024;

#[derive(Debug)]
struct Call {
    caller: PeerKey,
    provider: PeerKey,
    id: RequestId,
    invocation: InvocationId,
    parent: Option<Handle>,
}

#[derive(Debug)]
enum Action {
    Invocation(Effect<PeerKey, Ticket>),
    Transaction(TxEffect<Ticket>),
}

#[derive(Debug)]
pub(super) struct Invocations {
    pub(super) router: Router<PeerKey, Ticket>,
    calls: BTreeMap<Ticket, Call>,
    write: Option<Asked<()>>,
    fetches: Vec<Asked<FunctionRows>>,
}

/// A `Write` or `Fetch` event which a service has now.
#[derive(Debug)]
struct Asked<T> {
    provider: PeerKey,
    invocation: InvocationId,
    service: String,
    /// The table or function in SQL.
    name: String,
    answer: Option<Result<T, Refused>>,
}

/// Cut to the limit of [`Message`], at a character boundary.
fn refused(kind: Failure, text: &str) -> Refused {
    const LIMIT: usize = 1024;
    let text = if text.len() <= LIMIT {
        text.to_owned()
    } else {
        let end = text.floor_char_boundary(LIMIT.saturating_sub('…'.len_utf8()));
        format!("{}…", text.get(..end).unwrap_or_default())
    };
    Refused {
        kind,
        message: text.try_into().ok(),
    }
}

impl Invocations {
    pub(super) fn new() -> Self {
        Self {
            router: Router::new(),
            calls: BTreeMap::new(),
            write: None,
            fetches: Vec::new(),
        }
    }

    fn caller_count(&self, key: Option<PeerKey>) -> usize {
        self.calls
            .values()
            .filter(|call| Some(call.caller) == key)
            .count()
    }
}

impl Tools {
    pub(super) fn connect_invocations(&mut self, peer: &mut Peer) -> io::Result<()> {
        let Phase::Live(row) = &peer.phase else {
            return Ok(());
        };
        if peer.key.is_none() {
            let key = PeerKey(self.ticket()?);
            self.invocations
                .router
                .connect(
                    key,
                    Service {
                        id: row.id.clone(),
                        name: row.name.clone(),
                    },
                )
                .map_err(|error| io::Error::other(error.to_string()))?;
            peer.key = Some(key);
        }
        Ok(())
    }

    pub(super) fn ready_invocations(&mut self, peer: &mut Peer) -> io::Result<()> {
        let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
        self.invocations
            .router
            .ready(key)
            .map_err(|error| io::Error::other(error.to_string()))?;
        if let Phase::Live(row) = &mut peer.phase {
            row.ready = true;
        }
        Ok(())
    }

    pub(super) fn ordinary(&self, peer: &Peer) -> usize {
        peer.ordinary()
            .saturating_add(self.invocations.caller_count(peer.key))
            .saturating_add(self.tx.count(peer.key))
    }

    pub(super) fn dispatch_invocation(
        &mut self,
        peer: &mut Peer,
        id: RequestId,
        op: Operation,
        tx: Option<Handle>,
        lease: &Lease,
    ) -> io::Result<()> {
        let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
        let closed = tx.as_ref().and_then(|tx| self.tx.engine.closed(key, tx));
        if let Some(kind) = closed {
            let message = message(kind)?;
            let reply = Reply::Error { id, kind, message };
            return peer.reply(&reply, self.output_budget(peer));
        }
        let outcome = match op {
            Operation::Call { name, args } => {
                match self.start_invocation(peer, id.clone(), (name, args), tx.as_ref(), lease) {
                    Ok(()) => return Ok(()),
                    Err(error) => {
                        if let Some(tx) = &tx {
                            let effects = self.tx.engine.fail_active(key, tx);
                            self.apply_transaction_effects(Some(peer), effects, None)?;
                        }
                        Err(error)
                    }
                }
            }
            _ => return Err(io::ErrorKind::InvalidData.into()),
        };
        peer.reply(&invocation_reply(id, outcome)?, self.output_budget(peer))
    }

    fn start_invocation(
        &mut self,
        peer: &mut Peer,
        id: RequestId,
        (name, args): (ToolName, Args),
        parent: Option<&Handle>,
        lease: &Lease,
    ) -> Result<(), Error> {
        let caller = peer.key.filter(|_| peer.mux()).ok_or(Error::Refused)?;
        if parent.is_some_and(|handle| !self.tx.engine.frame_ready(caller, handle)) {
            return Err(Error::Refused);
        }
        let ticket = self.ticket().map_err(|_| Error::Busy)?;
        let invoke_room = args
            .as_ref()
            .len()
            .saturating_mul(2)
            .saturating_add(CONTROL_BYTES);
        let provider = self.invocations.router.begin(caller, ticket, &name, args)?;
        if let Err(error) = self.reserve_invocation(peer, caller, provider, invoke_room, lease) {
            self.invocations.router.cancel(ticket);
            return Err(error);
        }
        let invocation = self
            .invocations
            .router
            .staged_id(ticket)
            .ok_or(Error::Cancelled)?
            .clone();
        let child = if let Some(tx) = parent {
            match self
                .tx
                .engine
                .enter(caller, tx, provider, invocation.clone())
            {
                Ok(child) => Some(child),
                Err(error) => {
                    self.invocations.router.cancel(ticket);
                    if error == transactions::Error::MustAbort {
                        let effects = self.tx.engine.fail(caller, tx);
                        let _ = self.apply_transaction_effects(Some(peer), effects, None);
                    }
                    return Err(Error::Refused);
                }
            }
        } else {
            None
        };
        let current = self.invocation_target(peer, provider, lease).map(|_| ());
        let target = current.and_then(|()| {
            if child
                .as_ref()
                .is_some_and(|handle| !self.tx.engine.frame_ready(provider, handle))
            {
                return Err(Error::Cancelled);
            }
            self.invocations.router.dispatch(ticket)
        });
        let target = match target {
            Ok(target) => target,
            Err(error) => {
                self.invocations.router.cancel(ticket);
                let effects = self.tx.engine.cancel_invocation(&invocation);
                let _ = self.apply_transaction_effects(Some(peer), effects, None);
                return Err(error);
            }
        };
        self.invocations.calls.insert(
            ticket,
            Call {
                caller,
                provider,
                id,
                invocation,
                parent: parent.cloned(),
            },
        );
        let mut event = target.event;
        if let (Some(handle), Event::Invoke { read_only, .. }) = (&child, &mut event) {
            *read_only = self.tx.engine.frame_read_only(provider, handle);
        }
        if !self.deliver_invocation(
            Some(peer),
            target.peer,
            &Reply::Event { event, tx: child },
            invoke_room,
            Credit::Invoke,
        ) {
            let effects = self.invocations.router.cancel(ticket);
            self.apply_invocation_effects(Some(peer), effects);
        }
        Ok(())
    }

    fn reserve_invocation(
        &self,
        peer: &Peer,
        caller: PeerKey,
        provider: PeerKey,
        invoke_room: usize,
        lease: &Lease,
    ) -> Result<(), Error> {
        let target = self.invocation_target(peer, provider, lease)?;
        let peers = self.peers.iter().chain(Some(peer));
        let serving = self
            .invocations
            .calls
            .values()
            .filter(|call| call.provider == provider)
            .count();
        let bytes = peers.fold(
            self.invocations.calls.len().saturating_mul(TERMINAL_BYTES),
            |bytes, peer| {
                bytes
                    .saturating_add(peer.credit(Credit::Invoke).1)
                    .saturating_add(peer.credit(Credit::Call).1)
            },
        );
        if self
            .invocations
            .caller_count(Some(caller))
            .saturating_add(peer.credit(Credit::Call).0)
            >= DIRECTION_LIMIT
            || serving
                .saturating_add(target.credit(Credit::Interrupt).0)
                .saturating_add(target.credit(Credit::Return).0)
                >= DIRECTION_LIMIT
            || target.credit(Credit::Invoke).0 >= DIRECTION_LIMIT
            || bytes
                .saturating_add(TERMINAL_BYTES)
                .saturating_add(invoke_room)
                > TRAFFIC_BYTES
        {
            return Err(Error::Busy);
        }
        Ok(())
    }

    fn invocation_target<'a>(
        &'a self,
        peer: &'a Peer,
        provider: PeerKey,
        lease: &Lease,
    ) -> Result<&'a Peer, Error> {
        if !peer.mux() || !peer.current(lease) {
            return Err(Error::Unavailable);
        }
        self.peers
            .iter()
            .chain(Some(peer))
            .find(|peer| peer.key == Some(provider) && peer.mux() && peer.current(lease))
            .ok_or(Error::Unavailable)
    }

    /// The newest connection of the ready service `owner`, and an id for an event to it. An
    /// old connection which ends can still be here.
    fn provider(&self, owner: &Service, lease: &Lease) -> Option<(PeerKey, InvocationId)> {
        let provider = self
            .peers
            .iter()
            .filter(|peer| {
                matches!(&peer.phase, Phase::Live(row)
                    if row.ready && row.id == owner.id && row.name == owner.name)
                    && peer.current(lease)
            })
            .filter_map(|peer| peer.key)
            .max()?;
        let invocation = ko_sys::entropy::hex(16).ok()?.try_into().ok()?;
        Some((provider, invocation))
    }

    /// Asks the service of `owner` for the rows of its function. `None`: it reads as many as
    /// it can now.
    pub(crate) fn fetch(
        &mut self,
        owner: &Service,
        function: &str,
        args: &[Cell],
        caller: &Service,
        lease: &Lease,
    ) -> Result<Option<InvocationId>, Refused> {
        let service = owner.name.as_ref().to_owned();
        let name = format!("{service}.{function}");
        let unavailable = || {
            let text =
                format!("\"{name}\" is not available: the service \"{service}\" is not ready");
            refused(Failure::Unavailable, &text)
        };
        let (provider, invocation) = self.provider(owner, lease).ok_or_else(unavailable)?;
        let running = self
            .invocations
            .fetches
            .iter()
            .filter(|fetch| fetch.provider == provider && fetch.answer.is_none())
            .count();
        if running >= DIRECTION_LIMIT {
            return Ok(None);
        }
        let event = Reply::Event {
            event: Event::Fetch {
                invocation: invocation.clone(),
                caller: caller.clone(),
                function: function.to_owned(),
                args: args.to_vec(),
            },
            tx: None,
        };
        if !self.deliver_invocation(None, provider, &event, FRAME_BYTES, Credit::Broker) {
            return Err(unavailable());
        }
        self.invocations.fetches.push(Asked {
            provider,
            invocation: invocation.clone(),
            service,
            name,
            answer: None,
        });
        Ok(Some(invocation))
    }

    /// The next answer to a [`Self::fetch`].
    pub(crate) fn take_fetched(&mut self) -> Option<(InvocationId, Result<FunctionRows, Refused>)> {
        let fetches = &mut self.invocations.fetches;
        let at = fetches.iter().position(|fetch| fetch.answer.is_some())?;
        let fetch = fetches.remove(at);
        Some((fetch.invocation, fetch.answer?))
    }

    /// The job which waited for the rows ended.
    pub(crate) fn stop_fetch(&mut self, invocation: &InvocationId) {
        let fetches = &mut self.invocations.fetches;
        let Some(at) = fetches
            .iter()
            .position(|fetch| fetch.invocation == *invocation)
        else {
            return;
        };
        let fetch = fetches.remove(at);
        if fetch.answer.is_none() {
            let event = Reply::Event {
                event: Event::Interrupt {
                    invocation: fetch.invocation,
                },
                tx: None,
            };
            self.deliver_invocation(None, fetch.provider, &event, CONTROL_BYTES, Credit::Broker);
        }
    }

    /// Asks the service of `owner` to write `change` outside.
    pub(crate) fn write(
        &mut self,
        owner: &Service,
        change: TableChange,
        lease: &Lease,
    ) -> Result<PeerKey, Refused> {
        let service = owner.name.as_ref().to_owned();
        let table = format!("{service}.{}", change.table);
        let unavailable = || {
            let text =
                format!("\"{table}\" is read-only now: the service \"{service}\" does not run");
            refused(Failure::Unavailable, &text)
        };
        let (provider, invocation) = self.provider(owner, lease).ok_or_else(unavailable)?;
        let event = Reply::Event {
            event: Event::Write {
                invocation: invocation.clone(),
                change,
            },
            tx: None,
        };
        if !self.deliver_invocation(None, provider, &event, FRAME_BYTES, Credit::Broker) {
            return Err(unavailable());
        }
        self.invocations.write = Some(Asked {
            provider,
            invocation,
            service,
            name: table,
            answer: None,
        });
        Ok(provider)
    }

    /// The answer of the service to the last [`Self::write`].
    pub(crate) fn take_written(&mut self) -> Option<Result<(), Refused>> {
        let answer = self.invocations.write.as_mut()?.answer.take()?;
        self.invocations.write = None;
        Some(answer)
    }

    /// Ends the connection of a service after its reply is sent, so that it starts again.
    pub(crate) fn restart(&mut self, key: PeerKey) {
        if let Some(at) = self.peers.iter().position(|peer| peer.key == Some(key)) {
            let mut peer = self.peers.remove(at);
            peer.close_after_reply();
            // It is no service from now on, and no later step of this pass drops its reply.
            self.finish(peer, true);
        }
    }

    pub(super) fn return_invocation(
        &mut self,
        peer: &mut Peer,
        id: RequestId,
        invocation: &InvocationId,
        completion: Completion,
    ) -> io::Result<()> {
        if !peer.mux() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
        if let Some(write) = &mut self.invocations.write
            && write.provider == key
            && write.invocation == *invocation
            && write.answer.is_none()
        {
            write.answer = Some(match completion {
                Completion::Success { .. } => Ok(()),
                Completion::Failure { message, .. } => {
                    Err(refused(Failure::Refused, message.as_ref()))
                }
                Completion::Rows { .. } => Err(refused(
                    Failure::Refused,
                    "the write() of a source returns no rows",
                )),
            });
            let reply = invocation_reply(id, Ok(Outcome::Returned {}))?;
            return peer.invocation_reply(&reply, CONTROL_BYTES, Credit::Broker);
        }
        if let Some(fetch) = self.invocations.fetches.iter_mut().find(|fetch| {
            fetch.provider == key && fetch.invocation == *invocation && fetch.answer.is_none()
        }) {
            fetch.answer = Some(match completion {
                Completion::Rows { rows } => Ok(rows),
                Completion::Failure { kind, message } => {
                    let kind = match kind {
                        FailureKind::InvalidArguments => Failure::Invalid,
                        _ => Failure::Refused,
                    };
                    Err(refused(kind, message.as_ref()))
                }
                Completion::Success { .. } => {
                    let text = format!(
                        "\"{}\" gave rows of another form than its output",
                        fetch.name
                    );
                    Err(refused(Failure::Refused, &text))
                }
            });
            let reply = invocation_reply(id, Ok(Outcome::Returned {}))?;
            return peer.invocation_reply(&reply, CONTROL_BYTES, Credit::Broker);
        }
        let (outcome, credit) = match self
            .invocations
            .router
            .complete(key, invocation, completion)
        {
            Ok((outcome, effect)) => {
                self.apply_invocation_effects(Some(peer), vec![effect]);
                (Ok(outcome), Credit::Return)
            }
            Err(error) if peer.credit(Credit::RefusedReturn).0 < DIRECTION_LIMIT => {
                (Err(error), Credit::RefusedReturn)
            }
            Err(_) => return Err(io::ErrorKind::WouldBlock.into()),
        };
        peer.invocation_reply(&invocation_reply(id, outcome)?, CONTROL_BYTES, credit)
    }

    pub(super) fn cancel_invocation(&mut self, peer: &mut Peer, id: &RequestId) {
        let ticket = self.invocations.calls.iter().find_map(|(&ticket, call)| {
            (Some(call.caller) == peer.key && &call.id == id).then_some(ticket)
        });
        if let Some(ticket) = ticket {
            let effects = self.invocations.router.cancel(ticket);
            self.apply_invocation_effects(Some(peer), effects);
        }
    }

    pub(super) fn retire_invocations(&mut self, peer: &mut Peer) {
        if let Some(key) = peer.key.take() {
            self.retire_generation(key);
        }
    }

    pub(super) fn retire_generation(&mut self, key: PeerKey) {
        if let Some(write) = &mut self.invocations.write
            && write.provider == key
            && write.answer.is_none()
        {
            let text = format!(
                "the service \"{}\" stopped while it wrote \"{}\"; nothing is saved in the table",
                write.service, write.name
            );
            write.answer = Some(Err(refused(Failure::Unavailable, &text)));
        }
        for fetch in &mut self.invocations.fetches {
            if fetch.provider == key && fetch.answer.is_none() {
                let text = format!(
                    "the service \"{}\" stopped while it read \"{}\"",
                    fetch.service, fetch.name
                );
                fetch.answer = Some(Err(refused(Failure::Unavailable, &text)));
            }
        }
        let effects = self.invocations.router.retire(key);
        self.apply_invocation_effects(None, effects);
        let mut effects = self.tx.engine.disconnect(key);
        for (_, call) in self
            .invocations
            .calls
            .extract_if(.., |_, call| call.caller == key || call.provider == key)
        {
            effects.extend(self.tx.engine.cancel_invocation(&call.invocation));
        }
        let _ = self.apply_transaction_effects(None, effects, None);
    }

    pub(super) fn begin_transaction(
        &mut self,
        peer: PeerKey,
        ticket: Ticket,
        invocation: Option<InvocationId>,
        read_only: bool,
    ) -> Result<transactions::Job, transactions::Error> {
        if let Some(id) = &invocation {
            let dispatched = self
                .invocations
                .router
                .dispatched_ticket(peer, id)
                .ok_or(transactions::Error::Inactive)?;
            // An inherited transaction cannot begin one.
            if !self
                .invocations
                .calls
                .get(&dispatched)
                .is_some_and(|call| call.parent.is_none())
            {
                return Err(transactions::Error::Inactive);
            }
        }
        self.tx.engine.begin(peer, ticket, invocation, read_only)
    }

    fn apply_invocation_effects(
        &mut self,
        own: Option<&mut Peer>,
        effects: Vec<Effect<PeerKey, Ticket>>,
    ) {
        let _ = self.apply_effects(
            own,
            effects.into_iter().map(Action::Invocation).collect(),
            None,
        );
    }

    pub(super) fn apply_transaction_effects(
        &mut self,
        own: Option<&mut Peer>,
        effects: Vec<TxEffect<Ticket>>,
        result: Option<(Ticket, TransactionResult)>,
    ) -> io::Result<()> {
        self.apply_effects(
            own,
            effects.into_iter().map(Action::Transaction).collect(),
            result,
        )
    }

    fn apply_effects(
        &mut self,
        mut own: Option<&mut Peer>,
        mut actions: VecDeque<Action>,
        mut result: Option<(Ticket, TransactionResult)>,
    ) -> io::Result<()> {
        let mut unconfirmed = false;
        let mut invalid = None;
        while let Some(action) = actions.pop_front() {
            match action {
                Action::Invocation(Effect::Caller {
                    ticket,
                    mut outcome,
                }) => {
                    let Some(call) = self.invocations.calls.remove(&ticket) else {
                        continue;
                    };
                    let effects = if outcome.is_err() {
                        self.tx.engine.cancel_invocation(&call.invocation)
                    } else if let Some(handle) = &call.parent {
                        match self.tx.engine.leave(call.caller, handle, &call.invocation) {
                            Ok(()) => Vec::new(),
                            Err(error) => {
                                outcome = Err(Error::UnknownOutcome);
                                if error == transactions::Error::MustAbort {
                                    self.tx.engine.fail(call.caller, handle)
                                } else {
                                    Vec::new()
                                }
                            }
                        }
                    } else {
                        self.tx.engine.finish_invocation(&call.invocation)
                    };
                    actions.extend(effects.into_iter().map(Action::Transaction));
                    let close = call
                        .parent
                        .as_ref()
                        .filter(|_| matches!(outcome, Err(Error::UnknownOutcome)))
                        .and_then(|handle| {
                            let kind = self.tx.engine.call_close(call.caller, handle)?;
                            Some((kind, self.tx.engine.text(call.caller, handle)))
                        });
                    let reply = match close {
                        Some((
                            kind @ (ErrorKind::Expired
                            | ErrorKind::Cancelled
                            | ErrorKind::UnknownOutcome),
                            _,
                        )) => message(kind).map(|message| Reply::Error {
                            id: call.id,
                            kind,
                            message,
                        }),
                        // The handler ran, so the call failed: `invalid` would deny that.
                        Some((_, text)) => Ok(Reply::Invoke {
                            id: call.id,
                            outcome: Outcome::Failed {
                                kind: FailureKind::Failed,
                                message: failure_text(
                                    text.map_or("A statement in the transaction failed.", |text| {
                                        text.as_ref()
                                    }),
                                ),
                            },
                        }),
                        None => invocation_reply(call.id, outcome),
                    };
                    if let Ok(reply) = reply {
                        self.deliver_invocation(
                            own.as_deref_mut(),
                            call.caller,
                            &reply,
                            TERMINAL_BYTES,
                            Credit::Call,
                        );
                    }
                }
                Action::Invocation(Effect::Provider(target)) => {
                    self.deliver_invocation(
                        own.as_deref_mut(),
                        target.peer,
                        &Reply::Event {
                            event: target.event,
                            tx: None,
                        },
                        CONTROL_BYTES,
                        Credit::Interrupt,
                    );
                }
                Action::Transaction(TxEffect::Interrupt { invocation }) => {
                    if let Some(ticket) =
                        self.invocations.calls.iter().find_map(|(&ticket, call)| {
                            (call.invocation == invocation).then_some(ticket)
                        })
                    {
                        actions.extend(
                            self.invocations
                                .router
                                .cancel(ticket)
                                .into_iter()
                                .map(Action::Invocation),
                        );
                    }
                }
                Action::Transaction(TxEffect::Storage(job)) => self.enqueue_rollback(job),
                Action::Transaction(TxEffect::Cancel(job)) => self.enqueue_cancel(job),
                Action::Transaction(TxEffect::Reply { ticket, outcome }) => {
                    let payload = if result
                        .as_ref()
                        .is_some_and(|(expected, _)| *expected == ticket)
                    {
                        result.take().map(|(_, payload)| payload)
                    } else {
                        None
                    };
                    if let Err(error) =
                        self.apply_transaction_reply(own.as_deref_mut(), ticket, outcome, payload)
                    {
                        invalid = Some(error);
                    }
                }
                Action::Transaction(TxEffect::Unconfirmed(_)) => unconfirmed = true,
            }
        }
        if unconfirmed {
            Err(io::Error::other(
                transactions::Error::UnknownOutcome.to_string(),
            ))
        } else {
            invalid.map_or(Ok(()), Err)
        }
    }

    fn deliver_invocation(
        &mut self,
        own: Option<&mut Peer>,
        key: PeerKey,
        reply: &Reply,
        bytes: usize,
        credit: Credit,
    ) -> bool {
        let Some(peer) = self
            .peers
            .iter_mut()
            .chain(own)
            .find(|peer| peer.key == Some(key) && peer.mux())
        else {
            return false;
        };
        if peer.invocation_reply(reply, bytes, credit).is_err() {
            peer.revoke();
            return false;
        }
        true
    }
}

pub(super) fn error_kind(error: Error) -> ErrorKind {
    match error {
        Error::Invalid | Error::Provider(FailureKind::InvalidArguments, _) => ErrorKind::Invalid,
        Error::Conflict => ErrorKind::Conflict,
        Error::Busy => ErrorKind::Busy,
        Error::Unavailable => ErrorKind::Unavailable,
        Error::Refused => ErrorKind::Refused,
        Error::Cancelled => ErrorKind::Cancelled,
        Error::UnknownOutcome | Error::Provider(..) => ErrorKind::UnknownOutcome,
    }
}

#[expect(clippy::expect_used, reason = "the text of a statement is shorter")]
fn failure_text(text: &str) -> FailureText {
    text.to_owned().try_into().expect("a failure text")
}

fn invocation_reply(id: RequestId, outcome: Result<Outcome, Error>) -> io::Result<Reply> {
    Ok(match outcome {
        Ok(outcome) => Reply::Invoke { id, outcome },
        Err(Error::Provider(kind, message)) => Reply::Invoke {
            id,
            outcome: Outcome::Failed { kind, message },
        },
        Err(error) => {
            let kind = error_kind(error);
            Reply::Error {
                id,
                kind,
                message: message(kind)?,
            }
        }
    })
}
