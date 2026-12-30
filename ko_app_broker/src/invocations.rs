use std::{collections::BTreeMap, fmt, time::Instant};

use ko_wire::protocol::tools::{
    Service, ToolName,
    invoke::{Args, Completion, Event, FailureKind, InvocationId, LocalName, Outcome},
};

mod catalog;
use catalog::Catalog;
pub(crate) use catalog::RegistrationBatch;

const MAX_PEERS: usize = 128;
const MAX_CALLS: usize = 64;
const MAX_CALLS_PER_PEER: usize = 8;
const MAX_ARGS_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Error {
    Invalid,
    Conflict,
    Busy,
    Unavailable,
    Refused,
    Cancelled,
    UnknownOutcome,
    Provider(FailureKind),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Invalid => "invalid invocation operation",
            Self::Conflict => "conflicting tool registration",
            Self::Busy => "invocation capacity unavailable",
            Self::Unavailable => "tool unavailable",
            Self::Refused => "invocation operation refused",
            Self::Cancelled => "invocation cancelled before dispatch",
            Self::UnknownOutcome => "invocation effects unknown",
            Self::Provider(_) => "tool provider reported a failure",
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Targeted<P> {
    pub(super) peer: P,
    pub(super) event: Event,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Effect<P, T> {
    Caller {
        ticket: T,
        outcome: Result<Outcome, Error>,
    },
    Provider(Targeted<P>),
}

#[derive(Debug)]
struct Peer {
    actor: Service,
    ready: bool,
}

#[derive(Debug)]
enum Phase {
    Staged { name: LocalName, args: Args },
    Dispatched,
}

#[derive(Debug)]
struct Job<P> {
    caller: P,
    provider: P,
    invocation: InvocationId,
    deadline: Instant,
    phase: Phase,
}

#[derive(Debug)]
pub(super) struct Router<P, T> {
    peers: BTreeMap<P, Peer>,
    catalog: Catalog<P>,
    jobs: BTreeMap<T, Job<P>>,
    mint: fn() -> Result<InvocationId, Error>,
}

impl<P: Copy + Ord, T: Copy + Ord> Router<P, T> {
    pub(super) fn new() -> Self {
        Self {
            peers: BTreeMap::new(),
            catalog: Catalog::new(),
            jobs: BTreeMap::new(),
            mint: || {
                InvocationId::try_from(ko_sys::entropy::hex(16).map_err(|_| Error::Busy)?)
                    .map_err(|_| Error::Busy)
            },
        }
    }

    pub(super) fn connect(&mut self, peer: P, actor: Service) -> Result<(), Error> {
        if self.peers.contains_key(&peer) {
            return Err(Error::Refused);
        }
        if self.peers.len() >= MAX_PEERS {
            return Err(Error::Busy);
        }
        self.peers.insert(
            peer,
            Peer {
                actor,
                ready: false,
            },
        );
        Ok(())
    }

    pub(super) fn ready(&mut self, peer: P) -> Result<(), Error> {
        let peer = self.peers.get_mut(&peer).ok_or(Error::Refused)?;
        if peer.ready {
            return Err(Error::Refused);
        }
        peer.ready = true;
        Ok(())
    }

    pub(super) fn begin(
        &mut self,
        caller: P,
        ticket: T,
        name: &ToolName,
        args: Args,
        deadline: Instant,
    ) -> Result<P, Error> {
        if !self.peers.contains_key(&caller) {
            return Err(Error::Refused);
        }
        if self.jobs.contains_key(&ticket) {
            return Err(Error::Refused);
        }
        let mut loads = BTreeMap::<P, usize>::new();
        let can_reserve = if self.jobs.len() < MAX_CALLS {
            let mut held_args = args.as_ref().len();
            let mut calls = 0usize;
            for job in self.jobs.values() {
                calls = calls.saturating_add(usize::from(job.caller == caller));
                let load = loads.entry(job.provider).or_default();
                *load = load.saturating_add(1);
                if let Phase::Staged { args, .. } = &job.phase {
                    held_args = held_args.saturating_add(args.as_ref().len());
                }
            }
            calls < MAX_CALLS_PER_PEER && held_args <= MAX_ARGS_BYTES
        } else {
            false
        };
        let (providers, provider, name) = self.catalog.choose(name, &self.peers, |peer| {
            can_reserve
                && loads
                    .get(&peer)
                    .is_none_or(|&load| load < MAX_CALLS_PER_PEER)
        })?;
        let invocation = (self.mint)()?;
        if self.jobs.values().any(|job| job.invocation == invocation) {
            return Err(Error::Busy);
        }
        providers.last = Some(provider);
        self.jobs.insert(
            ticket,
            Job {
                caller,
                provider,
                invocation,
                deadline,
                phase: Phase::Staged { name, args },
            },
        );
        Ok(provider)
    }

    pub(super) fn staged_id(&self, ticket: T) -> Option<&InvocationId> {
        let job = self.jobs.get(&ticket)?;
        matches!(job.phase, Phase::Staged { .. }).then_some(&job.invocation)
    }

    pub(super) fn dispatch(&mut self, ticket: T, now: Instant) -> Result<Targeted<P>, Error> {
        let job = self.jobs.get_mut(&ticket).ok_or(Error::Refused)?;
        if !matches!(job.phase, Phase::Staged { .. }) {
            return Err(Error::Refused);
        }
        if job.deadline <= now {
            self.jobs.remove(&ticket);
            return Err(Error::Cancelled);
        }
        let caller = &self.peers.get(&job.caller).ok_or(Error::Refused)?.actor;
        let Phase::Staged { name, args } = std::mem::replace(&mut job.phase, Phase::Dispatched)
        else {
            return Err(Error::Refused);
        };
        Ok(Targeted {
            peer: job.provider,
            event: Event::Invoke {
                invocation: job.invocation.clone(),
                caller: caller.clone(),
                name,
                args,
            },
        })
    }

    pub(super) fn dispatched_ticket(&self, provider: P, invocation: &InvocationId) -> Option<T> {
        self.jobs.iter().find_map(|(&ticket, job)| {
            (job.provider == provider
                && &job.invocation == invocation
                && matches!(job.phase, Phase::Dispatched))
            .then_some(ticket)
        })
    }

    pub(super) fn complete(
        &mut self,
        provider: P,
        invocation: &InvocationId,
        completion: Completion,
    ) -> Result<(Outcome, Effect<P, T>), Error> {
        let ticket = self
            .dispatched_ticket(provider, invocation)
            .ok_or(Error::Refused)?;
        self.jobs.remove(&ticket);
        let outcome = match completion {
            Completion::Success { result } => Ok(Outcome::Called { result }),
            Completion::Failure { kind } => Err(Error::Provider(kind)),
        };
        Ok((Outcome::Returned {}, Effect::Caller { ticket, outcome }))
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.jobs.values().map(|job| job.deadline).min()
    }

    pub(super) fn expire(&mut self, now: Instant) -> Vec<Effect<P, T>> {
        self.settle(|job| job.deadline <= now, None)
    }

    pub(super) fn cancel(&mut self, ticket: T) -> Vec<Effect<P, T>> {
        let mut effects = Vec::new();
        if let Some(job) = self.jobs.remove(&ticket) {
            job.settle(ticket, None, &mut effects);
        }
        effects
    }

    pub(super) fn retire(&mut self, peer: P) -> Vec<Effect<P, T>> {
        self.peers.remove(&peer);
        self.catalog.retire(peer);
        self.settle(|job| job.caller == peer || job.provider == peer, Some(peer))
    }

    fn settle(&mut self, due: impl Fn(&Job<P>) -> bool, retired: Option<P>) -> Vec<Effect<P, T>> {
        let mut effects = Vec::new();
        for (ticket, job) in self.jobs.extract_if(.., |_, job| due(job)) {
            job.settle(ticket, retired, &mut effects);
        }
        effects
    }
}

impl<P: Copy + Ord> Job<P> {
    fn settle<T>(self, ticket: T, retired: Option<P>, effects: &mut Vec<Effect<P, T>>) {
        let dispatched = matches!(self.phase, Phase::Dispatched);
        let provider_gone = retired == Some(self.provider);
        if dispatched && !provider_gone {
            effects.push(Effect::Provider(Targeted {
                peer: self.provider,
                event: Event::Interrupt {
                    invocation: self.invocation,
                },
            }));
        }
        if retired != Some(self.caller) {
            let error = if dispatched {
                Error::UnknownOutcome
            } else if provider_gone {
                Error::Unavailable
            } else {
                Error::Cancelled
            };
            effects.push(Effect::Caller {
                ticket,
                outcome: Err(error),
            });
        }
    }
}

#[cfg(test)]
mod tests;
