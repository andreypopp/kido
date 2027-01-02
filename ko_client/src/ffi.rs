#![allow(unsafe_code)]

mod calls;
mod config;
mod engine;
mod identity;
mod images;
#[cfg(not(target_os = "ios"))]
pub use launch::*;
#[cfg(not(target_os = "ios"))]
mod launch;
mod remote;
mod view;
mod webview;

pub use calls::*;
pub use config::*;
pub use images::*;
pub use remote::*;
pub use webview::*;

use crate::endpoint::Endpoint;
use std::cell::Cell;
use std::collections::VecDeque;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::num::NonZeroU16;
#[cfg(test)]
use std::os::unix::ffi::OsStrExt;
#[cfg(test)]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use ko_pane_wire::frame::{self, History, ServedBuf};
use ko_sys::event::Wake;
use ko_wire::ids::{ClientId, PaneId, WindowId};
use ko_wire::protocol::page_view::{AskKind, ClientProgram, PageView, WebviewSupport};
use ko_wire::protocol::{
    self, ClientRequest, ClipboardContent, ClipboardLocation, Direction, ErrorKind, Input, Over,
    Selection, Switch, Text, Version,
};

use crate::bounded::Budget;
use crate::handles::{AcquireError, CallPermit, DeliveryPermit, Gate, Registry};
use crate::model::{KeptSeen, Model, Notice};
use crate::resume::Restored;
use view::View;

unsafe extern "C" {
    fn dispatch_async_f(queue: *mut c_void, context: *mut c_void, work: extern "C" fn(*mut c_void));
    fn dispatch_retain(object: *mut c_void);
    fn dispatch_release(object: *mut c_void);
}

thread_local! {
    static RUNNING: Cell<*const Shared> = const { Cell::new(std::ptr::null()) };
}

#[cfg(test)]
static LIVE_BUFFERS: Mutex<std::collections::BTreeSet<usize>> =
    Mutex::new(std::collections::BTreeSet::new());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum Code {
    Ok = 0,
    Argument = 1,
    NoServer = 2,
    Io = 3,
    Protocol = 4,
    Closed = 5,
    Conflict = 6,
    NotFound = 7,
    Invalid = 8,
    Refused = 9,
    Gone = 10,
    Unknown = 11,
    ProtocolMismatch = 12,
    VtMismatch = 13,
    Tls = 14,
    Identity = 15,
    Silent = 16,
}

impl Code {
    fn class(self) -> crate::links::Class {
        match self {
            Self::Refused | Self::Tls | Self::Identity => crate::links::Class::Terminal,
            Self::NoServer => crate::links::Class::NoServer,
            _ => crate::links::Class::Other,
        }
    }

    fn of(kind: &ErrorKind) -> Code {
        match kind {
            ErrorKind::Invalid => Code::Invalid,
            ErrorKind::Refused
            | ErrorKind::NoAgent
            | ErrorKind::MultipleAgents
            | ErrorKind::Inspected => Code::Refused,
            ErrorKind::Gone => Code::Gone,
            ErrorKind::Io | ErrorKind::Unavailable => Code::Io,
            ErrorKind::PreconditionFailed => Code::Conflict,
            ErrorKind::Missing => Code::NotFound,
            ErrorKind::ProtocolMismatch(_) => Code::ProtocolMismatch,
            ErrorKind::VtMismatch(_) => Code::VtMismatch,
        }
    }
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Welcome {
    pub client: *const c_char,
    pub instance: *const c_char,
    pub fresh: bool,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Layout {
    pub revision: u64,
    pub sessions: u32,
    pub windows: u32,
    pub panes: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Failure {
    pub code: Code,
    pub message: *const c_char,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Selected {
    pub request: u64,
    pub session: *const c_char,
    pub window: *const c_char,
    pub pane: *const c_char,
    pub error: *const c_char,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Alert {
    pub kind: c_int,
    pub pane: *const c_char,
    pub title: *const c_char,
    pub body: *const c_char,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct ClipboardItem {
    pub mime: *const c_char,
    pub data: *const u8,
    pub len: usize,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct ClipboardWrite {
    pub pane: *const c_char,
    pub location: c_int,
    pub contents: *const ClipboardItem,
    pub count: usize,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct PageAsk {
    pub pane: *const c_char,
    pub ask: u64,
    pub kind: c_int,
    pub caller: *const c_char,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct ClipboardRead {
    pub pane: *const c_char,
    pub id: u64,
    pub location: c_int,
    pub mimes: *const *const c_char,
    pub count: usize,
    pub list: bool,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct VersionInfo {
    pub protocol: *const c_char,
    pub vt: *const c_char,
    pub build: *const c_char,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Mismatch {
    pub code: Code,
    pub server: VersionInfo,
    pub own: VersionInfo,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct ViewRestored {
    pub view: *mut c_void,
    pub generation: u64,
    result: Restored,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct ViewClosed {
    pub view: *mut c_void,
    pub code: Code,
    pub message: *const c_char,
}

const EVENT_WELCOME: c_int = 1;
const EVENT_LAYOUT: c_int = 2;
const EVENT_FAILED: c_int = 3;
const EVENT_MODEL: c_int = 4;
const EVENT_SELECTED: c_int = 5;
const EVENT_ALERT: c_int = 6;
const EVENT_VIEW_RESTORED: c_int = 7;
const EVENT_VIEW_CLOSED: c_int = 8;
const EVENT_VIEW_LINK: c_int = 12;
const EVENT_PAGE_ASK: c_int = 13;
const EVENT_MISMATCH: c_int = 9;
const EVENT_CLIPBOARD_WRITE: c_int = 10;
const EVENT_CLIPBOARD_READ: c_int = 11;

const POST_COUNT: usize = 1024;
const POST_BYTES: usize = 128 << 20;

const LOCATION_STANDARD: c_int = 1;
const LOCATION_SELECTION: c_int = 2;
const LOCATION_PRIMARY: c_int = 3;

#[repr(C)]
#[derive(Clone, Copy)]
pub union Body {
    pub welcome: Welcome,
    pub layout: Layout,
    pub failure: Failure,
    pub selected: Selected,
    pub alert: Alert,
    pub view_restored: ViewRestored,
    pub view_closed: ViewClosed,
    pub mismatch: Mismatch,
    pub clipboard_write: ClipboardWrite,
    pub clipboard_read: ClipboardRead,
    pub page_ask: PageAsk,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Event {
    pub kind: c_int,
    pub body: Body,
}

pub type Callback = unsafe extern "C" fn(user: *mut c_void, event: *const Event);
pub type RestoreFn =
    unsafe extern "C" fn(user: *mut c_void, snapshot: *const view::Snapshot) -> c_int;
pub type FeedFn = unsafe extern "C" fn(user: *mut c_void, item: *const FeedItem);

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct FeedItem {
    pub kind: c_int,
    pub offset: u64,
    pub data: *const u8,
    pub len: usize,
    pub cols: u16,
    pub rows: u16,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct KeptSessionIn {
    pub id_space: *const c_char,
    pub session: *const c_char,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct HelloIn {
    pub cols: u16,
    pub rows: u16,
    pub focused: bool,
    pub sizes_windows: bool,
    pub remote: bool,
    pub program: c_int,
    pub webview: c_int,
    pub device: *const c_char,
    pub selection: *const KeptSessionIn,
    pub seen: *const SeenHandle,
}

#[derive(Debug)]
pub enum SeenHandle {}

#[repr(C)]
#[derive(Debug)]
pub struct Buffer {
    pub data: *mut u8,
    pub len: usize,
    pub cap: usize,
}

#[derive(Debug)]
enum ViewEvent {
    Restored { generation: u64, result: Restored },
    Closed(Code, CString),
    Link(Code, CString),
}

#[derive(Debug)]
enum Posted {
    Welcome {
        client: CString,
        instance: CString,
        fresh: bool,
    },
    Layout(Layout),
    Model,
    Selected(
        Option<protocol::NavigationId>,
        Selection,
        Option<protocol::Error>,
    ),
    Alert(Notice),
    Failed(Code, CString),
    Mismatch(Code, Version),
    View(Arc<View>, ViewEvent),
    Webview(webview::WebviewDelivery),
}

impl Posted {
    fn bytes(&self) -> usize {
        match self {
            Self::Welcome {
                client, instance, ..
            } => client
                .as_bytes()
                .len()
                .saturating_add(instance.as_bytes().len()),
            Self::Layout(_) | Self::Model => 0,
            Self::Selected(_, _, error) => error.as_ref().map_or(0, encoded_bytes),
            Self::Alert(notice) => match notice {
                Notice::Failed(failure) => encoded_bytes(failure),
                Notice::Bell(_) => 0,
                Notice::Notify { title, body, .. } => title
                    .as_ref()
                    .map_or(0, String::len)
                    .saturating_add(body.len()),
                Notice::ClipboardWrite { contents, .. } => {
                    contents.iter().fold(0usize, |total, item| {
                        total
                            .saturating_add(std::mem::size_of_val(item))
                            .saturating_add(item.mime.len())
                            .saturating_add(item.data.0.len())
                    })
                }
                Notice::ClipboardRead { mimes, .. } => mimes.iter().fold(0usize, |total, mime| {
                    total
                        .saturating_add(std::mem::size_of_val(mime))
                        .saturating_add(mime.len())
                }),
                Notice::PageAsk { .. } => 0,
            },
            Self::Failed(_, message)
            | Self::View(_, ViewEvent::Closed(_, message) | ViewEvent::Link(_, message)) => {
                message.as_bytes().len()
            }
            Self::Mismatch(_, version) => encoded_bytes(version),
            Self::View(_, ViewEvent::Restored { .. }) => 0,
            Self::Webview(delivery) => delivery.bytes(),
        }
    }
}

fn encoded_bytes(value: &impl serde::Serialize) -> usize {
    #[derive(Debug)]
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.saturating_add(bytes.len());
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    serde_json::to_writer(&mut count, value).map_or(usize::MAX, |()| count.0)
}

#[derive(Debug)]
struct Queue(*mut c_void);

// SAFETY: a dispatch queue is thread-safe, and this handle owns one retain.
unsafe impl Send for Queue {}
// SAFETY: as above; dispatching to a queue needs no exclusive access.
unsafe impl Sync for Queue {}

impl Drop for Queue {
    fn drop(&mut self) {
        // SAFETY: the pointer is a queue that connect retained, released here once.
        unsafe { dispatch_release(self.0) }
    }
}

#[derive(Debug, Clone, Copy)]
struct User(*mut c_void);

// SAFETY: the caller of ko_client_connect and ko_view_open promises that the
// callbacks may run with this pointer on the threads that the header names.
unsafe impl Send for User {}
// SAFETY: as above.
unsafe impl Sync for User {}

#[derive(Debug)]
enum Command {
    Request(ClientRequest),
    Size(protocol::Sizing),
    Open(Arc<View>),
    View(u64, protocol::ViewRequest),
    WebviewStart(Arc<webview::Task>, webview::Request),
    WebviewWrite(Arc<webview::Task>, webview::Write),
    Lifecycle(Lifecycle),
}

#[derive(Debug)]
enum Lifecycle {
    Close(Arc<View>),
    Resync(Arc<View>, protocol::ViewOptions),
    WebviewStop(Arc<webview::Task>),
    WebviewResume(Arc<webview::Task>),
    WebviewWrite(Arc<webview::Task>, webview::Write),
    PathChanged,
}

#[derive(Debug)]
struct Commands {
    pending: VecDeque<(Command, Option<usize>)>,
    budget: Budget,
}

impl Commands {
    fn reserve(&mut self, bytes: usize) -> bool {
        self.budget.reserve(bytes)
    }

    fn release(&mut self, bytes: usize) {
        self.budget.release(bytes);
    }

    fn enqueue(&mut self, command: Command, charge: Option<usize>) {
        self.pending.push_back((command, charge));
    }

    fn take(&mut self) -> VecDeque<(Command, Option<usize>)> {
        std::mem::take(&mut self.pending)
    }

    fn shutdown(&mut self) -> VecDeque<(Command, Option<usize>)> {
        self.budget.clear();
        self.take()
    }

    fn lifecycle(&mut self, next: Lifecycle) {
        if let Some(at) = self
            .pending
            .iter()
            .position(|(command, _)| match (command, &next) {
                (Command::Lifecycle(Lifecycle::Resync(view, _)), Lifecycle::Resync(next, _)) => {
                    view.id == next.id
                }
                (
                    Command::Lifecycle(Lifecycle::WebviewResume(task)),
                    Lifecycle::WebviewResume(next),
                ) => task.id == next.id,
                (Command::Lifecycle(Lifecycle::PathChanged), Lifecycle::PathChanged) => true,
                _ => false,
            })
        {
            self.pending.remove(at);
        }
        self.enqueue(Command::Lifecycle(next), None);
    }

    fn discard_sizes(&mut self) {
        self.pending.retain(|(command, charge)| {
            if let (Command::Size(_), Some(n)) = (command, charge) {
                self.budget.release(*n);
                false
            } else {
                true
            }
        });
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub struct Size {
    cols: u16,
    rows: u16,
    cell_width: u16,
    cell_height: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub struct WindowSize {
    window: *const c_char,
    size: Size,
}

impl TryFrom<Size> for protocol::Size {
    type Error = ();

    fn try_from(size: Size) -> Result<Self, Self::Error> {
        let cols = frame::Dim::new(size.cols).ok_or(())?;
        let rows = frame::Dim::new(size.rows).ok_or(())?;
        let cell_px = match (
            NonZeroU16::new(size.cell_width),
            NonZeroU16::new(size.cell_height),
        ) {
            (Some(width), Some(height)) => Some(frame::CellPx { width, height }),
            (None, None) => None,
            _ => return Err(()),
        };
        Ok(Self(frame::Size {
            cols,
            rows,
            cell_px,
        }))
    }
}

#[derive(Debug)]
struct Greeting {
    selection: Option<protocol::RememberedSelection>,
    program: ClientProgram,
    device: String,
    remote: bool,
    webview: WebviewSupport,
    focused: bool,
    sizing: protocol::Sizing,
}

#[derive(Debug)]
struct Slot(Arc<Mutex<Budget>>);

impl Slot {
    fn acquire(pool: &Arc<Mutex<Budget>>) -> Option<Self> {
        if locked(pool).reserve(0) {
            Some(Self(Arc::clone(pool)))
        } else {
            None
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        locked(&self.0).release(0);
    }
}

#[derive(Debug)]
struct Shared {
    queue: Arc<Queue>,
    posts: Mutex<Posts>,
    callback: Callback,
    user: User,
    endpoint: Endpoint,
    resolved: Mutex<Option<Arc<crate::endpoint::Resolved>>>,
    cancel: Arc<Wake>,
    wake: Wake,
    commands: Mutex<Commands>,
    view_slots: Arc<Mutex<Budget>>,
    task_slots: Arc<Mutex<Budget>>,
    answer_slots: Arc<Mutex<Budget>>,
    hello: Mutex<Greeting>,
    watchdog: Duration,
    client: Mutex<Option<ClientId>>,
    model: Mutex<Option<Model>>,
    up: AtomicBool,
    model_pending: AtomicBool,
    decoders: Mutex<Vec<Arc<View>>>,
    navigation: Mutex<crate::model::NavigationIds>,
    idle: Condvar,
}

#[derive(Debug)]
pub struct Client {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl Client {
    fn close(&self) {
        let shared = &self.shared;
        let own = std::ptr::eq(RUNNING.get(), Arc::as_ptr(shared));
        shared.cancel();
        drop(
            shared
                .idle
                .wait_while(locked(&shared.posts), |posts| !posts.gate.drained(own))
                .unwrap_or_else(PoisonError::into_inner),
        );
        if let Some(worker) = locked(&self.worker).take() {
            let _ = worker.join();
        }
        let views = std::mem::take(&mut *locked(&shared.decoders));
        for view in views {
            view.shut();
        }
    }
}

#[derive(Debug)]
pub struct ViewHandle {
    view: Arc<View>,
}

#[derive(Debug)]
struct ClientCall {
    client: Arc<Client>,
    _call: Call,
}

impl std::ops::Deref for ClientCall {
    type Target = Client;

    fn deref(&self) -> &Client {
        &self.client
    }
}

#[derive(Debug)]
struct Call {
    shared: Arc<Shared>,
    permit: Option<CallPermit>,
}

impl Drop for Call {
    fn drop(&mut self) {
        if let Some(permit) = self.permit.take()
            && locked(&self.shared.posts).gate.release(permit)
        {
            self.shared.idle.notify_all();
        }
    }
}

#[derive(Debug)]
enum HandleEntry {
    Client(Arc<Client>),
    Seen(Arc<KeptSeen>),
    View(Arc<ViewHandle>),
    Webview(Arc<webview::WebviewHandle>),
}

static HANDLES: Mutex<Registry<HandleEntry>> = Mutex::new(Registry::new());

#[derive(Debug)]
struct Reservation(usize);

impl Reservation {
    fn new() -> Option<Self> {
        locked(&HANDLES).reserve().map(Self)
    }

    fn publish(self, entry: HandleEntry) -> Result<(), HandleEntry> {
        locked(&HANDLES).publish(self.0, entry)?;
        std::mem::forget(self);
        Ok(())
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        locked(&HANDLES).remove(self.0);
    }
}

fn remove_handle(id: usize, kind: impl FnOnce(&HandleEntry) -> bool) -> Option<HandleEntry> {
    let mut registry = locked(&HANDLES);
    if registry.get(id).is_some_and(kind) {
        registry.remove(id)
    } else {
        None
    }
}

#[derive(Debug)]
struct Running<'a> {
    shared: &'a Shared,
    previous: *const Shared,
    permit: Option<DeliveryPermit>,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        RUNNING.set(self.previous);
        if let Some(permit) = self.permit.take() {
            locked(&self.shared.posts).gate.finish(permit);
            self.shared.idle.notify_all();
        }
    }
}

#[derive(Debug)]
struct Posts {
    budget: Budget,
    gate: Gate,
}

#[derive(Debug)]
struct Delivery {
    shared: Arc<Shared>,
    posted: Posted,
    charge: Option<usize>,
}

impl Drop for Delivery {
    fn drop(&mut self) {
        if let Some(charge) = self.charge {
            locked(&self.shared.posts).budget.release(charge);
        }
    }
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
    fn cancel(&self) -> Code {
        let mut posts = locked(&self.posts);
        let open = posts.gate.cancel();
        self.cancel.wake();
        if open { Code::Ok } else { Code::Closed }
    }

    fn open(&self) -> bool {
        locked(&self.posts).gate.open()
    }

    fn acquire(self: &Arc<Self>) -> Result<Call, Code> {
        let permit = locked(&self.posts)
            .gate
            .acquire()
            .map_err(|error| match error {
                AcquireError::Closed => Code::Closed,
                AcquireError::Exhausted => Code::Io,
            })?;
        Ok(Call {
            shared: Arc::clone(self),
            permit: Some(permit),
        })
    }

    fn admit(&self, posted: &Posted) -> Option<Running<'_>> {
        let mut posts = locked(&self.posts);
        let child_live = match posted {
            Posted::View(view, _) => !view.closed.load(Ordering::SeqCst),
            Posted::Webview(delivery) => delivery.live(),
            _ => true,
        };
        let permit = posts.gate.admit(child_live)?;
        Some(Running {
            shared: self,
            previous: RUNNING.replace(std::ptr::from_ref(self)),
            permit: Some(permit),
        })
    }

    fn barrier(&self) {
        let own = std::ptr::eq(RUNNING.get(), self);
        drop(
            self.idle
                .wait_while(locked(&self.posts), |posts| !posts.gate.callback_idle(own))
                .unwrap_or_else(PoisonError::into_inner),
        );
    }

    fn command(&self, command: Command) -> Code {
        let bytes = match &command {
            Command::Request(request) => encoded_bytes(request),
            Command::View(_, request) => encoded_bytes(request),
            _ => return Code::Argument,
        };
        let mut commands = locked(&self.commands);
        if !self.open() {
            return Code::Closed;
        }
        if !commands.reserve(bytes) {
            return Code::Refused;
        }
        commands.enqueue(command, Some(bytes));
        self.wake.wake();
        Code::Ok
    }

    fn lifecycle(&self, next: Lifecycle) {
        let mut commands = locked(&self.commands);
        if !self.open() {
            return;
        }
        commands.lifecycle(next);
        self.wake.wake();
    }
}

fn string(text: &str) -> CString {
    CString::new(text.replace('\0', " ")).unwrap_or_default()
}

fn post(shared: &Arc<Shared>, posted: Posted) {
    let mut posts = locked(&shared.posts);
    if !posts.gate.open() {
        return;
    }
    let bytes = posted.bytes();
    let (posted, charge) = if posts.budget.reserve(bytes) {
        (posted, Some(bytes))
    } else {
        posts.gate.overflow();
        shared.cancel.wake();
        (
            Posted::Failed(Code::Refused, string("client callback queue is full")),
            None,
        )
    };
    let item = Box::into_raw(Box::new(Delivery {
        shared: Arc::clone(shared),
        posted,
        charge,
    }));
    // SAFETY: the queue is retained by shared, which the item keeps alive, and
    // deliver frees the item exactly once.
    unsafe { dispatch_async_f(shared.queue.0, item.cast(), deliver) }
}

fn location_number(location: ClipboardLocation) -> c_int {
    match location {
        ClipboardLocation::Standard => LOCATION_STANDARD,
        ClipboardLocation::Selection => LOCATION_SELECTION,
        ClipboardLocation::Primary => LOCATION_PRIMARY,
    }
}

fn pointer(text: &Option<CString>) -> *const c_char {
    text.as_ref().map_or(std::ptr::null(), |text| text.as_ptr())
}

extern "C" fn deliver(context: *mut c_void) {
    // SAFETY: context is the pointer that post made from a Box<Delivery>, and
    // dispatch runs each work item once.
    let item = unsafe { Box::from_raw(context.cast::<Delivery>()) };
    let shared = &item.shared;
    let Some(_running) = shared.admit(&item.posted) else {
        return;
    };
    let call = |event: Event| {
        // SAFETY: the caller promised that the callback accepts this user pointer
        // and an event that is valid until the callback returns.
        unsafe { (shared.callback)(shared.user.0, &event) };
    };
    match &item.posted {
        Posted::Webview(delivery) => delivery.deliver(),
        Posted::Welcome {
            client,
            instance,
            fresh,
        } => call(Event {
            kind: EVENT_WELCOME,
            body: Body {
                welcome: Welcome {
                    client: client.as_ptr(),
                    instance: instance.as_ptr(),
                    fresh: *fresh,
                },
            },
        }),
        Posted::Layout(layout) => call(Event {
            kind: EVENT_LAYOUT,
            body: Body { layout: *layout },
        }),
        Posted::Model => {
            shared.model_pending.store(false, Ordering::SeqCst);
            call(Event {
                kind: EVENT_MODEL,
                body: Body {
                    layout: Layout {
                        revision: 0,
                        sessions: 0,
                        windows: 0,
                        panes: 0,
                    },
                },
            });
        }
        Posted::Selected(request, selection, error) => {
            let error = error.as_ref().map(|error| string(&protocol::json(error)));
            let name = |id: Option<String>| id.map(|id| string(&id));
            let (session, window, pane) = (
                name(selection.session.map(|id| id.to_string())),
                name(selection.window.map(|id| id.to_string())),
                name(selection.pane.map(|id| id.to_string())),
            );
            call(Event {
                kind: EVENT_SELECTED,
                body: Body {
                    selected: Selected {
                        request: request.map_or(0, u64::from),
                        session: pointer(&session),
                        window: pointer(&window),
                        pane: pointer(&pane),
                        error: pointer(&error),
                    },
                },
            });
        }
        Posted::Alert(notice) => {
            let (kind, pane, title, body) = match notice {
                Notice::Failed(failure) => {
                    let Ok(body) = serde_json::to_string(failure) else {
                        return;
                    };
                    (3, &failure.pane, None, Some(string(&body)))
                }
                Notice::Bell(pane) => (1, pane, None, None),
                Notice::Notify { pane, title, body } => {
                    (2, pane, title.as_deref().map(string), Some(string(body)))
                }
                Notice::ClipboardWrite {
                    pane,
                    location,
                    contents,
                } => {
                    let pane = string(&pane.to_string());
                    let mimes: Vec<CString> =
                        contents.iter().map(|item| string(&item.mime)).collect();
                    let items: Vec<ClipboardItem> = contents
                        .iter()
                        .zip(&mimes)
                        .map(|(item, mime)| ClipboardItem {
                            mime: mime.as_ptr(),
                            data: item.data.0.as_ptr(),
                            len: item.data.0.len(),
                        })
                        .collect();
                    return call(Event {
                        kind: EVENT_CLIPBOARD_WRITE,
                        body: Body {
                            clipboard_write: ClipboardWrite {
                                pane: pane.as_ptr(),
                                location: location_number(*location),
                                contents: items.as_ptr(),
                                count: items.len(),
                            },
                        },
                    });
                }
                Notice::ClipboardRead {
                    pane,
                    id,
                    location,
                    mimes,
                    list,
                } => {
                    let pane = string(&pane.to_string());
                    let names: Vec<CString> = mimes.iter().map(|mime| string(mime)).collect();
                    let pointers: Vec<*const c_char> =
                        names.iter().map(|name| name.as_ptr()).collect();
                    return call(Event {
                        kind: EVENT_CLIPBOARD_READ,
                        body: Body {
                            clipboard_read: ClipboardRead {
                                pane: pane.as_ptr(),
                                id: *id,
                                location: location_number(*location),
                                mimes: pointers.as_ptr(),
                                count: pointers.len(),
                                list: *list,
                            },
                        },
                    });
                }
                Notice::PageAsk {
                    pane,
                    ask,
                    kind,
                    caller,
                } => {
                    let pane = string(&pane.to_string());
                    let caller = caller.map(|caller| string(&caller.to_string()));
                    return call(Event {
                        kind: EVENT_PAGE_ASK,
                        body: Body {
                            page_ask: PageAsk {
                                pane: pane.as_ptr(),
                                ask: ask.number(),
                                kind: match kind {
                                    AskKind::Picture => 1,
                                    AskKind::Look => 2,
                                    AskKind::Debug => 3,
                                },
                                caller: pointer(&caller),
                            },
                        },
                    });
                }
            };
            let pane = string(&pane.to_string());
            call(Event {
                kind: EVENT_ALERT,
                body: Body {
                    alert: Alert {
                        kind,
                        pane: pane.as_ptr(),
                        title: pointer(&title),
                        body: pointer(&body),
                    },
                },
            });
        }
        Posted::Failed(code, message) => call(Event {
            kind: EVENT_FAILED,
            body: Body {
                failure: Failure {
                    code: *code,
                    message: message.as_ptr(),
                },
            },
        }),
        Posted::Mismatch(code, server) => {
            let (server, own) = (
                VersionTexts::of(server),
                VersionTexts::of(&protocol::version()),
            );
            call(Event {
                kind: EVENT_MISMATCH,
                body: Body {
                    mismatch: Mismatch {
                        code: *code,
                        server: server.info(),
                        own: own.info(),
                    },
                },
            });
        }
        Posted::View(view, feed) => {
            let user = view.user.0;
            match feed {
                ViewEvent::Restored { generation, result } => call(Event {
                    kind: EVENT_VIEW_RESTORED,
                    body: Body {
                        view_restored: ViewRestored {
                            view: user,
                            generation: *generation,
                            result: *result,
                        },
                    },
                }),
                ViewEvent::Closed(code, message) => call(Event {
                    kind: EVENT_VIEW_CLOSED,
                    body: Body {
                        view_closed: ViewClosed {
                            view: user,
                            code: *code,
                            message: message.as_ptr(),
                        },
                    },
                }),
                ViewEvent::Link(code, message) => call(Event {
                    kind: EVENT_VIEW_LINK,
                    body: Body {
                        view_closed: ViewClosed {
                            view: user,
                            code: *code,
                            message: message.as_ptr(),
                        },
                    },
                }),
            }
        }
    }
}

fn count(length: usize) -> u32 {
    u32::try_from(length).unwrap_or(u32::MAX)
}

fn layout_of(model: &Model) -> Layout {
    let layout = &model.layout.layout;
    Layout {
        revision: model.layout.revision.get(),
        sessions: count(layout.open_sessions().count()),
        windows: count(layout.windows().count()),
        panes: count(model.order().len()),
    }
}

fn hand_over(bytes: Vec<u8>) -> Buffer {
    if bytes.capacity() == 0 {
        return Buffer {
            data: std::ptr::null_mut(),
            len: 0,
            cap: 0,
        };
    }
    let mut bytes = std::mem::ManuallyDrop::new(bytes);
    #[cfg(test)]
    locked(&LIVE_BUFFERS).insert(bytes.as_mut_ptr() as usize);
    Buffer {
        data: bytes.as_mut_ptr(),
        len: bytes.len(),
        cap: bytes.capacity(),
    }
}

// SAFETY: out is null or writable for one possibly uninitialized buffer.
unsafe fn put(out: *mut Buffer, bytes: Vec<u8>) {
    if !out.is_null() {
        // SAFETY: the caller provides writable storage; hand_over transfers the Vec once.
        unsafe { out.write(hand_over(bytes)) };
    }
}

fn client_handle(handle: *const Client) -> Option<Arc<Client>> {
    match locked(&HANDLES).get(handle.addr()) {
        Some(HandleEntry::Client(client)) => Some(Arc::clone(client)),
        _ => None,
    }
}

fn client(handle: *const Client) -> Result<ClientCall, Code> {
    let client = client_handle(handle).ok_or(Code::Argument)?;
    let call = client.shared.acquire()?;
    Ok(ClientCall {
        client,
        _call: call,
    })
}

macro_rules! client_call {
    ($handle:expr) => {
        match $crate::ffi::client($handle) {
            Ok(client) => client,
            Err(code) => return code,
        }
    };
}
pub(super) use client_call;

fn view_handle(view: *const ViewHandle) -> Option<Arc<ViewHandle>> {
    match locked(&HANDLES).get(view.addr()) {
        Some(HandleEntry::View(view)) => Some(Arc::clone(view)),
        _ => None,
    }
}

// SAFETY: pointer is null or readable and NUL-terminated for the lifetime of scope.
unsafe fn text_of(pointer: *const c_char, _scope: &()) -> Option<&str> {
    if pointer.is_null() {
        return None;
    }
    // SAFETY: pointer is non-null and NUL-terminated by contract.
    unsafe { CStr::from_ptr(pointer) }.to_str().ok()
}

// SAFETY: pointers is null or readable for count strings, each NUL-terminated, for the lifetime of scope.
unsafe fn texts_of(pointers: *const *const c_char, count: usize, scope: &()) -> Option<Vec<&str>> {
    if pointers.is_null() {
        return Some(Vec::new());
    }
    // SAFETY: pointers points to count NUL-terminated strings by contract.
    let pointers = unsafe { slice_of(pointers, count, scope) }?;
    pointers
        .iter()
        .map(|pointer| {
            // SAFETY: every array element is null or readable and NUL-terminated for scope.
            unsafe { text_of(*pointer, scope) }
        })
        .collect()
}

// SAFETY: data is null or readable as len aligned, initialized values for the lifetime of scope.
unsafe fn slice_of<T>(data: *const T, len: usize, _scope: &()) -> Option<&[T]> {
    if data.is_null() {
        return (len == 0).then_some(&[]);
    }
    // SAFETY: data points to len aligned, initialized values for scope.
    Some(unsafe { std::slice::from_raw_parts(data, len) })
}

fn request(client: &Client, command: Command) -> Code {
    if !client.shared.up.load(Ordering::SeqCst) {
        return Code::Closed;
    }
    let bytes = match &command {
        Command::Size(sizing) => encoded_bytes(&ClientRequest::Size {
            sizing: sizing.clone(),
        }),
        Command::Request(request @ ClientRequest::Focused { .. }) => encoded_bytes(request),
        _ => return client.shared.command(command),
    };
    let mut commands = locked(&client.shared.commands);
    if !client.shared.open() {
        return Code::Closed;
    }
    if !commands.reserve(bytes) {
        return Code::Refused;
    }
    match &command {
        Command::Size(protocol::Sizing::Windows { viewport, .. }) => {
            locked(&client.shared.hello).sizing = protocol::Sizing::Windows {
                viewport: *viewport,
                windows: protocol::WindowSizes::default(),
            };
        }
        Command::Request(ClientRequest::Focused { focused }) => {
            locked(&client.shared.hello).focused = *focused;
        }
        _ => {}
    }
    commands.enqueue(command, Some(bytes));
    client.shared.wake.wake();
    Code::Ok
}

/// # Safety
///
/// `endpoint` is null or readable as required by ko_client.h. `queue` is null or a dispatch
/// queue. `callback` and `user` follow `ko_client.h`. `hello` is null or points
/// to a `ko_hello`. `out` is null or points to writable storage for one pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_connect(
    endpoint: *const identity::Endpoint,
    queue: *mut c_void,
    callback: Option<Callback>,
    user: *mut c_void,
    hello: *const HelloIn,
    out: *mut *mut Client,
) -> Code {
    if !out.is_null() {
        // SAFETY: out is writable by contract.
        unsafe { *out = std::ptr::null_mut() };
    }
    // SAFETY: the endpoint follows ko_client.h for this call.
    let endpoint = match unsafe { identity::endpoint(endpoint, Vec::new()) } {
        Ok(endpoint) => endpoint,
        Err(code) => return code,
    };
    // SAFETY: the remaining arguments follow the same contract.
    unsafe { connect(endpoint, queue, callback, user, hello, out) }
}

unsafe fn connect(
    endpoint: Endpoint,
    queue: *mut c_void,
    callback: Option<Callback>,
    user: *mut c_void,
    hello: *const HelloIn,
    out: *mut *mut Client,
) -> Code {
    if out.is_null() {
        return Code::Argument;
    }
    // SAFETY: out is non-null and writable by contract.
    unsafe { *out = std::ptr::null_mut() };
    let (false, Some(callback)) = (queue.is_null(), callback) else {
        return Code::Argument;
    };
    let scope = ();
    // SAFETY: ko_client.h requires hello and its strings to remain readable for this call.
    let (hello, device, selection) = unsafe {
        let hello = hello.as_ref().copied();
        let device = hello
            .filter(|hello| !hello.device.is_null())
            .map(|hello| text_of(hello.device, &scope));
        let selection = hello
            .filter(|hello| !hello.selection.is_null())
            .map(|hello| {
                let selection = &*hello.selection;
                (
                    text_of(selection.id_space, &scope),
                    text_of(selection.session, &scope),
                )
            });
        (hello, device, selection)
    };
    let hello = hello.unwrap_or(HelloIn {
        cols: 80,
        rows: 24,
        focused: false,
        sizes_windows: false,
        remote: false,
        program: 1,
        webview: 0,
        device: std::ptr::null(),
        selection: std::ptr::null(),
        seen: std::ptr::null(),
    });
    let seen = if hello.seen.is_null() {
        None
    } else {
        match locked(&HANDLES).get(hello.seen.addr()) {
            Some(HandleEntry::Seen(kept)) => Some(Arc::clone(kept)),
            _ => return Code::Argument,
        }
    };
    let (Some(cols), Some(rows)) = (frame::Dim::new(hello.cols), frame::Dim::new(hello.rows))
    else {
        return Code::Argument;
    };
    let device = match device {
        None => ko_sys::host::name().unwrap_or_default(),
        Some(Some(device)) => device.to_owned(),
        Some(None) => return Code::Argument,
    };
    let program = match hello.program {
        1 => ClientProgram::Kido,
        2 => ClientProgram::KidoIos,
        _ => return Code::Argument,
    };
    let webview = match hello.webview {
        0 => WebviewSupport::None,
        1 => WebviewSupport::Show,
        2 => WebviewSupport::Inspect,
        _ => return Code::Argument,
    };
    let selection = match selection {
        None => None,
        Some((Some(id_space), Some(session))) => match (id_space.parse(), session.parse()) {
            (Ok(id_space), Ok(session)) => Some(protocol::RememberedSelection {
                id_space,
                selection: Selection {
                    session: Some(session),
                    ..Selection::default()
                },
            }),
            _ => return Code::Argument,
        },
        Some(_) => return Code::Argument,
    };
    // SAFETY: queue is a live dispatch queue by contract; Queue releases this retain.
    unsafe { dispatch_retain(queue) };
    let hello = Greeting {
        selection,
        program,
        device,
        remote: hello.remote,
        webview,
        focused: hello.focused,
        sizing: if hello.sizes_windows {
            protocol::Sizing::Windows {
                viewport: protocol::Size(frame::Size {
                    cols,
                    rows,
                    cell_px: None,
                }),
                windows: protocol::WindowSizes::default(),
            }
        } else {
            protocol::Sizing::Disabled
        },
    };
    match start(
        endpoint,
        hello,
        Arc::new(Queue(queue)),
        callback,
        User(user),
        crate::wire::WATCHDOG,
        seen,
    ) {
        Ok(handle) => {
            // SAFETY: out is non-null and writable by contract.
            unsafe { out.write(handle) };
            Code::Ok
        }
        Err(code) => code,
    }
}

fn start(
    endpoint: Endpoint,
    hello: Greeting,
    queue: Arc<Queue>,
    callback: Callback,
    user: User,
    watchdog: Duration,
    seen: Option<Arc<KeptSeen>>,
) -> Result<*mut Client, Code> {
    let reservation = Reservation::new().ok_or(Code::Io)?;
    let handle_id = reservation.0;
    let (Ok(cancel), Ok(wake)) = (Wake::new(), Wake::new()) else {
        return Err(Code::Io);
    };
    let resolved = match &endpoint {
        Endpoint::Unix(path) => Some(Arc::new(crate::endpoint::Resolved::Unix(path.clone()))),
        Endpoint::Remote(_) => None,
        #[cfg(test)]
        Endpoint::Fixed(crate::endpoint::Dial::Unix(path)) => {
            Some(Arc::new(crate::endpoint::Resolved::Unix(path.clone())))
        }
        #[cfg(test)]
        Endpoint::Fixed(crate::endpoint::Dial::Remote { .. }) => None,
    };
    let shared = Arc::new(Shared {
        queue,
        posts: Mutex::new(Posts {
            budget: Budget::new(POST_COUNT, POST_BYTES),
            gate: Gate::new(),
        }),
        callback,
        user,
        endpoint,
        resolved: Mutex::new(resolved),
        cancel: Arc::new(cancel),
        wake,
        commands: Mutex::new(Commands {
            pending: VecDeque::new(),
            budget: Budget::new(1024, 8 << 20),
        }),
        view_slots: Arc::new(Mutex::new(Budget::new(128, 0))),
        task_slots: Arc::new(Mutex::new(Budget::new(128, 0))),
        answer_slots: Arc::new(Mutex::new(Budget::new(128, 0))),
        hello: Mutex::new(hello),
        watchdog,
        client: Mutex::new(None),
        model: Mutex::new(None),
        up: AtomicBool::new(false),
        model_pending: AtomicBool::new(false),
        decoders: Mutex::new(Vec::new()),
        navigation: Mutex::new(crate::model::NavigationIds::default()),
        idle: Condvar::new(),
    });
    let worker = Arc::clone(&shared);
    let Ok(worker) = std::thread::Builder::new()
        .name("ko-client".to_owned())
        .spawn(move || engine::run(&worker, seen))
    else {
        return Err(Code::Io);
    };
    let client = Arc::new(Client {
        shared,
        worker: Mutex::new(Some(worker)),
    });
    let handle = std::ptr::without_provenance_mut(handle_id);
    if reservation
        .publish(HandleEntry::Client(Arc::clone(&client)))
        .is_err()
    {
        client.close();
        return Err(Code::Io);
    }
    Ok(handle)
}

struct VersionTexts {
    protocol: CString,
    vt: CString,
    build: CString,
}

impl VersionTexts {
    fn of(version: &Version) -> VersionTexts {
        VersionTexts {
            protocol: string(&version.protocol),
            vt: string(&version.vt),
            build: string(&version.build),
        }
    }

    // Valid while `self` lives.
    fn info(&self) -> VersionInfo {
        VersionInfo {
            protocol: self.protocol.as_ptr(),
            vt: self.vt.as_ptr(),
            build: self.build.as_ptr(),
        }
    }
}

/// # Safety
///
/// `out` is null or writable for one `ko_version`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_version(out: *mut VersionInfo) -> Code {
    static OWN: std::sync::OnceLock<VersionTexts> = std::sync::OnceLock::new();
    if out.is_null() {
        return Code::Argument;
    }
    let own = OWN.get_or_init(|| VersionTexts::of(&protocol::version()));
    // SAFETY: out is non-null and writable by contract.
    unsafe { out.write(own.info()) };
    Code::Ok
}

#[unsafe(no_mangle)]
pub extern "C" fn ko_client_cancel(client_: *const Client) -> Code {
    let Some(client) = client_handle(client_) else {
        return Code::Argument;
    };
    client.shared.cancel()
}

#[unsafe(no_mangle)]
pub extern "C" fn ko_client_path_changed(client_: *const Client) -> Code {
    let client = client_call!(client_);
    client.shared.lifecycle(Lifecycle::PathChanged);
    Code::Ok
}

/// # Safety
///
/// `client` is null or a handle from `ko_client_connect` that no earlier call
/// closed, and no other call on it starts during this one.
/// The call is not made from inside a restore or feed callback.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_close(client: *mut Client) -> Code {
    if client.is_null() {
        return Code::Argument;
    }
    let Some(HandleEntry::Client(client)) = remove_handle(client.addr(), |entry| {
        matches!(entry, HandleEntry::Client(_))
    }) else {
        return Code::Argument;
    };
    client.close();
    Code::Ok
}

#[unsafe(no_mangle)]
pub extern "C" fn ko_client_keep_seen(handle: *const Client) -> *mut SeenHandle {
    let Ok(client) = client(handle) else {
        return std::ptr::null_mut();
    };
    let Some(seen) = locked(&client.shared.model).as_ref().map(Model::kept_seen) else {
        return std::ptr::null_mut();
    };
    let Some(reservation) = Reservation::new() else {
        return std::ptr::null_mut();
    };
    let id = reservation.0;
    match reservation.publish(HandleEntry::Seen(Arc::new(seen))) {
        Ok(()) => std::ptr::without_provenance_mut(id),
        Err(_) => std::ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn ko_seen_close(handle: *mut SeenHandle) {
    remove_handle(handle.addr(), |entry| matches!(entry, HandleEntry::Seen(_)));
}

/// # Safety
///
/// `client` is a live handle. `out` is null or writable for one `ko_buffer`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_model(client_: *const Client, out: *mut Buffer) -> Code {
    let client = client_call!(client_);
    let Some(client) = (!out.is_null()).then_some(client) else {
        return Code::Argument;
    };
    let model = locked(&client.shared.model);
    let (code, bytes) = match model.as_ref() {
        Some(model) => match serde_json::to_vec(&model.json()) {
            Ok(json) => (Code::Ok, json),
            Err(_) => (Code::Protocol, Vec::new()),
        },
        None => (Code::Closed, Vec::new()),
    };
    // SAFETY: out is null or writable for one ko_buffer (ko_client.h).
    unsafe { put(out, bytes) };
    code
}

const SELECT_SESSION: c_int = 1;
const SELECT_WINDOW: c_int = 2;
const SELECT_PANE: c_int = 3;

fn navigate(
    client: &Client,
    out: &mut u64,
    make: impl FnOnce(protocol::NavigationId) -> ClientRequest,
) -> Code {
    if !client.shared.up.load(Ordering::SeqCst) {
        return Code::Closed;
    }
    let mut navigation = locked(&client.shared.navigation);
    let mut next = *navigation;
    let Ok(id) = next.next_request() else {
        return Code::Invalid;
    };
    let request = make(id);
    let bytes = encoded_bytes(&request);
    let mut commands = locked(&client.shared.commands);
    if !client.shared.open() {
        return Code::Closed;
    }
    if !commands.reserve(bytes) {
        return Code::Refused;
    }
    *navigation = next;
    *out = u64::from(id);
    commands.enqueue(Command::Request(request), Some(bytes));
    client.shared.wake.wake();
    Code::Ok
}

/// # Safety
///
/// `client` is a live handle. `id` is null or a NUL-terminated string.
/// `request_` is null or writable for one u64.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_select(
    client_: *const Client,
    kind: c_int,
    id: *const c_char,
    request_: *mut u64,
) -> Code {
    let client = client_call!(client_);
    // SAFETY: ko_client.h requires request_ to be null or writable for one uint64_t.
    let Some(out) = (unsafe { request_.as_mut() }) else {
        return Code::Argument;
    };
    let scope = ();
    // SAFETY: ko_client.h requires these inputs to remain readable for this call.
    let id_text = unsafe { text_of(id, &scope) };

    let (Some(client), Some(id)) = (Some(client), id_text) else {
        return Code::Argument;
    };
    let selection = match kind {
        SELECT_SESSION => id.parse().ok().map(|id| Selection {
            session: Some(id),
            ..Selection::default()
        }),
        SELECT_WINDOW => id.parse::<WindowId>().ok().map(|id| Selection {
            window: Some(id),
            ..Selection::default()
        }),
        SELECT_PANE => id.parse().ok().map(|id| Selection {
            pane: Some(id),
            ..Selection::default()
        }),
        _ => None,
    };
    let Some(selection) = selection else {
        return Code::Argument;
    };
    if let Some(pane) = selection.pane {
        let known = match locked(&client.shared.model).as_ref() {
            Some(model) => model.layout.layout.locate(pane).is_some(),
            None => return Code::Closed,
        };
        if !known {
            return Code::NotFound;
        }
    }
    navigate(&client, out, |request| ClientRequest::Select {
        request,
        selection,
    })
}

/// # Safety
///
/// `client` is a live handle. `request_` is null or writable for one u64.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_switch(
    client_: *const Client,
    over: c_int,
    direction: c_int,
    request_: *mut u64,
) -> Code {
    let client = client_call!(client_);
    // SAFETY: ko_client.h requires request_ to be null or writable for one uint64_t.
    let Some(out) = (unsafe { request_.as_mut() }) else {
        return Code::Argument;
    };
    let (over, direction) = match (over, direction) {
        (1, 1) => (Over::Session, Direction::Next),
        (1, 2) => (Over::Session, Direction::Previous),
        (2, 1) => (Over::Window, Direction::Next),
        (2, 2) => (Over::Window, Direction::Previous),
        _ => return Code::Argument,
    };
    navigate(&client, out, |request| ClientRequest::Switch {
        request,
        switch: Switch { over, direction },
    })
}

/// # Safety
///
/// `client` is a live handle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_size(
    client_: *const Client,
    viewport: Size,
    windows: *const WindowSize,
    count: usize,
) -> Code {
    let client = client_call!(client_);
    let Ok(viewport) = protocol::Size::try_from(viewport) else {
        return Code::Argument;
    };
    if matches!(
        locked(&client.shared.hello).sizing,
        protocol::Sizing::Disabled
    ) {
        return Code::Argument;
    }
    let scope = ();
    // SAFETY: ko_client.h requires count readable entries for the duration of this call.
    let Some(windows) = (unsafe { slice_of(windows, count, &scope) }) else {
        return Code::Argument;
    };
    let mut entries = Vec::with_capacity(windows.len());
    for entry in windows {
        // SAFETY: ko_client.h requires each window to be a readable NUL-terminated string for this call.
        let Some(window) = (unsafe { text_of(entry.window, &scope) }) else {
            return Code::Argument;
        };
        let (Ok(window), Ok(size)) = (window.parse(), protocol::Size::try_from(entry.size)) else {
            return Code::Argument;
        };
        entries.push(protocol::WindowSize { window, size });
    }
    let Ok(windows) = protocol::WindowSizes::try_from(entries) else {
        return Code::Argument;
    };
    request(
        &client,
        Command::Size(protocol::Sizing::Windows { viewport, windows }),
    )
}

/// # Safety
///
/// `client` is a live handle. `contents` is null, or points to `count` items
/// whose strings are NUL-terminated and whose data is readable for `len` bytes.
/// `available` is null, or points to `available_count` NUL-terminated strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_clipboard_answer(
    client_: *const Client,
    id: u64,
    contents: *const ClipboardItem,
    count: usize,
    available: *const *const c_char,
    available_count: usize,
) -> Code {
    let client = client_call!(client_);
    let served = if contents.is_null() {
        None
    } else {
        let scope = ();
        // SAFETY: ko_client.h requires the item array, its buffers and available strings to remain readable for this call.
        let (items, available) = unsafe {
            (
                slice_of(contents, count, &scope).and_then(|items| {
                    items
                        .iter()
                        .map(|item| {
                            Some((
                                text_of(item.mime, &scope)?,
                                slice_of(item.data, item.len, &scope)?,
                            ))
                        })
                        .collect::<Option<Vec<_>>>()
                }),
                texts_of(available, available_count, &scope),
            )
        };
        let (Some(items), Some(available)) = (items, available) else {
            return Code::Argument;
        };
        let items: Vec<_> = items
            .into_iter()
            .map(|(mime, data)| ClipboardContent {
                mime: mime.to_owned(),
                data: Text(data.to_vec()),
            })
            .collect();
        let fits = ServedBuf::new(
            items
                .iter()
                .map(|item| (item.mime.as_bytes(), item.data.0.as_slice())),
            available.iter().map(|name| name.as_bytes()),
        )
        .is_ok();
        fits.then(|| protocol::ClipboardServed {
            contents: items,
            available: available.into_iter().map(str::to_owned).collect(),
        })
    };
    request(
        &client,
        Command::Request(ClientRequest::ClipboardAnswer { id, served }),
    )
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub kitty_images_max_bytes: u64,
    pub scrollback: ScrollbackLimit,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct ScrollbackLimit {
    pub kind: ScrollbackKind,
    pub max_bytes: u64,
    pub max_lines: u64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrollbackKind {
    Disabled,
    Bounded,
}

/// # Safety
///
/// `client` is a live handle. `out` is writable for one `ko_limits`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_limits(client_: *const Client, out: *mut Limits) -> Code {
    let client = client_call!(client_);
    let Some(client) = (!out.is_null()).then_some(client) else {
        return Code::Argument;
    };
    let Some(limits) = locked(&client.shared.model)
        .as_ref()
        .map(|model| model.limits)
    else {
        return Code::Closed;
    };
    let scrollback = match limits.scrollback {
        ko_pane_wire::frame::Scrollback::Disabled => ScrollbackLimit {
            kind: ScrollbackKind::Disabled,
            max_bytes: 0,
            max_lines: 0,
        },
        ko_pane_wire::frame::Scrollback::Bounded {
            max_bytes,
            max_lines,
        } => {
            let (Ok(max_bytes), Ok(max_lines)) = (
                u64::try_from(max_bytes.map_or(0, std::num::NonZeroUsize::get)),
                u64::try_from(max_lines.map_or(0, std::num::NonZeroUsize::get)),
            ) else {
                return Code::Argument;
            };
            ScrollbackLimit {
                kind: ScrollbackKind::Bounded,
                max_bytes,
                max_lines,
            }
        }
    };
    // SAFETY: out is non-null and writable by contract.
    unsafe {
        out.write(Limits {
            kitty_images_max_bytes: limits.kitty_images_max_bytes,
            scrollback,
        })
    };
    Code::Ok
}

/// # Safety
///
/// `client` is a live handle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_focus(client_: *const Client, focused: bool) -> Code {
    let client = client_call!(client_);
    request(
        &client,
        Command::Request(ClientRequest::Focused { focused }),
    )
}

/// # Safety
///
/// `client` is a live handle; `pane` and `path` are NUL-terminated strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_page(
    client_: *const Client,
    pane: *const c_char,
    path: *const c_char,
) -> Code {
    let client = client_call!(client_);
    let scope = ();
    // SAFETY: ko_client.h requires these strings to remain readable for this call.
    let (pane, path) = unsafe { (text_of(pane, &scope), text_of(path, &scope)) };
    let (Some(pane), Some(path)) = (pane, path) else {
        return Code::Argument;
    };
    let (Ok(pane), Ok(path)) = (pane.parse(), path.to_owned().try_into()) else {
        return Code::Argument;
    };
    request(
        &client,
        Command::Request(ClientRequest::Page { pane, path }),
    )
}

/// # Safety
///
/// `client` is a live handle; `pane` is a NUL-terminated string; `view` is null or one.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_page_view(
    client_: *const Client,
    pane: *const c_char,
    view: *const c_char,
) -> Code {
    let client = client_call!(client_);
    let scope = ();
    // SAFETY: ko_client.h requires these strings to remain readable for this call.
    let (pane, view) = unsafe {
        (
            text_of(pane, &scope),
            (!view.is_null()).then(|| text_of(view, &scope)),
        )
    };
    let Some(Ok(pane)) = pane.map(str::parse) else {
        return Code::Argument;
    };
    let view = match view {
        None => None,
        Some(Some(text)) if text.len() <= protocol::EXEC_CHUNK => {
            match protocol::decode::<PageView>(text.as_bytes()) {
                Ok(view) => Some(view),
                Err(_) => return Code::Argument,
            }
        }
        Some(_) => return Code::Argument,
    };
    request(
        &client,
        Command::Request(ClientRequest::PageView { pane, view }),
    )
}

/// # Safety
///
/// `client` is a live handle. `instance` points to a NUL-terminated string
/// that stays readable until this call returns. `panes` is null with `count`
/// 0, or points to `count` NUL-terminated strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_observe(
    client_: *const Client,
    instance: *const c_char,
    panes: *const *const c_char,
    count: usize,
    attending: bool,
) -> Code {
    let client = client_call!(client_);
    let scope = ();
    // SAFETY: ko_client.h requires these inputs to remain readable for this call.
    let (instance, panes_texts) =
        unsafe { (text_of(instance, &scope), texts_of(panes, count, &scope)) };
    let Some(instance) = instance.and_then(|instance| instance.parse().ok()) else {
        return Code::Argument;
    };

    let ids: Option<Vec<PaneId>> =
        panes_texts.and_then(|names| names.iter().map(|name| name.parse().ok()).collect());
    let Some(ids) = ids else {
        return Code::Argument;
    };
    let changed = match locked(&client.shared.model).as_mut() {
        Some(model) if model.instance == instance => model.observe(&ids, attending),
        Some(_) => return Code::Ok,
        None => return Code::Closed,
    };
    if changed && !client.shared.model_pending.swap(true, Ordering::SeqCst) {
        post(&client.shared, Posted::Model);
    }
    Code::Ok
}

/// # Safety
///
/// `buffer` is null or points to a `ko_buffer` that a call of this library
/// filled and that no earlier call freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_buffer_free(buffer: *mut Buffer) {
    // SAFETY: buffer is null or valid for one Buffer by contract.
    let Some(buffer) = (unsafe { buffer.as_mut() }) else {
        return;
    };
    let Buffer { data, len, cap } = std::mem::replace(buffer, hand_over(Vec::new()));
    if data.is_null() {
        return;
    }
    #[cfg(test)]
    locked(&LIVE_BUFFERS).remove(&(data as usize));
    // SAFETY: data, len and cap are the parts of the Vec that hand_over leaked, and
    // the replace above makes this the only free.
    drop(unsafe { Vec::from_raw_parts(data, len, cap) });
}

/// # Safety
///
/// `client` is a live handle. `pane` is a NUL-terminated string. `restore`,
/// `feed` and `user` follow `ko_client.h`. `out` is writable for one pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_view_open(
    client_: *const Client,
    pane: *const c_char,
    history: bool,
    restore: Option<RestoreFn>,
    feed: Option<FeedFn>,
    user: *mut c_void,
    out: *mut *mut ViewHandle,
) -> Code {
    let client = client_call!(client_);
    let scope = ();
    // SAFETY: ko_client.h requires these inputs to remain readable for this call.
    let pane_text = unsafe { text_of(pane, &scope) };

    if out.is_null() {
        return Code::Argument;
    }
    // SAFETY: out is non-null and writable by contract.
    unsafe { *out = std::ptr::null_mut() };
    let (Some(client), Some(pane), Some(restore), Some(feed)) = (
        Some(client),
        pane_text.and_then(|pane| pane.parse().ok()),
        restore,
        feed,
    ) else {
        return Code::Argument;
    };
    let shared = &client.shared;
    if locked(&shared.model)
        .as_ref()
        .and_then(|model| model.panes.iter().find(|known| known.row.id == pane))
        .is_some_and(|pane| matches!(pane.row.surface, ko_wire::protocol::Surface::Page { .. }))
    {
        return Code::Refused;
    }
    let mut commands = locked(&shared.commands);
    if !shared.open() {
        return Code::Closed;
    }
    let Some(slot) = Slot::acquire(&shared.view_slots) else {
        return Code::Refused;
    };
    if !commands.reserve(0) {
        return Code::Refused;
    }
    let Some(reservation) = Reservation::new() else {
        commands.release(0);
        return Code::Io;
    };
    let handle_id = reservation.0;
    let id = handle_id as u64;
    let history = if history { History::All } else { History::None };
    let Ok(view) = View::start(shared, id, pane, history, (restore, feed), User(user), slot) else {
        commands.release(0);
        return Code::Io;
    };
    locked(&shared.decoders).push(Arc::clone(&view));
    let handle = Arc::new(ViewHandle {
        view: Arc::clone(&view),
    });
    if reservation.publish(HandleEntry::View(handle)).is_err() {
        commands.release(0);
        drop(commands);
        view.shut();
        locked(&shared.decoders).retain(|known| known.id != view.id);
        return Code::Io;
    }
    let pointer = std::ptr::without_provenance_mut(handle_id);
    commands.enqueue(Command::Open(view), Some(0));
    shared.wake.wake();
    // SAFETY: out is non-null and writable by contract.
    unsafe { out.write(pointer) };
    Code::Ok
}

/// # Safety
///
/// `view` is null or a handle from `ko_view_open` that no earlier call closed.
/// The call is not made from inside a restore or feed callback.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_view_close(view: *mut ViewHandle) -> Code {
    if view.is_null() {
        return Code::Argument;
    }
    let Some(HandleEntry::View(handle)) =
        remove_handle(view.addr(), |entry| matches!(entry, HandleEntry::View(_)))
    else {
        return Code::Argument;
    };
    let view = &handle.view;
    let shared = &view.shared;
    shared.lifecycle(Lifecycle::Close(Arc::clone(view)));
    view.shut();
    locked(&shared.decoders).retain(|known| known.id != view.id);
    shared.barrier();
    Code::Ok
}

/// # Safety
///
/// `view` is a live handle.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_view_resync(view: *const ViewHandle, history: bool) -> Code {
    let Some(handle) = view_handle(view) else {
        return Code::Argument;
    };
    let Some(_view_call) = handle.view.call() else {
        return Code::Closed;
    };
    let _call = match handle.view.shared.acquire() {
        Ok(call) => call,
        Err(code) => return code,
    };
    handle
        .view
        .resync(if history { History::All } else { History::None });
    Code::Ok
}

/// # Safety
///
/// `view` is a live handle. `data` is null with `len` 0, or readable for `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_view_input(
    view: *const ViewHandle,
    data: *const u8,
    len: usize,
) -> Code {
    let scope = ();
    // SAFETY: ko_client.h requires these inputs to remain readable for this call.
    let data_bytes = unsafe { slice_of(data, len, &scope) };

    let (Some(handle), Some(data)) = (view_handle(view), data_bytes) else {
        return Code::Argument;
    };
    let Some(_view_call) = handle.view.call() else {
        return Code::Closed;
    };
    let _call = match handle.view.shared.acquire() {
        Ok(call) => call,
        Err(code) => return code,
    };
    handle.view.shared.command(Command::View(
        handle.view.id,
        protocol::ViewRequest::Input {
            input: Input::Text {
                data: Text(data.to_vec()),
            },
        },
    ))
}

#[unsafe(no_mangle)]
pub extern "C" fn ko_code_message(code: c_int) -> *const c_char {
    let message: &'static CStr = match code {
        c if c == Code::Ok as c_int => c"ok",
        c if c == Code::Argument as c_int => c"invalid argument",
        c if c == Code::NoServer as c_int => c"no ko server at the socket",
        c if c == Code::Io as c_int => c"i/o error",
        c if c == Code::Protocol as c_int => c"protocol error",
        c if c == Code::Closed as c_int => c"the server closed the connection",
        c if c == Code::Silent as c_int => c"the link sent nothing within its deadline",
        c if c == Code::Conflict as c_int => {
            c"the layout changed: the buffer holds the newer document"
        }
        c if c == Code::NotFound as c_int => c"not found",
        c if c == Code::Invalid as c_int => c"the server refused the request as invalid",
        c if c == Code::Refused as c_int => c"the server refused the request",
        c if c == Code::Tls as c_int => c"the TLS connection failed: the server's certificate is not valid, or the handshake failed",
        c if c == Code::Identity as c_int => c"the client's identity failed: the server refused its certificate, or the sign function failed",
        c if c == Code::Gone as c_int => c"the target is gone",
        c if c == Code::Unknown as c_int => c"the server answered with an unknown error",
        c if c == Code::ProtocolMismatch as c_int => c"the server speaks another protocol major",
        c if c == Code::VtMismatch as c_int => c"the server has another terminal revision",
        _ => c"unknown code",
    };
    message.as_ptr()
}

#[cfg(test)]
#[cfg(not(target_os = "ios"))]
mod tests {
    use super::launch::{ko_client_launch, ko_client_stop_server};
    use std::io::{Read, Write};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::Path;
    use std::sync::atomic::AtomicPtr;
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::thread::ThreadId;
    use std::time::{Duration, Instant};

    use ko_wire::protocol::{
        CommandExit, Listing, Live, PaneStatus, Phase, ProgramStatus, Row, Shell,
    };
    use serde_json::{Value, json};
    use tungstenite::Message;
    use tungstenite::handshake::derive_accept_key;
    use tungstenite::protocol::{Role, WebSocket};

    use super::*;

    unsafe extern "C" {
        fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> *mut c_void;
        fn dispatch_suspend(object: *mut c_void);
        fn dispatch_resume(object: *mut c_void);
        fn dispatch_sync_f(
            queue: *mut c_void,
            context: *mut c_void,
            work: extern "C" fn(*mut c_void),
        );
    }

    type Ws = WebSocket<UnixStream>;
    type Script = Box<dyn FnOnce(&mut Ws, String) + Send>;
    type Plain = Arc<dyn Fn(&Request) -> Option<(u16, String)> + Send + Sync>;
    type Raw = Arc<dyn Fn(&Request, &mut UnixStream) -> bool + Send + Sync>;

    mod quic;
    mod tls;
    mod webview;

    const WAIT: Duration = Duration::from_secs(10);
    const QUIET: Duration = Duration::from_millis(250);
    const INSTANCE: &str = "0123456789abcdef0123456789abcdef";
    const OTHER_INSTANCE: &str = "fedcba9876543210fedcba9876543210";

    fn welcome(instance: &str, continuation: usize) -> String {
        format!(
            r#"{{"type":"welcome","client":"client_7","limits":{{"terminal":{{"scrollback":{{"type":"disabled"}},"apc_max_bytes":1,"kitty_images_max_bytes":1,"continuation_max_bytes":{continuation}}},"media":[]}},"instance":"{instance}","id_space":"0123456789abcdef0123456789abcdef","now":42,"runtimes":[]}}"#
        )
    }

    fn layout(revision: u64) -> String {
        layout_with(revision, &[])
    }

    fn layout_with(revision: u64, rows: &[Listing]) -> String {
        let panes = serde_json::to_string(rows).unwrap();
        format!(
            r#"{{"type":"layout","revision":{revision},"layout":{{"sessions":[{{"state":"open","id":"session_1","name":"s","vars":{{}},"windows":[{{"id":"window_1","name":"w","vars":{{}},"cols":80,"rows":24,"focus":"pane_1","tree":{{"split":"h","children":[{{"pane":"pane_1","cols":40,"rows":24}},{{"pane":"pane_2","cols":39,"rows":24}}]}}}}],"floats":[]}}]}},"panes":{panes}}}"#
        )
    }

    #[derive(Debug, PartialEq, Eq)]
    enum Seen {
        Welcome(String, String, bool),
        Layout(u64, u32, u32, u32),
        Model,
        Selected(
            u64,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ),
        Alert(c_int, String, Option<String>, Option<String>),
        ClipboardWrite(String, c_int, Vec<(String, Vec<u8>)>),
        ClipboardRead(String, u64, c_int, Vec<String>, bool),
        PageAsk(String, u64, c_int, Option<String>),
        Failed(Code, String),
        Mismatch(Code, String, String),
        Restored(u64, Restored),
        Closed(Code, String),
        Link(Code, String),
    }

    struct Delivered {
        seen: Seen,
        name: Option<String>,
        closed_view: Option<usize>,
    }

    struct Probe {
        events: Sender<Delivered>,
        links: Sender<Seen>,
        client: AtomicPtr<Client>,
        on_welcome: Box<dyn Fn(&Probe) + Send + Sync>,
        welcome_reports: Mutex<Option<Sender<Code>>>,
    }

    // SAFETY: pointer is readable and NUL-terminated through this call.
    unsafe fn owned(pointer: *const c_char) -> String {
        // SAFETY: the core passes NUL-terminated strings.
        unsafe { CStr::from_ptr(pointer) }
            .to_string_lossy()
            .into_owned()
    }

    // SAFETY: pointer is null or readable and NUL-terminated through this call.
    unsafe fn optional(pointer: *const c_char) -> Option<String> {
        (!pointer.is_null()).then(|| {
            // SAFETY: pointer is non-null here and readable through this call.
            unsafe { owned(pointer) }
        })
    }

    unsafe extern "C" fn record(user: *mut c_void, event: *const Event) {
        // SAFETY: user is the Probe that the test keeps alive until its queue is flushed,
        // and event is valid during the callback.
        let (probe, event) = unsafe { (&*user.cast::<Probe>(), &*event) };
        let mut closed_view = None;
        let seen = match event.kind {
            EVENT_WELCOME => {
                // SAFETY: the event kind selects welcome; the local array and its NUL-terminated id stay valid through ko_client_size, and the fixture keeps its client live.
                let welcome = unsafe {
                    let welcome = event.body.welcome;
                    if let Some(results) = locked(&probe.welcome_reports).as_ref() {
                        let size = Size {
                            cols: 91,
                            rows: 31,
                            cell_width: 0,
                            cell_height: 0,
                        };
                        let windows = [WindowSize {
                            window: c"window_1".as_ptr(),
                            size,
                        }];
                        let _ = results.send(ko_client_size(
                            probe.client.load(Ordering::SeqCst),
                            size,
                            windows.as_ptr(),
                            windows.len(),
                        ));
                    }
                    welcome
                };
                Seen::Welcome(
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(welcome.client) },
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(welcome.instance) },
                    welcome.fresh,
                )
            }
            EVENT_LAYOUT => {
                // SAFETY: this arm matches the event kind for this union member.
                let layout = unsafe { event.body.layout };
                Seen::Layout(
                    layout.revision,
                    layout.sessions,
                    layout.windows,
                    layout.panes,
                )
            }
            EVENT_MODEL => Seen::Model,
            EVENT_SELECTED => {
                // SAFETY: this arm matches the union member; its strings stay readable through the callback.
                unsafe {
                    let selected = event.body.selected;
                    Seen::Selected(
                        selected.request,
                        optional(selected.session),
                        optional(selected.window),
                        optional(selected.pane),
                        optional(selected.error),
                    )
                }
            }
            EVENT_ALERT => {
                // SAFETY: this arm matches the event kind for this union member.
                let alert = unsafe { event.body.alert };
                Seen::Alert(
                    alert.kind,
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(alert.pane) },
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { optional(alert.title) },
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { optional(alert.body) },
                )
            }
            EVENT_MISMATCH => {
                // SAFETY: this arm matches the event kind for this union member.
                let mismatch = unsafe { event.body.mismatch };
                Seen::Mismatch(
                    mismatch.code,
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(mismatch.server.build) },
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(mismatch.own.build) },
                )
            }
            EVENT_VIEW_RESTORED => {
                // SAFETY: this arm matches the event kind for this union member.
                let restored = unsafe { event.body.view_restored };
                Seen::Restored(restored.generation, restored.result)
            }
            EVENT_VIEW_CLOSED => {
                // SAFETY: this arm matches the event kind for this union member.
                let closed = unsafe { event.body.view_closed };
                closed_view = Some(closed.view.addr());
                // SAFETY: the message is readable and NUL-terminated during the callback.
                Seen::Closed(closed.code, unsafe { owned(closed.message) })
            }
            EVENT_VIEW_LINK => {
                // SAFETY: this arm matches the event kind for this union member.
                let link = unsafe { event.body.view_closed };
                // SAFETY: the message is readable and NUL-terminated during the callback.
                Seen::Link(link.code, unsafe { owned(link.message) })
            }
            EVENT_CLIPBOARD_WRITE => {
                // SAFETY: this arm matches the event kind for this union member.
                let write = unsafe { event.body.clipboard_write };
                Seen::ClipboardWrite(
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(write.pane) },
                    write.location,
                    // SAFETY: the callback supplies this array for its declared length.
                    unsafe { std::slice::from_raw_parts(write.contents, write.count) }
                        .iter()
                        .map(|item| {
                            (
                                // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                                unsafe { owned(item.mime) },
                                // SAFETY: the callback supplies this array for its declared length.
                                unsafe { std::slice::from_raw_parts(item.data, item.len) }.to_vec(),
                            )
                        })
                        .collect(),
                )
            }
            EVENT_CLIPBOARD_READ => {
                // SAFETY: this arm matches the event kind for this union member.
                let read = unsafe { event.body.clipboard_read };
                Seen::ClipboardRead(
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(read.pane) },
                    read.id,
                    read.location,
                    // SAFETY: the callback supplies this array for its declared length.
                    unsafe { std::slice::from_raw_parts(read.mimes, read.count) }
                        .iter()
                        .map(|mime| {
                            // SAFETY: every MIME string is readable during the callback.
                            unsafe { owned(*mime) }
                        })
                        .collect(),
                    read.list,
                )
            }
            EVENT_PAGE_ASK => {
                // SAFETY: this arm matches the event kind for this union member.
                let ask = unsafe { event.body.page_ask };
                // SAFETY: the callback keeps these strings readable and NUL-terminated.
                let (pane, caller) = unsafe { (owned(ask.pane), optional(ask.caller)) };
                Seen::PageAsk(pane, ask.ask, ask.kind, caller)
            }
            _ => {
                // SAFETY: this arm matches the event kind for this union member.
                let failure = unsafe { event.body.failure };
                Seen::Failed(
                    failure.code,
                    // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                    unsafe { owned(failure.message) },
                )
            }
        };
        if matches!(seen, Seen::Link(..)) {
            let _ = probe.links.send(seen);
            return;
        }
        let thread = std::thread::current();
        let _ = probe.events.send(Delivered {
            seen,
            name: thread.name().map(str::to_owned),
            closed_view,
        });
        if event.kind == EVENT_WELCOME {
            (probe.on_welcome)(probe);
        }
    }

    fn close(client: *mut Client) {
        // SAFETY: the handle is live and closed once.
        assert_eq!(unsafe { ko_client_close(client) }, Code::Ok);
    }

    fn close_view(view: *mut ViewHandle) {
        // SAFETY: the handle is live and closed once, not from a restore.
        assert_eq!(unsafe { ko_view_close(view) }, Code::Ok);
    }

    struct Fixture {
        queue: Arc<Queue>,
        probe: &'static Probe,
        events: Receiver<Delivered>,
        links: Receiver<Seen>,
    }

    impl Fixture {
        fn new() -> Fixture {
            Fixture::on_welcome(|_| {})
        }

        fn on_welcome(on_welcome: impl Fn(&Probe) + Send + Sync + 'static) -> Fixture {
            let (events, receiver) = channel();
            let (links, link_events) = channel();
            Fixture {
                // SAFETY: a null attribute makes a serial queue; the label is NUL-terminated.
                queue: Arc::new(Queue(unsafe {
                    dispatch_queue_create(c"ko.test".as_ptr(), std::ptr::null())
                })),
                probe: Box::leak(Box::new(Probe {
                    events,
                    links,
                    client: AtomicPtr::new(std::ptr::null_mut()),
                    on_welcome: Box::new(on_welcome),
                    welcome_reports: Mutex::new(None),
                })),
                events: receiver,
                links: link_events,
            }
        }

        fn connect(&self, socket: &Server) -> *mut Client {
            self.connect_as(socket, None, crate::wire::WATCHDOG)
        }

        fn connect_as(
            &self,
            socket: &Server,
            hello: Option<Greeting>,
            watchdog: Duration,
        ) -> *mut Client {
            let hello = hello.unwrap_or(Greeting {
                selection: None,
                program: ClientProgram::Kido,
                device: "app".to_owned(),
                remote: false,
                webview: WebviewSupport::None,
                focused: false,
                sizing: protocol::Sizing::Disabled,
            });
            let handle = start(
                Endpoint::Unix(socket.dir.join("socket")),
                hello,
                Arc::clone(&self.queue),
                record,
                User(std::ptr::from_ref(self.probe).cast_mut().cast()),
                watchdog,
                None,
            )
            .unwrap();
            self.probe.client.store(handle, Ordering::SeqCst);
            handle
        }

        fn delivered(&self) -> Delivered {
            let delivered = self.events.recv_timeout(WAIT).unwrap();
            assert!(
                !matches!(
                    delivered.name.as_deref(),
                    Some("ko-client" | "ko-view-decoder")
                ),
                "a callback on {:?}",
                delivered.name
            );
            delivered
        }

        fn next(&self) -> Seen {
            self.delivered().seen
        }

        fn flush(&self) {
            extern "C" fn nothing(_: *mut c_void) {}
            // SAFETY: the queue is live and not suspended by the caller.
            unsafe { dispatch_sync_f(self.queue.0, std::ptr::null_mut(), nothing) }
        }

        fn quiet(&self) -> Vec<Seen> {
            self.flush();
            self.events.try_iter().map(|seen| seen.seen).collect()
        }

        fn quiet_for(&self, window: Duration) -> Vec<Seen> {
            std::thread::sleep(window);
            self.quiet()
        }
    }

    #[derive(Debug, Clone)]
    struct Request {
        head: String,
        method: String,
        target: String,
        body: Vec<u8>,
    }

    struct Routes {
        clients: Vec<Script>,
        views: Vec<Option<Script>>,
        plain: Plain,
        raw: Option<Raw>,
        stall: Option<(String, Mutex<Sender<()>>)>,
    }

    fn answer_empty(_: &Request) -> Option<(u16, String)> {
        Some((200, "[]".to_owned()))
    }

    fn client_script(script: impl FnOnce(&mut Ws, String) + Send + 'static) -> Routes {
        Routes {
            clients: vec![Box::new(script)],
            views: Vec::new(),
            plain: Arc::new(answer_empty),
            raw: None,
            stall: None,
        }
    }

    impl Routes {
        fn raw(
            mut self,
            raw: impl Fn(&Request, &mut UnixStream) -> bool + Send + Sync + 'static,
        ) -> Routes {
            self.raw = Some(Arc::new(raw));
            self
        }

        fn view(mut self, script: impl FnOnce(&mut Ws, String) + Send + 'static) -> Routes {
            self.views.push(Some(Box::new(script)));
            self
        }

        fn refused_view(mut self) -> Routes {
            self.views.push(None);
            self
        }

        fn stall(mut self, target: &str, stalled: Sender<()>) -> Routes {
            self.stall = Some((target.to_owned(), Mutex::new(stalled)));
            self
        }

        fn client(mut self, script: impl FnOnce(&mut Ws, String) + Send + 'static) -> Routes {
            self.clients.push(Box::new(script));
            self
        }

        fn plain(
            mut self,
            plain: impl Fn(&Request) -> Option<(u16, String)> + Send + Sync + 'static,
        ) -> Routes {
            self.plain = Arc::new(plain);
            self
        }
    }

    struct Server {
        dir: PathBuf,
        stop: Arc<AtomicBool>,
        failed: Arc<AtomicBool>,
        accept: Option<JoinHandle<()>>,
        requests: Arc<Mutex<Vec<Request>>>,
    }

    impl Server {
        fn socket(&self) -> Vec<u8> {
            self.dir.join("socket").as_os_str().as_bytes().to_vec()
        }

        fn targets(&self, method: &str) -> Vec<String> {
            locked(&self.requests)
                .iter()
                .filter(|request| request.method == method)
                .map(|request| request.target.clone())
                .collect()
        }

        fn heads(&self, method: &str, target: &str) -> Vec<String> {
            locked(&self.requests)
                .iter()
                .filter(|request| request.method == method && request.target == target)
                .map(|request| request.head.clone())
                .collect()
        }

        fn bodies(&self, method: &str, target: &str) -> Vec<String> {
            locked(&self.requests)
                .iter()
                .filter(|request| request.method == method && request.target == target)
                .map(|request| String::from_utf8_lossy(&request.body).into_owned())
                .collect()
        }
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.failed
                .store(std::thread::panicking(), Ordering::SeqCst);
            self.stop.store(true, Ordering::SeqCst);
            if let Some(accept) = self.accept.take() {
                let _ = UnixStream::connect(self.dir.join("socket"));
                let _ = accept.join();
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn read_head(stream: &mut UnixStream) -> String {
        let mut head = Vec::new();
        let mut byte = [0];
        while !head.ends_with(b"\r\n\r\n") {
            if stream.read(&mut byte).unwrap_or(0) == 0 {
                break;
            }
            head.push(byte[0]);
        }
        String::from_utf8_lossy(&head).into_owned()
    }

    fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
        head.lines().find_map(|line| {
            let (found, value) = line.split_once(": ")?;
            found.eq_ignore_ascii_case(name).then_some(value)
        })
    }

    type Queued = Arc<Mutex<(VecDeque<Script>, VecDeque<Option<Script>>)>>;

    type Stall = Option<(String, Mutex<Sender<()>>)>;

    fn refuse_upgrade(stream: &mut UnixStream, status: ko_wire::http::Status) {
        use ko_wire::http::{self, Policy};
        let _ = stream.write_all(&http::response(
            status,
            &[("Content-Length", "0")],
            b"",
            Policy::Control,
        ));
    }

    fn handle(
        mut stream: UnixStream,
        queued: &Queued,
        (plain, raw, stall, halted): (&Plain, &Option<Raw>, &Stall, &AtomicBool),
        requests: &Arc<Mutex<Vec<Request>>>,
    ) {
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(WAIT));
        let head = read_head(&mut stream);
        let mut line = head.lines().next().unwrap_or_default().split(' ');
        let (method, target) = (
            line.next().unwrap_or_default().to_owned(),
            line.next().unwrap_or_default().to_owned(),
        );
        if let Some((stalled, signal)) = stall
            && *stalled == target
        {
            let _ = locked(signal).send(());
            while !halted.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(20));
            }
            return;
        }
        let length = header(&head, "Content-Length")
            .and_then(|length| length.parse().ok())
            .unwrap_or(0);
        let mut body = vec![0; length];
        let _ = stream.read_exact(&mut body);
        let request = Request {
            head: head.clone(),
            method,
            target,
            body,
        };
        locked(requests).push(request.clone());
        if raw.as_ref().is_some_and(|raw| raw(&request, &mut stream)) {
            return;
        }
        if let Some(key) = header(&head, "Sec-WebSocket-Key") {
            let script = {
                let mut queued = locked(queued);
                if request.target == "/client" {
                    queued.0.pop_front().map(Some)
                } else {
                    queued.1.pop_front()
                }
            };
            let script = match script {
                Some(Some(script)) => script,
                refusal => {
                    use ko_wire::http::Status;
                    refuse_upgrade(
                        &mut stream,
                        if refusal.is_some() {
                            Status::Internal
                        } else {
                            Status::NotFound
                        },
                    );
                    return;
                }
            };
            let accept = derive_accept_key(key.as_bytes());
            let _ = write!(
                stream,
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            let mut socket = WebSocket::from_raw_socket(stream, Role::Server, None);
            let hello = if request.target == "/client" {
                socket
                    .read()
                    .ok()
                    .and_then(|message| message.into_text().ok())
                    .map(|text| text.as_str().to_owned())
                    .unwrap_or_default()
            } else {
                String::new()
            };
            script(&mut socket, hello);
        } else {
            match plain(&request) {
                Some((0, _)) => {}
                Some((200, body))
                    if request.target.contains("/images/")
                        && header(&head, "Ko-Accept-Shm").is_none() =>
                {
                    let generation = request.target.split("generation=").nth(1).unwrap_or("0");
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 Reply\r\nContent-Type: application/octet-stream\r\nko-image-format: rgba\r\nko-image-width: 2\r\nko-image-height: 1\r\nko-image-generation: {generation}\r\nko-image-gap-ms: 40\r\nko-image-frames: 3\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                }
                Some((status, body)) => {
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status} Reply\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                }
                None => {
                    let mut byte = [0];
                    while stream.read(&mut byte).unwrap_or(0) > 0 {}
                }
            }
        }
    }

    // Closes the server's second descriptor of a connection when its handler ends, so that
    // the client sees the end of the connection at once.
    struct Served(Arc<Mutex<Option<UnixStream>>>);

    impl Drop for Served {
        fn drop(&mut self) {
            locked(&self.0).take();
        }
    }

    fn serve(name: &str, routes: Routes) -> Server {
        let dir = PathBuf::from(format!("/tmp/ko-ffi-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let listener = UnixListener::bind(dir.join("socket")).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let failed = Arc::new(AtomicBool::new(false));
        let (halted, seen, panicked) = (
            Arc::clone(&stop),
            Arc::clone(&requests),
            Arc::clone(&failed),
        );
        let accept = std::thread::spawn(move || {
            let queued: Queued = Arc::new(Mutex::new((
                VecDeque::from(routes.clients),
                VecDeque::from(routes.views),
            )));
            let mut connections = Vec::new();
            let stall = Arc::new(routes.stall);
            while let Ok((stream, _)) = listener.accept() {
                if halted.load(Ordering::SeqCst) {
                    break;
                }
                let (queued, plain, raw, stall, seen, halted) = (
                    Arc::clone(&queued),
                    Arc::clone(&routes.plain),
                    routes.raw.clone(),
                    Arc::clone(&stall),
                    Arc::clone(&seen),
                    Arc::clone(&halted),
                );
                let open = Arc::new(Mutex::new(stream.try_clone().ok()));
                let served = Served(Arc::clone(&open));
                let connection = std::thread::spawn(move || {
                    let _served = served;
                    handle(stream, &queued, (&plain, &raw, &stall, &halted), &seen);
                });
                connections.push((connection, open));
            }
            // A failed test did not close its client, so its connections do not end themselves.
            if panicked.load(Ordering::SeqCst) {
                for (_, open) in &connections {
                    if let Some(stream) = &*locked(open) {
                        let _ = stream.shutdown(std::net::Shutdown::Both);
                    }
                }
            }
            for (connection, _) in connections {
                let _ = connection.join();
            }
        });
        Server {
            dir,
            stop,
            failed,
            accept: Some(accept),
            requests,
        }
    }

    fn send(socket: &mut Ws, text: &str) {
        socket.send(Message::text(text)).unwrap();
    }

    fn send_binary(socket: &mut Ws, bytes: Vec<u8>) {
        socket.send(Message::binary(bytes)).unwrap();
    }

    fn wait_for_hangup(socket: &mut Ws) {
        while socket.read().is_ok() {}
    }

    fn ping_until_hangup(socket: &mut Ws, tick: Option<&Sender<()>>) {
        socket
            .get_ref()
            .set_read_timeout(Some(Duration::from_millis(20)))
            .unwrap();
        loop {
            match socket.read() {
                Err(tungstenite::Error::Io(error))
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    if socket.send(Message::Ping(Default::default())).is_err() {
                        break;
                    }
                    if let Some(tick) = tick {
                        let _ = tick.send(());
                    }
                }
                Err(_) => break,
                Ok(_) => {}
            }
        }
    }

    fn welcomed(socket: &mut Ws) {
        send(socket, &welcome(INSTANCE, 1));
        send(socket, &layout(0));
        send(socket, r#"{"type":"selected"}"#);
    }

    fn text_messages(socket: &mut Ws, count: usize) -> Vec<String> {
        socket.get_ref().set_read_timeout(Some(WAIT)).unwrap();
        (0..count)
            .map_while(|_| {
                loop {
                    match socket.read() {
                        Ok(Message::Text(text)) => break Some(text.as_str().to_owned()),
                        Ok(_) => {}
                        Err(_) => break None,
                    }
                }
            })
            .collect()
    }

    fn output_record(offset: u64, data: &[u8]) -> Vec<u8> {
        [&[1][..], &offset.to_le_bytes(), data].concat()
    }

    fn slice_record(offset: u64, first: bool, last: bool, full: bool, body: &[u8]) -> Vec<u8> {
        let header = ko_pane_wire::ring::Slice {
            first,
            last,
            screen: !full,
        }
        .encode();
        [
            &[2][..],
            &offset.to_le_bytes(),
            &header,
            &miniz_oxide::deflate::compress_to_vec(body, 1),
        ]
        .concat()
    }

    fn pattern(from: usize, count: usize) -> Vec<u8> {
        (from..from + count)
            .map(|index| (index.wrapping_mul(31) % 251) as u8)
            .collect()
    }

    type Act = Box<dyn FnMut(&view::Snapshot) -> Restored + Send>;

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Fed {
        Bytes(u64, Vec<u8>),
        Resize(u64, u16, u16),
        Dead(u64),
    }

    struct Decoder {
        act: Mutex<Act>,
        threads: Mutex<Vec<(ThreadId, Option<String>)>>,
        trace: Mutex<Vec<String>>,
        fed: Mutex<Sender<Fed>>,
        feeds: Mutex<Receiver<Fed>>,
        fed_on: Mutex<Vec<Option<String>>>,
        hold_first_feed: Mutex<Option<Receiver<()>>>,
    }

    impl Decoder {
        fn new(act: impl FnMut(&view::Snapshot) -> Restored + Send + 'static) -> &'static Decoder {
            let (fed, feeds) = channel();
            Box::leak(Box::new(Decoder {
                act: Mutex::new(Box::new(act)),
                threads: Mutex::new(Vec::new()),
                trace: Mutex::new(Vec::new()),
                fed: Mutex::new(fed),
                feeds: Mutex::new(feeds),
                fed_on: Mutex::new(Vec::new()),
                hold_first_feed: Mutex::new(None),
            }))
        }

        fn ran_on(&self) -> Vec<(ThreadId, Option<String>)> {
            locked(&self.threads).clone()
        }

        fn trace(&self) -> Vec<String> {
            locked(&self.trace).clone()
        }

        fn hold_first_feed(&self, gate: Receiver<()>) {
            *locked(&self.hold_first_feed) = Some(gate);
        }

        fn next_feed(&self) -> Fed {
            locked(&self.feeds).recv_timeout(WAIT).unwrap()
        }

        fn expect_bytes(&self, offset: u64, expected: &[u8]) {
            let mut received = Vec::new();
            while received.len() < expected.len() {
                let Fed::Bytes(at, data) = self.next_feed() else {
                    panic!("expected bytes");
                };
                assert_eq!(at, offset + received.len() as u64);
                received.extend_from_slice(&data);
            }
            assert_eq!(received, expected);
        }
    }

    unsafe extern "C" fn restore(user: *mut c_void, snapshot: *const view::Snapshot) -> c_int {
        // SAFETY: user is the Decoder that the test keeps alive until the view closed, and
        // snapshot is valid during the call.
        let (decoder, snapshot) = unsafe { (&*user.cast::<Decoder>(), &*snapshot) };
        let thread = std::thread::current();
        locked(&decoder.threads).push((thread.id(), thread.name().map(str::to_owned)));
        let generation = snapshot.generation;
        locked(&decoder.trace).push(format!("restore {generation} start"));
        let result = (locked(&decoder.act))(snapshot);
        locked(&decoder.trace).push(format!("restore {generation} end"));
        result as c_int
    }

    unsafe extern "C" fn feed(user: *mut c_void, item: *const FeedItem) {
        // SAFETY: as in restore; the item is valid during the call.
        let (decoder, item) = unsafe { (&*user.cast::<Decoder>(), &*item) };
        let fed = match item.kind {
            1 => Fed::Bytes(
                item.offset,
                // SAFETY: a bytes item points at len bytes.
                unsafe { std::slice::from_raw_parts(item.data, item.len) }.to_vec(),
            ),
            2 => Fed::Resize(item.offset, item.cols, item.rows),
            _ => Fed::Dead(item.offset),
        };
        let held = locked(&decoder.hold_first_feed).take();
        if let Some(gate) = held {
            let _ = gate.recv_timeout(WAIT);
        }
        locked(&decoder.fed_on).push(std::thread::current().name().map(str::to_owned));
        let line = match &fed {
            Fed::Bytes(_, data) => format!("feed {}", String::from_utf8_lossy(data)),
            other => format!("feed {other:?}"),
        };
        locked(&decoder.trace).push(line);
        let _ = locked(&decoder.fed).send(fed);
    }

    // Bytes up to `limit` or the end; Err when the core cancelled the read.
    fn pull(snapshot: &view::Snapshot, limit: usize, chunk: usize) -> Result<(Vec<u8>, bool), ()> {
        let mut all = Vec::new();
        while all.len() < limit {
            let mut buffer = vec![0; chunk.min(limit - all.len())];
            let mut count = 0;
            // SAFETY: the reader and the buffer are valid for the call.
            let read = unsafe {
                (snapshot.read)(
                    snapshot.reader,
                    buffer.as_mut_ptr(),
                    buffer.len(),
                    &mut count,
                )
            };
            if !read {
                return Err(());
            }
            if count == 0 {
                return Ok((all, true));
            }
            all.extend_from_slice(&buffer[..count]);
        }
        Ok((all, false))
    }

    fn open_view(client: *mut Client, decoder: &'static Decoder, history: bool) -> *mut ViewHandle {
        open_view_of(c"pane_1", client, decoder, history)
    }

    fn open_view_of(
        pane: &CStr,
        client: *mut Client,
        decoder: &'static Decoder,
        history: bool,
    ) -> *mut ViewHandle {
        let mut out = std::ptr::null_mut();
        let user = std::ptr::from_ref::<Decoder>(decoder).cast_mut().cast();
        // SAFETY: the client is live, the pane is NUL-terminated, out is writable, and the
        // decoder outlives the view.
        let code = unsafe {
            ko_view_open(
                client,
                pane.as_ptr(),
                history,
                Some(restore),
                Some(feed),
                user,
                &mut out,
            )
        };
        assert_eq!(code, Code::Ok);
        out
    }

    fn handle_of(view: *mut ViewHandle) -> Arc<ViewHandle> {
        view_handle(view).unwrap()
    }

    fn ready_session(name: &str) -> (Server, Fixture, *mut Client) {
        let server = serve(
            name,
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        (server, fixture, client)
    }

    fn model_of(client: *mut Client) -> Value {
        let mut buffer = empty_buffer();
        // SAFETY: the client is live and the buffer is writable.
        assert_eq!(unsafe { ko_client_model(client, &mut buffer) }, Code::Ok);
        // SAFETY: the buffer holds len bytes that the call filled.
        let model =
            serde_json::from_slice(unsafe { std::slice::from_raw_parts(buffer.data, buffer.len) })
                .unwrap();
        // SAFETY: buffer owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut buffer) };
        model
    }

    // SAFETY: buffer owns a core allocation that has not been freed.
    unsafe fn freed_once(buffer: &mut Buffer) {
        let pointer = buffer.data as usize;
        assert!(
            locked(&LIVE_BUFFERS).contains(&pointer),
            "an unknown buffer"
        );
        // SAFETY: the buffer was filled by a call and is freed here for the first time.
        unsafe { ko_buffer_free(buffer) };
        assert!(buffer.data.is_null() && (buffer.len, buffer.cap) == (0, 0));
        assert!(
            !locked(&LIVE_BUFFERS).contains(&pointer),
            "a buffer that stayed live"
        );
        // SAFETY: a zeroed buffer is allowed and frees nothing.
        unsafe { ko_buffer_free(buffer) };
        // SAFETY: a null buffer is allowed and frees nothing.
        unsafe { ko_buffer_free(std::ptr::null_mut()) };
    }

    // SAFETY: buffer is empty or owns a core allocation that has not been freed.
    unsafe fn freed_once_if_any(buffer: &mut Buffer) {
        if !buffer.data.is_null() {
            // SAFETY: buffer owns a core allocation that is not freed yet.
            unsafe { freed_once(buffer) };
        }
    }

    fn empty_buffer() -> Buffer {
        hand_over(Vec::new())
    }

    // SAFETY: buffer owns core bytes that remain live through this call.
    unsafe fn contents(buffer: &Buffer) -> String {
        if buffer.len == 0 {
            return String::new();
        }
        // SAFETY: the buffer was filled by a call and not freed.
        String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(buffer.data, buffer.len) })
            .into_owned()
    }

    #[test]
    fn welcome_then_layout_arrive_on_the_queue_and_later_layouts_follow_in_order() {
        let (greeted, hellos) = channel();
        let server = serve(
            "order",
            client_script(move |socket, hello| {
                let _ = greeted.send(hello);
                send(socket, &welcome(INSTANCE, 1));
                send(socket, &layout(3));
                send(socket, r#"{"type":"selected"}"#);
                send(socket, &layout(4));
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        let hello: Value = serde_json::from_str(&hellos.recv_timeout(WAIT).unwrap()).unwrap();
        assert_eq!(
            hello,
            json!({
                "type": "hello", "webview": "none", "program": "kido", "device": "app", "remote": false, "focused": false,
                "sizing": {"type": "disabled"}, "people": true
            }),
            "a client without a hello struct neither sizes windows nor has focus"
        );
        let seen = [fixture.next(), fixture.next(), fixture.next()];
        let Seen::Welcome(id, instance, fresh) = &seen[0] else {
            panic!("{seen:?}");
        };
        assert_eq!(
            (id.as_str(), instance.as_str(), fresh),
            ("client_7", INSTANCE, &true)
        );
        assert_eq!(
            seen[1..],
            [Seen::Layout(3, 1, 1, 2), Seen::Layout(4, 1, 1, 2)]
        );
        close(client);
        assert_eq!(fixture.quiet(), []);
    }

    fn flood(name: &str) -> (Server, Receiver<()>) {
        let (hung_up, hangup) = channel();
        let server = serve(
            name,
            client_script(move |socket, _| {
                send(socket, &welcome(INSTANCE, 1));
                for revision in 0..50 {
                    send(socket, &layout(revision));
                    if revision == 0 {
                        send(socket, r#"{"type":"selected"}"#);
                    }
                }
                let _ = socket.close(None);
                let _ = socket.flush();
                wait_for_hangup(socket);
                let _ = hung_up.send(());
            }),
        );
        (server, hangup)
    }

    #[test]
    fn nothing_queued_is_delivered_after_a_close_from_inside_a_callback() {
        let (server, hangup) = flood("inside");
        let fixture = Fixture::on_welcome(|probe| close(probe.client.load(Ordering::SeqCst)));
        // SAFETY: the queue is live; it resumes below.
        unsafe { dispatch_suspend(fixture.queue.0) };
        fixture.connect(&server);
        hangup.recv_timeout(WAIT).unwrap();
        // SAFETY: the queue was suspended once above.
        unsafe { dispatch_resume(fixture.queue.0) };
        let rest = fixture.quiet();
        assert_eq!(rest.len(), 1, "the welcome only: {rest:?}");
        assert!(matches!(rest[0], Seen::Welcome(..)));
    }

    #[test]
    fn an_entered_view_open_finishes_before_client_close_returns() {
        let (_server, fixture, handle) = ready_session("entry-close");
        let shared = Arc::clone(&client(handle).unwrap().shared);
        let decoders = locked(&shared.decoders);
        let handle = Handle(handle);
        let calling = std::thread::spawn(move || {
            let handle = handle;
            open_view(handle.0, Decoder::new(|_| Restored::Ok), true).addr()
        });
        until("the view open has entered", || {
            locked(&shared.view_slots).high(1, 1)
        });
        let closing_handle = Handle(fixture.probe.client.load(Ordering::SeqCst));
        let (done, closed) = channel();
        let closing = std::thread::spawn(move || {
            let handle = closing_handle;
            close(handle.0);
            done.send(()).unwrap();
        });
        until("close cancels the entered view open", || {
            shared.cancel.is_set()
        });
        let returned_early = closed.recv_timeout(Duration::from_millis(100)).is_ok();
        let closing_id = fixture.probe.client.load(Ordering::SeqCst);
        // SAFETY: closing_id is an opaque id that the entry only looks up; all scalar arguments are valid.
        let during_close = unsafe {
            ko_client_size(
                closing_id,
                Size {
                    cols: 80,
                    rows: 24,
                    cell_width: 0,
                    cell_height: 0,
                },
                std::ptr::null(),
                0,
            )
        };
        drop(decoders);
        let view = std::ptr::without_provenance_mut(calling.join().unwrap());
        closing.join().unwrap();
        assert!(
            !returned_early,
            "close returned before the entered view open left"
        );
        assert_eq!(during_close, Code::Argument);
        assert!(!handle_of(view).view.up.load(Ordering::SeqCst));
        close_view(view);
    }

    #[test]
    fn stale_handles_do_not_send_requests_to_new_clients_or_views() {
        let first_server = serve(
            "first-handle",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .view(|socket, _| wait_for_hangup(socket)),
        );
        let first_fixture = Fixture::new();
        let first = first_fixture.connect(&first_server);
        assert!(matches!(first_fixture.next(), Seen::Welcome(..)));
        assert!(matches!(first_fixture.next(), Seen::Layout(..)));
        let first_view = open_view(first, Decoder::new(|_| Restored::Ok), true);
        until("the first view is connected", || {
            handle_of(first_view).view.up.load(Ordering::SeqCst)
        });
        close_view(first_view);
        close(first);

        let (request, requested) = channel();
        let (input, received) = channel();
        let second_server = serve(
            "second-handle",
            client_script(move |socket, _| {
                welcomed(socket);
                for text in text_messages(socket, 1) {
                    request.send(text).unwrap();
                }
                wait_for_hangup(socket);
            })
            .view(move |socket, _| {
                send_binary(socket, slice_record(10, true, true, true, b"s"));
                for text in text_messages(socket, 1) {
                    input.send(text).unwrap();
                }
                wait_for_hangup(socket);
            }),
        );
        let second_fixture = Fixture::new();
        let second = second_fixture.connect(&second_server);
        assert!(matches!(second_fixture.next(), Seen::Welcome(..)));
        assert!(matches!(second_fixture.next(), Seen::Layout(..)));
        let second_view = open_view(
            second,
            Decoder::new(|snapshot| {
                pull(snapshot, usize::MAX, 64).unwrap();
                Restored::Ok
            }),
            true,
        );
        assert_eq!(second_fixture.next(), Seen::Restored(1, Restored::Ok));
        // SAFETY: first is an opaque closed id that the entry only looks up; all scalar arguments are valid.
        let stale_client = unsafe {
            ko_client_size(
                first,
                Size {
                    cols: 18,
                    rows: 25,
                    cell_width: 0,
                    cell_height: 0,
                },
                std::ptr::null(),
                0,
            )
        };
        // SAFETY: first_view is an opaque closed id that the entry only looks up; the input bytes remain live.
        let stale_input = unsafe { ko_view_input(first_view, b"bad".as_ptr(), 3) };
        // SAFETY: first_view is an opaque closed id that the entry only looks up.
        let stale_resync = unsafe { ko_view_resync(first_view, false) };
        // SAFETY: second is a live opaque id that the entry only looks up.
        let focused = unsafe { ko_client_focus(second, true) };
        // SAFETY: second_view is a live opaque id that the entry only looks up; the input bytes remain live.
        let sent = unsafe { ko_view_input(second_view, b"hi".as_ptr(), 2) };
        let request = requested.recv_timeout(WAIT).unwrap();
        let input = received.recv_timeout(WAIT).unwrap();
        close(second);
        // SAFETY: second_view is a live opaque id that the entry only looks up; the input bytes remain live.
        let closed_input = unsafe { ko_view_input(second_view, b"hi".as_ptr(), 2) };
        // SAFETY: second_view is a live opaque id that the entry only looks up.
        let closed_resync = unsafe { ko_view_resync(second_view, true) };
        close_view(second_view);
        assert_eq!(
            [stale_client, stale_input, stale_resync],
            [Code::Argument; 3]
        );
        assert_eq!([focused, sent], [Code::Ok; 2]);
        assert_eq!([closed_input, closed_resync], [Code::Closed; 2]);
        assert_eq!(request, r#"{"type":"focused","focused":true}"#);
        assert_eq!(
            input,
            r#"{"type":"input","input":{"type":"text","data":"aGk="}}"#
        );
    }

    #[test]
    fn an_entered_view_call_keeps_its_handle_alive_across_close() {
        let server = serve(
            "view-entry-close",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .view(|socket, _| wait_for_hangup(socket)),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let handle = open_view(client, Decoder::new(|_| Restored::Ok), true);
        let entry = view_handle(handle).unwrap();
        until("the view is up", || entry.view.up.load(Ordering::SeqCst));
        let weak = Arc::downgrade(&entry);
        let call = entry.view.call().unwrap();
        let addr = handle.addr();
        let (done, done_rx) = channel();
        let closing = std::thread::spawn(move || {
            close_view(std::ptr::without_provenance_mut(addr));
            done.send(()).unwrap();
        });
        until("view close started", || {
            entry.view.closed.load(Ordering::SeqCst)
        });
        assert_eq!(
            done_rx.recv_timeout(QUIET),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        );
        drop(call);
        done_rx.recv_timeout(WAIT).unwrap();
        closing.join().unwrap();
        assert!(!entry.view.up.load(Ordering::SeqCst));
        assert!(weak.upgrade().is_some());
        drop(entry);
        assert!(weak.upgrade().is_none());
        close(client);
    }

    #[test]
    fn nothing_queued_is_delivered_after_a_close_from_another_thread() {
        let (server, hangup) = flood("outside");
        let fixture = Fixture::new();
        // SAFETY: the queue is live; it resumes below.
        unsafe { dispatch_suspend(fixture.queue.0) };
        let client = fixture.connect(&server);
        hangup.recv_timeout(WAIT).unwrap();
        close(client);
        // SAFETY: the queue was suspended once above.
        unsafe { dispatch_resume(fixture.queue.0) };
        assert_eq!(fixture.quiet(), []);
    }

    struct Handle(*mut Client);

    // SAFETY: the test keeps the handle live through each request and closes it once.
    unsafe impl Send for Handle {}

    #[test]
    fn a_close_from_another_thread_waits_for_the_callback_that_is_running() {
        let server = serve(
            "waits",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        let (entered, inside) = channel();
        let (open, gate) = channel::<()>();
        let (returned, finished) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let (callback_done, close_done) = (Arc::clone(&returned), Arc::clone(&finished));
        let gate = Mutex::new(gate);
        let fixture = Fixture::on_welcome(move |_| {
            let _ = entered.send(());
            let _ = locked(&gate).recv_timeout(WAIT);
            callback_done.store(true, Ordering::SeqCst);
        });
        let client = Handle(fixture.connect(&server));
        inside.recv_timeout(WAIT).unwrap();
        let (done, closed) = channel();
        let closing = std::thread::spawn(move || {
            let client = client;
            close(client.0);
            close_done.store(returned.load(Ordering::SeqCst), Ordering::SeqCst);
            let _ = done.send(());
        });
        assert!(closed.recv_timeout(Duration::from_millis(100)).is_err());
        open.send(()).unwrap();
        closed.recv_timeout(WAIT).unwrap();
        closing.join().unwrap();
        assert!(
            finished.load(Ordering::SeqCst),
            "close returned before the callback did"
        );
    }

    #[test]
    fn a_callback_closing_another_handle_waits_for_that_handles_callback() {
        let (entered, inside) = channel();
        let (open, gate) = channel::<()>();
        let returned = Arc::new(AtomicBool::new(false));
        let callback_done = Arc::clone(&returned);
        let gate = Mutex::new(gate);
        let held = Fixture::on_welcome(move |_| {
            let _ = entered.send(());
            let _ = locked(&gate).recv_timeout(WAIT);
            callback_done.store(true, Ordering::SeqCst);
        });
        let (started, a_started) = channel();
        let (answer, answered) = channel();
        let target = Arc::new(AtomicPtr::new(std::ptr::null_mut()));
        let aimed = Arc::clone(&target);
        let seen = Arc::clone(&returned);
        let closer = Fixture::on_welcome(move |_| {
            let _ = started.send(());
            close(aimed.load(Ordering::SeqCst));
            let _ = answer.send(seen.load(Ordering::SeqCst));
        });
        let held_server = serve(
            "held",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        let closer_server = serve(
            "closer",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        target.store(held.connect(&held_server), Ordering::SeqCst);
        inside.recv_timeout(WAIT).unwrap();
        let client = closer.connect(&closer_server);
        a_started.recv_timeout(WAIT).unwrap();
        assert!(
            answered.recv_timeout(Duration::from_millis(100)).is_err(),
            "close returned while the callback was running"
        );
        open.send(()).unwrap();
        assert!(
            answered.recv_timeout(WAIT).unwrap(),
            "close returned before the callback did"
        );
        close(client);
        held.flush();
    }

    #[test]
    fn a_close_in_the_turn_of_the_welcome_is_an_outage_with_no_version_probe() {
        use tungstenite::protocol::frame::Frame;
        use tungstenite::protocol::frame::coding::{Data, OpCode};

        let server = serve(
            "welcome-close",
            client_script(|socket, _| {
                let mut frames = Vec::new();
                for text in [
                    welcome(INSTANCE, 1),
                    layout(0),
                    r#"{"type":"selected"}"#.to_owned(),
                ] {
                    Frame::message(text, OpCode::Data(Data::Text), true)
                        .format(&mut frames)
                        .unwrap();
                }
                Frame::close(None).format(&mut frames).unwrap();
                socket.get_mut().write_all(&frames).unwrap();
                wait_for_hangup(socket);
            })
            .client(|socket, _| wait_for_hangup(socket)),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert_eq!(fixture.next(), Seen::Layout(0, 1, 1, 2));
        assert_eq!(
            fixture.next(),
            Seen::Failed(Code::Closed, "server closed".to_owned())
        );
        close(client);
        assert!(server.heads("GET", "/version").is_empty());
    }

    #[test]
    fn a_close_cancels_a_join_that_waits_for_the_welcome_and_ends_the_worker() {
        let (accepting, accepted) = channel();
        let (hung_up, hangup) = channel();
        let routes = client_script(move |socket, _| {
            let _ = accepting.send(());
            wait_for_hangup(socket);
            let _ = hung_up.send(());
        });
        let server = serve("stalled", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        accepted.recv_timeout(WAIT).unwrap();
        let started = Instant::now();
        close(client);
        assert!(started.elapsed() < Duration::from_secs(5));
        hangup.recv_timeout(WAIT).unwrap();
        assert_eq!(fixture.quiet(), []);
    }

    #[test]
    fn a_path_hint_during_a_stalled_join_dials_again() {
        let (dialed, dials) = channel();
        let server = serve(
            "hint-joining",
            client_script(|socket, _| wait_for_hangup(socket)).stall("/client", dialed),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        dials.recv_timeout(WAIT).unwrap();
        assert_eq!(ko_client_path_changed(client), Code::Ok);
        let second = dials.recv_timeout(Duration::from_secs(2));
        close(client);
        assert_eq!(second, Ok(()), "the path hint did not dial again");
    }

    #[test]
    fn a_view_opened_before_the_first_greeting_gets_its_snapshot() {
        let (release, held) = channel();
        let server = serve(
            "held-first-greeting-view",
            client_script(move |socket, _| {
                held.recv_timeout(Duration::from_secs(5)).unwrap();
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .view(|socket, _| {
                send_binary(socket, slice_record(10, true, true, true, b"s"));
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        let view = open_view(
            client,
            Decoder::new(|snapshot| {
                pull(snapshot, usize::MAX, 64).unwrap();
                Restored::Ok
            }),
            true,
        );
        let barrier = open_view(client, Decoder::new(|_| Restored::Ok), true);
        let entry = view_handle(barrier).unwrap();
        let pending = Arc::downgrade(&entry.view);
        drop(entry);
        close_view(barrier);
        let deadline = Instant::now() + Duration::from_secs(5);
        while pending.strong_count() != 0 {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        release.send(()).unwrap();
        let next = || {
            fixture
                .events
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .seen
        };
        assert!(matches!(next(), Seen::Welcome(..)));
        assert!(matches!(next(), Seen::Layout(..)));
        assert_eq!(next(), Seen::Restored(1, Restored::Ok));
        close_view(view);
        close(client);
    }

    #[test]
    fn a_view_can_close_while_the_join_waits_for_welcome() {
        let (accepting, accepted) = channel();
        let server = serve(
            "held-welcome-view-close",
            client_script(move |socket, _| {
                accepting.send(()).unwrap();
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        accepted.recv_timeout(Duration::from_secs(5)).unwrap();
        let handle = open_view(client, Decoder::new(|_| Restored::Ok), true);
        let entry = view_handle(handle).unwrap();
        let view = Arc::downgrade(&entry.view);
        drop(entry);
        close_view(handle);
        let deadline = Instant::now() + Duration::from_secs(5);
        while view.strong_count() != 0 {
            assert!(
                Instant::now() < deadline,
                "the join blocked the view close command"
            );
            std::thread::yield_now();
        }
        close(client);
    }

    #[test]
    fn a_close_cancels_a_blocked_put_layout_on_another_thread() {
        let (held, requested) = channel();
        let held = Mutex::new(held);
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .plain(move |request| {
            if request.method == "PUT" {
                let _ = locked(&held).send(());
                None
            } else {
                answer_empty(request)
            }
        });
        let server = serve("blocked-put", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let blocked = Handle(client);
        let call = std::thread::spawn(move || {
            let blocked = blocked;
            let document = br#"{"revision":0,"layout":{"sessions":[]}}"#;
            let mut out = empty_buffer();
            // SAFETY: the client stays live until the close below returned, which waits
            // for this call.
            let code = unsafe {
                ko_client_put_layout(blocked.0, document.as_ptr(), document.len(), &mut out)
            };
            // SAFETY: out owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut out) };
            code
        });
        requested.recv_timeout(WAIT).unwrap();
        let started = Instant::now();
        close(client);
        assert_eq!(call.join().unwrap(), Code::Closed);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn an_idle_connection_answers_a_ping_before_any_other_message_arrives() {
        let server = serve(
            "ping",
            client_script(|socket, _| {
                welcomed(socket);
                socket.send(Message::Ping(Default::default())).unwrap();
                socket
                    .get_ref()
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                while let Ok(message) = socket.read() {
                    if matches!(message, Message::Pong(_)) {
                        send(socket, &layout(9));
                        break;
                    }
                }
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        assert!(matches!(fixture.next(), Seen::Layout(9, ..)));
        close(client);
    }

    #[test]
    fn a_refused_hello_reports_the_server_text_before_welcome() {
        let mut routes = client_script(|socket, _| send(socket, "not json"));
        routes.clients.push(Box::new(|socket, _| {
            send(
                socket,
                r#"{"type":"refused","message":"missing field `required_extra`"}"#,
            );
            wait_for_hangup(socket);
        }));
        let server = serve("refused-hello", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Failed(Code::Protocol, _)));
        assert_eq!(
            fixture.next(),
            Seen::Failed(Code::Refused, "missing field `required_extra`".to_owned())
        );
        assert_eq!(fixture.quiet_for(Duration::from_millis(500)), []);
        assert_eq!(server.heads("GET", "/client").len(), 2);
        close(client);
    }

    #[test]
    fn an_outage_reports_its_first_failure_and_a_later_missing_server_once() {
        let fixture = Fixture::new();
        let nowhere = Server {
            dir: PathBuf::from("/tmp/ko-ffi-nowhere"),
            stop: Arc::default(),
            failed: Arc::default(),
            accept: None,
            requests: Arc::default(),
        };
        let client = fixture.connect(&nowhere);
        assert!(
            matches!(fixture.next(), Seen::Failed(Code::NoServer, message) if !message.is_empty())
        );
        assert_eq!(fixture.quiet_for(Duration::from_millis(500)), []);
        close(client);

        let garbled = serve(
            "garbled",
            client_script(|socket, _| send(socket, "not json")),
        );
        let client = fixture.connect(&garbled);
        assert!(matches!(fixture.next(), Seen::Failed(Code::Protocol, _)));
        assert_eq!(fixture.quiet_for(Duration::from_millis(500)), []);
        close(client);

        let hangs_up = serve(
            "hangs-up",
            client_script(|socket, _| {
                send(socket, &welcome(INSTANCE, 1));
                send(socket, &layout(1));
                send(socket, r#"{"type":"selected"}"#);
                let _ = socket.close(None);
                let _ = socket.flush();
            }),
        );
        let client = fixture.connect(&hangs_up);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(1, ..)));
        let failed = fixture.next();
        assert!(
            matches!(failed, Seen::Failed(Code::Closed, _)),
            "{failed:?}"
        );
        drop(hangs_up);
        assert!(matches!(fixture.next(), Seen::Failed(Code::NoServer, _)));
        close(client);
        assert_eq!(fixture.quiet(), []);
    }

    fn reconnect_server(name: &str, second_instance: &'static str) -> (Server, Sender<()>) {
        let (drop_first, dropped) = channel::<()>();
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            let _ = dropped.recv_timeout(WAIT);
            let _ = socket.close(None);
            let _ = socket.flush();
        })
        .client(move |socket, _| {
            send(socket, &welcome(second_instance, 1));
            send(socket, &layout(2));
            send(socket, r#"{"type":"selected"}"#);
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(socket, slice_record(100, true, true, true, b"snap"));
            send_binary(socket, output_record(100, b"abc"));
            send_binary(socket, output_record(103, b"de"));
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(socket, output_record(105, b"f"));
            wait_for_hangup(socket);
        });
        (serve(name, routes), drop_first)
    }

    #[test]
    fn a_reconnect_to_the_same_server_reopens_a_view_at_the_offset_of_its_last_delivered_bytes() {
        let (server, drop_first) = reconnect_server("resume", INSTANCE);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(_, _, true)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|snapshot| {
            assert_eq!(
                pull(snapshot, usize::MAX, 3).unwrap(),
                (b"snap".to_vec(), true)
            );
            Restored::Ok
        });
        let view = open_view(client, decoder, true);
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        decoder.expect_bytes(100, b"abcde");
        until("the feed committed its resume offset", || {
            handle_of(view).view.resume_offset() == Some(105)
        });
        assert_eq!(ko_client_path_changed(std::ptr::null()), Code::Argument);
        assert_eq!(ko_client_path_changed(client), Code::Ok);
        drop_first.send(()).unwrap();
        assert!(matches!(fixture.next(), Seen::Failed(Code::Closed, _)));
        assert!(matches!(fixture.next(), Seen::Welcome(_, _, false)));
        assert!(matches!(fixture.next(), Seen::Layout(2, ..)));
        assert_eq!(decoder.next_feed(), Fed::Bytes(105, b"f".to_vec()));
        let views: Vec<String> = server
            .targets("GET")
            .into_iter()
            .filter(|target| target.starts_with("/panes/pane_1/view"))
            .collect();
        assert_eq!(views.len(), 2);
        assert!(!views[0].contains("offset"), "{views:?}");
        assert!(views[1].ends_with("offset=105"), "{views:?}");
        assert_eq!(decoder.ran_on().len(), 1, "no second restore");
        close(client);
        close_view(view);
    }

    #[test]
    fn a_resync_during_an_outage_gets_a_snapshot() {
        let (disconnect, disconnected) = channel();
        let (reopening, reopening_rx) = channel();
        let (release, held) = channel();
        let held = Mutex::new(held);
        let first = AtomicBool::new(true);
        let (resynced, resync_rx) = channel();
        let server = serve(
            "resync-outage",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .view(move |socket, _| {
                send_binary(socket, slice_record(100, true, true, true, b"old"));
                disconnected.recv_timeout(WAIT).unwrap();
            })
            .view(move |socket, _| {
                let requests = text_messages(socket, 1);
                let got_resync = !requests.is_empty();
                let _ = resynced.send(requests);
                if got_resync {
                    send_binary(socket, slice_record(110, true, true, true, b"new"));
                    wait_for_hangup(socket);
                }
            })
            .raw(move |request, _| {
                if request.target.starts_with("/panes/pane_1/view")
                    && !first.swap(false, Ordering::SeqCst)
                {
                    let _ = reopening.send(());
                    let _ = locked(&held).recv_timeout(WAIT);
                }
                false
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let view = open_view(client, Decoder::new(|_| Restored::Ok), true);
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        assert!(matches!(
            fixture.links.recv_timeout(WAIT),
            Ok(Seen::Link(Code::Ok, _))
        ));
        disconnect.send(()).unwrap();
        assert!(
            matches!(fixture.links.recv_timeout(WAIT), Ok(Seen::Link(code, _)) if code != Code::Ok)
        );
        reopening_rx.recv_timeout(WAIT).unwrap();
        let handle = handle_of(view);
        handle.view.resync(History::All);
        until("the worker took the resync during the outage", || {
            locked(&handle.view.shared.commands).pending.is_empty()
        });
        release.send(()).unwrap();
        let requests = resync_rx.recv_timeout(Duration::from_secs(2));
        if requests.is_ok() {
            assert!(matches!(fixture.next(), Seen::Restored(_, Restored::Ok)));
        }
        close_view(view);
        close(client);
        assert_eq!(
            requests.as_deref(),
            Ok(&[r#"{"type":"resync","history":"all","images":"none"}"#.to_owned()][..]),
            "the replacement view must receive the resync before it can restore a snapshot"
        );
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum ResumeBreak {
        ReplacementRestore,
        BeforeReplacement,
        Feed,
        NoncontiguousFeed,
        EarlyRestore,
        LateLast,
        EarlyFeed,
        MismatchedOffset,
        MismatchedHistory,
        MarkerGap,
    }

    fn reconnect_after_resume_break(name: &str, interruption: ResumeBreak) {
        let (send_more, more) = channel();
        let (disconnect, disconnected) = channel();
        let (restoring, restore_started) = channel();
        let (release_feed, feed_gate) = channel();
        let (reopened, request) = channel();
        let (reading, decoder_started) = channel();
        let (pulled, pull_result) = channel();
        let mismatched = matches!(
            interruption,
            ResumeBreak::MismatchedOffset | ResumeBreak::MismatchedHistory
        );
        let early = matches!(
            interruption,
            ResumeBreak::EarlyRestore | ResumeBreak::LateLast | ResumeBreak::EarlyFeed
        );
        let server = serve(
            name,
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .view(move |socket, _| {
                let last = !mismatched && !early;
                send_binary(socket, slice_record(100, true, last, true, b"full"));
                if mismatched {
                    decoder_started.recv_timeout(WAIT).unwrap();
                    let offset = if interruption == ResumeBreak::MismatchedOffset { 101 } else { 100 };
                    send_binary(socket, slice_record(offset, false, true, interruption != ResumeBreak::MismatchedHistory, b"bad"));
                }
                more.recv_timeout(WAIT).unwrap();
                match interruption {
                    ResumeBreak::Feed => send_binary(socket, output_record(100, b"live")),
                    ResumeBreak::NoncontiguousFeed => send_binary(socket, output_record(105, b"live")),
                    ResumeBreak::MarkerGap => {
                        send(socket, r#"{"type":"marked","offset":105,"marker":{"type":"resize","cols":100,"rows":30}}"#);
                        send_binary(socket, output_record(100, b"x"));
                    }
                    ResumeBreak::ReplacementRestore | ResumeBreak::BeforeReplacement => {
                        send(socket, r#"{"type":"skipped","offset":100000,"from":100,"to":100000}"#);
                        if interruption == ResumeBreak::ReplacementRestore {
                            send_binary(socket, slice_record(100_000, true, false, false, b"partial"));
                        }
                    }
                    ResumeBreak::LateLast => send_binary(socket, slice_record(100, false, true, true, b"")),
                    ResumeBreak::EarlyRestore | ResumeBreak::EarlyFeed | ResumeBreak::MismatchedOffset | ResumeBreak::MismatchedHistory => {}
                }
                disconnected.recv_timeout(WAIT).unwrap();
                if !mismatched {
                    socket.close(None).unwrap();
                } else {
                    let _ = socket.close(None);
                }
            })
            .view(move |socket, _| {
                reopened.send(()).unwrap();
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(move |snapshot| {
            if snapshot.offset == 100_000 {
                assert_eq!(pull(snapshot, 7, 7), Ok((b"partial".to_vec(), false)));
                restoring.send(()).unwrap();
                assert_eq!(pull(snapshot, usize::MAX, 64), Err(()));
                Restored::Rejected
            } else if early {
                assert_eq!(pull(snapshot, 4, 4), Ok((b"full".to_vec(), false)));
                Restored::Ok
            } else if mismatched {
                assert_eq!(pull(snapshot, 4, 4), Ok((b"full".to_vec(), false)));
                reading.send(()).unwrap();
                let result = pull(snapshot, usize::MAX, 64);
                pulled.send(result.clone()).unwrap();
                if result.is_ok() {
                    Restored::Ok
                } else {
                    Restored::Rejected
                }
            } else {
                assert_eq!(pull(snapshot, usize::MAX, 64), Ok((b"full".to_vec(), true)));
                Restored::Ok
            }
        });
        if interruption == ResumeBreak::Feed {
            decoder.hold_first_feed(feed_gate);
        }
        let view = open_view(client, decoder, true);
        if !mismatched || pull_result.recv_timeout(WAIT).unwrap().is_ok() {
            assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        }
        if interruption == ResumeBreak::LateLast {
            assert_eq!(handle_of(view).view.resume_offset(), None);
        }
        let early_feed = if interruption == ResumeBreak::EarlyFeed {
            Some(handle_of(view).view.feed(view::Feed::Bytes {
                offset: 100,
                data: b"x".as_slice().into(),
            }))
        } else {
            None
        };
        send_more.send(()).unwrap();
        match interruption {
            ResumeBreak::LateLast => {
                until("the empty last slice makes the restore resumable", || {
                    handle_of(view).view.resume_offset() == Some(100)
                })
            }
            ResumeBreak::ReplacementRestore => restore_started.recv_timeout(WAIT).unwrap(),
            ResumeBreak::BeforeReplacement
            | ResumeBreak::EarlyRestore
            | ResumeBreak::EarlyFeed
            | ResumeBreak::MismatchedOffset
            | ResumeBreak::MismatchedHistory => {}
            ResumeBreak::MarkerGap => {
                assert_eq!(decoder.next_feed(), Fed::Resize(105, 100, 30));
                assert_eq!(decoder.next_feed(), Fed::Bytes(100, b"x".to_vec()));
                until("the feed following the marker finished", || {
                    handle_of(view).view.queued() == 0
                });
            }
            ResumeBreak::Feed => until("the feed callback entered", || {
                locked(&decoder.hold_first_feed).is_none()
            }),
            ResumeBreak::NoncontiguousFeed => {
                assert_eq!(decoder.next_feed(), Fed::Bytes(105, b"live".to_vec()));
                until("the noncontiguous feed finished", || {
                    handle_of(view).view.queued() == 0
                });
            }
        }
        disconnect.send(()).unwrap();
        let received = request.recv_timeout(WAIT);
        drop(release_feed);
        close_view(view);
        close(client);
        received.unwrap();
        if let Some(result) = early_feed {
            assert_eq!(result, Err("feed before the last snapshot slice"));
        }
        let views: Vec<_> = server
            .targets("GET")
            .into_iter()
            .filter(|target| target.starts_with("/panes/pane_1/view"))
            .collect();
        assert_eq!(views.len(), 2);
        let target = &views[1];
        assert_eq!(
            target.split_once("offset=").map(|(_, offset)| offset),
            (interruption == ResumeBreak::LateLast).then_some("100")
        );
    }

    #[test]
    fn resume_break_during_the_replacement_restore() {
        reconnect_after_resume_break("resume-replacement", ResumeBreak::ReplacementRestore);
    }

    #[test]
    fn resume_break_after_skip_before_the_first_slice() {
        reconnect_after_resume_break("resume-skip", ResumeBreak::BeforeReplacement);
    }

    #[test]
    fn resume_break_during_the_feed_callback() {
        reconnect_after_resume_break("resume-feed", ResumeBreak::Feed);
    }

    #[test]
    fn resume_break_after_noncontiguous_bytes() {
        reconnect_after_resume_break("resume-gap", ResumeBreak::NoncontiguousFeed);
    }

    #[test]
    fn resume_break_after_early_restore_ok() {
        reconnect_after_resume_break("resume-early", ResumeBreak::EarlyRestore);
    }

    #[test]
    fn resume_break_after_the_empty_last_slice() {
        reconnect_after_resume_break("resume-late-last", ResumeBreak::LateLast);
    }

    #[test]
    fn resume_break_on_feed_before_last_slice() {
        reconnect_after_resume_break("resume-early-feed", ResumeBreak::EarlyFeed);
    }

    #[test]
    fn resume_break_after_mismatched_slice() {
        reconnect_after_resume_break("resume-offset", ResumeBreak::MismatchedOffset);
        reconnect_after_resume_break("resume-history", ResumeBreak::MismatchedHistory);
    }

    #[test]
    fn resume_break_after_marker_gap() {
        reconnect_after_resume_break("resume-marker", ResumeBreak::MarkerGap);
    }

    #[test]
    fn a_reconnect_to_another_server_closes_the_views_and_reports_a_fresh_welcome() {
        let (server, drop_first) = reconnect_server("fresh", OTHER_INSTANCE);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(_, _, true)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|snapshot| {
            pull(snapshot, usize::MAX, 64).unwrap();
            Restored::Ok
        });
        let view = open_view(client, decoder, true);
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        decoder.expect_bytes(100, b"abcde");
        drop_first.send(()).unwrap();
        assert!(matches!(fixture.next(), Seen::Failed(Code::Closed, _)));
        let welcomed = fixture.next();
        assert!(
            matches!(&welcomed, Seen::Welcome(_, instance, true) if instance == OTHER_INSTANCE),
            "{welcomed:?}"
        );
        assert!(matches!(fixture.next(), Seen::Layout(2, ..)));
        assert_eq!(
            fixture.next(),
            Seen::Closed(Code::Closed, "the server restarted".to_owned())
        );
        // SAFETY: the handle is live and the input's pointer is valid for the call.
        let code = unsafe { ko_view_input(view, b"x".as_ptr(), 1) };
        assert_eq!(code, Code::Closed);
        assert_eq!(
            server
                .targets("GET")
                .iter()
                .filter(|t| t.contains("/view"))
                .count(),
            1
        );
        close(client);
        close_view(view);
    }

    fn pane_row(number: u64, status: Option<PaneStatus>) -> Listing {
        let row = Row {
            surface: ko_wire::protocol::Surface::Terminal { webview: None },
            id: format!("pane_{number}").parse().unwrap(),
            started: 0,
            pid: Some(100),
            command: vec!["/bin/sh".to_owned()],
            cwd: "/".to_owned(),
            title: String::new(),
            dead: None,
            foreground: None,
            status,
            progress: None,
            parent: None,
            close: Default::default(),
            fixed_title: None,
            close_confirm: Default::default(),
            inbox: false,
            runtime: None,
        };
        Listing {
            row,
            vars: Default::default(),
        }
    }

    fn failed_idle_status() -> PaneStatus {
        PaneStatus {
            kind: Live::Host {
                pane: ko_wire::protocol::Local::Terminal(Shell {
                    phase: Phase::Idle {
                        last: Some(CommandExit {
                            code: 1,
                            command: "false".to_owned(),
                            started_at: 90,
                            ended_at: 100,
                        }),
                    },
                    report: None,
                }),
            },
            program_status: ProgramStatus::default(),
            title: "zsh".to_owned(),
            message: None,
            progress: None,
            since: 0,
        }
    }

    #[test]
    fn the_model_buffer_carries_the_tree_the_titles_and_the_seen_marks_and_is_freed_once() {
        let rows = [pane_row(1, Some(failed_idle_status())), pane_row(2, None)];
        let server = serve(
            "model",
            client_script(move |socket, _| {
                send(socket, &welcome(INSTANCE, 1));
                send(socket, &layout_with(0, &rows));
                send(socket, r#"{"type":"selected"}"#);
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, 1, 1, 2)));
        let marks = |client| {
            let model = model_of(client);
            (
                model["panes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|pane| {
                        (
                            pane["id"].as_str().unwrap().to_owned(),
                            pane["label"].as_str().unwrap().to_owned(),
                            pane["mark"].as_str().unwrap().to_owned(),
                        )
                    })
                    .collect::<Vec<_>>(),
                model,
            )
        };
        let (panes, model) = marks(client);
        assert_eq!(
            panes,
            [
                ("pane_1".to_owned(), "zsh".to_owned(), "failed".to_owned()),
                ("pane_2".to_owned(), "sh".to_owned(), "none".to_owned()),
            ]
        );
        assert_eq!(
            model["outline"],
            json!([
                {"type": "session", "id": "session_1", "name": "s"},
                {"type": "pane", "id": "pane_1", "window": "window_1"},
                {"type": "pane", "id": "pane_2", "window": "window_1"},
            ])
        );
        assert_eq!(
            model["layout"]["layout"]["sessions"][0]["windows"][0]["cols"],
            80
        );

        let instance = string(INSTANCE);
        let observe = |instance: &CStr, panes: &[&CStr], attending: bool| {
            let pointers: Vec<*const c_char> = panes.iter().map(|pane| pane.as_ptr()).collect();
            // SAFETY: the client is live and the pointers are NUL-terminated strings.
            unsafe {
                ko_client_observe(
                    client,
                    instance.as_ptr(),
                    pointers.as_ptr(),
                    pointers.len(),
                    attending,
                )
            }
        };
        assert_eq!(
            observe(c"fedcba9876543210fedcba9876543210", &[c"pane_1"], true),
            Code::Ok
        );
        assert_eq!(
            marks(client).0[0].2,
            "failed",
            "attendance from an earlier instance sees nothing"
        );
        assert_eq!(observe(&instance, &[c"pane_1"], false), Code::Ok);
        assert_eq!(marks(client).0[0].2, "failed", "not attending sees nothing");
        assert_eq!(observe(&instance, &[c"pane_2"], true), Code::Ok);
        assert_eq!(
            marks(client).0[0].2,
            "failed",
            "a pane that is not shown stays unseen"
        );
        assert!(fixture.quiet().is_empty(), "no mark changed");
        assert_eq!(observe(&instance, &[c"pane_1", c"pane_2"], true), Code::Ok);
        assert_eq!(
            fixture.quiet(),
            [Seen::Model],
            "a changed mark is a model event"
        );
        assert_eq!(marks(client).0[0].2, "none");
        assert_eq!(observe(&instance, &[c"nonsense"], true), Code::Argument);
        assert_eq!(observe(c"nonsense", &[], true), Code::Argument);
        // SAFETY: the client and instance are valid; a null list with count 0 is allowed.
        let code =
            unsafe { ko_client_observe(client, instance.as_ptr(), std::ptr::null(), 0, true) };
        assert_eq!(code, Code::Ok);
        close(client);
    }

    fn focus_of(model: &Value) -> (Value, Value) {
        (
            model["layout"]["revision"].clone(),
            model["layout"]["layout"]["sessions"][0]["windows"][0]["focus"].clone(),
        )
    }

    #[test]
    fn a_focus_event_moves_the_focus_in_the_model_snapshot_and_keeps_the_layout_revision() {
        let (move_focus, moved) = channel::<()>();
        let server = serve(
            "focus",
            client_script(move |socket, _| {
                send(socket, &welcome(INSTANCE, 1));
                send(socket, &layout(4));
                send(socket, r#"{"type":"selected"}"#);
                let _ = moved.recv_timeout(WAIT);
                send(
                    socket,
                    r#"{"type":"focus","window":"window_1","pane":"pane_2"}"#,
                );
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert_eq!(fixture.next(), Seen::Layout(4, 1, 1, 2));
        assert_eq!(focus_of(&model_of(client)), (json!(4), json!("pane_1")));
        move_focus.send(()).unwrap();
        assert_eq!(fixture.next(), Seen::Layout(4, 1, 1, 2));
        assert_eq!(focus_of(&model_of(client)), (json!(4), json!("pane_2")));
        close(client);
    }

    #[test]
    fn a_unix_call_reaches_the_socket_while_the_client_link_is_down() {
        let server = serve(
            "unix-outage-call",
            client_script(|socket, _| {
                socket
                    .send(Message::text(
                        r#"{"type":"refused","message":"client link stopped"}"#,
                    ))
                    .unwrap();
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Failed(Code::Refused, _)));
        let answer = {
            let handle = super::client(client).unwrap();
            calls::call(&handle, |endpoint, id, cancel| {
                crate::wire::request(
                    endpoint,
                    (id, None),
                    &ko_wire::api::Route::Version {},
                    b"",
                    Some(cancel),
                )
                .map_err(calls::rejected)
            })
        };
        assert_eq!(answer, (Code::Ok, b"[]".to_vec()));
        assert!(server.targets("GET").contains(&"/version".to_owned()));
        close(client);
    }

    #[test]
    fn a_welcome_callback_can_report_windows_on_initial_join_and_reconnect() {
        let (release, gate) = channel();
        let (sent, requests) = channel();
        let first = sent.clone();
        let server = serve(
            "welcome-report",
            client_script(move |socket, _| {
                gate.recv_timeout(WAIT).unwrap();
                welcomed(socket);
                first.send(text_messages(socket, 1).remove(0)).unwrap();
                let _ = socket.close(None);
                let _ = socket.flush();
            })
            .client(move |socket, _| {
                welcomed(socket);
                sent.send(text_messages(socket, 1).remove(0)).unwrap();
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let (results, codes) = channel();
        *locked(&fixture.probe.welcome_reports) = Some(results);
        let client = fixture.connect_as(
            &server,
            Some(Greeting {
                selection: None,
                program: ClientProgram::Kido,
                device: "app".to_owned(),
                remote: false,
                webview: WebviewSupport::None,
                focused: false,
                sizing: protocol::Sizing::Windows {
                    viewport: protocol::Size(frame::Size::DEFAULT),
                    windows: protocol::WindowSizes::default(),
                },
            }),
            crate::wire::WATCHDOG,
        );
        release.send(()).unwrap();
        for _ in 0..2 {
            assert_eq!(codes.recv_timeout(WAIT).unwrap(), Code::Ok);
            let request: Value =
                serde_json::from_str(&requests.recv_timeout(WAIT).unwrap()).unwrap();
            assert_eq!(
                request["sizing"]["windows"],
                json!([{"window": "window_1", "size": {"cols": 91, "rows": 31}}])
            );
        }
        close(client);
    }

    #[test]
    fn hello_opening_failure_reaches_the_selected_callback() {
        let server = serve(
            "hello-open-failure",
            client_script(|socket, hello| {
                let hello: Value = serde_json::from_str(&hello).unwrap();
                assert_eq!(hello["selection"]["session"], "session_2");
                send(socket, &welcome(INSTANCE, 1));
                let mut announced: Value = serde_json::from_str(&layout(0)).unwrap();
                announced["layout"]["sessions"]
                    .as_array_mut()
                    .unwrap()
                    .push(
                        json!({"state":"closed","id":"session_2","name":"saved","windows":["w"]}),
                    );
                send(socket, &announced.to_string());
                send(
                    socket,
                    r#"{"type":"selected","error":{"kind":"io","message":"cannot start"}}"#,
                );
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect_as(
            &server,
            Some(Greeting {
                selection: Some(protocol::RememberedSelection {
                    id_space: INSTANCE.parse().unwrap(),
                    selection: Selection {
                        session: Some(ko_wire::ids::SessionId::new(2)),
                        ..Selection::default()
                    },
                }),
                program: ClientProgram::Kido,
                device: "app".to_owned(),
                remote: false,
                focused: false,
                webview: WebviewSupport::None,
                sizing: protocol::Sizing::Disabled,
            }),
            crate::wire::WATCHDOG,
        );
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let Seen::Selected(0, None, None, None, Some(error)) = fixture.next() else {
            panic!("hello failure missing");
        };
        assert_eq!(
            protocol::decode::<protocol::Error>(error.as_bytes()).unwrap(),
            protocol::Error::new(protocol::ErrorKind::Io, "cannot start")
        );
        close(client);
    }

    #[test]
    fn initial_hello_names_the_kept_session() {
        let (sent, received) = channel();
        let server = serve(
            "kept-session",
            client_script(move |socket, hello| {
                sent.send(hello).unwrap();
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect_as(
            &server,
            Some(Greeting {
                selection: Some(protocol::RememberedSelection {
                    id_space: "0123456789abcdef0123456789abcdef".parse().unwrap(),
                    selection: Selection {
                        session: Some("session_7".parse().unwrap()),
                        ..Selection::default()
                    },
                }),
                program: ClientProgram::Kido,
                device: "app".to_owned(),
                remote: false,
                webview: WebviewSupport::None,
                focused: false,
                sizing: protocol::Sizing::Disabled,
            }),
            crate::wire::WATCHDOG,
        );
        let hello: Value = serde_json::from_str(&received.recv_timeout(WAIT).unwrap()).unwrap();
        assert_eq!(hello["selection"]["session"], json!("session_7"));
        close(client);
    }

    #[test]
    fn selection_switch_size_and_focus_reach_the_server_and_a_reconnect_greets_with_the_latest() {
        let (sent, requests) = channel();
        let (greeted, hellos) = channel();
        let (drop_first, dropped) = channel::<()>();
        let first_hello = greeted.clone();
        let routes = client_script(move |socket, hello| {
            let _ = first_hello.send(hello);
            welcomed(socket);
            for message in text_messages(socket, 6) {
                let _ = sent.send(message);
            }
            send(
                socket,
                r#"{"type":"selected","request":4,"pane":"pane_2","window":"window_1","session":"session_1"}"#,
            );
            let _ = dropped.recv_timeout(WAIT);
            let _ = socket.close(None);
            let _ = socket.flush();
        })
        .client(move |socket, hello| {
            let _ = greeted.send(hello);
            welcomed(socket);
            wait_for_hangup(socket);
        });
        let server = serve("requests", routes);
        let fixture = Fixture::new();
        let client = fixture.connect_as(
            &server,
            Some(Greeting {
                selection: None,
                sizing: protocol::Sizing::Windows {
                    viewport: protocol::Size(frame::Size {
                        cols: frame::Dim::new(90).unwrap(),
                        rows: frame::Dim::new(28).unwrap(),
                        cell_px: None,
                    }),
                    windows: protocol::WindowSizes::default(),
                },
                focused: false,
                webview: WebviewSupport::None,
                program: ClientProgram::Kido,
                device: "window_7".to_owned(),
                remote: false,
            }),
            crate::wire::WATCHDOG,
        );
        let hello: Value = serde_json::from_str(&hellos.recv_timeout(WAIT).unwrap()).unwrap();
        assert_eq!(
            (
                &hello["type"],
                &hello["device"],
                &hello["focused"],
                &hello["sizing"]["type"],
                &hello["sizing"]["viewport"]
            ),
            (
                &json!("hello"),
                &json!("window_7"),
                &json!(false),
                &json!("windows"),
                &json!({"cols": 90, "rows": 28})
            )
        );
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let mut navigation_request = 0;
        let focus = |focused| {
            // SAFETY: the handle is live and not being closed.
            unsafe { ko_client_focus(client, focused) }
        };
        // SAFETY: the client is live, the strings are NUL-terminated and the request is writable.
        unsafe {
            assert_eq!(
                ko_client_select(
                    client,
                    SELECT_PANE,
                    c"pane_2".as_ptr(),
                    std::ptr::null_mut()
                ),
                Code::Argument
            );
            assert_eq!(
                ko_client_switch(client, 2, 1, std::ptr::null_mut()),
                Code::Argument
            );
            assert_eq!(
                ko_client_select(
                    client,
                    SELECT_PANE,
                    c"pane_2".as_ptr(),
                    &mut navigation_request
                ),
                Code::Ok
            );
            assert_eq!(
                ko_client_select(client, SELECT_WINDOW, c"window_1".as_ptr(), &mut 0),
                Code::Ok
            );
            assert_eq!(
                ko_client_select(client, SELECT_SESSION, c"session_1".as_ptr(), &mut 0),
                Code::Ok
            );
            assert_eq!(navigation_request, 1);
            assert_eq!(
                ko_client_switch(client, 2, 1, &mut navigation_request),
                Code::Ok
            );
            assert_eq!(navigation_request, 4);
            assert_eq!(
                ko_client_size(
                    client,
                    Size {
                        cols: 100,
                        rows: 30,
                        cell_width: 9,
                        cell_height: 18
                    },
                    std::ptr::null(),
                    0
                ),
                Code::Ok
            );
            assert_eq!(focus(true), Code::Ok);
            assert_eq!(
                ko_client_select(client, SELECT_PANE, c"nonsense".as_ptr(), &mut 0),
                Code::Argument
            );
            assert_eq!(
                ko_client_select(client, 9, c"pane_1".as_ptr(), &mut 0),
                Code::Argument
            );
            assert_eq!(ko_client_switch(client, 3, 1, &mut 0), Code::Argument);
            assert_eq!(
                ko_client_size(
                    client,
                    Size {
                        cols: 0,
                        rows: 30,
                        cell_width: 0,
                        cell_height: 0
                    },
                    std::ptr::null(),
                    0
                ),
                Code::Argument
            );
            assert_eq!(
                ko_client_size(
                    client,
                    Size {
                        cols: 100,
                        rows: 30,
                        cell_width: 9,
                        cell_height: 0
                    },
                    std::ptr::null(),
                    0
                ),
                Code::Argument
            );
            let viewport = Size {
                cols: 100,
                rows: 30,
                cell_width: 0,
                cell_height: 0,
            };
            let duplicate = [WindowSize {
                window: c"window_1".as_ptr(),
                size: viewport,
            }; 2];
            assert_eq!(
                ko_client_size(client, viewport, duplicate.as_ptr(), duplicate.len()),
                Code::Argument
            );
            let invalid = [WindowSize {
                window: c"bad".as_ptr(),
                size: viewport,
            }];
            assert_eq!(
                ko_client_size(client, viewport, invalid.as_ptr(), invalid.len()),
                Code::Argument
            );
            assert_eq!(
                ko_client_size(client, viewport, std::ptr::null(), 1),
                Code::Argument
            );
            let null = [WindowSize {
                window: std::ptr::null(),
                size: viewport,
            }];
            assert_eq!(
                ko_client_size(client, viewport, null.as_ptr(), null.len()),
                Code::Argument
            );
            let name = [0xffu8, 0];
            let utf8 = [WindowSize {
                window: name.as_ptr().cast(),
                size: viewport,
            }];
            assert_eq!(
                ko_client_size(client, viewport, utf8.as_ptr(), utf8.len()),
                Code::Argument
            );
            assert_eq!(
                ko_client_select(client, SELECT_PANE, c"pane_9".as_ptr(), &mut 0),
                Code::NotFound
            );
        }
        let received: Vec<String> = (0..6)
            .map(|_| requests.recv_timeout(WAIT).unwrap())
            .collect();
        assert_eq!(
            received,
            [
                r#"{"type":"select","request":1,"pane":"pane_2"}"#,
                r#"{"type":"select","request":2,"window":"window_1"}"#,
                r#"{"type":"select","request":3,"session":"session_1"}"#,
                r#"{"type":"switch","request":4,"over":"window","direction":"next"}"#,
                r#"{"type":"size","sizing":{"type":"windows","viewport":{"cols":100,"rows":30,"cell_px":{"width":9,"height":18}},"windows":[]}}"#,
                r#"{"type":"focused","focused":true}"#,
            ]
        );
        assert_eq!(
            fixture.next(),
            Seen::Selected(
                4,
                Some("session_1".to_owned()),
                Some("window_1".to_owned()),
                Some("pane_2".to_owned()),
                None
            )
        );
        let shared = Arc::clone(&super::client(client).unwrap().shared);
        assert!(locked(&shared.commands).reserve(8 << 20));
        let refused = focus(false);
        locked(&shared.commands).release(8 << 20);
        assert_eq!(refused, Code::Refused);
        drop_first.send(()).unwrap();
        let hello: Value = serde_json::from_str(&hellos.recv_timeout(WAIT).unwrap()).unwrap();
        assert_eq!(
            (
                hello["selection"]["session"].clone(),
                hello["focused"].clone(),
                hello["sizing"]["type"].clone(),
                hello["sizing"]["viewport"].clone()
            ),
            (
                json!("session_1"),
                json!(true),
                json!("windows"),
                json!({"cols": 100, "rows": 30, "cell_px": {"width": 9, "height": 18}})
            )
        );
        assert_eq!(hello["sizing"]["windows"], json!([]));
        close(client);
    }

    fn snapshot_json(revision: u64) -> String {
        format!(r#"{{"revision":{revision},"layout":{{"sessions":[]}}}}"#)
    }

    #[test]
    fn an_edit_is_applied_in_the_core_and_applied_again_to_the_newer_document_after_a_conflict() {
        let newer = r#"{"revision":5,"layout":{"sessions":[{"state":"open","id":"session_1","name":"s","vars":{},"windows":[{"id":"window_1","name":"w","vars":{},"cols":80,"rows":24,"focus":"pane_1","tree":{"split":"h","children":[{"pane":"pane_1","cols":40,"rows":24},{"pane":"pane_2","cols":39,"rows":24}]}},{"id":"window_7","name":"added","vars":{},"cols":80,"rows":24,"focus":"pane_8","tree":{"pane":"pane_8","cols":80,"rows":24}}],"floats":[]}]}}"#;
        let server = serve(
            "edit",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .plain(move |request| {
                if request.method != "PUT" {
                    return answer_empty(request);
                }
                let body = String::from_utf8_lossy(&request.body).into_owned();
                if body.contains(r#""name":"boom""#) {
                    Some((400, r#"{"kind":"invalid","message":"no"}"#.to_owned()))
                } else if body.starts_with(r#"{"revision":5,"#) {
                    Some((200, snapshot_json(6)))
                } else {
                    Some((409, newer.to_owned()))
                }
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let edit = |text: &str| {
            let mut out = empty_buffer();
            // SAFETY: the client is live, the edit is readable and out is writable.
            let code = unsafe { ko_client_edit(client, text.as_ptr(), text.len(), &mut out) };
            (code, out)
        };

        let (code, mut out) =
            edit(r#"{"type":"rename_window","window":"window_1","name":"edited"}"#);
        assert_eq!(code, Code::Ok);
        assert_eq!(
            serde_json::from_str::<Value>(
                // SAFETY: this core buffer remains allocated through this read.
                &unsafe { contents(&out) }
            )
            .unwrap(),
            json!({"snapshot": {"revision": 6, "layout": {"sessions": []}}})
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let bodies = server.bodies("PUT", "/layout");
        assert_eq!(bodies.len(), 2, "one conflict, one converged put");
        assert!(bodies[0].starts_with(r#"{"revision":0,"#) && !bodies[0].contains("added"));
        assert!(bodies[1].starts_with(r#"{"revision":5,"#) && bodies[1].contains("added"));
        assert!(
            bodies
                .iter()
                .all(|body| body.contains(r#""name":"edited""#))
        );

        let (code, mut out) = edit(r#"{"type":"rename_window","window":"window_9","name":"x"}"#);
        assert_eq!(
            (
                code,
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&out) }.as_str()
            ),
            (Code::NotFound, "window_9")
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let (code, mut out) =
            edit(r#"{"type":"dock","pane":"pane_1","target":"pane_1","edge":"left"}"#);
        assert_eq!(code, Code::Invalid);
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let (code, mut out) = edit(r#"{"type":"rename_window","window":"window_1","name":"boom"}"#);
        assert_eq!(
            (
                code,
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&out) }.as_str()
            ),
            (Code::Invalid, "no")
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let (code, _) = edit(r#"{"type":"nonsense"}"#);
        assert_eq!(code, Code::Argument);
        assert_eq!(
            server.bodies("PUT", "/layout").len(),
            3,
            "only the boom edit was sent"
        );
        close(client);
    }

    #[test]
    fn a_stale_layout_edit_is_a_conflict_with_the_newer_document_and_is_never_sent_again() {
        let taken = Arc::new(Mutex::new(Vec::<String>::new()));
        let kept = Arc::clone(&taken);
        let server = serve(
            "put",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .plain(move |request| {
                if request.method != "PUT" {
                    return answer_empty(request);
                }
                let body = String::from_utf8_lossy(&request.body).into_owned();
                if body.starts_with(r#"{"revision":5,"#) {
                    locked(&kept).push(body);
                    Some((200, snapshot_json(6)))
                } else if body.starts_with(r#"{"revision":9,"#) {
                    Some((400, r#"{"kind":"invalid","message":"no"}"#.to_owned()))
                } else {
                    Some((409, snapshot_json(5)))
                }
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let put = |document: &str| {
            let mut out = empty_buffer();
            // SAFETY: the client is live, the document is readable and out is writable.
            let code = unsafe {
                ko_client_put_layout(client, document.as_ptr(), document.len(), &mut out)
            };
            (code, out)
        };
        let window = r#"{"id":"window_1","name":"w","focus":"pane_2","tree":{"pane":"pane_1"}}"#;
        let edit = |revision: u32| {
            format!(
                r#"{{"revision":{revision},"layout":{{"sessions":[{{"id":"session_1","name":"s","windows":[{window}]}}]}}}}"#
            )
        };

        let (code, mut out) = put(&edit(4));
        assert_eq!(code, Code::Conflict);
        assert_eq!(
            serde_json::from_str::<Value>(
                // SAFETY: this core buffer remains allocated through this read.
                &unsafe { contents(&out) }
            )
            .unwrap(),
            json!({"revision": 5, "layout": {"sessions": []}}),
            "the buffer holds the newer document"
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        assert_eq!(server.bodies("PUT", "/layout").len(), 1, "no second try");
        assert!(locked(&taken).is_empty(), "the stale edit changed nothing");

        let (code, mut out) = put(&edit(5));
        assert_eq!(
            code,
            Code::Ok,
            "the caller applies its edit to the newer document"
        );
        assert_eq!(
            serde_json::from_str::<Value>(
                // SAFETY: this core buffer remains allocated through this read.
                &unsafe { contents(&out) }
            )
            .unwrap(),
            json!({"revision": 6, "layout": {"sessions": []}})
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let bodies = server.bodies("PUT", "/layout");
        assert_eq!(bodies.len(), 2);
        assert!(
            bodies.iter().all(|body| !body.contains("focus")),
            "a PUT carries no focus: {bodies:?}"
        );
        assert!(
            locked(&server.requests)
                .iter()
                .any(|request| request.method == "PUT"
                    && request.head.contains("Ko-Client: client_7"))
        );

        let (code, mut out) = put(&edit(9));
        assert_eq!(
            (
                code,
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&out) }.as_str()
            ),
            (Code::Invalid, "no")
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let (code, out) = put(r#"{"layout":{"sessions":[]}}"#);
        assert_eq!(
            (code, out.data.is_null()),
            (Code::Argument, true),
            "a document needs the revision it edits"
        );
        let (code, out) = put("not json");
        assert_eq!((code, out.data.is_null()), (Code::Argument, true));
        assert_eq!(server.bodies("PUT", "/layout").len(), 3);
        assert!(
            server
                .targets("GET")
                .iter()
                .all(|target| target != "/layout")
        );
        close(client);
    }

    #[test]
    fn prompts_go_to_the_server_as_written_and_come_back_verbatim() {
        let server = serve(
            "prompts",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .plain(move |request| match request.target.as_str() {
                "/prompt" if request.body.windows(5).any(|window| window == b"boom!") => Some((
                    500,
                    r#"{"kind":"io","message":"the paste was not written"}"#.to_owned(),
                )),
                "/prompt" if request.body.windows(5).any(|window| window == b"lost!") => {
                    Some((0, String::new()))
                }
                "/prompt" if request.body.windows(5).any(|window| window == b"nope!") => Some((
                    409,
                    r#"{"kind":"refused","message":"the agent is busy"}"#.to_owned(),
                )),
                "/prompt" if request.body.windows(5).any(|window| window == b"nada!") => Some((
                    400,
                    r#"{"kind":"invalid","message":"pane_3 is not a candidate"}"#.to_owned(),
                )),
                "/prompt" => Some((200, r#"{"via":"paste"}"#.to_owned())),
                "/panes/pane_3/messages" => Some((200, r#"{"state":"queued","seq":1}"#.to_owned())),
                target if target.starts_with("/prompt/resolve") => {
                    Some((200, format!(r#"[{{"asked":"{target}"}}]"#)))
                }
                _ => answer_empty(request),
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let prompt = |target: &CStr, text: &[u8]| {
            let mut out = empty_buffer();
            // SAFETY: the client is live, the strings are valid and out is writable.
            let code = unsafe {
                ko_client_prompt(
                    client,
                    c"pane_1".as_ptr(),
                    target.as_ptr(),
                    text.as_ptr(),
                    text.len(),
                    &mut out,
                )
            };
            (code, out)
        };
        {
            let mut out = empty_buffer();
            // SAFETY: the client is live, the caller is NUL-terminated and out is writable.
            let code = unsafe { ko_client_prompt_resolve(client, c"pane_1".as_ptr(), &mut out) };
            assert_eq!(
                (
                    code,
                    // SAFETY: this core buffer remains allocated through this read.
                    unsafe { contents(&out) }
                ),
                (
                    Code::Ok,
                    r#"[{"asked":"/prompt/resolve?from=pane_1"}]"#.to_owned()
                )
            );
            // SAFETY: out owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut out) };
        }
        // SAFETY: the client is live; the caller is no pane id.
        let code =
            unsafe { ko_client_prompt_resolve(client, c"window_1".as_ptr(), &mut empty_buffer()) };
        assert_eq!(code, Code::Argument);
        let (code, mut out) = prompt(c"pane_3/agents/kid", "hi\nthere \u{e9}".as_bytes());
        assert_eq!(
            (
                code,
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&out) }.as_str()
            ),
            (Code::Ok, r#"{"via":"paste"}"#)
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let bodies = server.bodies("POST", "/prompt");
        let sent: serde_json::Value = serde_json::from_str(&bodies[0]).unwrap();
        assert_eq!(
            (
                sent["from"].as_str(),
                sent["target"].clone(),
                sent["text"].as_str(),
                sent["id"].as_str().map(str::len)
            ),
            (
                Some("pane_1"),
                serde_json::json!({"pane":"pane_3","record":"agents/kid"}),
                Some("hi\nthere é"),
                Some(22)
            )
        );
        let heads: Vec<String> = server
            .heads("POST", "/prompt")
            .into_iter()
            .chain(server.heads("GET", "/prompt/resolve?from=pane_1"))
            .collect();
        assert!(heads.len() >= 2);
        assert!(
            heads.iter().all(|head| !head.contains("Ko-Pane")),
            "the prompt routes name their pane in the request, not as an identity"
        );
        let (code, mut out) = prompt(c"pane_3", b"boom!");
        assert_eq!(
            (
                code,
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&out) }.as_str()
            ),
            (Code::Unknown, "the paste was not written"),
            "a send that failed partway may have reached the agent"
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let (code, mut out) = prompt(c"pane_3", b"lost!");
        assert_eq!(
            code,
            Code::Unknown,
            "a send with no answer may have reached the agent"
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        for (text, expected, message) in [
            (&b"nope!"[..], Code::Refused, "the agent is busy"),
            (&b"nada!"[..], Code::Invalid, "pane_3 is not a candidate"),
        ] {
            let (code, mut out) = prompt(c"pane_3", text);
            assert_eq!(
                (
                    code,
                    // SAFETY: this core buffer remains allocated through this read.
                    unsafe { contents(&out) }.as_str()
                ),
                (expected, message)
            );
            // SAFETY: out owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut out) };
        }
        assert_eq!(prompt(c"pane_3", &[0xff, 0xfe]).0, Code::Argument);
        assert_eq!(prompt(c"nonsense", b"x").0, Code::Argument);
        assert_eq!(prompt(c"pane_3/bad id", b"x").0, Code::Argument);
        let mut out = empty_buffer();
        // SAFETY: the client is live, the strings are valid and out is writable.
        let code = unsafe {
            ko_client_close_record(client, c"pane_3".as_ptr(), c"agents/a".as_ptr(), &mut out)
        };
        assert_eq!(
            (
                code,
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&out) }.as_str()
            ),
            (Code::Ok, r#"{"state":"queued","seq":1}"#)
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        let sent = server.bodies("POST", "/panes/pane_3/messages");
        assert_eq!(sent.len(), 1);
        let body: serde_json::Value = serde_json::from_str(&sent[0]).unwrap();
        assert_eq!(
            (body["kind"].as_str(), body["text"].as_str()),
            (Some("close"), Some("agents/a"))
        );
        let mut out = empty_buffer();
        // SAFETY: the client is live, the strings are NUL-terminated and out is writable.
        let code =
            unsafe { ko_client_close_record(client, c"pane_3".as_ptr(), c"".as_ptr(), &mut out) };
        assert_eq!(code, Code::Ok);
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        // SAFETY: the client is live, the strings are NUL-terminated and out is writable.
        let code = unsafe {
            ko_client_close_record(client, c"pane_3".as_ptr(), c"a b".as_ptr(), &mut out)
        };
        assert_eq!(code, Code::Argument);
        let sent = server.bodies("POST", "/panes/pane_3/messages");
        assert_eq!(sent.len(), 2);
        let body: serde_json::Value = serde_json::from_str(&sent[1]).unwrap();
        assert_eq!(
            (body["kind"].as_str(), body["text"].as_str()),
            (Some("close"), Some(""))
        );
        // SAFETY: the null arguments are the point of this call.
        let nulls = unsafe {
            (
                ko_client_close_record(
                    std::ptr::null(),
                    c"pane_3".as_ptr(),
                    c"".as_ptr(),
                    &mut empty_buffer(),
                ),
                ko_client_close_record(
                    client,
                    c"pane_3".as_ptr(),
                    c"".as_ptr(),
                    std::ptr::null_mut(),
                ),
                ko_client_close_record(
                    client,
                    c"window_1".as_ptr(),
                    c"".as_ptr(),
                    &mut empty_buffer(),
                ),
                ko_client_close_record(
                    client,
                    c"pane_3".as_ptr(),
                    std::ptr::null(),
                    &mut empty_buffer(),
                ),
            )
        };
        assert_eq!(
            nulls,
            (
                Code::Argument,
                Code::Argument,
                Code::Argument,
                Code::Argument
            )
        );
        for (kind, id, expected) in [
            (1, c"pane_4", Code::Ok),
            (2, c"window_2", Code::Ok),
            (3, c"session_9", Code::Ok),
            (1, c"window_2", Code::Argument),
            (4, c"pane_4", Code::Argument),
        ] {
            let mut out = empty_buffer();
            // SAFETY: the client is live, the string is valid and out is writable.
            let code = unsafe { ko_client_delete(client, kind, id.as_ptr(), &mut out) };
            assert_eq!(code, expected);
            if expected == Code::Ok {
                // SAFETY: out owns a core allocation that is not freed yet.
                unsafe { freed_once(&mut out) };
            }
        }
        assert_eq!(
            server.targets("DELETE"),
            ["/panes/pane_4", "/windows/window_2", "/sessions/session_9"]
        );
        close(client);
    }

    fn mismatch_after_welcome(name: &str) -> (Server, Sender<()>) {
        let (disconnect, disconnected) = channel();
        let first = AtomicBool::new(true);
        let body = format!(
            r#"{{"protocol":"2.0","vt":"{}","build":"theirs"}}"#,
            protocol::version().vt
        );
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            disconnected.recv_timeout(WAIT).unwrap();
        })
        .view(|socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"one"));
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(socket, slice_record(20, true, true, true, b"two"));
            wait_for_hangup(socket);
        })
        .raw(move |request, stream| {
            if request.target != "/client" || first.swap(false, Ordering::SeqCst) {
                return false;
            }
            refuse_upgrade(stream, ko_wire::http::Status::UpgradeRequired);
            true
        })
        .plain(move |request| (request.target == "/version").then(|| (200, body.clone())));
        (serve(name, routes), disconnect)
    }

    #[test]
    fn a_mismatch_closes_every_view() {
        let (server, disconnect) = mismatch_after_welcome("mismatch-views");
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let decoders = [
            Decoder::new(|_| Restored::Ok),
            Decoder::new(|_| Restored::Ok),
        ];
        let first = open_view(client, decoders[0], true);
        let second = open_view_of(c"pane_2", client, decoders[1], true);
        for _ in 0..2 {
            assert!(matches!(fixture.next(), Seen::Restored(..)));
        }
        disconnect.send(()).unwrap();
        assert!(matches!(fixture.next(), Seen::Failed(..)));
        assert!(matches!(
            fixture.next(),
            Seen::Mismatch(Code::ProtocolMismatch, ..)
        ));
        let mut closed = [(); 2].map(|()| {
            let event = fixture.delivered();
            assert_eq!(
                event.seen,
                Seen::Closed(Code::ProtocolMismatch, "server version mismatch".to_owned())
            );
            event.closed_view.unwrap()
        });
        closed.sort_unstable();
        let mut expected = decoders.map(|decoder| std::ptr::from_ref(decoder).addr());
        expected.sort_unstable();
        assert_eq!(closed, expected);
        assert_eq!(fixture.quiet(), []);
        close_view(first);
        close_view(second);
        close(client);
    }

    #[test]
    fn a_view_opened_on_a_stopped_client_is_closed() {
        let (server, disconnect) = mismatch_after_welcome("stopped-open");
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        disconnect.send(()).unwrap();
        assert!(matches!(fixture.next(), Seen::Failed(..)));
        assert!(matches!(fixture.next(), Seen::Mismatch(..)));
        let view = open_view(client, Decoder::new(|_| Restored::Ok), true);
        let event = fixture.events.recv_timeout(Duration::from_secs(2));
        close_view(view);
        close(client);
        assert!(
            matches!(event, Ok(ref event) if event.seen == Seen::Closed(Code::Closed, "the client is stopped".to_owned())),
            "opening a view on a stopped client did not report a view close"
        );
    }

    #[test]
    fn another_protocol_or_terminal_revision_reports_one_mismatch_and_no_retry() {
        let ours = protocol::version();
        let versions = [
            (
                Code::ProtocolMismatch,
                format!("2.0\",\"vt\":\"{}", ours.vt),
            ),
            (
                Code::VtMismatch,
                format!("{}\",\"vt\":\"abc", ours.protocol),
            ),
        ];
        for (code, protocol_and_vt) in versions {
            let body = format!(r#"{{"protocol":"{protocol_and_vt}","build":"theirs"}}"#);
            let server = serve(
                "version-mismatch",
                Routes {
                    clients: Vec::new(),
                    views: Vec::new(),
                    plain: Arc::new(move |request| {
                        let head = request.head.to_ascii_lowercase();
                        match request.target.as_str() {
                            "/version"
                                if !head.contains("\r\nko-protocol:")
                                    && !head.contains("\r\nko-vt:") =>
                            {
                                Some((200, body.clone()))
                            }
                            _ => Some((426, String::new())),
                        }
                    }),
                    raw: None,
                    stall: None,
                },
            );
            let fixture = Fixture::new();
            let client = fixture.connect(&server);
            assert_eq!(
                fixture.next(),
                Seen::Mismatch(code, "theirs".to_owned(), ours.build.clone())
            );
            assert_eq!(fixture.quiet_for(Duration::from_millis(500)), []);
            assert_eq!(
                server
                    .targets("GET")
                    .iter()
                    .filter(|target| *target == "/version")
                    .count(),
                1
            );
            let mut out = empty_buffer();
            // SAFETY: the client is live and out is writable.
            assert_eq!(unsafe { ko_client_model(client, &mut out) }, Code::Closed);
            close(client);
        }
    }

    #[test]
    fn ko_client_launch_stops_and_names_its_version() {
        let dir = PathBuf::from(format!("/tmp/ko-ffi-launch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        #[cfg(target_os = "macos")]
        let job = crate::launch::JobGuard(&dir);
        let c_dir = CString::new(dir.as_os_str().as_bytes()).unwrap();
        let mut socket = empty_buffer();
        for (path, cwd) in [
            (c"\xff".as_ptr(), std::ptr::null()),
            (std::ptr::null(), c"\xff".as_ptr()),
        ] {
            // SAFETY: the byte strings are NUL-terminated and socket is writable.
            let code = unsafe {
                ko_client_launch(
                    c_dir.as_ptr(),
                    c"/nonexistent/ko".as_ptr(),
                    path,
                    cwd,
                    &mut socket,
                )
            };
            assert_eq!(code, Code::Argument);
        }
        // SAFETY: the strings are valid and socket is writable.
        let code = unsafe {
            ko_client_launch(
                c_dir.as_ptr(),
                c"/nonexistent/ko".as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                &mut socket,
            )
        };
        assert_eq!(code, Code::Io, "no executable, no server");
        assert!(
            // SAFETY: this core buffer remains allocated through this read.
            !unsafe { contents(&socket) }.is_empty()
        );
        // SAFETY: socket owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut socket) };

        let executable = dir.join("fake-ko");
        let recorded = dir.join("path");
        std::fs::write(
            &executable,
            format!(
                "#!/bin/sh\nprintf '%s\\n%s' \"$PATH\" \"$(pwd -P)\" > '{}'\n",
                recorded.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(
            &executable,
            std::os::unix::fs::PermissionsExt::from_mode(0o700),
        )
        .unwrap();
        let executable = CString::new(executable.as_os_str().as_bytes()).unwrap();
        // SAFETY: the strings are valid and socket is writable.
        let code = unsafe {
            ko_client_launch(
                c_dir.as_ptr(),
                executable.as_ptr(),
                c"/login/bin:/usr/bin".as_ptr(),
                c"/tmp".as_ptr(),
                &mut socket,
            )
        };
        assert_eq!(code, Code::Io);
        assert_eq!(
            std::fs::read_to_string(recorded).unwrap(),
            format!(
                "/login/bin:/usr/bin\n{}",
                std::fs::canonicalize("/tmp").unwrap().display()
            )
        );
        // SAFETY: socket owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut socket) };

        let listener = UnixListener::bind(dir.join("socket")).unwrap();
        // SAFETY: as above.
        let code = unsafe {
            ko_client_launch(
                c_dir.as_ptr(),
                c"/nonexistent/ko".as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                &mut socket,
            )
        };
        assert_eq!(
            (
                code,
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&socket) }
            ),
            (Code::Ok, dir.join("socket").display().to_string()),
            "a live server is reused"
        );
        // SAFETY: socket owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut socket) };
        drop(listener);
        #[cfg(target_os = "macos")]
        drop(job);
        let _ = std::fs::remove_dir_all(&dir);

        let mut error = empty_buffer();
        // SAFETY: the string is valid and error is writable.
        let code = unsafe { ko_client_stop_server(c_dir.as_ptr(), &mut error) };
        assert_eq!(code, Code::Io, "no directory, no server");
        assert!(
            // SAFETY: this core buffer remains allocated through this read.
            !unsafe { contents(&error) }.is_empty()
        );
        // SAFETY: error owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut error) };

        let mut version = VersionInfo {
            protocol: std::ptr::null(),
            vt: std::ptr::null(),
            build: std::ptr::null(),
        };
        // SAFETY: version is writable.
        assert_eq!(unsafe { ko_client_version(&mut version) }, Code::Ok);
        let ours = protocol::version();
        assert_eq!(
            (
                // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                unsafe { owned(version.protocol) },
                // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                unsafe { owned(version.vt) },
                // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
                unsafe { owned(version.build) }
            ),
            (ours.protocol, ours.vt, ours.build)
        );
    }

    #[test]
    fn a_probe_reports_the_servers_version_and_how_a_forward_leads_nowhere() {
        let ours = protocol::version();
        let answering = |name: &str, body: String| {
            serve(
                name,
                Routes {
                    clients: Vec::new(),
                    views: Vec::new(),
                    plain: Arc::new(move |request| match request.target.as_str() {
                        "/version" => Some((200, body.clone())),
                        _ => Some((404, String::new())),
                    }),
                    raw: None,
                    stall: None,
                },
            )
        };
        let probe = |socket: Vec<u8>| {
            let socket = CString::new(socket).unwrap();
            let mut out = empty_buffer();
            // SAFETY: the string is valid and out is writable.
            let code = unsafe { ko_client_probe(&unix_endpoint(socket.as_ptr()), 5_000, &mut out) };
            // SAFETY: this core buffer remains allocated through this read.
            let text = unsafe { contents(&out) };
            // SAFETY: out owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut out) };
            (code, text)
        };
        let theirs = [
            (
                Code::Ok,
                format!(
                    r#"{{"protocol":"{}","vt":"{}","build":"b"}}"#,
                    ours.protocol, ours.vt
                ),
            ),
            (
                Code::ProtocolMismatch,
                format!(r#"{{"protocol":"2.0","vt":"{}","build":"b"}}"#, ours.vt),
            ),
            (
                Code::VtMismatch,
                format!(
                    r#"{{"protocol":"{}","vt":"abc","build":"b"}}"#,
                    ours.protocol
                ),
            ),
        ];
        for (code, body) in theirs {
            let server = answering("probe", body.clone());
            assert_eq!(probe(server.socket()), (code, body));
        }

        let server = answering("probe-garbage", "not a version".to_owned());
        assert_eq!(probe(server.socket()).0, Code::Protocol);

        let dir = PathBuf::from(format!("/tmp/ko-ffi-probe-none-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("socket").as_os_str().as_bytes().to_vec();
        assert_eq!(probe(socket.clone()).0, Code::NoServer, "no socket file");

        let listener = UnixListener::bind(dir.join("socket")).unwrap();
        let hangup = std::thread::spawn(move || drop(listener.accept()));
        assert_eq!(
            probe(socket).0,
            Code::Closed,
            "a listener that closes at once"
        );
        hangup.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_remote_classifiers_name_each_failure_of_the_ssh_steps() {
        let classify = |status: c_int, signaled: bool, stdout: &[u8], stderr: &[u8]| {
            let run = SshRun {
                status,
                signaled,
                stdout_data: stdout.as_ptr(),
                stdout_len: stdout.len(),
                stderr_data: stderr.as_ptr(),
                stderr_len: stderr.len(),
            };
            let mut out = empty_buffer();
            // SAFETY: the string and the run are valid and out is writable.
            let code = unsafe { ko_remote_socket(c"box".as_ptr(), &run, &mut out) };
            // SAFETY: this core buffer remains allocated through this read.
            let text = unsafe { contents(&out) };
            // SAFETY: out owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut out) };
            (code, text)
        };
        assert_eq!(
            classify(0, false, b"/home/u/.local/state/ko/socket\n", b""),
            (Code::Ok, "/home/u/.local/state/ko/socket".to_owned())
        );
        assert_eq!(
            classify(0, false, b"welcome!\n", b"").0,
            Code::Invalid,
            "a shell that prints on start"
        );
        assert_eq!(
            classify(127, false, b"", b"sh: ko: not found"),
            (
                Code::NotFound,
                "ko is not on the PATH of non-interactive ssh commands on box; put the line that adds it to PATH (for Homebrew: eval \"$(brew shellenv)\" with brew's full path) in ~/.bashrc before its non-interactive return, or in ~/.zshenv".to_owned()
            )
        );
        assert_eq!(
            classify(255, false, b"", b"Permission denied\n"),
            (Code::Io, "Permission denied".to_owned())
        );
        assert_eq!(classify(1, false, b"", b"boom").0, Code::Invalid);
        assert_eq!(classify(9, true, b"", b"").0, Code::Invalid);

        let unreachable = |answers: bool| {
            let mut out = empty_buffer();
            // SAFETY: the string is valid and out is writable.
            let code = unsafe { ko_remote_unreachable(c"box".as_ptr(), answers, &mut out) };
            // SAFETY: this core buffer remains allocated through this read.
            let text = unsafe { contents(&out) };
            // SAFETY: out owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut out) };
            (code, text)
        };
        assert_eq!(
            unreachable(true),
            (
                Code::Refused,
                "box refuses unix-socket forwarding, and ko needs it (sshd AllowStreamLocalForwarding)".to_owned()
            )
        );
        assert_eq!(
            unreachable(false),
            (
                Code::NoServer,
                "the ko server on box did not answer through the forward; reconnect".to_owned()
            )
        );
    }

    fn config_dir(name: &str) -> PathBuf {
        let dir = PathBuf::from(format!("/tmp/ko-ffi-config-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn c_string(path: &Path) -> CString {
        CString::new(path.as_os_str().as_bytes()).unwrap()
    }

    fn load(path: &Path) -> (Code, Value) {
        let mut out = empty_buffer();
        // SAFETY: the string is valid and out is writable.
        let code = unsafe { ko_config_load(c_string(path).as_ptr(), &mut out) };
        let value = serde_json::from_str(
            // SAFETY: this core buffer remains allocated through this read.
            &unsafe { contents(&out) },
        )
        .unwrap();
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        (code, value)
    }

    fn set_theme(path: &Path, light: &CStr, dark: &CStr) -> (Code, Value) {
        let mut out = empty_buffer();
        // SAFETY: the strings are valid and out is writable.
        let code = unsafe {
            ko_config_set_theme(
                c_string(path).as_ptr(),
                light.as_ptr(),
                dark.as_ptr(),
                &mut out,
            )
        };
        let value = serde_json::from_str(
            // SAFETY: this core buffer remains allocated through this read.
            &unsafe { contents(&out) },
        )
        .unwrap();
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
        (code, value)
    }

    #[test]
    fn config_defaults_returns_the_path_and_config_without_reading_a_file() {
        let mut out = empty_buffer();
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_config_defaults(&mut out) },
            Code::Ok
        );
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_config_defaults(std::ptr::null_mut()) },
            Code::Argument
        );

        let value: Value = serde_json::from_str(
            // SAFETY: this core buffer remains allocated through this read.
            &unsafe { contents(&out) },
        )
        .unwrap();
        assert!(Path::new(value["path"].as_str().unwrap()).ends_with("ko/config.yaml"));
        assert_eq!(
            value["config"],
            serde_json::to_value(ko_config::config::AppConfig::default()).unwrap()
        );
        // SAFETY: out owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut out) };
    }

    #[test]
    fn a_config_load_gives_the_decoded_file_with_defaults_or_the_error_with_its_place() {
        let dir = config_dir("load");
        let file = dir.join("config.yaml");

        let (code, value) = load(&file);
        assert_eq!(code, Code::Ok);
        assert_eq!(value["config"]["app"]["font"]["size"], json!(13.0));
        assert_eq!(
            value["config"]["app"]["theme"],
            json!({"light": "kido-light", "dark": "kido-dark"})
        );
        assert_eq!(value["config"].as_object().unwrap().len(), 1);

        std::fs::write(
            &file,
            "app:\n  font: {size: 16, family: Menlo}\nserver: [junk]\nruntimes: invalid\n",
        )
        .unwrap();
        let (code, value) = load(&file);
        assert_eq!(code, Code::Ok);
        assert_eq!(
            value["config"]["app"]["font"],
            json!({"family": "Menlo", "size": 16.0, "features": [], "thicken": false, "line_height": 0.0, "style": {}, "blending": "linear"})
        );
        assert_eq!(value["config"].as_object().unwrap().len(), 1);

        std::fs::write(&file, "app:\n  font: {size: 3}\n").unwrap();
        let (code, value) = load(&file);
        assert_eq!(code, Code::Invalid);
        assert_eq!(
            value,
            json!({"error": {"line": 2, "column": 16, "message": "app: font: size: 3 is not at least 4 and at most 72"}})
        );

        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        let (code, value) = load(&file);
        assert_eq!(code, Code::Io);
        assert!(
            value["error"]["message"]
                .as_str()
                .is_some_and(|text| text.starts_with(file.to_str().unwrap()))
                && value["error"]
                    .as_object()
                    .is_some_and(|error| error.len() == 1),
            "{value}"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_config_set_theme_writes_the_pair_or_says_why_not() {
        let dir = config_dir("theme");
        let file = dir.join("ko/config.yaml");
        let (code, value) = set_theme(&file, c"A", c"B");
        assert_eq!((code, value), (Code::Ok, json!({"written": true})));
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "app:\n  theme:\n    light: \"A\"\n    dark: \"B\"\n"
        );
        assert_eq!(
            set_theme(&file, c"A", c"B"),
            (Code::Ok, json!({"written": false}))
        );
        assert_eq!(
            load(&file).1["config"]["app"]["theme"],
            json!({"light": "A", "dark": "B"})
        );

        let (code, value) = set_theme(&file, c"a/b", c"B");
        assert_eq!(code, Code::Argument);
        assert!(
            value["error"]["message"]
                .as_str()
                .is_some_and(|text| text.starts_with("\"a/b\" is not a theme name")),
            "{value}"
        );

        std::fs::write(&file, "app: {theme: x}\n").unwrap();
        let (code, value) = set_theme(&file, c"A", c"B");
        assert_eq!(code, Code::Invalid);
        assert_eq!(value["error"]["message"], json!("duplicate key \"app\""));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "app: {theme: x}\n");

        std::fs::write(&file, "app: [\n").unwrap();
        assert_eq!(set_theme(&file, c"A", c"B").0, Code::Invalid);

        std::fs::write(&file, "# mine\n").unwrap();
        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o444))
            .unwrap();
        let (code, value) = set_theme(&file, c"A", c"B");
        assert_eq!(code, Code::Io);
        assert_eq!(value, json!({"error": {"message": "permission denied"}}));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn config_calls_refuse_a_bad_argument_and_empty_the_out_buffer() {
        let bad = CString::new(vec![0xff]).unwrap();
        let sentinel = || Buffer {
            data: std::ptr::dangling_mut(),
            len: 3,
            cap: 3,
        };
        let emptied = |out: &Buffer| out.data.is_null() && (out.len, out.cap) == (0, 0);
        let mut out = sentinel();
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_config_load(bad.as_ptr(), &mut out) },
            Code::Argument
        );
        assert!(emptied(&out));
        out = sentinel();
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_config_load(std::ptr::null(), &mut out) },
            Code::Argument
        );
        assert!(emptied(&out));
        out = sentinel();
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_config_load(c"/x".as_ptr(), std::ptr::null_mut()) },
            Code::Argument
        );
        let set = |light: *const c_char, out: &mut Buffer| {
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_config_set_theme(c"/x".as_ptr(), light, c"B".as_ptr(), out) }
        };
        assert_eq!(set(bad.as_ptr(), &mut out), Code::Argument);
        assert!(emptied(&out));
        out = sentinel();
        assert_eq!(set(std::ptr::null(), &mut out), Code::Argument);
        assert!(emptied(&out));
    }

    fn unix_endpoint(socket: *const c_char) -> identity::Endpoint {
        identity::Endpoint {
            kind: 1,
            socket,
            host: std::ptr::null(),
            port: 0,
            identity: std::ptr::null(),
        }
    }

    #[test]
    fn bad_arguments_return_a_code_and_leave_the_out_pointer_null() {
        let fixture = Fixture::new();
        let user = std::ptr::from_ref(fixture.probe).cast_mut().cast();
        let path = c"/tmp/ko-ffi-none/socket";
        let connect = |socket: *const c_char,
                       queue: *mut c_void,
                       callback: Option<Callback>,
                       out: *mut *mut Client| {
            // SAFETY: each argument is null or valid; the call rejects null ones.
            unsafe {
                ko_client_connect(
                    &unix_endpoint(socket),
                    queue,
                    callback,
                    user,
                    std::ptr::null(),
                    out,
                )
            }
        };
        let mut out = std::ptr::dangling_mut::<Client>();
        let cases = [
            connect(std::ptr::null(), fixture.queue.0, Some(record), &mut out),
            connect(c"".as_ptr(), fixture.queue.0, Some(record), &mut out),
            connect(path.as_ptr(), std::ptr::null_mut(), Some(record), &mut out),
            connect(path.as_ptr(), fixture.queue.0, None, &mut out),
        ];
        assert_eq!(cases, [Code::Argument; 4]);
        assert!(out.is_null());
        assert_eq!(
            connect(
                path.as_ptr(),
                fixture.queue.0,
                Some(record),
                std::ptr::null_mut()
            ),
            Code::Argument
        );
        let valid = HelloIn {
            cols: 80,
            rows: 24,
            focused: false,
            sizes_windows: false,
            remote: false,
            program: 1,
            webview: 0,
            device: std::ptr::null(),
            selection: std::ptr::null(),
            seen: std::ptr::null(),
        };
        for hello in [
            HelloIn { cols: 0, ..valid },
            HelloIn {
                program: 0,
                ..valid
            },
            HelloIn {
                program: 3,
                ..valid
            },
            HelloIn {
                webview: 3,
                ..valid
            },
            HelloIn {
                seen: std::ptr::dangling(),
                ..valid
            },
        ] {
            // SAFETY: the socket, the queue and the hello are valid, and out is writable.
            let code = unsafe {
                ko_client_connect(
                    &unix_endpoint(path.as_ptr()),
                    fixture.queue.0,
                    Some(record),
                    user,
                    &hello,
                    &mut out,
                )
            };
            assert_eq!((code, out.is_null()), (Code::Argument, true), "{hello:?}");
        }
        // SAFETY: null handles are refused by every call below.
        unsafe {
            assert_eq!(ko_client_close(std::ptr::null_mut()), Code::Argument);
            assert_eq!(
                ko_client_model(std::ptr::null(), &mut empty_buffer()),
                Code::Argument
            );
            assert_eq!(
                ko_client_select(std::ptr::null(), 3, c"pane_1".as_ptr(), &mut 0),
                Code::Argument
            );
            assert_eq!(
                ko_client_switch(std::ptr::null(), 1, 1, &mut 0),
                Code::Argument
            );
            assert_eq!(
                ko_client_size(
                    std::ptr::null(),
                    Size {
                        cols: 1,
                        rows: 1,
                        cell_width: 0,
                        cell_height: 0
                    },
                    std::ptr::null(),
                    0
                ),
                Code::Argument
            );
            assert_eq!(ko_client_focus(std::ptr::null(), true), Code::Argument);
            assert_eq!(
                ko_client_observe(
                    std::ptr::null(),
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                    true
                ),
                Code::Argument
            );
            assert_eq!(
                ko_client_put_layout(std::ptr::null(), b"{}".as_ptr(), 2, &mut empty_buffer()),
                Code::Argument
            );
            assert_eq!(
                ko_client_prompt_resolve(std::ptr::null(), c"pane_1".as_ptr(), &mut empty_buffer(),),
                Code::Argument
            );
            assert_eq!(
                ko_client_prompt(
                    std::ptr::null(),
                    c"pane_1".as_ptr(),
                    c"pane_2".as_ptr(),
                    b"x".as_ptr(),
                    1,
                    &mut empty_buffer(),
                ),
                Code::Argument
            );
            assert_eq!(ko_view_close(std::ptr::null_mut()), Code::Argument);
            assert_eq!(ko_view_resync(std::ptr::null(), true), Code::Argument);
            assert_eq!(
                ko_view_input(std::ptr::null(), std::ptr::null(), 0),
                Code::Argument
            );
        }
        let (server, _fixture, client) = ready_session("arguments");
        let mut view = std::ptr::dangling_mut::<ViewHandle>();
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe {
                ko_view_open(
                    client,
                    c"pane_1".as_ptr(),
                    true,
                    None,
                    Some(feed),
                    std::ptr::null_mut(),
                    &mut view,
                )
            },
            Code::Argument
        );
        assert!(view.is_null());
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe {
                ko_view_open(
                    client,
                    c"pane_1".as_ptr(),
                    true,
                    Some(restore),
                    None,
                    std::ptr::null_mut(),
                    &mut view,
                )
            },
            Code::Argument
        );
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe {
                ko_view_open(
                    client,
                    c"nonsense".as_ptr(),
                    true,
                    Some(restore),
                    Some(feed),
                    std::ptr::null_mut(),
                    &mut view,
                )
            },
            Code::Argument
        );
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe {
                ko_view_open(
                    client,
                    std::ptr::null(),
                    true,
                    Some(restore),
                    Some(feed),
                    std::ptr::null_mut(),
                    &mut view,
                )
            },
            Code::Argument
        );
        {
            let connected = super::client(client).unwrap();
            let mut row = pane_row(1, None).row;
            row.surface = ko_wire::protocol::Surface::Page {
                serving: true,
                page: ko_wire::protocol::webview::Page {
                    path: "/".to_owned().try_into().unwrap(),
                },
            };
            locked(&connected.shared.model)
                .as_mut()
                .unwrap()
                .panes
                .push(crate::model::Pane {
                    row,
                    vars: Default::default(),
                });
        }
        for (out, expected) in [
            (std::ptr::null_mut(), Code::Argument),
            (std::ptr::from_mut(&mut view), Code::Refused),
        ] {
            assert_eq!(
                // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
                unsafe {
                    ko_view_open(
                        client,
                        c"pane_1".as_ptr(),
                        true,
                        Some(restore),
                        Some(feed),
                        std::ptr::null_mut(),
                        out,
                    )
                },
                expected
            );
        }
        assert!(view.is_null());
        {
            let connected = super::client(client).unwrap();
            assert!(locked(&connected.shared.decoders).is_empty());
        }

        assert!(
            server
                .targets("GET")
                .iter()
                .all(|target| !target.contains("/view"))
        );
        close(client);
    }

    #[test]
    fn every_code_has_its_own_static_message() {
        let messages: Vec<String> = (0..=17)
            .map(|code| {
                // SAFETY: the function returns a static NUL-terminated string.
                unsafe { CStr::from_ptr(ko_code_message(code)) }
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        let mut unique = messages.clone();
        unique.sort();
        unique.dedup();
        assert_eq!((unique.len(), messages[17].as_str()), (18, "unknown code"));
    }

    fn logged(log: &Arc<Mutex<Vec<String>>>, line: impl Into<String>) {
        locked(log).push(line.into());
    }

    fn until(what: &str, condition: impl Fn() -> bool) {
        let deadline = Instant::now() + WAIT;
        while !condition() {
            assert!(Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn a_big_snapshot_streams_to_the_views_decoder_thread_and_the_core_never_holds_it_whole() {
        const TOTAL: usize = 8 << 20;
        const SLICE: usize = 512 << 10;
        let (asked, resync) = channel::<String>();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            let mut sent = 0;
            while sent < TOTAL {
                let count = SLICE.min(TOTAL - sent);
                let record = slice_record(1000, sent == 0, sent + count == TOTAL, true, &pattern(sent, count));
                send_binary(socket, record);
                sent += count;
            }
            send_binary(socket, output_record(1000, b"tail"));
            send(socket, r#"{"type":"marked","offset":1004,"marker":{"type":"resize","cols":100,"rows":30}}"#);
            send(socket, r#"{"type":"marked","offset":1004,"marker":{"type":"dead","at":5}}"#);
            let _ = asked.send(text_messages(socket, 1).concat());
            send_binary(socket, slice_record(2000, true, true, false, b"screen"));
            wait_for_hangup(socket);
        });
        let server = serve("stream", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let log = Arc::new(Mutex::new(Vec::new()));
        let notes = Arc::clone(&log);
        let (engaged_tx, engaged) = channel();
        let (proceed_tx, proceed) = channel::<()>();
        let mut calls = 0;
        let decoder = Decoder::new(move |snapshot| {
            calls += 1;
            let (history, generation, offset) =
                (snapshot.history, snapshot.generation, snapshot.offset);
            let mut position = 0;
            let mut intact = true;
            loop {
                let Ok((bytes, ended)) = pull(snapshot, 64 << 10, 64 << 10) else {
                    return Restored::Rejected;
                };
                intact &= bytes
                    == if calls == 1 {
                        pattern(position, bytes.len())
                    } else {
                        b"screen"[position..position + bytes.len()].to_vec()
                    };
                position += bytes.len();
                if ended {
                    break;
                }
                if calls == 1 && position == 64 << 10 {
                    let _ = engaged_tx.send(());
                    let _ = proceed.recv_timeout(WAIT);
                }
            }
            logged(
                &notes,
                format!(
                    "{calls}: history {history} generation {generation} offset {offset} read {position} intact {intact}"
                ),
            );
            Restored::Ok
        });
        let view = open_view(client, decoder, true);
        engaged.recv_timeout(WAIT).unwrap();
        until("the core stops reading a snapshot nobody reads", || {
            handle_of(view).view.paused()
        });
        proceed_tx.send(()).unwrap();
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        assert_eq!(decoder.next_feed(), Fed::Bytes(1000, b"tail".to_vec()));
        assert_eq!(decoder.next_feed(), Fed::Resize(1004, 100, 30));
        assert_eq!(decoder.next_feed(), Fed::Dead(1004));
        let peak = handle_of(view).view.peak();
        assert!(
            peak > 0 && peak <= 4 * (1 << 20) + SLICE && peak < TOTAL,
            "peak {peak} of {TOTAL}"
        );
        // SAFETY: the view is live.
        assert_eq!(unsafe { ko_view_resync(view, false) }, Code::Ok);
        assert_eq!(
            resync.recv_timeout(WAIT).unwrap(),
            r#"{"type":"resync","history":"none","images":"none"}"#
        );
        assert_eq!(fixture.next(), Seen::Restored(2, Restored::Ok));
        assert_eq!(
            *locked(&log),
            [
                format!("1: history true generation 1 offset 1000 read {TOTAL} intact true"),
                "2: history false generation 2 offset 2000 read 6 intact true".to_owned(),
            ]
        );
        let threads = decoder.ran_on();
        let io_thread = std::thread::current().id();
        assert_eq!(threads.len(), 2);
        assert_eq!(threads[0], threads[1], "one decoder thread for the view");
        assert_eq!(threads[0].1.as_deref(), Some("ko-view-decoder"));
        assert_ne!(threads[0].0, io_thread, "not the test's thread");
        assert!(
            locked(&decoder.fed_on)
                .iter()
                .all(|name| name.as_deref() == Some("ko-view-decoder")),
            "bytes and markers go to the surface on the decoder thread"
        );
        close_view(view);
        close(client);
    }

    #[test]
    fn commands_refuse_an_oversized_input() {
        let server = serve(
            "command-limit",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let handle = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        let code = request(
            &client(handle).unwrap(),
            Command::View(
                0,
                protocol::ViewRequest::Input {
                    input: Input::Text {
                        data: Text(vec![b'x'; 8 << 20]),
                    },
                },
            ),
        );
        close(handle);
        assert_eq!(code, Code::Refused);
    }

    #[test]
    fn explicit_cancel_suppresses_the_reserved_overflow_failure() {
        let (entered, blocked) = channel();
        let (release, gate) = channel();
        let gate = Mutex::new(gate);
        let fixture = Fixture::on_welcome(move |_| {
            entered.send(()).unwrap();
            locked(&gate).recv_timeout(WAIT).unwrap();
        });
        let server = serve(
            "cancel-overflow",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        let handle = fixture.connect(&server);
        blocked.recv_timeout(WAIT).unwrap();
        let shared = Arc::clone(&client(handle).unwrap().shared);
        for _ in 0..1030 {
            post(
                &shared,
                Posted::Layout(Layout {
                    revision: 1,
                    sessions: 0,
                    windows: 0,
                    panes: 0,
                }),
            );
        }
        assert!(shared.cancel.is_set());
        let _ = ko_client_cancel(handle);
        release.send(()).unwrap();
        let pending: Vec<_> = fixture
            .quiet()
            .into_iter()
            .filter(|event| !matches!(event, Seen::Welcome(..)))
            .take(1)
            .collect();
        close(handle);
        assert_eq!(pending, []);
    }

    #[test]
    fn post_overflow_reports_one_failure_and_stops() {
        let (entered, blocked) = channel();
        let (release, gate) = channel();
        let gate = Mutex::new(gate);
        let fixture = Fixture::on_welcome(move |_| {
            entered.send(()).unwrap();
            locked(&gate).recv_timeout(WAIT).unwrap();
        });
        let server = serve(
            "post-limit",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
        );
        let handle = fixture.connect(&server);
        blocked.recv_timeout(WAIT).unwrap();
        let shared = Arc::clone(&client(handle).unwrap().shared);
        for _ in 0..1030 {
            post(
                &shared,
                Posted::Layout(Layout {
                    revision: 1,
                    sessions: 0,
                    windows: 0,
                    panes: 0,
                }),
            );
        }
        release.send(()).unwrap();
        let failures: Vec<_> = fixture
            .quiet()
            .into_iter()
            .filter_map(|seen| match seen {
                Seen::Failed(code, _) => Some(code),
                _ => None,
            })
            .collect();
        let stopped = shared.cancel.is_set();
        close(handle);
        assert_eq!(failures, [Code::Refused]);
        assert!(stopped);
    }

    #[test]
    fn stalled_view_pauses_for_markers() {
        let server = serve(
            "marker-limit",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .view(|socket, _| wait_for_hangup(socket)),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|_| Restored::Ok);
        let (release, gate) = channel();
        decoder.hold_first_feed(gate);
        let handle = open_view(client, decoder, true);
        let view = &handle_of(handle).view;
        let feed = || {
            view.feed(view::Feed::Marker {
                offset: 0,
                marker: ko_wire::protocol::Marker::Resize(ko_wire::protocol::Size(
                    ko_pane_wire::frame::Size::DEFAULT,
                )),
            })
        };
        feed().unwrap();
        until("the first marker is held", || {
            locked(&decoder.hold_first_feed).is_none()
        });
        for _ in 0..4096 {
            feed().unwrap();
        }
        let paused = view.paused();
        feed().unwrap();
        assert_eq!(feed(), Err("view work queue is full"));
        release.send(()).unwrap();
        close_view(handle);
        close(client);
        assert!(paused);
    }

    #[test]
    fn available_output_is_batched_without_crossing_a_marker_or_the_byte_bound() {
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(|socket, _| wait_for_hangup(socket));
        let server = serve("feed-batch", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|_| Restored::Ok);
        let (release, gate) = channel();
        decoder.hold_first_feed(gate);
        let handle = open_view(client, decoder, true);
        let view = &handle_of(handle).view;
        view.feed(view::Feed::Bytes {
            offset: 0,
            data: b"a".as_slice().into(),
        })
        .unwrap();
        until("the first feed is held", || {
            locked(&decoder.hold_first_feed).is_none()
        });
        view.feed(view::Feed::Bytes {
            offset: 1,
            data: b"bc".as_slice().into(),
        })
        .unwrap();
        view.feed(view::Feed::Bytes {
            offset: 3,
            data: b"de".as_slice().into(),
        })
        .unwrap();
        view.feed(view::Feed::Marker {
            offset: 5,
            marker: ko_wire::protocol::Marker::Resize(ko_wire::protocol::Size(
                ko_pane_wire::frame::Size::DEFAULT,
            )),
        })
        .unwrap();
        view.feed(view::Feed::Bytes {
            offset: 5,
            data: vec![b'x'; 40000].into(),
        })
        .unwrap();
        view.feed(view::Feed::Bytes {
            offset: 40005,
            data: vec![b'y'; 40000].into(),
        })
        .unwrap();
        release.send(()).unwrap();
        assert_eq!(decoder.next_feed(), Fed::Bytes(0, b"a".to_vec()));
        assert_eq!(decoder.next_feed(), Fed::Bytes(1, b"bcde".to_vec()));
        assert_eq!(decoder.next_feed(), Fed::Resize(5, 80, 24));
        assert_eq!(decoder.next_feed(), Fed::Bytes(5, vec![b'x'; 40000]));
        assert_eq!(decoder.next_feed(), Fed::Bytes(40005, vec![b'y'; 40000]));
        until("the batch leaves the queue", || view.queued() == 0);
        close_view(handle);
        close(client);
    }

    #[test]
    fn a_newer_snapshot_cancels_the_blocked_reads_of_the_older_and_waits_for_it_to_end() {
        let (go, proceed) = channel::<()>();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            send_binary(
                socket,
                slice_record(10, true, false, true, &pattern(0, 1000)),
            );
            let _ = proceed.recv_timeout(WAIT);
            send_binary(socket, slice_record(20, true, true, true, &pattern(0, 500)));
            send_binary(socket, output_record(20, b"x"));
            wait_for_hangup(socket);
        });
        let server = serve("newer", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let log = Arc::new(Mutex::new(Vec::new()));
        let notes = Arc::clone(&log);
        let (blocked, is_blocked) = channel();
        let (finish_first, hold) = channel::<()>();
        let mut calls = 0;
        let decoder = Decoder::new(move |snapshot| {
            calls += 1;
            if calls == 1 {
                let first = pull(snapshot, 1000, 1000).map(|(bytes, _)| bytes.len());
                logged(&notes, format!("first read {first:?}"));
                let _ = blocked.send(());
                let cancelled = pull(snapshot, 1, 1).is_err();
                logged(&notes, format!("first cancelled {cancelled}"));
                let _ = hold.recv_timeout(WAIT);
                logged(&notes, "first ended");
                Restored::Rejected
            } else {
                logged(&notes, "second started");
                let read =
                    pull(snapshot, usize::MAX, 64).map(|(bytes, ended)| (bytes.len(), ended));
                logged(&notes, format!("second read {read:?}"));
                Restored::Ok
            }
        });
        let view = open_view(client, decoder, true);
        is_blocked.recv_timeout(WAIT).unwrap();
        go.send(()).unwrap();
        until("the first restore sees its snapshot cancelled", || {
            locked(&log).contains(&"first cancelled true".to_owned())
        });
        assert_eq!(handle_of(view).view.generation(), 2);
        assert!(
            !locked(&log).contains(&"second started".to_owned()),
            "the second restore waits for the first to end"
        );
        finish_first.send(()).unwrap();
        assert_eq!(fixture.next(), Seen::Restored(2, Restored::Ok));
        assert_eq!(decoder.next_feed(), Fed::Bytes(20, b"x".to_vec()));
        assert_eq!(
            *locked(&log),
            [
                "first read Ok(1000)",
                "first cancelled true",
                "first ended",
                "second started",
                "second read Ok((500, true))",
            ]
        );
        assert_eq!(fixture.quiet(), [], "no event for generation 1");
        close_view(view);
        close(client);
    }

    #[test]
    fn a_restore_that_ends_after_a_newer_snapshot_began_delivers_nothing_for_its_generation() {
        let (go, proceed) = channel::<()>();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"old"));
            send_binary(socket, output_record(10, b"stale"));
            let _ = proceed.recv_timeout(WAIT);
            send_binary(socket, slice_record(20, true, true, true, b"new"));
            send_binary(socket, output_record(20, b"fresh"));
            wait_for_hangup(socket);
        });
        let server = serve("stale", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let (read, has_read) = channel();
        let (release, gate) = channel::<()>();
        let mut calls = 0;
        let decoder = Decoder::new(move |snapshot| {
            calls += 1;
            let (bytes, ended) = pull(snapshot, usize::MAX, 64).unwrap();
            if calls == 1 {
                let _ = read.send((bytes, ended));
                let _ = gate.recv_timeout(WAIT);
            }
            Restored::Ok
        });
        // SAFETY: the queue is live; it resumes below.
        unsafe { dispatch_suspend(fixture.queue.0) };
        let view = open_view(client, decoder, true);
        assert_eq!(
            has_read.recv_timeout(WAIT).unwrap(),
            (b"old".to_vec(), true)
        );
        go.send(()).unwrap();
        until("the newer snapshot began", || {
            handle_of(view).view.generation() == 2
        });
        release.send(()).unwrap();
        assert_eq!(decoder.next_feed(), Fed::Bytes(20, b"fresh".to_vec()));
        assert_eq!(
            decoder.trace(),
            [
                "restore 1 start",
                "restore 1 end",
                "restore 2 start",
                "restore 2 end",
                "feed fresh"
            ],
            "the bytes of the old snapshot never reach the surface after the newer restore began"
        );
        // SAFETY: the queue was suspended once above.
        unsafe { dispatch_resume(fixture.queue.0) };
        assert_eq!(fixture.next(), Seen::Restored(2, Restored::Ok));
        assert_eq!(
            fixture.quiet(),
            [],
            "the old generation's result was dropped"
        );
        close_view(view);
        close(client);
    }

    struct Blocked {
        _server: Server,
        fixture: Fixture,
        client: *mut Client,
        decoder: &'static Decoder,
        view: *mut ViewHandle,
        ended: Arc<AtomicBool>,
        release: Sender<()>,
    }

    impl Blocked {
        // The restore ends once the view is closed, after a pause that only the
        // close can have to wait for.
        fn end_restore_when_closed(&self) {
            let view = Arc::clone(&handle_of(self.view).view);
            let release = self.release.clone();
            std::thread::spawn(move || {
                until("the view is closed", || view.closed.load(Ordering::SeqCst));
                let _ = release.send(());
            });
        }
    }

    fn blocked_view(name: &str) -> Blocked {
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(
                socket,
                slice_record(10, true, false, true, &pattern(0, 100)),
            );
            wait_for_hangup(socket);
        });
        let server = serve(name, routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let ended = Arc::new(AtomicBool::new(false));
        let finished = Arc::clone(&ended);
        let (blocked, is_blocked) = channel();
        let (release, released) = channel::<()>();
        let decoder = Decoder::new(move |snapshot| {
            let _ = pull(snapshot, 100, 100);
            let _ = blocked.send(());
            let cancelled = pull(snapshot, 1, 1).is_err();
            let _ = released.recv_timeout(WAIT);
            finished.store(cancelled, Ordering::SeqCst);
            Restored::Rejected
        });
        let view = open_view(client, decoder, true);
        is_blocked.recv_timeout(WAIT).unwrap();
        Blocked {
            _server: server,
            fixture,
            client,
            decoder,
            view,
            ended,
            release,
        }
    }

    #[test]
    fn a_view_close_fails_the_blocked_read_and_returns_only_after_the_restore_ended() {
        let blocked = blocked_view("view-close");
        blocked.end_restore_when_closed();
        close_view(blocked.view);
        assert!(
            blocked.ended.load(Ordering::SeqCst),
            "close returned before the restore ended"
        );
        assert_eq!(
            blocked.fixture.quiet_for(QUIET),
            [],
            "no callback after close"
        );
        assert_eq!(blocked.decoder.ran_on().len(), 1);
        close(blocked.client);
    }

    #[test]
    fn both_closes_wait_for_the_same_running_restore() {
        let blocked = blocked_view("both-close");
        let view = Arc::clone(&handle_of(blocked.view).view);
        let shared = Arc::clone(&client(blocked.client).unwrap().shared);
        let view_addr = blocked.view.addr();
        let client_addr = blocked.client.addr();
        let (view_done, view_closed) = channel();
        let (client_done, client_closed) = channel();
        let closing_view = std::thread::spawn(move || {
            close_view(std::ptr::without_provenance_mut(view_addr));
            view_done.send(()).unwrap();
        });
        until("view close started", || view.closed.load(Ordering::SeqCst));
        let closing_client = std::thread::spawn(move || {
            close(std::ptr::without_provenance_mut(client_addr));
            client_done.send(()).unwrap();
        });
        until("client close started", || shared.cancel.is_set());
        let client_returned = client_closed.recv_timeout(QUIET).is_ok();
        let view_returned = view_closed.try_recv().is_ok();
        blocked.release.send(()).unwrap();
        if !client_returned {
            client_closed.recv_timeout(WAIT).unwrap();
        }
        if !view_returned {
            view_closed.recv_timeout(WAIT).unwrap();
        }
        closing_view.join().unwrap();
        closing_client.join().unwrap();
        assert!(
            !view_returned,
            "view close returned while the restore was blocked"
        );
        assert!(
            !client_returned,
            "client close returned while the restore was blocked"
        );
        assert!(blocked.ended.load(Ordering::SeqCst));
    }

    #[test]
    fn a_client_close_ends_the_restore_of_a_view_that_is_still_open_and_the_view_close_still_works()
    {
        let blocked = blocked_view("client-close");
        blocked.end_restore_when_closed();
        close(blocked.client);
        assert!(
            blocked.ended.load(Ordering::SeqCst),
            "close returned before the restore ended"
        );
        // SAFETY: the view handle is live; its client is closed.
        let code = unsafe { ko_view_input(blocked.view, b"x".as_ptr(), 1) };
        assert_eq!(code, Code::Closed);
        // SAFETY: as above.
        assert_eq!(unsafe { ko_view_resync(blocked.view, true) }, Code::Closed);
        close_view(blocked.view);
        assert_eq!(blocked.fixture.quiet(), []);
    }

    #[test]
    fn a_history_incomplete_restore_asks_the_server_for_a_full_snapshot_and_drops_the_bytes_of_the_failed_one()
     {
        let (asked, resync) = channel::<String>();
        let (pong, received) = channel();
        let (replace, next_snapshot) = channel();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            for (offset, last) in [(10, false), (20, true)] {
                send_binary(socket, slice_record(offset, true, last, true, b"cut"));
                asked.send(text_messages(socket, 1).concat()).unwrap();
                if !last {
                    send_binary(socket, slice_record(offset, false, true, true, b""));
                }
                send_binary(socket, output_record(offset, b"lost"));
                socket.send(Message::Ping(Default::default())).unwrap();
                assert_eq!(socket.read().unwrap(), Message::Pong(Default::default()));
                pong.send(()).unwrap();
                next_snapshot.recv_timeout(WAIT).unwrap();
            }
            send_binary(socket, slice_record(50, true, true, true, b"whole"));
            send_binary(socket, output_record(50, b"kept"));
            wait_for_hangup(socket);
        });
        let server = serve("incomplete", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|snapshot| match snapshot.offset {
            10 => {
                assert_eq!(pull(snapshot, 3, 3), Ok((b"cut".to_vec(), false)));
                Restored::HistoryIncomplete
            }
            20 => {
                assert_eq!(pull(snapshot, usize::MAX, 64), Ok((b"cut".to_vec(), true)));
                Restored::HistoryIncomplete
            }
            _ => {
                pull(snapshot, usize::MAX, 64).unwrap();
                Restored::Ok
            }
        });
        let view = open_view(client, decoder, false);
        for generation in 1..=2 {
            assert_eq!(
                resync.recv_timeout(WAIT).unwrap(),
                r#"{"type":"resync","history":"all","images":"none"}"#
            );
            assert_eq!(
                fixture.next(),
                Seen::Restored(generation, Restored::HistoryIncomplete)
            );
            received.recv_timeout(WAIT).unwrap();
            until("the failed restore's feed left the queue", || {
                handle_of(view).view.queued() == 0
            });
            replace.send(()).unwrap();
        }
        assert_eq!(fixture.next(), Seen::Restored(3, Restored::Ok));
        assert_eq!(decoder.next_feed(), Fed::Bytes(50, b"kept".to_vec()));
        assert_eq!(fixture.quiet(), []);
        assert_eq!(
            locked(&handle_of(view).view.options).history,
            History::All,
            "a reconnect opens the view with the options of the resync"
        );
        close_view(view);
        close(client);
    }

    #[test]
    fn only_a_full_snapshot_gives_a_view_an_offset_to_resume_from() {
        let (screen_seen, screen_done) = channel::<()>();
        let (go, proceed) = channel::<()>();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            send_binary(socket, slice_record(10, true, true, false, b"screen"));
            send_binary(socket, output_record(10, b"after"));
            let _ = screen_seen.send(());
            let _ = proceed.recv_timeout(WAIT);
            send_binary(socket, slice_record(50, true, true, true, b"whole"));
            send_binary(socket, output_record(50, b"kept"));
            wait_for_hangup(socket);
        });
        let server = serve("resume-eligibility", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|snapshot| {
            pull(snapshot, usize::MAX, 64).unwrap();
            Restored::Ok
        });
        let view = open_view(client, decoder, false);
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        assert_eq!(decoder.next_feed(), Fed::Bytes(10, b"after".to_vec()));
        screen_done.recv_timeout(WAIT).unwrap();
        assert_eq!(handle_of(view).view.resume_offset(), None);
        go.send(()).unwrap();
        assert_eq!(fixture.next(), Seen::Restored(2, Restored::Ok));
        assert_eq!(decoder.next_feed(), Fed::Bytes(50, b"kept".to_vec()));
        until("the full snapshot's bytes advance the offset", || {
            handle_of(view).view.resume_offset() == Some(54)
        });
        close_view(view);
        close(client);
    }

    #[test]
    fn the_continuation_limit_in_each_snapshot_is_the_one_the_server_announced() {
        let limits = Arc::new(Mutex::new(Vec::new()));
        for (name, limit, full) in [("limit-a", 3_000_000, true), ("limit-b", 7_000_000, false)] {
            let routes = Routes {
                clients: vec![Box::new(move |socket, _| {
                    send(socket, &welcome(INSTANCE, limit));
                    send(socket, &layout(0));
                    send(socket, r#"{"type":"selected"}"#);
                    wait_for_hangup(socket);
                })],
                views: Vec::new(),
                plain: Arc::new(answer_empty),
                raw: None,
                stall: None,
            }
            .view(move |socket, _| {
                send_binary(socket, slice_record(10, true, true, full, b"s"));
                wait_for_hangup(socket);
            });
            let server = serve(name, routes);
            let fixture = Fixture::new();
            let client = fixture.connect(&server);
            assert!(matches!(fixture.next(), Seen::Welcome(..)));
            assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
            let seen = Arc::clone(&limits);
            let decoder = Decoder::new(move |snapshot| {
                locked(&seen).push((snapshot.continuation_max_bytes, snapshot.history));
                pull(snapshot, usize::MAX, 64).unwrap();
                Restored::Ok
            });
            let view = open_view(client, decoder, true);
            assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
            close_view(view);
            close(client);
        }
        assert_eq!(*locked(&limits), [(3_000_000, true), (7_000_000, false)]);
    }

    #[test]
    fn nothing_is_delivered_for_a_view_after_its_close_even_when_the_events_were_queued() {
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"s"));
            send_binary(socket, output_record(10, b"queued"));
            wait_for_hangup(socket);
        });
        let server = serve("view-queued", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        // SAFETY: the queue is live; it resumes below.
        unsafe { dispatch_suspend(fixture.queue.0) };
        let decoder = Decoder::new(|snapshot| {
            pull(snapshot, usize::MAX, 64).unwrap();
            Restored::Ok
        });
        let view = open_view(client, decoder, true);
        assert_eq!(
            decoder.next_feed(),
            Fed::Bytes(10, b"queued".to_vec()),
            "the surface does not wait for the caller's queue, and the restored event is queued by now"
        );
        close_view(view);
        // SAFETY: the queue was suspended once above.
        unsafe { dispatch_resume(fixture.queue.0) };
        assert_eq!(fixture.quiet(), []);
        close(client);
    }

    #[test]
    fn input_bytes_reach_the_pane_as_text_and_a_null_pointer_with_a_length_is_refused() {
        let (got, received) = channel();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"s"));
            for message in text_messages(socket, 1) {
                let _ = got.send(message);
            }
            wait_for_hangup(socket);
        });
        let server = serve("input", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|snapshot| {
            pull(snapshot, usize::MAX, 64).unwrap();
            Restored::Ok
        });
        let view = open_view(client, decoder, true);
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        // SAFETY: the view is live and the bytes outlive the call.
        assert_eq!(unsafe { ko_view_input(view, b"hi".as_ptr(), 2) }, Code::Ok);
        assert_eq!(
            received.recv_timeout(WAIT).unwrap(),
            r#"{"type":"input","input":{"type":"text","data":"aGk="}}"#
        );
        // SAFETY: the view is live; the pointer is null.
        let code = unsafe { ko_view_input(view, std::ptr::null(), 2) };
        assert_eq!(code, Code::Argument);
        close_view(view);
        close(client);
    }

    #[test]
    fn a_close_cancels_a_request_write_that_the_server_stopped_reading() {
        let (stalled, is_stalled) = channel();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .stall("/prompt", stalled);
        let server = serve("stalled-write", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let blocked = Handle(client);
        let call = std::thread::spawn(move || {
            let blocked = blocked;
            let text = vec![b'x'; 16 << 20];
            let mut out = empty_buffer();
            // SAFETY: the client stays live until the close below returned, which waits for
            // this call; the strings and the buffer are valid.
            let code = unsafe {
                ko_client_prompt(
                    blocked.0,
                    c"pane_1".as_ptr(),
                    c"pane_2".as_ptr(),
                    text.as_ptr(),
                    text.len(),
                    &mut out,
                )
            };
            // SAFETY: out owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut out) };
            code
        });
        is_stalled.recv_timeout(WAIT).unwrap();
        let started = Instant::now();
        close(client);
        assert_eq!(call.join().unwrap(), Code::Closed);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_client_close_waits_for_the_restore_of_a_view_the_server_already_closed() {
        let (server, drop_first) = reconnect_server("closed-by-server", OTHER_INSTANCE);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let (read, has_read) = channel();
        let (release, gate) = channel::<()>();
        let ended = Arc::new(AtomicBool::new(false));
        let finished = Arc::clone(&ended);
        let decoder = Decoder::new(move |snapshot| {
            pull(snapshot, usize::MAX, 64).unwrap();
            let _ = read.send(());
            let _ = gate.recv_timeout(WAIT);
            finished.store(true, Ordering::SeqCst);
            Restored::Ok
        });
        let view = open_view(client, decoder, true);
        has_read.recv_timeout(WAIT).unwrap();
        drop_first.send(()).unwrap();
        assert!(matches!(fixture.next(), Seen::Failed(Code::Closed, _)));
        assert!(matches!(fixture.next(), Seen::Welcome(_, _, true)));
        assert!(matches!(fixture.next(), Seen::Layout(2, ..)));
        assert_eq!(
            fixture.next(),
            Seen::Closed(Code::Closed, "the server restarted".to_owned())
        );
        let closing = Handle(client);
        let (done, closed) = channel();
        std::thread::spawn(move || {
            let closing = closing;
            close(closing.0);
            let _ = done.send(());
        });
        assert!(
            closed.recv_timeout(Duration::from_millis(200)).is_err(),
            "the client close returned while the restore of the closed view ran"
        );
        release.send(()).unwrap();
        closed.recv_timeout(WAIT).unwrap();
        assert!(ended.load(Ordering::SeqCst));
        close_view(view);
    }

    fn a_server_close_during_a_restore(name: &str, paused: bool, close_frame: bool) {
        const SLICE: usize = 512 << 10;
        let (restore_started, started) = channel::<()>();
        let routes = client_script(|socket, _| {
            welcomed(socket);
            wait_for_hangup(socket);
        })
        .view(move |socket, _| {
            let count = if paused { 16 } else { 1 };
            for index in 0..count {
                let record = slice_record(10, index == 0, false, true, &pattern(index, SLICE));
                send_binary(socket, record);
            }
            let _ = started.recv_timeout(WAIT);
            if close_frame {
                let _ = socket.close(Some(tungstenite::protocol::CloseFrame {
                    code: tungstenite::protocol::frame::coding::CloseCode::Again,
                    reason: "view queue overflow".into(),
                }));
            }
        });
        let server = serve(name, routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let (reading, is_reading) = channel();
        let (release, gate) = channel::<()>();
        let (cancelled, was_cancelled) = channel();
        let decoder = Decoder::new(move |snapshot| {
            let _ = restore_started.send(());
            if paused {
                let _ = pull(snapshot, 64 << 10, 64 << 10);
                let _ = reading.send(());
                let _ = gate.recv_timeout(WAIT);
            }
            let _ = cancelled.send(pull(snapshot, usize::MAX, 64 << 10).is_err());
            Restored::Rejected
        });
        let view = open_view(client, decoder, true);
        if paused {
            is_reading.recv_timeout(WAIT).unwrap();
            until("the core stops reading a snapshot nobody takes", || {
                handle_of(view).view.paused()
            });
            let _ = release.send(());
        }
        assert!(
            was_cancelled.recv_timeout(WAIT).unwrap(),
            "the restore read on after the view closed"
        );
        close_view(view);
        close(client);
    }

    #[test]
    fn a_server_close_during_a_restore_fails_the_decoders_read() {
        a_server_close_during_a_restore("close-restore", false, true);
        a_server_close_during_a_restore("hangup-restore", false, false);
    }

    #[test]
    fn a_server_hangup_replaces_a_paused_view_once_its_decoder_takes_what_waits() {
        a_server_close_during_a_restore("close-paused", true, false);
    }

    #[test]
    fn a_close_frame_replaces_a_paused_view_once_its_decoder_takes_what_waits() {
        a_server_close_during_a_restore("close-frame-paused", true, true);
    }

    #[test]
    fn a_surface_that_is_slow_to_take_live_output_pauses_the_connection_and_it_goes_on_after() {
        const RECORD: usize = 256 << 10;
        const COUNT: usize = 64;
        let (tick, ticks) = channel();
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            ping_until_hangup(socket, Some(&tick));
        })
        .view(|socket, _| {
            send_binary(socket, slice_record(100, true, true, true, b"s"));
            for record in 0..COUNT {
                send_binary(
                    socket,
                    output_record(100 + (record * RECORD) as u64, &pattern(record, RECORD)),
                );
            }
            wait_for_hangup(socket);
        });
        let server = serve("live-pause", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let decoder = Decoder::new(|snapshot| {
            pull(snapshot, usize::MAX, 64).unwrap();
            Restored::Ok
        });
        let (open, gate) = channel::<()>();
        decoder.hold_first_feed(gate);
        let view = open_view(client, decoder, true);
        until("the core stops reading output nobody takes", || {
            handle_of(view).view.paused()
        });
        while ticks.try_recv().is_ok() {}
        for _ in 0..10 {
            ticks.recv_timeout(WAIT).unwrap();
        }
        assert!(handle_of(view).view.up.load(Ordering::SeqCst));
        let queued = handle_of(view).view.queued();
        assert!(
            queued <= 4 * (1 << 20) + RECORD,
            "{queued} bytes wait for the surface"
        );
        open.send(()).unwrap();
        for record in 0..COUNT {
            assert_eq!(
                decoder.next_feed(),
                Fed::Bytes(100 + (record * RECORD) as u64, pattern(record, RECORD))
            );
        }
        close_view(view);
        close(client);
    }

    #[test]
    fn a_paused_view_does_not_go_silent() {
        let (_server, _fixture, client) = ready_session("paused-silence");
        let shared = Arc::clone(&client_handle(client).unwrap().shared);
        let decoder: &'static Decoder = Decoder::new(|_| Restored::Ok);
        let view = View::start(
            &shared,
            1,
            "pane_1".parse().unwrap(),
            History::None,
            (restore, feed),
            User(std::ptr::from_ref(decoder).cast_mut().cast()),
            Slot::acquire(&shared.view_slots).unwrap(),
        )
        .unwrap();
        view.hold_reads();
        let paused = engine::goes_silent(&shared, &view);
        view.abandon();
        let reading = engine::goes_silent(&shared, &view);
        view.shut();
        close(client);
        assert_eq!((paused, reading), (false, true));
    }

    #[test]
    fn a_server_selection_survives_a_resumed_join() {
        let (drop_client, dropped) = channel::<()>();
        let (hello_sent, hello_received) = channel();
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            send(
                socket,
                r#"{"type":"selected","pane":"pane_2","window":"window_1","session":"session_1"}"#,
            );
            dropped.recv_timeout(WAIT).unwrap();
        })
        .client(move |socket, hello| {
            hello_sent.send(hello).unwrap();
            send(socket, &welcome(INSTANCE, 1));
            send(socket, &layout(0));
            send(
                socket,
                r#"{"type":"selected","pane":"pane_2","window":"window_1","session":"session_1"}"#,
            );
            wait_for_hangup(socket);
        });
        let server = serve("selected-rejoin", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        assert!(matches!(fixture.next(), Seen::Selected(..)));
        drop_client.send(()).unwrap();
        let hello: Value =
            serde_json::from_str(&hello_received.recv_timeout(WAIT).unwrap()).unwrap();
        assert_eq!(hello["selection"]["pane"], json!("pane_2"));
        assert!(matches!(fixture.next(), Seen::Failed(..)));
        assert!(matches!(fixture.next(), Seen::Welcome(_, _, false)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        assert_eq!(
            model_of(client)["selection"],
            json!({"pane":"pane_2","window":"window_1","session":"session_1"})
        );
        close(client);
    }

    #[test]
    fn a_path_hint_probes_live_and_stalled_unix_links() {
        fn answer(socket: &mut Ws, pings: &Sender<&'static str>, link: &'static str) {
            while let Ok(message) = socket.read() {
                if matches!(message, Message::Ping(_)) {
                    socket.flush().unwrap();
                    let _ = pings.send(link);
                }
            }
        }
        let (pings, pinged) = channel();
        let (first, second, view_first, view_second) =
            (pings.clone(), pings.clone(), pings.clone(), pings.clone());
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            answer(socket, &first, "client");
        })
        .client(move |socket, _| {
            welcomed(socket);
            answer(socket, &second, "client");
        })
        .view(move |socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"old"));
            answer(socket, &view_first, "view");
        })
        .view(move |socket, _| {
            send_binary(socket, slice_record(20, true, true, true, b"new"));
            answer(socket, &view_second, "view");
        })
        .view(move |socket, _| {
            send_binary(socket, slice_record(30, true, true, true, b"resumed"));
            answer(socket, &pings, "view");
        });
        let server = serve("hint-origin", routes);
        let dir = PathBuf::from(format!("/tmp/ko-ffi-{}-hint-relay", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let listener = UnixListener::bind(dir.join("socket")).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stalled = Arc::new(AtomicBool::new(false));
        let (halted, blocked, target) = (
            Arc::clone(&stop),
            Arc::clone(&stalled),
            server.dir.join("socket"),
        );
        let (connections, connected) = channel();
        let accept = std::thread::spawn(move || {
            let mut workers = Vec::new();
            while let Ok((down, _)) = listener.accept() {
                if halted.load(Ordering::SeqCst) {
                    break;
                }
                let up = UnixStream::connect(&target).unwrap();
                let local = Arc::new(AtomicBool::new(false));
                connections.send(Arc::clone(&local)).unwrap();
                for (mut input, mut output) in [
                    (down.try_clone().unwrap(), up.try_clone().unwrap()),
                    (up, down),
                ] {
                    let (halted, blocked, local) = (
                        Arc::clone(&halted),
                        Arc::clone(&blocked),
                        Arc::clone(&local),
                    );
                    workers.push(std::thread::spawn(move || {
                        input
                            .set_read_timeout(Some(Duration::from_millis(50)))
                            .unwrap();
                        let mut bytes = [0; 65536];
                        while !halted.load(Ordering::SeqCst) {
                            match input.read(&mut bytes) {
                                Ok(0) => break,
                                Ok(count) => {
                                    if !blocked.load(Ordering::SeqCst)
                                        && !local.load(Ordering::SeqCst)
                                        && output.write_all(&bytes[..count]).is_err()
                                    {
                                        break;
                                    }
                                }
                                Err(error)
                                    if matches!(
                                        error.kind(),
                                        std::io::ErrorKind::WouldBlock
                                            | std::io::ErrorKind::TimedOut
                                    ) => {}
                                Err(_) => break,
                            }
                        }
                        let _ = output.shutdown(std::net::Shutdown::Both);
                    }));
                }
            }
            for worker in workers {
                worker.join().unwrap();
            }
        });
        let relay = Server {
            dir,
            stop,
            failed: Arc::default(),
            accept: Some(accept),
            requests: Arc::clone(&server.requests),
        };
        let fixture = Fixture::new();
        let client = fixture.connect(&relay);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let decoder = Decoder::new(|_| Restored::Ok);
        let view = open_view(client, decoder, true);
        assert!(matches!(fixture.next(), Seen::Restored(..)));
        let _client_link = connected.recv_timeout(WAIT).unwrap();
        let view_link = connected.recv_timeout(WAIT).unwrap();
        assert_eq!(ko_client_path_changed(client), Code::Ok);
        let mut links = [
            pinged.recv_timeout(WAIT).unwrap(),
            pinged.recv_timeout(WAIT).unwrap(),
        ];
        links.sort();
        assert_eq!(links, ["client", "view"]);
        let events = fixture.quiet_for(engine::PROBE + QUIET);
        assert!(events.is_empty(), "{events:?}");
        assert_eq!(
            server
                .targets("GET")
                .iter()
                .filter(|target| target.starts_with("/client"))
                .count(),
            1
        );
        assert_eq!(
            server
                .targets("GET")
                .iter()
                .filter(|target| target.starts_with("/panes/"))
                .count(),
            1
        );
        assert!(handle_of(view).view.up.load(Ordering::SeqCst));
        while fixture.links.try_recv().is_ok() {}
        view_link.store(true, Ordering::SeqCst);
        assert_eq!(ko_client_path_changed(client), Code::Ok);
        assert_eq!(pinged.recv_timeout(WAIT).unwrap(), "client");
        let lost_view = fixture.links.recv_timeout(WAIT).unwrap();
        assert!(
            matches!(lost_view, Seen::Link(Code::Silent, _)),
            "{lost_view:?}"
        );
        assert!(matches!(fixture.next(), Seen::Restored(..)));
        let resumed_view = fixture.links.recv_timeout(WAIT).unwrap();
        assert!(
            matches!(resumed_view, Seen::Link(Code::Ok, _)),
            "{resumed_view:?}"
        );
        assert!(fixture.quiet().is_empty());
        assert_eq!(
            server
                .targets("GET")
                .iter()
                .filter(|target| target.starts_with("/client"))
                .count(),
            1
        );
        assert_eq!(
            server
                .targets("GET")
                .iter()
                .filter(|target| target.starts_with("/panes/"))
                .count(),
            2
        );
        stalled.store(true, Ordering::SeqCst);
        let began = Instant::now();
        assert_eq!(ko_client_path_changed(client), Code::Ok);
        let lost = fixture.events.recv_timeout(Duration::from_secs(5));
        stalled.store(false, Ordering::SeqCst);
        if lost.is_err() {
            close_view(view);
            close(client);
        }
        let lost = lost.expect("a path hint did not detect the stalled relay within five seconds");
        assert!(
            matches!(lost.seen, Seen::Failed(Code::Silent, _)),
            "{:?}",
            lost.seen
        );
        assert!(began.elapsed() < crate::wire::WATCHDOG);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        assert!(matches!(fixture.next(), Seen::Restored(..)));
        close_view(view);
        close(client);
    }

    #[derive(Debug, Clone, Copy)]
    enum ViewOutage {
        Close,
        Client,
        Silent,
        Refused,
    }

    fn replaced_view(name: &str, outage: ViewOutage) {
        let lose_client = matches!(outage, ViewOutage::Client | ViewOutage::Refused);
        let silent_view = matches!(outage, ViewOutage::Silent);
        let (drop_client, dropped) = channel::<()>();
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            if matches!(outage, ViewOutage::Client) {
                dropped.recv_timeout(WAIT).unwrap();
            } else if silent_view {
                ping_until_hangup(socket, None);
            } else {
                wait_for_hangup(socket);
            }
        });
        let routes = if lose_client {
            routes.client(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
        } else {
            routes
        };
        let (reopened, reopened_rx) = channel();
        let (first_restore, first_restored) = channel();
        let (input_sent, input_rx) = channel();
        let routes = routes.view(move |socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"old"));
            first_restored.recv_timeout(WAIT).unwrap();
            if silent_view {
                socket.get_ref().set_read_timeout(Some(WAIT)).unwrap();
                wait_for_hangup(socket);
            } else {
                socket
                    .close(Some(tungstenite::protocol::CloseFrame {
                        code: tungstenite::protocol::frame::coding::CloseCode::Again,
                        reason: "view queue overflow".into(),
                    }))
                    .unwrap();
                let _ = socket.flush();
            }
        });
        let routes = match outage {
            ViewOutage::Client => routes.view(move |socket, _| {
                drop_client.send(()).unwrap();
                wait_for_hangup(socket);
            }),
            ViewOutage::Refused => routes.refused_view(),
            ViewOutage::Close | ViewOutage::Silent => routes,
        };
        let routes = routes.view(move |socket, _| {
            send_binary(socket, slice_record(20, true, true, true, b"new"));
            reopened.send(()).unwrap();
            input_sent.send(text_messages(socket, 1)).unwrap();
            wait_for_hangup(socket);
        });
        let server = serve(name, routes);
        let fixture = Fixture::new();
        let client = fixture.connect_as(
            &server,
            None,
            if silent_view {
                Duration::from_millis(100)
            } else {
                crate::wire::WATCHDOG
            },
        );
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let (restored, restored_rx) = channel();
        let decoder = Decoder::new(move |snapshot| {
            let bytes = pull(snapshot, usize::MAX, 64).unwrap();
            restored.send(bytes).unwrap();
            let _ = first_restore.send(());
            Restored::Ok
        });
        let view = open_view(client, decoder, true);
        let reopened = reopened_rx.recv_timeout(WAIT);
        if reopened.is_err() {
            close_view(view);
            close(client);
        }
        reopened.expect("view did not reopen");
        assert_eq!(restored_rx.recv_timeout(WAIT).unwrap().0, b"old");
        assert_eq!(restored_rx.recv_timeout(WAIT).unwrap().0, b"new");
        until("the reopened view takes input", || {
            handle_of(view).view.up.load(Ordering::SeqCst)
        });
        // SAFETY: the view is live and the input bytes remain readable for this call.
        assert_eq!(unsafe { ko_view_input(view, b"hi".as_ptr(), 2) }, Code::Ok);
        let input = input_rx.recv_timeout(WAIT).unwrap();
        let events = fixture.quiet();
        let links: Vec<_> = fixture.links.try_iter().collect();
        close_view(view);
        close(client);
        assert!(
            links
                .iter()
                .any(|event| matches!(event, Seen::Link(code, _) if *code != Code::Ok)),
            "{links:?}"
        );
        assert!(
            matches!(links.last(), Some(Seen::Link(Code::Ok, _))),
            "{links:?}"
        );
        assert!(
            events
                .iter()
                .all(|event| !matches!(event, Seen::Closed(..))),
            "{events:?}"
        );
        if !lose_client {
            assert!(
                events
                    .iter()
                    .all(|event| !matches!(event, Seen::Welcome(..) | Seen::Failed(..))),
                "{events:?}"
            );
        }
        assert_eq!(
            input,
            [r#"{"type":"input","input":{"type":"text","data":"aGk="}}"#]
        );
    }

    #[test]
    fn view_outages_reopen_with_a_snapshot_and_accept_input() {
        for (name, outage) in [
            ("view-reopen", ViewOutage::Close),
            ("view-before-client", ViewOutage::Client),
            ("refused-reopen", ViewOutage::Refused),
        ] {
            replaced_view(name, outage);
        }
    }

    #[test]
    fn a_view_of_a_missing_pane_ends_with_one_hello() {
        let server = serve(
            "missing-view",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .raw(|request, stream| {
                use ko_wire::http::Status;
                let status = if request.target.starts_with("/panes/pane_1/view") {
                    Status::NotFound
                } else if request.target.starts_with("/panes/pane_2/view") {
                    Status::Gone
                } else {
                    return false;
                };
                refuse_upgrade(stream, status);
                true
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let first = open_view(client, Decoder::new(|_| Restored::Ok), true);
        let second = open_view_of(c"pane_2", client, Decoder::new(|_| Restored::Ok), true);
        for _ in 0..2 {
            assert_eq!(
                fixture.next(),
                Seen::Closed(Code::Closed, "the pane is gone".to_owned())
            );
        }
        let events = fixture.quiet();
        close_view(first);
        close_view(second);
        close(client);
        assert_eq!(events, []);
        assert_eq!(server.heads("GET", "/client").len(), 1);
    }

    #[test]
    fn a_refused_view_upgrade_does_not_loop_the_client() {
        let server = serve(
            "refused-view",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .client(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .view(|socket, _| {
                send_binary(socket, slice_record(10, true, true, true, b"old"));
                wait_for_hangup(socket);
            })
            .view(|socket, _| {
                send_binary(socket, slice_record(20, true, true, true, b"new"));
                wait_for_hangup(socket);
            })
            .raw(|request, stream| {
                if !request.target.starts_with("/panes/pane_2/view") {
                    return false;
                }
                refuse_upgrade(stream, ko_wire::http::Status::Internal);
                true
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let decoder = Decoder::new(|snapshot| {
            if pull(snapshot, usize::MAX, 64).is_ok() {
                Restored::Ok
            } else {
                Restored::Rejected
            }
        });
        let live = open_view(client, decoder, true);
        assert!(matches!(fixture.next(), Seen::Restored(..)));
        let refused = open_view_of(c"pane_2", client, Decoder::new(|_| Restored::Ok), true);
        let message = "WebSocket upgrade failed: 500 Internal Server Error".to_owned();
        assert_eq!(fixture.next(), Seen::Failed(Code::Io, message.clone()));
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let events = [fixture.next(), fixture.next()];
        assert!(
            events.contains(&Seen::Closed(Code::Io, message)),
            "{events:?}"
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, Seen::Restored(_, Restored::Ok))),
            "{events:?}"
        );
        let later = fixture.quiet();
        close_view(live);
        close_view(refused);
        close(client);
        assert_eq!(later, []);
        assert_eq!(server.heads("GET", "/client").len(), 2);
    }

    #[test]
    fn a_view_that_closes_at_once_each_time_opens_again_with_a_delay() {
        let (dialed, dials) = channel();
        let routes = (0..3).fold(
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            }),
            |routes, _| {
                let dialed = dialed.clone();
                routes.view(move |_, _| dialed.send(Instant::now()).unwrap())
            },
        );
        let server = serve(
            "view-delay",
            routes.view(move |socket, _| {
                dialed.send(Instant::now()).unwrap();
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let view = open_view(client, Decoder::new(|_| Restored::Ok), true);
        let times = [(); 4].map(|()| dials.recv_timeout(WAIT).unwrap());
        for _ in 0..3 {
            assert!(matches!(
                fixture.links.recv_timeout(WAIT),
                Ok(Seen::Link(Code::Ok, _))
            ));
            assert!(
                matches!(fixture.links.recv_timeout(WAIT), Ok(Seen::Link(code, _)) if code != Code::Ok)
            );
        }
        assert!(matches!(
            fixture.links.recv_timeout(WAIT),
            Ok(Seen::Link(Code::Ok, _))
        ));
        close_view(view);
        close(client);
        for (pair, millis) in times[1..].windows(2).zip([100, 200]) {
            let elapsed = pair[1].duration_since(pair[0]);
            assert!(
                elapsed >= Duration::from_millis(millis),
                "expected at least {millis} ms between view dials, got {elapsed:?}"
            );
        }
    }

    #[test]
    fn a_stalled_view_upgrade_does_not_block_client_pongs() {
        let (stalled, upgrading) = channel();
        let (pong_sent, pong_received) = channel();
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            upgrading.recv_timeout(WAIT).unwrap();
            socket
                .send(Message::Ping(b"watch".to_vec().into()))
                .unwrap();
            let pong =
                matches!(socket.read(), Ok(Message::Pong(bytes)) if bytes.as_ref() == b"watch");
            let _ = pong_sent.send(pong);
            wait_for_hangup(socket);
        })
        .stall("/panes/pane_1/view?history=all", stalled)
        .view(|socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"other"));
            wait_for_hangup(socket);
        });
        let server = serve("stalled-upgrade-pong", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(..)));
        let decoder = Decoder::new(|_| Restored::Rejected);
        let view = open_view(client, decoder, true);
        let (restored, restored_rx) = channel();
        let other_decoder = Decoder::new(move |snapshot| {
            let bytes = pull(snapshot, usize::MAX, 64).unwrap();
            restored.send(bytes.0).unwrap();
            Restored::Ok
        });
        let other = open_view_of(c"pane_2", client, other_decoder, true);
        let bytes = restored_rx.recv_timeout(WAIT);
        let pong = pong_received.recv_timeout(WAIT + Duration::from_secs(1));
        assert!(!handle_of(view).view.up.load(Ordering::SeqCst));
        close(client);
        close_view(view);
        close_view(other);
        assert_eq!(bytes.unwrap(), b"other");
        assert!(
            pong.unwrap(),
            "the engine did not answer the client ping during a view upgrade"
        );
    }

    #[test]
    fn a_silent_view_is_replaced() {
        replaced_view("silent-view", ViewOutage::Silent);
    }

    #[test]
    fn a_reconnect_ends_a_removed_pane_and_reopens_the_other_view() {
        let (drop_first, dropped) = channel::<()>();
        let routes = client_script(move |socket, _| {
            welcomed(socket);
            let _ = dropped.recv_timeout(WAIT);
            let _ = socket.close(None);
            let _ = socket.flush();
        })
        .client(|socket, _| {
            send(socket, &welcome(INSTANCE, 1));
            let mut layout: Value = serde_json::from_str(&layout(0)).unwrap();
            layout["layout"]["sessions"][0]["windows"][0]["tree"] =
                json!({"pane":"pane_2","cols":80,"rows":24});
            layout["layout"]["sessions"][0]["windows"][0]["focus"] = json!("pane_2");
            send(socket, &layout.to_string());
            send(socket, r#"{"type":"selected"}"#);
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"a"));
            send_binary(socket, output_record(10, b"A"));
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(socket, slice_record(10, true, true, true, b"b"));
            send_binary(socket, output_record(10, b"B"));
            wait_for_hangup(socket);
        })
        .view(|socket, _| {
            send_binary(socket, output_record(11, b"B2"));
            wait_for_hangup(socket);
        });
        let server = serve("two-views", routes);
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        let quick = || {
            Decoder::new(|snapshot| {
                pull(snapshot, usize::MAX, 64).unwrap();
                Restored::Ok
            })
        };
        let (first, second) = (quick(), quick());
        let a = open_view(client, first, true);
        assert_eq!(first.next_feed(), Fed::Bytes(10, b"A".to_vec()));
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        let b = open_view_of(c"pane_2", client, second, true);
        assert_eq!(second.next_feed(), Fed::Bytes(10, b"B".to_vec()));
        assert_eq!(fixture.next(), Seen::Restored(1, Restored::Ok));
        until("the second view committed its resume offset", || {
            handle_of(b).view.resume_offset() == Some(11)
        });
        drop_first.send(()).unwrap();
        let seen: Vec<_> = (0..4).map(|_| fixture.next()).collect();
        assert!(matches!(seen[0], Seen::Failed(Code::Closed, _)), "{seen:?}");
        assert!(matches!(seen[1], Seen::Welcome(_, _, false)), "{seen:?}");
        assert!(matches!(seen[2], Seen::Layout(0, ..)), "{seen:?}");
        assert!(matches!(seen[3], Seen::Closed(Code::Closed, _)), "{seen:?}");
        assert_eq!(second.next_feed(), Fed::Bytes(11, b"B2".to_vec()));
        let views: Vec<String> = server
            .targets("GET")
            .into_iter()
            .filter(|target| target.contains("/view"))
            .collect();
        assert!(
            views.len() == 3 && views[2].ends_with("offset=11"),
            "{views:?}"
        );
        close_view(a);
        close_view(b);
        close(client);
    }

    #[test]
    fn model_events_coalesce_while_the_queue_is_busy_and_events_that_change_nothing_post_nothing() {
        let rows = [pane_row(1, None), pane_row(2, None)];
        let server = serve(
            "coalesce",
            client_script(move |socket, _| {
                send(socket, &welcome(INSTANCE, 1));
                send(socket, &layout_with(0, &rows));
                send(socket, r#"{"type":"selected"}"#);
                for title in ["a", "b"] {
                    send(
                        socket,
                        &format!(r#"{{"type":"title","pane":"pane_1","title":"{title}"}}"#),
                    );
                }
                send(socket, r#"{"type":"pwd","pane":"pane_1","pwd":"/x"}"#);
                send(socket, r#"{"type":"title","pane":"pane_9","title":"x"}"#);
                send(socket, &layout(7));
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        // SAFETY: the queue is live; it resumes below.
        unsafe { dispatch_suspend(fixture.queue.0) };
        let client = fixture.connect(&server);
        until("the last event is applied", || {
            let mut buffer = empty_buffer();
            // SAFETY: the client is live and the buffer is writable.
            if unsafe { ko_client_model(client, &mut buffer) } != Code::Ok {
                return false;
            }
            let model: Value = serde_json::from_str(
                // SAFETY: this core buffer remains allocated through this read.
                &unsafe { contents(&buffer) },
            )
            .unwrap();
            // SAFETY: buffer owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut buffer) };
            model["layout"]["revision"] == json!(7) && model["panes"][0]["title"] == json!("b")
        });
        // SAFETY: the queue was suspended once above.
        unsafe { dispatch_resume(fixture.queue.0) };
        let seen = fixture.quiet();
        let models = seen.iter().filter(|seen| **seen == Seen::Model).count();
        assert_eq!(models, 1, "{seen:?}");
        close(client);
    }

    #[test]
    fn clipboard_events_reach_the_callback_and_answers_reach_the_wire() {
        let (answers, answered) = channel();
        let server = serve(
            "clipboard",
            client_script(move |socket, _| {
                welcomed(socket);
                send(
                    socket,
                    r#"{"type":"clipboard_write","pane":"pane_1","location":"primary","contents":[{"mime":"text/plain","data":"aGk="},{"mime":"image/png","data":"AAEC"}]}"#,
                );
                send(
                    socket,
                    r#"{"type":"clipboard_read","pane":"pane_2","id":5,"location":"selection","mimes":["text/plain"],"list":true}"#,
                );
                for text in text_messages(socket, 4) {
                    let _ = answers.send(text);
                }
                wait_for_hangup(socket);
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));
        assert_eq!(
            fixture.next(),
            Seen::ClipboardWrite(
                "pane_1".to_owned(),
                3,
                vec![
                    ("text/plain".to_owned(), b"hi".to_vec()),
                    ("image/png".to_owned(), vec![0, 1, 2]),
                ]
            )
        );
        assert_eq!(
            fixture.next(),
            Seen::ClipboardRead(
                "pane_2".to_owned(),
                5,
                2,
                vec!["text/plain".to_owned()],
                true
            )
        );
        let item = ClipboardItem {
            mime: c"text/plain".as_ptr(),
            data: b"clip".as_ptr(),
            len: 4,
        };
        let avail = [c"text/plain".as_ptr(), c"image/png".as_ptr()];
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_client_clipboard_answer(client, 5, &item, 1, std::ptr::null(), 0) },
            Code::Ok
        );
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe {
                ko_client_clipboard_answer(client, 6, std::ptr::null(), 0, std::ptr::null(), 0)
            },
            Code::Ok
        );
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_client_clipboard_answer(client, 7, &item, 0, avail.as_ptr(), 2) },
            Code::Ok
        );
        let big = vec![0u8; ko_pane_wire::frame::MAX_CLIPBOARD];
        let large = ClipboardItem {
            mime: c"image/png".as_ptr(),
            data: big.as_ptr(),
            len: big.len(),
        };
        assert_eq!(
            // SAFETY: the test arguments remain live, or are null where the ABI accepts null.
            unsafe { ko_client_clipboard_answer(client, 8, &large, 1, std::ptr::null(), 0) },
            Code::Ok
        );

        let sent: Vec<Value> = (0..4)
            .map(|_| serde_json::from_str(&answered.recv_timeout(WAIT).unwrap()).unwrap())
            .collect();
        assert_eq!(
            sent,
            [
                json!({"type": "clipboard_answer", "id": 5, "contents": [{"mime": "text/plain", "data": "Y2xpcA=="}]}),
                json!({"type": "clipboard_answer", "id": 6}),
                json!({"type": "clipboard_answer", "id": 7, "contents": [], "available": ["text/plain", "image/png"]}),
                json!({"type": "clipboard_answer", "id": 8}),
            ]
        );
        close(client);
    }

    fn image_of(
        client: *mut Client,
        (pane, image, frame, generation): (&CStr, u32, u32, u64),
        accept_shm: bool,
    ) -> (Code, Image) {
        let mut out = Image {
            format: 0,
            width: 0,
            height: 0,
            generation: 0,
            gap_ms: 0,
            frames: 0,
            length: 0,
            shm_name: [0; 32],
            body: empty_buffer(),
        };
        // SAFETY: the client is live, the pane is NUL-terminated and out is writable.
        let code = unsafe {
            ko_client_image(
                client,
                pane.as_ptr(),
                image,
                frame,
                generation,
                accept_shm,
                &mut out,
            )
        };
        (code, out)
    }

    #[test]
    fn an_image_frame_comes_as_a_shared_memory_name_or_a_body_and_a_missing_one_is_not_found() {
        let server = serve(
            "image",
            client_script(|socket, _| {
                welcomed(socket);
                wait_for_hangup(socket);
            })
            .plain(|request| {
                if !request.target.starts_with("/panes/pane_1/images/") {
                    return answer_empty(request);
                }
                if request.target.contains("/images/9/") {
                    return Some((
                        404,
                        r#"{"kind":"not_found","message":"image not found"}"#.to_owned(),
                    ));
                }
                if header(&request.head, "Ko-Accept-Shm").is_some() {
                    return Some((
                        200,
                        r#"{"name":"/ko-77-3","length":8,"format":"rgb","width":1,"height":2,"generation":42,"gap_ms":15,"frames":2}"#.to_owned(),
                    ));
                }
                Some((200, "PIXELS!!".to_owned()))
            }),
        );
        let fixture = Fixture::new();
        let client = fixture.connect(&server);
        assert!(matches!(fixture.next(), Seen::Welcome(..)));
        assert!(matches!(fixture.next(), Seen::Layout(0, ..)));

        let (code, mut shm) = image_of(client, (c"pane_1", 7, 2, 42), true);
        assert_eq!(code, Code::Ok);
        assert_eq!(
            (
                shm.format,
                shm.width,
                shm.height,
                shm.generation,
                shm.gap_ms,
                shm.frames,
                shm.length
            ),
            (1, 1, 2, 42, 15, 2, 8)
        );
        assert_eq!(
            // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
            unsafe { owned(shm.shm_name.as_ptr()) },
            "/ko-77-3"
        );
        assert!(shm.body.data.is_null());
        // SAFETY: this buffer is empty or owns its core allocation, freed once here.
        unsafe { freed_once_if_any(&mut shm.body) };
        let heads = server.heads("GET", "/panes/pane_1/images/7/frames/2?generation=42");
        assert_eq!(heads.len(), 1);
        assert!(
            header(&heads[0], "Ko-Accept-Shm") == Some("1")
                && heads[0].contains("Ko-Client: client_7"),
            "{}",
            heads[0]
        );

        let (code, mut body) = image_of(client, (c"pane_1", 7, 3, 99), false);
        assert_eq!(code, Code::Ok);
        assert_eq!(
            (
                body.format,
                body.width,
                body.height,
                body.generation,
                body.gap_ms,
                body.frames,
                body.length
            ),
            (2, 2, 1, 99, 40, 3, 8)
        );
        assert_eq!(
            // SAFETY: the callback or ABI keeps this string readable and NUL-terminated through this read.
            unsafe { owned(body.shm_name.as_ptr()) },
            ""
        );
        assert_eq!(
            // SAFETY: this core buffer remains allocated through this read.
            unsafe { contents(&body.body) },
            "PIXELS!!"
        );
        // SAFETY: body.body owns a core allocation that is not freed yet.
        unsafe { freed_once(&mut body.body) };
        let heads = server.heads("GET", "/panes/pane_1/images/7/frames/3?generation=99");
        assert!(header(&heads[0], "Ko-Accept-Shm").is_none(), "{}", heads[0]);

        for accept in [true, false] {
            let (code, mut gone) = image_of(client, (c"pane_1", 9, 1, 1), accept);
            assert_eq!(code, Code::NotFound);
            assert_eq!(
                // SAFETY: this core buffer remains allocated through this read.
                unsafe { contents(&gone.body) },
                "image not found"
            );
            // SAFETY: gone.body owns a core allocation that is not freed yet.
            unsafe { freed_once(&mut gone.body) };
        }
        for bad in [
            (c"bogus", 7, 1, 1),
            (c"pane_1", 0, 1, 1),
            (c"pane_1", 7, 0, 1),
            (c"pane_1", 7, 1, 0),
        ] {
            let (code, out) = image_of(client, bad, true);
            assert_eq!((code, out.body.data.is_null()), (Code::Argument, true));
        }
        let fetched = server.targets("GET");
        assert_eq!(
            fetched
                .iter()
                .filter(|target| target.starts_with("/panes/"))
                .count(),
            4,
            "a bad argument sends nothing: {fetched:?}"
        );
        close(client);
    }
}
