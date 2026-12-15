use vstd::prelude::*;

verus! {

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub(crate) enum Restored {
    Ok = 0,
    Rejected = 1,
    HistoryIncomplete = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Progress { Reading, Last, Decoded, Rejected }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Phase {
    Empty,
    Skipping,
    Restoring { offset: u64, history: bool, progress: Progress },
    Ready(u64),
    Applying { next: Option<u64> },
    Closed,
}

pub(crate) struct Resume {
    generation: u64,
    phase: Phase,
    witness: Ghost<Option<(u64, nat)>>,
}

pub(crate) open spec fn point(phase: Phase) -> Option<u64> {
    match phase {
        Phase::Ready(offset) => Some(offset),
        Phase::Applying { next } => next,
        _ => None,
    }
}

spec fn valid(phase: Phase, witness: Option<(u64, nat)>) -> bool {
    match (point(phase), witness) {
        (None, None) => true,
        (Some(end), Some((base, applied))) => end as int == base as int + applied,
        _ => false,
    }
}

pub(crate) open spec fn complete(offset: u64, history: bool) -> Phase {
    if history { Phase::Ready(offset) } else { Phase::Empty }
}

pub(crate) open spec fn fresh_witness(phase: Phase) -> Option<(u64, nat)> {
    match phase { Phase::Ready(offset) => Some((offset, 0)), _ => None }
}

pub(crate) open spec fn follows(phase: Phase, offset: u64, history: bool) -> bool {
    match phase {
        Phase::Restoring { offset: start, history: full, progress } =>
            offset == start && history == full && !(progress is Last),
        _ => false,
    }
}

pub(crate) open spec fn slice_phase(phase: Phase, last: bool) -> Phase {
    match phase {
        Phase::Restoring { offset, history, progress: Progress::Decoded } if last => complete(offset, history),
        Phase::Restoring { offset, history, progress: Progress::Reading } if last =>
            Phase::Restoring { offset, history, progress: Progress::Last },
        Phase::Restoring { progress: Progress::Rejected, .. } if last => Phase::Skipping,
        _ => phase,
    }
}

pub(crate) open spec fn restore_phase(phase: Phase, result: Restored) -> Phase {
    match phase {
        Phase::Restoring { offset, history, progress: Progress::Reading } if !(result is Ok) =>
            Phase::Restoring { offset, history, progress: Progress::Rejected },
        Phase::Restoring { progress: Progress::Last, .. } if !(result is Ok) => Phase::Skipping,
        Phase::Restoring { offset, history, progress: Progress::Last } => complete(offset, history),
        Phase::Restoring { offset, history, progress: Progress::Reading } =>
            Phase::Restoring { offset, history, progress: Progress::Decoded },
        _ => phase,
    }
}

pub(crate) open spec fn before_last(phase: Phase) -> bool {
    phase is Restoring && !(phase->progress is Last)
}

pub(crate) open spec fn extended(phase: Phase, start: u64, len: u64) -> Option<u64> {
    match phase {
        Phase::Ready(end) if start == end && start as int + len <= u64::MAX =>
            Some((start as int + len) as u64),
        _ => None,
    }
}

pub(crate) fn joins(start: u64, len: u64, next: u64) -> (yes: bool)
    ensures yes == (start as int + len == next),
{
    start.checked_add(len) == Some(next)
}

impl Resume {
    pub(crate) closed spec fn phase(&self) -> Phase { self.phase }
    pub(crate) closed spec fn serial(&self) -> u64 { self.generation }
    pub(crate) closed spec fn witness(&self) -> Option<(u64, nat)> { self.witness@ }
    pub(crate) closed spec fn wf(&self) -> bool { valid(self.phase(), self.witness()) }
    pub(crate) open spec fn can_reset(&self) -> bool { !(self.phase() is Closed) && self.serial() < u64::MAX }

    pub(crate) fn new() -> (resume: Self)
        ensures resume.wf(), resume.serial() == 0, resume.phase() is Empty,
    {
        Self { generation: 0, phase: Phase::Empty, witness: Ghost(None) }
    }

    pub(crate) fn generation(&self) -> (g: u64)
        ensures g == self.serial(),
    {
        self.generation
    }

    pub(crate) fn closed(&self) -> (closed: bool)
        ensures closed == (self.phase() is Closed),
    {
        matches!(self.phase, Phase::Closed)
    }

    pub(crate) fn current(&self, generation: u64) -> (current: bool)
        ensures current == (generation == self.serial() && !(self.phase() is Closed)),
    {
        generation == self.generation && !self.closed()
    }

    pub(crate) fn offset(&self) -> (offset: Option<u64>)
        ensures offset == if self.phase() is Ready { point(self.phase()) } else { None },
    {
        match self.phase { Phase::Ready(offset) => Some(offset), _ => None }
    }

    fn set(&mut self, phase: Phase, witness: Ghost<Option<(u64, nat)>>)
        requires valid(phase, witness@),
        ensures final(self).wf(), final(self).phase() == phase,
            final(self).witness() == witness@, final(self).serial() == old(self).serial(),
    {
        self.phase = phase;
        self.witness = witness;
    }

    fn reset(&mut self, phase: Phase, witness: Ghost<Option<(u64, nat)>>) -> (ok: bool)
        requires old(self).wf(), valid(phase, witness@),
        ensures final(self).wf(), ok == old(self).can_reset(),
            final(self).serial() == old(self).serial() as int + if ok { 1int } else { 0int },
            final(self).phase() == if ok { phase } else { Phase::Closed },
            final(self).witness() == if ok { witness@ } else { None },
    {
        match (self.closed(), self.generation.checked_add(1)) {
            (false, Some(next)) => {
                self.generation = next;
                self.set(phase, witness);
                true
            }
            _ => {
                self.set(Phase::Closed, Ghost(None));
                false
            }
        }
    }

    pub(crate) fn first(&mut self, offset: u64, history: bool, last: bool) -> (ok: bool)
        requires old(self).wf(),
        ensures final(self).wf(), ok == old(self).can_reset(),
            final(self).serial() == old(self).serial() as int + if ok { 1int } else { 0int },
            final(self).phase() == if ok { Phase::Restoring { offset, history,
                progress: if last { Progress::Last } else { Progress::Reading } } } else { Phase::Closed },
            final(self).witness() is None,
    {
        self.reset(Phase::Restoring { offset, history, progress: if last { Progress::Last } else { Progress::Reading } }, Ghost(None))
    }

    pub(crate) fn continuation(&mut self, offset: u64, history: bool, last: bool) -> (ok: bool)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).serial() == old(self).serial(),
            ok == follows(old(self).phase(), offset, history),
            final(self).phase() == if ok { slice_phase(old(self).phase(), last) }
                else if old(self).phase() is Closed { Phase::Closed } else { Phase::Skipping },
            final(self).witness() == fresh_witness(final(self).phase()),
    {
        match self.phase {
            Phase::Restoring { offset: start, history: full, progress }
                if offset == start && history == full && !matches!(progress, Progress::Last) => {
                    if last {
                        match progress {
                            Progress::Decoded => self.complete(offset, history),
                            Progress::Rejected => self.set(Phase::Skipping, Ghost(None)),
                            Progress::Reading | Progress::Last => self.set(Phase::Restoring {
                                offset, history, progress: Progress::Last,
                            }, Ghost(None)),
                        }
                    }
                    true
                }
            Phase::Closed => false,
            _ => {
                self.set(Phase::Skipping, Ghost(None));
                false
            }
        }
    }

    pub(crate) fn restored(&mut self, generation: u64, result: Restored) -> (current: bool)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).serial() == old(self).serial(),
            current == (generation == old(self).serial() && old(self).phase() is Restoring
                && (old(self).phase()->progress is Reading || old(self).phase()->progress is Last)),
            final(self).phase() == if current { restore_phase(old(self).phase(), result) } else { old(self).phase() },
            final(self).witness() == if current { fresh_witness(final(self).phase()) } else { old(self).witness() },
    {
        match self.phase {
            Phase::Restoring { offset, history, progress }
                if generation == self.generation && matches!(progress, Progress::Reading | Progress::Last) => {
                    match (result, progress) {
                        (Restored::Ok, Progress::Last) => self.complete(offset, history),
                        (Restored::Ok, _) => self.set(Phase::Restoring { offset, history, progress: Progress::Decoded }, Ghost(None)),
                        (_, Progress::Reading) => self.set(Phase::Restoring { offset, history, progress: Progress::Rejected }, Ghost(None)),
                        _ => self.set(Phase::Skipping, Ghost(None)),
                    }
                    true
                }
            _ => false,
        }
    }

    fn complete(&mut self, offset: u64, history: bool)
        ensures final(self).wf(), final(self).serial() == old(self).serial(),
            final(self).phase() == complete(offset, history),
            final(self).witness() == fresh_witness(final(self).phase()),
    {
        if history {
            self.set(Phase::Ready(offset), Ghost(Some((offset, 0))));
        } else {
            self.set(Phase::Empty, Ghost(None));
        }
    }

    pub(crate) fn receive_feed(&mut self) -> (admit: bool)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).serial() == old(self).serial(),
            admit == (!(old(self).phase() is Closed) && !before_last(old(self).phase())),
            final(self).phase() == if before_last(old(self).phase()) { Phase::Skipping } else { old(self).phase() },
            final(self).witness() == old(self).witness(),
    {
        match self.phase {
            Phase::Restoring { progress, .. } if !matches!(progress, Progress::Last) => {
                self.set(Phase::Skipping, Ghost(None));
                false
            }
            Phase::Closed => false,
            _ => true,
        }
    }

    pub(crate) fn begin_feed(&mut self, generation: u64, offset: u64, len: u64) -> (admit: bool)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).serial() == old(self).serial(),
            admit == (generation == old(self).serial() && (old(self).phase() is Ready || old(self).phase() is Empty)),
            final(self).phase() == if admit { Phase::Applying { next: extended(old(self).phase(), offset, len) } }
                else { old(self).phase() },
            final(self).witness() == if !admit { old(self).witness() }
                else if extended(old(self).phase(), offset, len) is Some {
                    Some(((old(self).witness()->0).0, (old(self).witness()->0).1 + len as nat))
                } else { None },
    {
        if generation != self.generation {
            return false;
        }
        match (self.phase, offset.checked_add(len)) {
            (Phase::Ready(end), Some(next)) if end == offset => {
                let ghost before = self.witness@->0;
                self.set(Phase::Applying { next: Some(next) }, Ghost(Some((before.0, before.1 + len as nat))));
            }
            (Phase::Ready(_) | Phase::Empty, _) => self.set(Phase::Applying { next: None }, Ghost(None)),
            _ => return false,
        }
        true
    }

    pub(crate) fn finish_feed(&mut self, generation: u64) -> (finished: bool)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).serial() == old(self).serial(), final(self).witness() == old(self).witness(),
            finished == (generation == old(self).serial() && old(self).phase() is Applying),
            final(self).phase() == if finished {
                match point(old(self).phase()) { Some(offset) => Phase::Ready(offset), None => Phase::Empty }
            } else { old(self).phase() },
    {
        let next = match self.phase {
            Phase::Applying { next } if self.current(generation) => next,
            _ => return false,
        };
        let phase = match next { Some(offset) => Phase::Ready(offset), None => Phase::Empty };
        let ghost witness = self.witness@;
        self.set(phase, Ghost(witness));
        true
    }

    pub(crate) fn skip(&mut self) -> (ok: bool)
        requires old(self).wf(),
        ensures final(self).wf(), ok == old(self).can_reset(), final(self).witness() is None,
            final(self).serial() == old(self).serial() as int + if ok { 1int } else { 0int },
            final(self).phase() == if ok { Phase::Skipping } else { Phase::Closed },
    {
        self.reset(Phase::Skipping, Ghost(None))
    }

    pub(crate) fn abandon(&mut self)
        requires old(self).wf(),
        ensures final(self).wf(),
            final(self).serial() == old(self).serial() as int + if old(self).can_reset() { 1int } else { 0int },
            final(self).phase() == if !old(self).can_reset() { Phase::Closed }
                else if old(self).phase() is Ready { old(self).phase() } else { Phase::Empty },
            final(self).witness() == if old(self).can_reset() && old(self).phase() is Ready { old(self).witness() } else { None },
    {
        if matches!(self.phase, Phase::Ready(_)) {
            let ghost witness = self.witness@;
            self.reset(self.phase, Ghost(witness));
        } else {
            self.reset(Phase::Empty, Ghost(None));
        }
    }

    pub(crate) fn close(&mut self)
        requires old(self).wf(),
        ensures final(self).wf(), final(self).phase() is Closed, final(self).witness() is None,
            final(self).serial() == old(self).serial() as int + if old(self).can_reset() { 1int } else { 0int },
    {
        self.reset(Phase::Closed, Ghost(None));
    }
}

}

impl std::fmt::Debug for Resume {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Resume")
            .field("generation", &self.generation)
            .field("phase", &self.phase)
            .finish()
    }
}
