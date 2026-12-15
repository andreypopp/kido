use std::ffi::{c_int, c_void};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;

use ko_pane_wire::{frame::History, ring::SLICE_MAX};
use ko_sys::event::Wake;
use ko_wire::ids::PaneId;
use ko_wire::protocol::{Images, Marker, ViewOptions};
use tungstenite::Bytes;

use crate::bounded::{Fifo, fits};
use crate::resume::{Restored, Resume, joins};
use crate::wire::MAX_MESSAGE;

use super::{
    FeedFn, FeedItem, Lifecycle, Posted, RestoreFn, Shared, Slot, User, ViewEvent, locked, post,
};

const HIGH_WATER: usize = 4 << 20;
const LOW_WATER: usize = 1 << 20;
const HIGH_COUNT: usize = 4096;
const LOW_COUNT: usize = 1024;
const HARD_COUNT: usize = HIGH_COUNT + 1;
const FEED_BATCH: usize = 64 << 10;

impl Restored {
    fn of(code: c_int) -> Restored {
        match code {
            0 => Restored::Ok,
            2 => Restored::HistoryIncomplete,
            _ => Restored::Rejected,
        }
    }
}

#[repr(C)]
pub struct Snapshot {
    pub read: unsafe extern "C" fn(*mut c_void, *mut u8, usize, *mut usize) -> bool,
    pub reader: *mut c_void,
    pub history: bool,
    pub continuation_max_bytes: usize,
    pub generation: u64,
    pub offset: u64,
}

#[derive(Debug)]
struct Slices {
    queue: Fifo<Bytes>,
    paused: bool,
    last: bool,
    cancelled: bool,
    #[cfg(test)]
    peak: usize,
}

#[derive(Debug)]
struct Stream {
    slices: Mutex<Slices>,
    arrived: Condvar,
}

impl Stream {
    fn new() -> Self {
        Self {
            slices: Mutex::new(Slices {
                queue: Fifo::new(HARD_COUNT, HIGH_WATER + SLICE_MAX),
                paused: false,
                last: false,
                cancelled: false,
                #[cfg(test)]
                peak: 0,
            }),
            arrived: Condvar::new(),
        }
    }

    fn push(&self, body: Bytes, last: bool) -> Result<(), &'static str> {
        let mut slices = locked(&self.slices);
        if slices.cancelled {
            return Ok(());
        }
        let charge = body.len();
        slices
            .queue
            .push(body, charge)
            .map_err(|_| "snapshot queue is full")?;
        slices.last |= last;
        #[cfg(test)]
        {
            slices.peak = slices.peak.max(slices.queue.bytes());
        }
        slices.paused |= slices.queue.high(HIGH_COUNT, HIGH_WATER);
        drop(slices);
        self.arrived.notify_all();
        Ok(())
    }

    fn cancel(&self, inbox: &Wake) {
        let mut slices = locked(&self.slices);
        slices.cancelled = true;
        slices.queue.clear();
        if std::mem::take(&mut slices.paused) {
            inbox.wake();
        }
        self.arrived.notify_all();
    }

    // None: cancelled. Some(0): the last slice was read.
    fn read(&self, out: &mut [u8], inbox: &Wake) -> Option<usize> {
        let mut slices = locked(&self.slices);
        loop {
            if slices.cancelled {
                return None;
            }
            if let Some(mut front) = slices.queue.pop_front() {
                let count = front.len().min(out.len());
                let taken = front.split_to(count);
                if let Some(target) = out.get_mut(..count) {
                    target.copy_from_slice(&taken);
                }
                if !front.is_empty() {
                    let charge = front.len();
                    slices.queue.push_front(front, charge).ok()?;
                }
                if slices.queue.low(LOW_COUNT, LOW_WATER) && std::mem::take(&mut slices.paused) {
                    inbox.wake();
                }
                if count > 0 || out.is_empty() {
                    return Some(count);
                }
                continue;
            }
            if slices.last {
                return Some(0);
            }
            slices = self
                .arrived
                .wait(slices)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }
}

#[derive(Debug)]
struct Job {
    generation: u64,
    history: bool,
    continuation: usize,
    offset: u64,
    stream: Arc<Stream>,
}

// What the decoder thread applies to the surface, in the order the server sent it.
#[derive(Debug)]
pub(super) enum Feed {
    Bytes { offset: u64, data: Bytes },
    Marker { offset: u64, marker: Marker },
}

#[derive(Debug)]
enum Work {
    Snapshot(Job),
    Feed(Feed),
}

#[derive(Debug)]
struct State {
    work: Fifo<Work>,
    work_paused: bool,
    applying: usize,
    current: Option<Arc<Stream>>,
    resume: Resume,
}

#[derive(Debug)]
pub(super) struct View {
    pub(super) id: u64,
    _slot: Slot,
    pub(super) pane: PaneId,
    pub(super) options: Mutex<ViewOptions>,
    pub(super) user: User,
    pub(super) up: AtomicBool,
    pub(super) closed: AtomicBool,
    pub(super) shared: Arc<Shared>,
    restore: RestoreFn,
    feed: FeedFn,
    state: Mutex<State>,
    changed: Condvar,
    calls: Mutex<()>,
    decoder: Mutex<Option<JoinHandle<()>>>,
}

pub(super) struct Slice {
    pub(super) first: bool,
    pub(super) last: bool,
    pub(super) history: bool,
    pub(super) offset: u64,
    pub(super) continuation: usize,
}

struct Reader<'a> {
    view: &'a View,
    stream: &'a Stream,
}

unsafe extern "C" fn read_stream(
    reader: *mut c_void,
    buffer: *mut u8,
    capacity: usize,
    out: *mut usize,
) -> bool {
    if reader.is_null() || out.is_null() || (buffer.is_null() && capacity > 0) {
        return false;
    }
    // SAFETY: reader is the Reader that decode keeps on its stack for the whole
    // restore call, which is the only time the app may use it.
    let reader = unsafe { &*reader.cast::<Reader<'_>>() };
    let window = if capacity == 0 {
        &mut []
    } else {
        // SAFETY: the caller promises that buffer is writable for capacity bytes.
        unsafe { std::slice::from_raw_parts_mut(buffer, capacity) }
    };
    match reader.stream.read(window, &reader.view.shared.wake) {
        Some(count) => {
            // SAFETY: out is non-null and writable by contract.
            unsafe { *out = count };
            true
        }
        None => false,
    }
}

impl View {
    pub(super) fn start(
        shared: &Arc<Shared>,
        id: u64,
        pane: PaneId,
        history: History,
        callbacks: (RestoreFn, FeedFn),
        user: User,
        slot: Slot,
    ) -> std::io::Result<Arc<View>> {
        let view = Arc::new(View {
            id,
            _slot: slot,
            pane,
            options: Mutex::new(ViewOptions {
                history,
                images: Images::None,
            }),
            user,
            up: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            shared: Arc::clone(shared),
            restore: callbacks.0,
            feed: callbacks.1,
            state: Mutex::new(State {
                work: Fifo::new(HARD_COUNT, HIGH_WATER + MAX_MESSAGE),
                work_paused: false,
                applying: 0,
                current: None,
                resume: Resume::new(),
            }),
            changed: Condvar::new(),
            calls: Mutex::new(()),
            decoder: Mutex::new(None),
        });
        let worker = Arc::clone(&view);
        let handle = std::thread::Builder::new()
            .name("ko-view-decoder".to_owned())
            .spawn(move || worker.decode())?;
        *locked(&view.decoder) = Some(handle);
        Ok(view)
    }

    fn decode(self: &Arc<View>) {
        let mut batch = Vec::new();
        let mut records = Vec::new();
        loop {
            let (generation, work) = {
                let mut state = locked(&self.state);
                loop {
                    if state.resume.closed() {
                        return;
                    }
                    if let Some(work) = state.work.pop_front() {
                        match &work {
                            Work::Feed(Feed::Bytes { data, .. }) => state.applying = data.len(),
                            Work::Snapshot(_) | Work::Feed(Feed::Marker { .. }) => {}
                        }
                        break (state.resume.generation(), work);
                    }
                    state = self
                        .changed
                        .wait(state)
                        .unwrap_or_else(PoisonError::into_inner);
                }
            };
            match work {
                Work::Snapshot(job) => self.restore(&job),
                Work::Feed(feed) => self.apply(generation, &feed, &mut batch, &mut records),
            }
        }
    }

    fn restore(self: &Arc<View>, job: &Job) {
        let reader = Reader {
            view: self,
            stream: &job.stream,
        };
        let snapshot = Snapshot {
            read: read_stream,
            reader: std::ptr::from_ref(&reader).cast_mut().cast(),
            history: job.history,
            continuation_max_bytes: job.continuation,
            generation: job.generation,
            offset: job.offset,
        };
        // SAFETY: the app promised at ko_view_open that restore accepts this user
        // pointer and a snapshot that is valid until it returns.
        let result = Restored::of(unsafe { (self.restore)(self.user.0, &snapshot) });
        job.stream.cancel(&self.shared.wake);
        let mut state = locked(&self.state);
        if self.closed.load(Ordering::SeqCst) || !state.resume.restored(job.generation, result) {
            return;
        }
        post(
            &self.shared,
            Posted::View(
                Arc::clone(self),
                ViewEvent::Restored {
                    generation: job.generation,
                    result,
                },
            ),
        );
        drop(state);
        if result == Restored::HistoryIncomplete {
            self.resync(History::All);
        }
    }

    fn apply(&self, generation: u64, feed: &Feed, batch: &mut Vec<u8>, records: &mut Vec<Bytes>) {
        batch.clear();
        records.clear();
        let mut state = locked(&self.state);
        if self.closed.load(Ordering::SeqCst) || !state.resume.current(generation) {
            return;
        }
        let (offset, data) = match feed {
            Feed::Bytes { offset, data } => {
                let mut len = data.len();
                while let Some(Work::Feed(Feed::Bytes {
                    offset: next,
                    data: more,
                })) = state.work.front()
                {
                    if !joins(*offset, len as u64, *next) || !fits(len, more.len(), FEED_BATCH) {
                        break;
                    }
                    let Some(Work::Feed(Feed::Bytes { data: more, .. })) = state.work.pop_front()
                    else {
                        break;
                    };
                    len += more.len();
                    records.push(more);
                }
                let data = if records.is_empty() {
                    data.as_ref()
                } else {
                    batch.extend_from_slice(data);
                    for record in records.iter() {
                        batch.extend_from_slice(record);
                    }
                    batch.as_slice()
                };
                (*offset, data)
            }
            Feed::Marker { offset, .. } => (*offset, &[][..]),
        };
        let bytes = data.len();
        state.applying = bytes;
        if state.resume.begin_feed(generation, offset, bytes as u64) {
            drop(state);
            let item = match feed {
                Feed::Bytes { offset, .. } => FeedItem {
                    kind: 1,
                    offset: *offset,
                    data: data.as_ptr(),
                    len: data.len(),
                    cols: 0,
                    rows: 0,
                },
                Feed::Marker {
                    offset,
                    marker: Marker::Resize(size),
                } => FeedItem {
                    kind: 2,
                    offset: *offset,
                    data: std::ptr::null(),
                    len: 0,
                    cols: size.0.cols.get(),
                    rows: size.0.rows.get(),
                },
                Feed::Marker { offset, .. } => FeedItem {
                    kind: 3,
                    offset: *offset,
                    data: std::ptr::null(),
                    len: 0,
                    cols: 0,
                    rows: 0,
                },
            };
            // SAFETY: the app promised at ko_view_open that feed accepts this user pointer
            // and an item that is valid until it returns.
            unsafe { (self.feed)(self.user.0, &item) };
            state = locked(&self.state);
            if !state.resume.finish_feed(generation) {
                return;
            }
        }
        state.applying = 0;
        if state.work.low(LOW_COUNT, LOW_WATER) && std::mem::take(&mut state.work_paused) {
            self.shared.wake.wake();
        }
    }

    pub(super) fn resync(self: &Arc<Self>, history: History) {
        let options = ViewOptions {
            history,
            images: Images::None,
        };
        *locked(&self.options) = options;
        self.shared
            .lifecycle(Lifecycle::Resync(Arc::clone(self), options));
    }

    pub(super) fn slice(self: &Arc<View>, slice: &Slice, body: Bytes) -> Result<(), &'static str> {
        let mut state = locked(&self.state);
        if slice.first {
            self.discard_work(&mut state);
            if !state.resume.first(slice.offset, slice.history, slice.last) {
                self.changed.notify_all();
                return Err("view generation exhausted");
            }
            let stream = Arc::new(Stream::new());
            state.current = Some(Arc::clone(&stream));
            let job = Job {
                generation: state.resume.generation(),
                history: slice.history,
                continuation: slice.continuation,
                offset: slice.offset,
                stream,
            };
            state
                .work
                .push(Work::Snapshot(job), 0)
                .map_err(|_| "view work queue is full")?;
            self.changed.notify_all();
        } else if !state
            .resume
            .continuation(slice.offset, slice.history, slice.last)
        {
            self.discard_work(&mut state);
            return Err("invalid snapshot continuation");
        }
        let stream = state
            .current
            .as_ref()
            .ok_or("snapshot missing first slice")?;
        if let Err(message) = stream.push(body, slice.last) {
            state.resume.skip();
            self.discard_work(&mut state);
            self.changed.notify_all();
            return Err(message);
        }
        Ok(())
    }

    pub(super) fn feed(&self, feed: Feed) -> Result<(), &'static str> {
        let mut state = locked(&self.state);
        if state.resume.closed() {
            return Err("view is closed");
        }
        if !state.resume.receive_feed() {
            self.discard_work(&mut state);
            return Err("feed before the last snapshot slice");
        }
        let charge = match &feed {
            Feed::Bytes { data, .. } => data.len(),
            Feed::Marker { .. } => 0,
        };
        state
            .work
            .push(Work::Feed(feed), charge)
            .map_err(|_| "view work queue is full")?;
        state.work_paused |= state
            .work
            .high(HIGH_COUNT, HIGH_WATER.saturating_sub(state.applying));
        self.changed.notify_all();
        Ok(())
    }

    pub(super) fn paused(&self) -> bool {
        let state = locked(&self.state);
        state.work_paused
            || state
                .current
                .as_ref()
                .is_some_and(|stream| locked(&stream.slices).paused)
    }

    #[cfg(all(test, not(target_os = "ios")))]
    pub(super) fn hold_reads(&self) {
        locked(&self.state).work_paused = true;
    }

    #[cfg(test)]
    pub(super) fn peak(&self) -> usize {
        locked(&self.state)
            .current
            .as_ref()
            .map_or(0, |stream| locked(&stream.slices).peak)
    }

    #[cfg(test)]
    pub(super) fn queued(&self) -> usize {
        let state = locked(&self.state);
        state.work.bytes() + state.applying
    }

    #[cfg(test)]
    pub(super) fn generation(&self) -> u64 {
        locked(&self.state).resume.generation()
    }

    pub(super) fn resume_closed(&self) -> bool {
        locked(&self.state).resume.closed()
    }

    pub(super) fn resume_offset(&self) -> Option<u64> {
        locked(&self.state).resume.offset()
    }

    pub(super) fn skipped(&self) -> Result<(), &'static str> {
        let mut state = locked(&self.state);
        let live = state.resume.skip();
        self.discard_work(&mut state);
        if live {
            Ok(())
        } else {
            self.changed.notify_all();
            Err("view generation exhausted")
        }
    }

    pub(super) fn abandon(&self) {
        let mut state = locked(&self.state);
        state.resume.abandon();
        self.discard_work(&mut state);
        self.changed.notify_all();
    }

    fn discard_work(&self, state: &mut State) {
        if let Some(stream) = state.current.take() {
            stream.cancel(&self.shared.wake);
        }
        state.work.clear();
        state.applying = 0;
        state.work_paused = false;
    }

    pub(super) fn call(&self) -> Option<MutexGuard<'_, ()>> {
        let call = locked(&self.calls);
        (!self.closed.load(Ordering::SeqCst) && self.up.load(Ordering::SeqCst)).then_some(call)
    }

    pub(super) fn shut(&self) {
        {
            let _posts = locked(&self.shared.posts);
            self.closed.store(true, Ordering::SeqCst);
        }
        drop(locked(&self.calls));
        self.up.store(false, Ordering::SeqCst);
        {
            let mut state = locked(&self.state);
            state.resume.close();
            self.discard_work(&mut state);
            self.changed.notify_all();
        }
        let mut decoder = locked(&self.decoder);
        if let Some(handle) = decoder.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stalled_snapshot_pauses_for_empty_slices() {
        let stream = Stream::new();
        for _ in 0..4095 {
            stream.push(Bytes::new(), false).unwrap();
        }
        assert!(!locked(&stream.slices).paused);
        stream.push(Bytes::new(), false).unwrap();
        assert!(locked(&stream.slices).paused);
        stream.push(Bytes::new(), false).unwrap();
        assert_eq!(
            stream.push(Bytes::new(), true),
            Err("snapshot queue is full")
        );
    }
}
