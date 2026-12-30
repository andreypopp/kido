use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::num::NonZeroU64;
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use ko_sys::event::Interest;
use ko_wire::protocol::tools::{
    Service,
    data::{Operation, Outcome},
};

use super::frame::{self, Input, Output};
use super::{Failure, Reply, Request, invalid};

static EPOCH: AtomicU64 = AtomicU64::new(1);
const PEERS: usize = 128;
const PARKED: usize = 128;
const FRAME_TIME: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Receipt(NonZeroU64, NonZeroU64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PeerHandle(NonZeroU64, NonZeroU64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dispatch {
    Live,
    Pending,
    Stale,
}

#[derive(Debug)]
pub struct Completion {
    pub receipt: Receipt,
    pub result: Result<Outcome, Failure>,
}

#[derive(Debug)]
struct Peer {
    actor: Service,
    retired: bool,
}

#[derive(Debug)]
struct Job {
    receipt: Receipt,
    peer: PeerHandle,
    op: Operation,
    deadline: Instant,
    cancelled: bool,
    state: State,
}

#[derive(Debug)]
enum State {
    Writing(Output, Instant),
    Deciding { pending: bool, frame_end: Instant },
    Sent,
    Discarded,
}

#[derive(Debug)]
pub struct DataLink {
    stream: UnixStream,
    epoch: NonZeroU64,
    sequence: u64,
    generation: u64,
    peers: BTreeMap<PeerHandle, Peer>,
    active: Option<Job>,
    parked: BTreeMap<Receipt, Job>,
    cancels: BTreeSet<Receipt>,
    retires: BTreeSet<PeerHandle>,
    cleanup: Option<(Output, Instant)>,
    input: Input,
    completion: Option<Completion>,
    failed: bool,
}

fn next(value: &mut u64) -> io::Result<NonZeroU64> {
    let next = value
        .checked_add(1)
        .and_then(NonZeroU64::new)
        .ok_or_else(invalid)?;
    *value = next.get();
    Ok(next)
}

impl AsFd for DataLink {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.stream.as_fd()
    }
}

impl DataLink {
    pub(in crate::storage::worker) fn new(stream: UnixStream) -> io::Result<Self> {
        let epoch = EPOCH
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
                value.checked_add(1)
            })
            .ok()
            .and_then(NonZeroU64::new)
            .ok_or_else(invalid)?;
        Ok(Self {
            stream,
            epoch,
            sequence: 0,
            generation: 0,
            peers: BTreeMap::new(),
            active: None,
            parked: BTreeMap::new(),
            cancels: BTreeSet::new(),
            retires: BTreeSet::new(),
            cleanup: None,
            input: Input::default(),
            completion: None,
            failed: false,
        })
    }

    pub fn open_peer(&mut self, actor: Service) -> io::Result<PeerHandle> {
        if self.failed || self.peers.len() >= PEERS {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let peer = PeerHandle(self.epoch, next(&mut self.generation)?);
        self.peers.insert(
            peer,
            Peer {
                actor,
                retired: false,
            },
        );
        Ok(peer)
    }

    pub fn capacity(&self) -> bool {
        !self.failed
            && self.active.is_none()
            && self.completion.is_none()
            && self.cleanup.is_none()
            && self.cancels.is_empty()
            && self.retires.is_empty()
    }

    pub fn submit(
        &mut self,
        peer: PeerHandle,
        op: Operation,
        deadline: Instant,
    ) -> io::Result<Receipt> {
        if !self.capacity() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let actor = &self
            .peers
            .get(&peer)
            .filter(|entry| !entry.retired)
            .ok_or_else(invalid)?
            .actor;
        op.validate().map_err(|_| invalid())?;
        let receipt = Receipt(self.epoch, next(&mut self.sequence)?);
        let request = Request::Prepare {
            sequence: receipt.1,
            peer: peer.1,
            actor: actor.clone(),
            op,
        };
        let encoded = Output::record(&request)?;
        let Request::Prepare { op, .. } = request else {
            return Err(invalid());
        };
        self.active = Some(Job {
            receipt,
            peer,
            op,
            deadline,
            cancelled: false,
            state: State::Writing(encoded, super::super::until(FRAME_TIME)?),
        });
        Ok(receipt)
    }

    pub fn cancel(&mut self, receipt: Receipt) -> io::Result<()> {
        if let Some(job) = self.active.as_mut().filter(|job| job.receipt == receipt) {
            job.cancelled = true;
            if matches!(job.state, State::Sent) && matches!(job.op, Operation::Next { .. }) {
                self.cancels.insert(receipt);
            }
        } else if let Some(job) = self.parked.get_mut(&receipt) {
            job.cancelled = true;
            self.cancels.insert(receipt);
        }
        Ok(())
    }

    pub fn retire_peer(&mut self, peer: PeerHandle) -> io::Result<()> {
        if let Some(entry) = self.peers.get_mut(&peer) {
            entry.retired = true;
            self.retires.insert(peer);
            if let Some(job) = self.active.as_mut().filter(|job| job.peer == peer) {
                job.cancelled = true;
            }
        }
        Ok(())
    }

    pub fn interest(&self) -> Interest {
        if self.failed {
            return Interest::of(false, false);
        }
        let staged = self
            .active
            .as_ref()
            .is_some_and(|job| matches!(job.state, State::Writing(..) | State::Deciding { .. }));
        let write = if self.cleanup.is_some() {
            true
        } else if staged {
            self.active.as_ref().is_some_and(|job| {
                job.cancelled || !matches!(job.state, State::Deciding { pending: true, .. })
            })
        } else {
            !self.cancels.is_empty() || !self.retires.is_empty()
        };
        Interest::of(self.completion.is_none(), write)
    }

    pub fn deadline(&self) -> Option<Instant> {
        let active = self.active.as_ref().map(|job| match job.state {
            State::Writing(_, end) | State::Deciding { frame_end: end, .. } if job.cancelled => end,
            State::Writing(_, end) | State::Deciding { frame_end: end, .. } => {
                job.deadline.min(end)
            }
            _ => job.deadline,
        });
        [
            active,
            self.input.deadline(),
            (self.completion.is_none() && self.input.buffered()).then(Instant::now),
            self.cleanup.as_ref().map(|(_, end)| *end),
            self.parked.values().map(|job| job.deadline).min(),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    /// Drain all completions after link loss. Never retry an unknown outcome.
    /// A successful Watch is still a registration even if its ticket is stale.
    /// The broker must retire it before dropping a stale completion. After
    /// successful delivery, the recipient owns the registration.
    pub fn take_completion(&mut self) -> Option<Completion> {
        self.completion.take().or_else(|| {
            if !self.failed {
                return None;
            }
            let job = self
                .active
                .take()
                .or_else(|| self.parked.pop_first().map(|(_, job)| job))?;
            let error = if matches!(job.state, State::Sent) {
                Failure::UnknownOutcome
            } else {
                Failure::Cancelled
            };
            Some(Completion {
                receipt: job.receipt,
                result: Err(error),
            })
        })
    }

    /// Also call this after local changes, including when a pending lease
    /// becomes live. That transition does not produce socket readiness.
    pub fn turn(
        &mut self,
        now: Instant,
        mut verify: impl FnMut(Receipt) -> io::Result<Dispatch>,
    ) -> io::Result<()> {
        let result = self.advance(now, &mut verify);
        if result.is_err() {
            self.failed = true;
        }
        result
    }

    fn advance(
        &mut self,
        now: Instant,
        verify: &mut impl FnMut(Receipt) -> io::Result<Dispatch>,
    ) -> io::Result<()> {
        if self.failed {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        if self.completion.is_none()
            && let Some(reply) = self.input.record(&self.stream, FRAME_TIME)?
        {
            self.receive(reply)?;
        }
        if self.active.as_ref().is_some_and(|job| {
            matches!(job.state, State::Sent | State::Discarded) && job.deadline <= now
        }) || self.parked.values().any(|job| job.deadline <= now)
        {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let mut staged = false;
        if let Some(job) = self.active.as_mut() {
            if let State::Writing(output, frame_end) = &mut job.state {
                if *frame_end <= now {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                job.cancelled |= job.deadline <= now;
                if job.cancelled && !output.started() && self.completion.is_none() {
                    self.completion = Some(Completion {
                        receipt: job.receipt,
                        result: Err(Failure::Cancelled),
                    });
                    self.active = None;
                    return Ok(());
                }
                if self.cleanup.is_none() {
                    if !output.write(&self.stream)? {
                        return Ok(());
                    }
                    job.state = State::Deciding {
                        pending: false,
                        frame_end: *frame_end,
                    };
                }
            }
            if let State::Deciding { pending, frame_end } = &mut job.state {
                if *frame_end <= now {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                staged = true;
                let decision = if job.cancelled {
                    Dispatch::Stale
                } else {
                    verify(job.receipt)?
                };
                job.cancelled |= job.deadline <= Instant::now() || decision == Dispatch::Stale;
                *pending = !job.cancelled && decision == Dispatch::Pending;
                if !*pending {
                    let byte = if job.cancelled { b'-' } else { b'+' };
                    if frame::send(&self.stream, &[byte])? == 1 {
                        if job.cancelled {
                            job.deadline = super::super::until(FRAME_TIME)?;
                            job.state = State::Discarded;
                        } else {
                            job.state = State::Sent;
                        }
                    }
                }
            }
        }
        if staged {
            return Ok(());
        }
        if self.cleanup.is_none() {
            let request = if let Some(peer) = self.retires.pop_first() {
                self.peers.remove(&peer);
                Some(Request::Retire { peer: peer.1 })
            } else {
                self.cancels
                    .pop_first()
                    .map(|receipt| Request::Cancel { target: receipt.1 })
            };
            if let Some(request) = request {
                self.cleanup = Some((Output::record(&request)?, super::super::until(FRAME_TIME)?));
            }
        }
        if let Some((frame, deadline)) = &mut self.cleanup {
            if *deadline <= now {
                return Err(io::ErrorKind::TimedOut.into());
            }
            if frame.write(&self.stream)? {
                self.cleanup = None
            }
        }
        Ok(())
    }

    fn receive(&mut self, reply: Reply) -> io::Result<()> {
        let (sequence, result) = match reply {
            Reply::Parked { sequence } => {
                let job = self.active.take().ok_or_else(invalid)?;
                if job.receipt.1 != sequence
                    || !matches!(job.state, State::Sent)
                    || !matches!(job.op, Operation::Next { .. })
                    || self.parked.len() >= PARKED
                {
                    self.active = Some(job);
                    return Err(invalid());
                }
                self.parked.insert(job.receipt, job);
                return Ok(());
            }
            Reply::Result { sequence, outcome } => (sequence, Ok(outcome)),
            Reply::Error { sequence, kind } => (sequence, Err(kind)),
        };
        let receipt = Receipt(self.epoch, sequence);
        let active = self
            .active
            .as_ref()
            .is_some_and(|job| job.receipt == receipt);
        let job = if active {
            self.active.as_ref()
        } else {
            self.parked.get(&receipt)
        }
        .ok_or_else(invalid)?;
        if !(matches!(job.state, State::Sent)
            && result
                .as_ref()
                .map_or_else(|_| true, |outcome| matches_outcome(&job.op, outcome))
            || matches!(job.state, State::Discarded) && matches!(result, Err(Failure::Cancelled)))
        {
            return Err(invalid());
        }
        if active {
            self.active = None
        } else {
            self.parked.remove(&receipt);
        }
        self.cancels.remove(&receipt);
        self.completion = Some(Completion { receipt, result });
        Ok(())
    }
}

fn matches_outcome(op: &Operation, outcome: &Outcome) -> bool {
    if !op.matches(outcome) || outcome.validate().is_err() {
        return false;
    }
    match (op, outcome) {
        (Operation::Unwatch { watch }, Outcome::Unwatched { watch: returned }) => watch == returned,
        (Operation::Next { watch, after }, Outcome::Reset { watch: returned, version, .. }) => {
            watch == returned && after.is_none_or(|after| NonZeroU64::from(after) < (*version).into())
        }
        (Operation::Next { watch, after }, Outcome::Patch { watch: returned, from, .. }) => watch == returned && *after == Some(*from),
        (Operation::Next { watch, after }, Outcome::Idle { watch: returned, version }) => watch == returned && *after == Some(*version),
        _ => true,
    }
}

#[cfg(test)]
mod tests;
