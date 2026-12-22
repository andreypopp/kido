use vstd::prelude::*;

#[cfg(verus_only)]
use vstd::seq::Seq;
#[cfg(verus_only)]
use vstd::set::Set;

verus! {

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Frame {
    Text,
    OpenMarker,
    Empty,
    Bytes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Action {
    Ignore,
    Open,
    Data,
    Eof,
    TextError,
    MissingMarker,
    AfterEof,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Inbound {
    Marker,
    Data,
    Eof,
    Closing,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Stream {
    inbound: Inbound,
    shutdown: Option<u64>,
}

impl Stream {
    pub(crate) closed spec fn inbound(&self) -> Inbound { self.inbound }

    pub(crate) closed spec fn shutdown_end(&self) -> Option<u64> { self.shutdown }

    pub(crate) fn new() -> (stream: Self)
        ensures stream.inbound() is Marker, stream.shutdown_end() is None,
    {
        Self { inbound: Inbound::Marker, shutdown: None }
    }

    pub(crate) fn frame(&mut self, frame: Frame) -> (action: Action)
        ensures
            (action is Ignore) == (old(self).inbound() is Closing),
            (action is Open) == (old(self).inbound() is Marker && frame is OpenMarker),
            (action is Data) == (old(self).inbound() is Data && (frame is OpenMarker || frame is Bytes)),
            (action is Eof) == (old(self).inbound() is Data && frame is Empty),
            (action is TextError) == (!(old(self).inbound() is Closing) && frame is Text),
            (action is MissingMarker) == (old(self).inbound() is Marker && !(frame is OpenMarker || frame is Text)),
            (action is AfterEof) == (old(self).inbound() is Eof && !(frame is Text)),
            final(self).inbound() == if action is Open { Inbound::Data }
                else if action is Eof { Inbound::Eof } else { old(self).inbound() },
            final(self).shutdown_end() == old(self).shutdown_end(),
    {
        match (self.inbound, frame) {
            (Inbound::Closing, _) => Action::Ignore,
            (_, Frame::Text) => Action::TextError,
            (Inbound::Marker, Frame::OpenMarker) => {
                self.inbound = Inbound::Data;
                Action::Open
            }
            (Inbound::Marker, _) => Action::MissingMarker,
            (Inbound::Data, Frame::Empty) => {
                self.inbound = Inbound::Eof;
                Action::Eof
            }
            (Inbound::Data, _) => Action::Data,
            (Inbound::Eof, _) => Action::AfterEof,
        }
    }

    pub(crate) fn shutdown_sent(&mut self, end: u64)
        ensures final(self).inbound() == old(self).inbound(),
            final(self).shutdown_end() == if old(self).shutdown_end() is None && !(old(self).inbound() is Closing)
                { Some(end) } else { old(self).shutdown_end() },
    {
        if self.shutdown.is_none() && !matches!(self.inbound, Inbound::Closing) {
            self.shutdown = Some(end);
        }
    }

    pub(crate) fn close_sent(&mut self)
        ensures final(self).inbound() is Closing, final(self).shutdown_end() == old(self).shutdown_end(),
    {
        self.inbound = Inbound::Closing;
    }

    pub(crate) fn reads(&self, backed_up: bool) -> (reads: bool)
        ensures reads == (self.inbound() is Closing || !backed_up),
    {
        matches!(self.inbound, Inbound::Closing) || !backed_up
    }
}

pub(crate) fn clean(stream: Option<&Stream>, aborted: bool, normal_ok: bool, written: u64) -> (clean: bool)
    ensures clean == (aborted || (normal_ok && match stream {
        Some(s) => s.inbound() is Closing || (s.inbound() is Eof && match s.shutdown_end() {
            Some(end) => written >= end,
            None => false,
        }),
        None => false,
    })),
{
    aborted || (normal_ok && match stream {
        Some(s) => matches!(s.inbound, Inbound::Closing)
            || (matches!(s.inbound, Inbound::Eof) && matches!(s.shutdown, Some(end) if written >= end)),
        None => false,
    })
}

const MAX_SENDS: usize = 1024;
const MAX_SEND_BYTES: usize = 1 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Admission {
    Waiting,
    Open,
    WriteEnded,
    Aborting,
    Closing,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SendError {
    Closed,
    Refused,
    Exhausted,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Send {
    serial: u64,
    bytes: usize,
    end: Option<u64>,
}

#[derive(Debug)]
pub(crate) struct Sending {
    admission: Admission,
    notify: bool,
    serial: u64,
    pending: Vec<Send>,
    buffered: usize,
    refused: usize,
}

spec fn charge(pending: Seq<Send>) -> nat
    decreases pending.len(),
{
    if pending.len() == 0 { 0 } else { charge(pending.drop_last()) + pending.last().bytes as nat }
}

proof fn charge_update(pending: Seq<Send>, i: int, send: Send)
    requires 0 <= i < pending.len(),
    ensures charge(pending.update(i, send)) + pending[i].bytes == charge(pending) + send.bytes,
    decreases pending.len(),
{
    let next = pending.update(i, send);
    if i == pending.len() - 1 {
        assert(next.drop_last() =~= pending.drop_last());
    } else {
        assert(next.drop_last() =~= pending.drop_last().update(i, send));
        charge_update(pending.drop_last(), i, send);
    }
}

spec fn advanced(send: Send, written: u64) -> Option<Send> {
    match send.end {
        None => Some(send),
        Some(end) if end <= written => None,
        Some(end) => Some(Send {
            bytes: if end - written < send.bytes { (end - written) as usize } else { send.bytes },
            ..send
        }),
    }
}

proof fn prepend_set(entry: Send, tail: Seq<Send>)
    ensures (seq![entry] + tail).to_set() =~= tail.to_set().insert(entry),
{
    broadcast use vstd::seq_lib::group_seq_properties;
    let first = seq![entry];
    let entries = first + tail;
    entries.to_set_ensures();
    tail.to_set_ensures();
    assert forall|x: Send| #[trigger] entries.to_set().contains(x) == tail.to_set().insert(entry).contains(x) by {
        vstd::seq_lib::lemma_seq_contains_after_push(Seq::<Send>::empty(), entry, x);
        vstd::seq_lib::lemma_seq_concat_contains_all_elements(first, tail, x);
    }
}

spec fn progressed(entries: Seq<Send>, written: u64) -> Set<Send>
    decreases entries.len(),
{
    if entries.len() == 0 {
        Set::empty()
    } else {
        let rest = progressed(entries.drop_first(), written);
        match advanced(entries.first(), written) {
            Some(entry) => rest.insert(entry),
            None => rest,
        }
    }
}

impl Sending {
    pub(crate) closed spec fn did_progress(before: Seq<Send>, after: Seq<Send>, written: u64) -> bool {
        after.to_set() =~= progressed(before, written)
    }


    pub(crate) closed spec fn admission(&self) -> Admission { self.admission }

    pub(crate) closed spec fn notifies(&self) -> bool { self.notify }

    pub(crate) closed spec fn refused(&self) -> usize { self.refused }

    pub(crate) closed spec fn pending_len(&self) -> nat { self.pending@.len() }

    pub(crate) closed spec fn serial(&self) -> u64 { self.serial }

    pub(crate) closed spec fn pending(&self) -> Seq<Send> { self.pending@ }

    pub(crate) closed spec fn has_room(&self, bytes: usize) -> bool {
        self.pending@.len() < (if self.notify { MAX_SENDS - 1 } else { MAX_SENDS as int })
            && self.buffered + bytes <= MAX_SEND_BYTES
    }

    pub(crate) closed spec fn queued(serial: u64, bytes: usize) -> Send {
        Send { serial, bytes, end: None }
    }

    pub(crate) closed spec fn wrote(
        before: Seq<Send>, after: Seq<Send>, serial: u64, range: Option<(u64, u64)>, ok: bool,
    ) -> bool {
        if exists|i: int| 0 <= i < before.len() && (#[trigger] before[i]).serial == serial {
            exists|i: int| 0 <= i < before.len() && (#[trigger] before[i]).serial == serial
                && match range {
                    None => ok && after == before.update(i, before.last()).drop_last(),
                    Some((start, end)) => {
                        let entry = before[i];
                        let valid = entry.end is None && start <= end && end - start == entry.bytes;
                        ok == valid && after == if valid {
                            before.update(i, Send { end: Some(end), ..entry })
                        } else { before }
                    },
                }
        } else {
            ok && after == before
        }
    }

    pub(crate) closed spec fn queued_bytes(&self) -> nat { charge(self.pending@) }

    pub(crate) closed spec fn below_resume(&self) -> bool {
        self.pending@.len() < MAX_SENDS / 2 && self.buffered < MAX_SEND_BYTES / 2
    }

    pub(crate) closed spec fn valid(&self) -> bool {
        self.buffered == charge(self.pending@) && self.buffered <= MAX_SEND_BYTES
            && self.pending@.len() <= MAX_SENDS
            && (forall|i: int| 0 <= i < self.pending@.len() ==> 0 < (#[trigger] self.pending@[i]).serial
                && self.pending@[i].serial <= self.serial)
            && (forall|i: int, j: int| #![trigger self.pending@[i], self.pending@[j]]
                0 <= i < j < self.pending@.len() ==> self.pending@[i].serial != self.pending@[j].serial)
            && (self.admission is Waiting ==> self.pending@.len() == 0)
            && (self.notify && self.admission is Open ==> self.pending@.len() < MAX_SENDS)
    }

    pub(crate) fn new(notify: bool) -> (sending: Self)
        ensures sending.valid(), sending.admission() is Waiting, sending.refused() == 0,
            sending.notifies() == notify, sending.serial() == 0, sending.pending().len() == 0,
    {
        Self {
            admission: Admission::Waiting,
            notify,
            serial: 0,
            pending: Vec::new(),
            buffered: 0,
            refused: 0,
        }
    }

    pub(crate) fn opened(&mut self, cancelled: bool) -> (ok: bool)
        requires old(self).valid(),
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(),
            final(self).serial() == old(self).serial(), final(self).pending() == old(self).pending(),
            final(self).refused() == old(self).refused(),
            ok == (old(self).admission() is Waiting && !cancelled),
            final(self).admission() == if ok { Admission::Open } else { old(self).admission() },
    {
        if !matches!(self.admission, Admission::Waiting) || cancelled {
            return false;
        }
        self.admission = Admission::Open;
        true
    }

    pub(crate) fn aborting(&self) -> (aborting: bool)
        ensures aborting == (self.admission() is Aborting),
    {
        matches!(self.admission, Admission::Aborting)
    }

    pub(crate) fn is_ended(&self) -> (ended: bool)
        ensures ended == (self.admission() is Ended),
    {
        matches!(self.admission, Admission::Ended)
    }

    pub(crate) fn close(&mut self) -> (ok: bool)
        requires old(self).valid(),
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(),
            final(self).serial() == old(self).serial(), final(self).pending() == old(self).pending(), final(self).refused() == old(self).refused(),
            ok == (old(self).admission() is Open || old(self).admission() is WriteEnded
                || (old(self).admission() is Waiting && old(self).notifies())),
            final(self).admission() == if !ok { old(self).admission() }
                else if old(self).admission() is Waiting { Admission::Aborting }
                else { Admission::Closing },
    {
        self.admission = match self.admission {
            Admission::Waiting if self.notify => Admission::Aborting,
            Admission::Open | Admission::WriteEnded => Admission::Closing,
            _ => return false,
        };
        true
    }

    pub(crate) fn ended(&mut self) -> (aborted: bool)
        requires old(self).valid(),
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(),
            final(self).serial() == old(self).serial(), aborted == (old(self).admission() is Aborting),
            final(self).admission() is Ended, final(self).refused() == 0,
            final(self).pending_len() == 0,
    {
        let aborted = self.aborting();
        self.admission = Admission::Ended;
        self.pending.clear();
        self.buffered = 0;
        self.refused = 0;
        aborted
    }

    fn enqueue(&mut self, bytes: usize) -> (result: Result<u64, SendError>)
        requires old(self).valid(), old(self).pending@.len() < MAX_SENDS,
            !(old(self).admission is Waiting), old(self).buffered + bytes <= MAX_SEND_BYTES,
            old(self).notify && old(self).admission is Open ==> old(self).pending@.len() + 1 < MAX_SENDS,
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(), final(self).admission == old(self).admission,
            final(self).refused == old(self).refused,
            result is Ok ==> final(self).pending@ == old(self).pending@.push(Self::queued(result->Ok_0, bytes))
                && final(self).serial == result->Ok_0 && final(self).serial == old(self).serial + 1
                && final(self).buffered == old(self).buffered + bytes,
            result is Err ==> result == Err(SendError::Exhausted) && old(self).serial == u64::MAX
                && final(self).pending@ == old(self).pending@ && final(self).serial == old(self).serial,
    {
        let Some(serial) = self.serial.checked_add(1) else {
            return Err(SendError::Exhausted);
        };
        let ghost before = self.pending@;
        self.serial = serial;
        self.pending.push(Send { serial, bytes, end: None });
        assert(self.pending@.drop_last() =~= before);
        self.buffered += bytes;
        Ok(serial)
    }

    pub(crate) fn reserve(&mut self, bytes: usize, cancelled: bool) -> (result: Result<u64, SendError>)
        requires old(self).valid(), old(self).notifies() ==> bytes > 0,
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(), final(self).admission() == old(self).admission(),
            (result == Err(SendError::Closed)) == (!(old(self).admission() is Open) || cancelled),
            (result == Err(SendError::Refused)) == (old(self).admission() is Open && !cancelled
                && !old(self).has_room(bytes) && (!old(self).notifies() || old(self).refused() < usize::MAX)),
            (result is Ok) == (old(self).admission() is Open && !cancelled && old(self).has_room(bytes)
                && old(self).serial() < u64::MAX),
            result is Ok ==> final(self).pending() == old(self).pending().push(Self::queued(result->Ok_0, bytes))
                && final(self).serial() == result->Ok_0 && final(self).serial() == old(self).serial() + 1
                && final(self).queued_bytes() == old(self).queued_bytes() + bytes,
            result is Err ==> final(self).pending() == old(self).pending() && final(self).serial() == old(self).serial(),
            final(self).refused() == if result == Err(SendError::Refused) && old(self).notifies()
                { old(self).refused() + 1 } else { old(self).refused() as int },
    {
        if !matches!(self.admission, Admission::Open) || cancelled {
            return Err(SendError::Closed);
        }
        let limit = if self.notify { MAX_SENDS - 1 } else { MAX_SENDS };
        if self.pending.len() >= limit || bytes > MAX_SEND_BYTES - self.buffered {
            if self.notify {
                let Some(refused) = self.refused.checked_add(1) else {
                    return Err(SendError::Exhausted);
                };
                self.refused = refused;
            }
            return Err(SendError::Refused);
        }
        self.enqueue(bytes)
    }

    pub(crate) fn shutdown(&mut self) -> (result: Result<u64, SendError>)
        requires old(self).valid(),
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(), final(self).refused() == old(self).refused(),
            (result == Err(SendError::Closed)) == (!old(self).notifies() || !(old(self).admission() is Open)),
            (result is Ok) == (old(self).notifies() && old(self).admission() is Open && old(self).serial() < u64::MAX),
            result is Ok ==> final(self).admission() is WriteEnded
                && final(self).pending() == old(self).pending().push(Self::queued(result->Ok_0, 0))
                && final(self).serial() == result->Ok_0 && final(self).serial() == old(self).serial() + 1,
            result is Err ==> final(self).admission() == old(self).admission()
                && final(self).pending() == old(self).pending() && final(self).serial() == old(self).serial(),
    {
        if !self.notify || !matches!(self.admission, Admission::Open) {
            return Err(SendError::Closed);
        }
        self.admission = Admission::WriteEnded;
        let result = self.enqueue(0);
        if result.is_err() {
            self.admission = Admission::Open;
        }
        result
    }

    fn remove(&mut self, i: usize)
        requires old(self).valid(), i < old(self).pending@.len(),
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(),
            final(self).serial() == old(self).serial(), final(self).admission == old(self).admission,
            final(self).refused == old(self).refused,
            final(self).pending@ == old(self).pending@.update(i as int, old(self).pending@.last()).drop_last(),
            final(self).queued_bytes() <= old(self).queued_bytes(),
    {
        let ghost before = self.pending@;
        let send = self.pending.swap_remove(i);
        proof {
            let swapped = before.update(i as int, before.last());
            charge_update(before, i as int, before.last());
            assert(swapped.last() == before.last());
        }
        self.buffered -= send.bytes;
    }

    fn replace(&mut self, i: usize, send: Send)
        requires old(self).valid(), i < old(self).pending@.len(),
            send.bytes <= old(self).pending@[i as int].bytes,
            send.serial == old(self).pending@[i as int].serial,
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(),
            final(self).serial() == old(self).serial(), final(self).admission == old(self).admission,
            final(self).refused == old(self).refused,
            final(self).pending@ == old(self).pending@.update(i as int, send),
            final(self).queued_bytes() <= old(self).queued_bytes(),
    {
        let ghost before = self.pending@;
        proof { charge_update(before, i as int, send); }
        self.buffered -= self.pending[i].bytes - send.bytes;
        self.pending[i] = send;
    }

    pub(crate) fn writing(&mut self, serial: u64, range: Option<(u64, u64)>) -> (ok: bool)
        requires old(self).valid(),
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(),
            final(self).serial() == old(self).serial(), final(self).admission() == old(self).admission(),
            final(self).refused() == old(self).refused(), final(self).queued_bytes() <= old(self).queued_bytes(),
            Self::wrote(old(self).pending(), final(self).pending(), serial, range, ok),
    {
        let mut i = 0;
        while i < self.pending.len()
            invariant self.valid(), self.serial == old(self).serial, self.notify == old(self).notify, self.admission == old(self).admission, self.refused == old(self).refused,
                i <= self.pending@.len(), self.pending@ == old(self).pending@,
                forall|j: int| 0 <= j < i ==> (#[trigger] self.pending@[j]).serial != serial,
            decreases self.pending@.len() - i,
        {
            let send = self.pending[i];
            if send.serial == serial {
                if let Some((start, end)) = range {
                    if send.end.is_some() || end < start || end - start != send.bytes as u64 {
                        return false;
                    }
                    self.replace(i, Send { end: Some(end), ..send });
                } else {
                    self.remove(i);
                }
                return true;
            }
            i += 1;
        }
        true
    }

    pub(crate) fn progress(&mut self, written: u64) -> (count: usize)
        requires old(self).valid(),
        ensures final(self).valid(), final(self).notifies() == old(self).notifies(),
            final(self).serial() == old(self).serial(), final(self).admission() == old(self).admission(),
            count == if final(self).below_resume() { old(self).refused() } else { 0 },
            final(self).refused() == old(self).refused() - count,
            Self::did_progress(old(self).pending(), final(self).pending(), written),
    {
        broadcast use vstd::seq_lib::group_seq_properties;
        let ghost original = self.pending@;
        let mut i = self.pending.len();
        assert(self.pending@.skip(i as int) =~= Seq::<Send>::empty());
        assert(self.pending@.take(i as int) =~= original);
        while i != 0
            invariant self.valid(), self.serial == old(self).serial, self.notify == old(self).notify, self.admission == old(self).admission,
                self.refused == old(self).refused,
                i <= self.pending@.len(), i <= original.len(),
                self.pending@.take(i as int) == original.take(i as int),
                self.pending@.skip(i as int).to_set() =~= progressed(original.skip(i as int), written),
            decreases i,
        {
            i -= 1;
            let ghost before = self.pending@;
            let send = self.pending[i];
            assert(before.take(i as int + 1)[i as int] == before[i as int]);
            assert(original.take(i as int + 1)[i as int] == original[i as int]);
            assert(send == original[i as int]);
            if let Some(end) = send.end {
                if end <= written {
                    self.remove(i);
                } else {
                    let bytes = (end - written).min(send.bytes as u64) as usize;
                    if bytes < send.bytes {
                        self.replace(i, Send { bytes, ..send });
                    }
                }
            }
            proof {
                let tail = before.skip(i as int + 1);
                let rest = self.pending@.skip(i as int);
                let remaining = original.skip(i as int);
                assert(remaining.drop_first() =~= original.skip(i as int + 1));
                assert(self.pending@.take(i as int) =~= original.take(i as int));
                match advanced(send, written) {
                    None => {
                        if tail.len() > 0 {
                            assert(rest =~= seq![tail.last()] + tail.drop_last());
                            assert(tail =~= tail.drop_last().push(tail.last()));
                            prepend_set(tail.last(), tail.drop_last());
                            tail.to_set_ensures();
                            tail.drop_last().to_set_ensures();
                            assert forall|x: Send| #[trigger] tail.to_set().contains(x)
                                == tail.drop_last().to_set().insert(tail.last()).contains(x) by {
                                vstd::seq_lib::lemma_seq_contains_after_push(tail.drop_last(), tail.last(), x);
                            }
                            assert(tail.to_set() =~= tail.drop_last().to_set().insert(tail.last()));
                        } else {
                            assert(rest =~= tail);
                        }
                        assert(rest.to_set() =~= tail.to_set());
                    }
                    Some(entry) => {
                        assert(rest =~= seq![entry] + tail);
                        prepend_set(entry, tail);
                    }
                }
            }
        }
        assert(self.pending@.skip(0) =~= self.pending@);
        assert(original.skip(0) =~= original);
        if self.pending.len() < MAX_SENDS / 2 && self.buffered < MAX_SEND_BYTES / 2 {
            let count = self.refused;
            self.refused = 0;
            count
        } else {
            0
        }
    }

    pub(crate) fn buffered(&self) -> (bytes: usize)
        requires self.valid(),
        ensures bytes == self.queued_bytes(),
    {
        self.buffered
    }
}

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward_data_leaves_a_slot_for_shutdown() {
        let mut sending = Sending::new(true);
        assert!(sending.opened(false));
        for serial in 1..1024 {
            assert_eq!(sending.reserve(1, false), Ok(serial));
        }
        assert_eq!(sending.reserve(1, false), Err(SendError::Refused));
        assert_eq!(sending.shutdown(), Ok(1024));
        assert_eq!(sending.shutdown(), Err(SendError::Closed));
        assert_eq!(sending.reserve(1, false), Err(SendError::Closed));
        for serial in 1..1024 {
            assert!(sending.writing(serial, Some((serial - 1, serial))));
        }
        assert_eq!(sending.progress(512), 0);
        assert_eq!(sending.buffered(), 511);
        assert_eq!(sending.progress(513), 1);
        assert_eq!(sending.progress(514), 0);
    }

    #[test]
    fn a_refusal_is_answered_once_when_the_queue_empties_next_and_never_when_it_emptied_before() {
        let fill = || {
            let mut sending = Sending::new(true);
            assert!(sending.opened(false));
            for serial in 1..=16u64 {
                assert_eq!(sending.reserve(1 << 16, false), Ok(serial));
                assert!(sending.writing(serial, Some(((serial - 1) << 16, serial << 16))));
            }
            sending
        };
        let mut refused_first = fill();
        assert_eq!(refused_first.reserve(1, false), Err(SendError::Refused));
        assert_eq!(refused_first.progress(1 << 20), 1);
        assert_eq!(refused_first.progress(1 << 20), 0);
        let mut emptied_first = fill();
        assert_eq!(emptied_first.progress(1 << 20), 0);
        assert_eq!(emptied_first.reserve(1, false), Ok(17));
    }

    #[test]
    fn forward_payload_range_cannot_exceed_its_reservation() {
        let mut sending = Sending::new(true);
        assert!(sending.opened(false));
        let serial = sending.reserve(1, false).unwrap();
        assert!(!sending.writing(serial, Some((5, 7))));
        assert_eq!(sending.buffered(), 1);
        assert!(sending.writing(serial, Some((5, 6))));
    }

    #[test]
    fn closing_before_the_marker_aborts_admission() {
        let mut sending = Sending::new(true);
        assert!(sending.close());
        assert!(sending.aborting());
        assert!(!sending.opened(false));
        assert_eq!(sending.reserve(1, false), Err(SendError::Closed));
        assert!(sending.ended());
        assert!(sending.is_ended());
        assert!(!sending.close());
    }

    #[test]
    fn forward_marker_and_half_close_order() {
        let mut stream = Stream::new();
        assert_eq!(stream.frame(Frame::Text), Action::TextError);
        assert_eq!(stream.frame(Frame::Bytes), Action::MissingMarker);
        assert_eq!(stream.frame(Frame::OpenMarker), Action::Open);
        assert_eq!(stream.frame(Frame::OpenMarker), Action::Data);
        assert_eq!(stream.frame(Frame::Empty), Action::Eof);
        assert_eq!(stream.frame(Frame::Empty), Action::AfterEof);
        assert_eq!(stream.frame(Frame::Bytes), Action::AfterEof);
        assert!(!stream.reads(true));
        assert!(!clean(Some(&stream), false, true, 9));
        stream.shutdown_sent(9);
        stream.shutdown_sent(8);
        assert!(!clean(Some(&stream), false, true, 8));
        assert!(clean(Some(&stream), false, true, 9));
        stream.close_sent();
        assert!(stream.reads(true));
        assert_eq!(stream.frame(Frame::Text), Action::Ignore);
    }
}
