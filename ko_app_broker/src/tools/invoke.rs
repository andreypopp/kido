use std::collections::BTreeMap;
use std::io;
use std::time::{Duration, Instant};

use ko_wire::protocol::tools::{
    ErrorKind, Reply, RequestId, Service, ToolName,
    invoke::{Args, Completion, FailureKind, InvocationId, Operation, Outcome},
};

use crate::invocations::{Effect, Error, Router};
use crate::lease::Lease;

use super::peer::{Credit, Peer, Phase};
use super::{PeerKey, Ticket, Tools, message};

const DIRECTION_LIMIT: usize = 8;
const TRAFFIC_BYTES: usize = 64 * 1024 * 1024;
const TERMINAL_BYTES: usize = 2 * 1024 * 1024 + 1024;
const CONTROL_BYTES: usize = 1024;
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug)]
struct Call {
    caller: PeerKey,
    provider: PeerKey,
    id: RequestId,
}

#[derive(Debug)]
pub(super) struct Invocations {
    router: Router<PeerKey, Ticket>,
    calls: BTreeMap<Ticket, Call>,
}

impl Invocations {
    pub(super) fn new() -> Self {
        Self {
            router: Router::new(),
            calls: BTreeMap::new(),
        }
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.router.next_deadline()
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
    }

    pub(super) fn dispatch_invocation(
        &mut self,
        peer: &mut Peer,
        id: RequestId,
        op: Operation,
        lease: &Lease,
    ) -> io::Result<()> {
        let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
        let discovery = matches!(op, Operation::Search { .. } | Operation::Describe { .. });
        let router = &mut self.invocations.router;
        let outcome = match op {
            Operation::Register { tools } => router.register(key, tools).and_then(|()| {
                let names = router.names(key)?;
                if let Phase::Live(row) = &mut peer.phase {
                    row.tools = names;
                }
                Ok(Outcome::Registered {})
            }),
            Operation::Search { query } => {
                router.search(&query).map(|tools| Outcome::Found { tools })
            }
            Operation::Describe { name } => router
                .describe(&name)
                .map(|contract| Outcome::Described { contract }),
            Operation::Call { name, args } => {
                match self.start_invocation(peer, id.clone(), key, &name, args, lease) {
                    Ok(()) => return Ok(()),
                    Err(error) => Err(error),
                }
            }
            Operation::Return { .. } => return Err(io::ErrorKind::InvalidData.into()),
        };
        let budget = self.output_budget(peer);
        let reply = invocation_reply(id.clone(), outcome)?;
        match peer.reply(&reply, budget) {
            Err(error) if discovery && error.kind() == io::ErrorKind::WouldBlock => {
                peer.reply(&invocation_reply(id, Err(Error::Busy))?, budget)
            }
            result => result,
        }
    }

    fn start_invocation(
        &mut self,
        peer: &mut Peer,
        id: RequestId,
        caller: PeerKey,
        name: &ToolName,
        args: Args,
        lease: &Lease,
    ) -> Result<(), Error> {
        let ticket = self.ticket().map_err(|_| Error::Busy)?;
        let now = Instant::now();
        let deadline = now.checked_add(CALL_TIMEOUT).ok_or(Error::Busy)?;
        let invoke_room = args
            .as_ref()
            .len()
            .saturating_mul(2)
            .saturating_add(CONTROL_BYTES);
        let provider = self
            .invocations
            .router
            .begin(caller, ticket, name, args, deadline)?;
        if let Err(error) = self.reserve_invocation(peer, caller, provider, invoke_room, lease) {
            self.invocations.router.cancel(ticket);
            return Err(error);
        }
        self.invocations.calls.insert(
            ticket,
            Call {
                caller,
                provider,
                id,
            },
        );
        let target = match self.invocations.router.dispatch(ticket, Instant::now()) {
            Ok(target) => target,
            Err(error) => {
                self.invocations.router.cancel(ticket);
                self.invocations.calls.remove(&ticket);
                return Err(error);
            }
        };
        if !self.deliver_invocation(
            Some(peer),
            target.peer,
            &Reply::Event {
                event: target.event,
            },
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
        let peers = self.peers.iter().chain(Some(peer));
        let target = peers
            .clone()
            .find(|peer| peer.key == Some(provider) && peer.mux())
            .ok_or(Error::Unavailable)?;
        if !peer.current(lease) || !target.current(lease) {
            return Err(Error::Unavailable);
        }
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

    pub(super) fn return_invocation(
        &mut self,
        peer: &mut Peer,
        id: RequestId,
        invocation: &InvocationId,
        completion: Completion,
    ) -> io::Result<()> {
        self.expire_invocations(Some(peer), Instant::now());
        if !peer.mux() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let key = peer.key.ok_or(io::ErrorKind::InvalidData)?;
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

    pub(super) fn expire_invocations(&mut self, own: Option<&mut Peer>, now: Instant) {
        let effects = self.invocations.router.expire(now);
        self.apply_invocation_effects(own, effects);
    }

    pub(super) fn retire_invocations(&mut self, peer: &mut Peer) {
        if let Some(key) = peer.key.take() {
            self.retire_generation(key);
        }
    }

    pub(super) fn retire_generation(&mut self, key: PeerKey) {
        let effects = self.invocations.router.retire(key);
        self.apply_invocation_effects(None, effects);
        self.invocations
            .calls
            .retain(|_, call| call.caller != key && call.provider != key);
    }

    fn apply_invocation_effects(
        &mut self,
        mut own: Option<&mut Peer>,
        effects: Vec<Effect<PeerKey, Ticket>>,
    ) {
        for effect in effects {
            match effect {
                Effect::Caller { ticket, outcome } => {
                    if let Some(call) = self.invocations.calls.remove(&ticket)
                        && let Ok(reply) = invocation_reply(call.id, outcome)
                    {
                        self.deliver_invocation(
                            own.as_deref_mut(),
                            call.caller,
                            &reply,
                            TERMINAL_BYTES,
                            Credit::Call,
                        );
                    }
                }
                Effect::Provider(target) => {
                    self.deliver_invocation(
                        own.as_deref_mut(),
                        target.peer,
                        &Reply::Event {
                            event: target.event,
                        },
                        CONTROL_BYTES,
                        Credit::Interrupt,
                    );
                }
            }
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

fn invocation_reply(id: RequestId, outcome: Result<Outcome, Error>) -> io::Result<Reply> {
    Ok(match outcome {
        Ok(outcome) => Reply::Invoke { id, outcome },
        Err(error) => {
            let kind = match error {
                Error::Invalid | Error::Provider(FailureKind::InvalidArguments) => {
                    ErrorKind::Invalid
                }
                Error::Conflict => ErrorKind::Conflict,
                Error::Busy => ErrorKind::Busy,
                Error::Unavailable => ErrorKind::Unavailable,
                Error::Refused => ErrorKind::Refused,
                Error::Cancelled => ErrorKind::Cancelled,
                Error::UnknownOutcome
                | Error::Provider(
                    FailureKind::Failed | FailureKind::InvalidResult | FailureKind::Cancelled,
                ) => ErrorKind::UnknownOutcome,
            };
            Reply::Error {
                id,
                kind,
                message: message(kind)?,
            }
        }
    })
}
