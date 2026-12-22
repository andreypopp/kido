use ko_wire::protocol::webview::FrameKind;

use super::*;
use crate::forward::{SendError, Sending};
use ko_wire::api::Route;
use ko_wire::protocol::CloseCode;
use ko_wire::protocol::page_view::AskId;
use ko_wire::protocol::webview::Headers;
use std::ops::Range;
use std::sync::Weak;

const MAX_DELIVERIES: usize = 16;
const MAX_DELIVERY_BYTES: usize = 1 << 20;

pub type WebviewResponseFn = unsafe extern "C" fn(*mut c_void, u16, *const WebviewHeader, usize);
pub type WebviewBodyFn = unsafe extern "C" fn(*mut c_void, *const u8, usize);
pub type WebviewEndFn = unsafe extern "C" fn(*mut c_void, Code, *const c_char);
pub type WebviewMessageFn = unsafe extern "C" fn(*mut c_void, *const u8, usize, bool);
pub type WebviewCloseFn = unsafe extern "C" fn(*mut c_void, Code, u16, *const c_char);
type NotifyFn = unsafe extern "C" fn(*mut c_void);
type ForwardCloseFn = unsafe extern "C" fn(*mut c_void, Code, ForwardEnd);

#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardEnd {
    Closed = 0,
    Refused,
    Unreachable,
    Timeout,
    Io,
    Limit,
    Protocol,
}
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct ForwardCallbacks {
    pub open: Option<NotifyFn>,
    pub data: Option<WebviewBodyFn>,
    pub eof: Option<NotifyFn>,
    pub drained: Option<NotifyFn>,
    pub close: Option<ForwardCloseFn>,
    pub user: *mut c_void,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TaskKind {
    Fetch,
    Socket,
    Forward,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct WebviewHeader {
    pub name: *const c_char,
    pub value: *const c_char,
}
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct WebviewFetchCallbacks {
    pub response: Option<WebviewResponseFn>,
    pub body: Option<WebviewBodyFn>,
    pub end: Option<WebviewEndFn>,
    pub user: *mut c_void,
}
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct WebviewSocketCallbacks {
    pub open: Option<WebviewResponseFn>,
    pub message: Option<WebviewMessageFn>,
    pub close: Option<WebviewCloseFn>,
    pub drained: Option<NotifyFn>,
    pub user: *mut c_void,
}
#[derive(Debug)]
pub(super) enum Callbacks {
    Fetch {
        response: WebviewResponseFn,
        body: WebviewBodyFn,
        end: WebviewEndFn,
    },
    Socket {
        open: WebviewResponseFn,
        message: WebviewMessageFn,
        close: WebviewCloseFn,
        drained: Option<NotifyFn>,
    },
    Forward {
        open: NotifyFn,
        data: WebviewBodyFn,
        eof: NotifyFn,
        drained: NotifyFn,
        close: ForwardCloseFn,
    },
}
impl Callbacks {
    fn kind(&self) -> TaskKind {
        match self {
            Self::Fetch { .. } => TaskKind::Fetch,
            Self::Socket { .. } => TaskKind::Socket,
            Self::Forward { .. } => TaskKind::Forward,
        }
    }

    fn drains(&self) -> bool {
        match self {
            Self::Fetch { .. } => false,
            Self::Socket { drained, .. } => drained.is_some(),
            Self::Forward { .. } => true,
        }
    }
}
#[derive(Debug)]
struct Receiving {
    budget: Budget,
    paused: bool,
    ended: bool,
}
impl Default for Receiving {
    fn default() -> Self {
        Self {
            budget: Budget::new(POST_COUNT - 1, POST_BYTES),
            paused: false,
            ended: false,
        }
    }
}
impl Receiving {
    fn blocked(&self) -> bool {
        self.budget.high(MAX_DELIVERIES, MAX_DELIVERY_BYTES)
    }
}
impl From<SendError> for Code {
    fn from(error: SendError) -> Self {
        match error {
            SendError::Closed => Self::Closed,
            SendError::Refused => Self::Refused,
            SendError::Exhausted => Self::Io,
        }
    }
}
#[derive(Debug)]
pub(super) struct Task {
    pub(super) id: u64,
    _slot: Slot,
    callbacks: Callbacks,
    user: User,
    shared: Weak<Shared>,
    closed: AtomicBool,
    joined: Mutex<bool>,
    idle: Condvar,
    receiving: Mutex<Receiving>,
    sending: Mutex<Sending>,
}
impl Task {
    pub(super) fn kind(&self) -> TaskKind {
        self.callbacks.kind()
    }
    pub(super) fn socket(&self) -> bool {
        self.kind() != TaskKind::Fetch
    }
    pub(super) fn forward(&self) -> bool {
        self.kind() == TaskKind::Forward
    }
    pub(super) fn cancelled(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
    pub(super) fn aborting(&self) -> bool {
        locked(&self.sending).aborting()
    }
    pub(super) fn opened(&self) -> bool {
        locked(&self.sending).opened(self.cancelled())
    }
    pub(super) fn ended(&self) -> bool {
        locked(&self.sending).ended()
    }
    pub(super) fn writing(&self, serial: u64, range: Option<Range<u64>>) -> bool {
        locked(&self.sending).writing(serial, range.map(|range| (range.start, range.end)))
    }
    pub(super) fn progress(&self, written: u64) -> usize {
        locked(&self.sending).progress(written)
    }
    pub(super) fn buffered(&self) -> usize {
        locked(&self.sending).buffered()
    }
    pub(super) fn backed_up(&self) -> bool {
        let receiving = locked(&self.receiving);
        receiving.paused || receiving.blocked()
    }
    pub(super) fn finish(&self) {
        self.ended();
        *locked(&self.joined) = true;
        self.idle.notify_all();
    }
    fn cancel(self: &Arc<Self>, shared: &Shared) {
        {
            let _posts = locked(&shared.posts);
            self.closed.store(true, Ordering::SeqCst);
        }
        self.ended();
        shared.lifecycle(Lifecycle::WebviewStop(Arc::clone(self)));
        let mut joined = locked(&self.joined);
        while !*joined {
            joined = self
                .idle
                .wait(joined)
                .unwrap_or_else(PoisonError::into_inner);
        }
        shared.barrier();
    }
}
#[derive(Debug)]
pub(super) enum WebviewEvent {
    ForwardOpen,
    ForwardEof,
    Drained,
    ForwardClose(Code, ForwardEnd),
    Response {
        status: u16,
        headers: Vec<(String, String)>,
    },
    Body(Vec<u8>),
    End(Code, CString),
    Message {
        data: tungstenite::Bytes,
        binary: FrameKind,
    },
    Close {
        result: Code,
        code: CloseCode,
        reason: CString,
    },
}
impl WebviewEvent {
    fn bytes(&self) -> usize {
        match self {
            Self::Response { headers, .. } => headers.iter().fold(0usize, |sum, (name, value)| {
                sum.saturating_add(name.len()).saturating_add(value.len())
            }),
            Self::ForwardOpen | Self::ForwardEof | Self::Drained | Self::ForwardClose(..) => 0,
            Self::Body(bytes) => bytes.len(),
            Self::Message { data, .. } => data.len(),
            Self::End(_, text) | Self::Close { reason: text, .. } => text.as_bytes().len(),
        }
    }
}
#[derive(Debug)]
pub(super) struct WebviewDelivery {
    task: Arc<Task>,
    event: WebviewEvent,
    charge: Option<usize>,
}
impl Drop for WebviewDelivery {
    fn drop(&mut self) {
        let Some(charge) = self.charge else {
            return;
        };
        let mut pending = locked(&self.task.receiving);
        let blocked = pending.blocked();
        pending.budget.release(charge);
        let resume = !pending.ended && blocked && !pending.blocked();
        drop(pending);
        if resume && let Some(shared) = self.task.shared.upgrade() {
            shared.lifecycle(Lifecycle::WebviewResume(Arc::clone(&self.task)));
        }
    }
}
pub(super) fn post_webview(
    shared: &Arc<Shared>,
    task: &Arc<Task>,
    event: WebviewEvent,
) -> Result<(), ()> {
    let mut pending = locked(&task.receiving);
    if pending.ended {
        return Err(());
    }
    let charge = if matches!(
        event,
        WebviewEvent::End(..) | WebviewEvent::Close { .. } | WebviewEvent::ForwardClose(..)
    ) {
        pending.ended = true;
        None
    } else {
        let bytes = event.bytes();
        if !pending.budget.reserve(bytes) {
            return Err(());
        }
        Some(bytes)
    };
    drop(pending);
    post(
        shared,
        Posted::Webview(WebviewDelivery {
            task: Arc::clone(task),
            event,
            charge,
        }),
    );
    Ok(())
}
impl WebviewDelivery {
    pub(super) fn bytes(&self) -> usize {
        self.event.bytes()
    }

    pub(super) fn live(&self) -> bool {
        !self.task.cancelled()
    }

    pub(super) fn deliver(&self) {
        let user = self.task.user.0;
        // SAFETY: callbacks and user follow ko_client.h; all buffers live through this call.
        unsafe {
            match (&self.task.callbacks, &self.event) {
                (Callbacks::Fetch { response, .. }, WebviewEvent::Response { status, headers })
                | (
                    Callbacks::Socket { open: response, .. },
                    WebviewEvent::Response { status, headers },
                ) => {
                    let strings: Vec<_> = headers
                        .iter()
                        .map(|(name, value)| (string(name), string(value)))
                        .collect();
                    let fields: Vec<_> = strings
                        .iter()
                        .map(|(name, value)| WebviewHeader {
                            name: name.as_ptr(),
                            value: value.as_ptr(),
                        })
                        .collect();
                    response(user, *status, fields.as_ptr(), fields.len());
                }
                (Callbacks::Fetch { body, .. }, WebviewEvent::Body(data)) => {
                    body(user, data.as_ptr(), data.len())
                }
                (Callbacks::Fetch { end, .. }, WebviewEvent::End(code, message)) => {
                    end(user, *code, message.as_ptr())
                }
                (Callbacks::Forward { open, .. }, WebviewEvent::ForwardOpen) => open(user),
                (Callbacks::Forward { data, .. }, WebviewEvent::Message { data: bytes, .. }) => {
                    data(user, bytes.as_ptr(), bytes.len())
                }
                (Callbacks::Forward { eof, .. }, WebviewEvent::ForwardEof) => eof(user),
                (Callbacks::Forward { drained, .. }, WebviewEvent::Drained)
                | (
                    Callbacks::Socket {
                        drained: Some(drained),
                        ..
                    },
                    WebviewEvent::Drained,
                ) => drained(user),
                (Callbacks::Socket { message, .. }, WebviewEvent::Message { data, binary }) => {
                    message(user, data.as_ptr(), data.len(), bool::from(*binary))
                }
                (
                    Callbacks::Socket { close, .. },
                    WebviewEvent::Close {
                        result,
                        code,
                        reason,
                    },
                ) => close(user, *result, (*code).into(), reason.as_ptr()),
                (Callbacks::Forward { close, .. }, WebviewEvent::ForwardClose(result, end)) => {
                    close(user, *result, *end)
                }
                _ => {}
            }
        }
    }
}
#[derive(Debug)]
pub struct WebviewHandle {
    task: Arc<Task>,
    shared: Arc<Shared>,
}

#[derive(Debug)]
struct WebviewCall {
    handle: Arc<WebviewHandle>,
    _call: Call,
}

impl std::ops::Deref for WebviewCall {
    type Target = WebviewHandle;

    fn deref(&self) -> &WebviewHandle {
        &self.handle
    }
}

fn webview_call(handle: *const WebviewHandle, kind: TaskKind) -> Result<WebviewCall, Code> {
    let handle = match locked(&HANDLES).get(handle.addr()) {
        Some(HandleEntry::Webview(handle)) if handle.task.kind() == kind => Arc::clone(handle),
        _ => return Err(Code::Argument),
    };
    let call = handle.shared.acquire()?;
    if handle.task.cancelled() {
        return Err(Code::Closed);
    }
    Ok(WebviewCall {
        handle,
        _call: call,
    })
}

macro_rules! webview_call {
    ($handle:expr, $kind:expr) => {
        match webview_call($handle, $kind) {
            Ok(handle) => handle,
            Err(code) => return code,
        }
    };
}

impl WebviewHandle {
    fn write(&self, len: usize, message: impl FnOnce() -> tungstenite::Message) -> Code {
        let mut sending = locked(&self.task.sending);
        let mut commands = locked(&self.shared.commands);
        if !self.shared.open() {
            return Code::Closed;
        }
        let charge = if self.task.callbacks.drains() {
            None
        } else {
            let bytes = len.saturating_add(14);
            if !commands.reserve(bytes) {
                return Code::Refused;
            }
            Some(bytes)
        };
        let serial = match sending.reserve(len, self.task.cancelled()) {
            Ok(serial) => serial,
            Err(error) => {
                if let Some(bytes) = charge {
                    commands.release(bytes);
                }
                return error.into();
            }
        };
        commands.enqueue(
            Command::WebviewWrite(
                Arc::clone(&self.task),
                Write::Send {
                    serial,
                    message: message(),
                },
            ),
            charge,
        );
        self.shared.wake.wake();
        Code::Ok
    }

    fn close(&self, code: CloseCode, reason: protocol::CloseReason) -> Code {
        let mut sending = locked(&self.task.sending);
        if !self.shared.open() || self.task.cancelled() || !sending.close() {
            return Code::Closed;
        }
        self.shared.lifecycle(Lifecycle::WebviewWrite(
            Arc::clone(&self.task),
            Write::Close { code, reason },
        ));
        Code::Ok
    }
}
#[derive(Debug)]
pub(super) enum Write {
    Send {
        serial: u64,
        message: tungstenite::Message,
    },
    Close {
        code: CloseCode,
        reason: protocol::CloseReason,
    },
}
#[derive(Debug)]
pub(super) struct Request {
    pub(super) route: Route,
    pub(super) headers: Headers,
    pub(super) body: Vec<u8>,
}
// SAFETY: the pointers follow ko_client.h and stay readable for the lifetime of scope.
unsafe fn request_of(
    scope: &(),
    pane: *const c_char,
    method: &str,
    path: *const c_char,
    (headers, count): (*const WebviewHeader, usize),
    (body, len): (*const u8, usize),
) -> Option<Request> {
    // SAFETY: pane and path are NUL-terminated for scope by contract.
    let (pane, path) = unsafe { (text_of(pane, scope)?, text_of(path, scope)?) };
    let pane = pane.parse::<PaneId>().ok()?;
    if !path.starts_with('/') || len > ko_wire::http::MAX_BODY {
        return None;
    }
    let route = Route::of_request(method, &format!("/panes/{pane}/webview{path}")).ok()?;
    // SAFETY: headers holds count records whose strings are NUL-terminated for scope,
    // and body is readable for len bytes, by contract.
    let (fields, body) = unsafe {
        (
            slice_of(headers, count, scope)?,
            slice_of(body, len, scope)?,
        )
    };
    let headers = Headers::try_from(
        fields
            .iter()
            .map(|field| {
                // SAFETY: each field's strings are NUL-terminated for scope by contract.
                let (name, value) =
                    unsafe { (text_of(field.name, scope)?, text_of(field.value, scope)?) };
                Some((name.to_owned(), value.to_owned()))
            })
            .collect::<Option<Vec<_>>>()?,
    )
    .ok()?;
    Some(Request {
        route,
        headers,
        body: body.to_vec(),
    })
}
fn opened(
    client: &Client,
    slots: &Arc<Mutex<Budget>>,
    request: Request,
    callbacks: Callbacks,
    user: User,
    out: *mut *mut WebviewHandle,
) -> Code {
    let shared = &client.shared;
    let (method, target) = request.route.to_request();
    let bytes = request.headers.pairs().iter().fold(
        request
            .body
            .len()
            .saturating_add(method.len())
            .saturating_add(target.as_str().len()),
        |sum, (name, value)| {
            sum.saturating_add(name.len())
                .saturating_add(value.len())
                .saturating_add(4)
        },
    );
    let mut commands = locked(&shared.commands);
    if !shared.open() || !shared.up.load(Ordering::SeqCst) {
        return Code::Closed;
    }
    let Some(slot) = Slot::acquire(slots) else {
        return Code::Refused;
    };
    if !commands.reserve(bytes) {
        return Code::Refused;
    }
    let Some(reservation) = Reservation::new() else {
        commands.release(bytes);
        return Code::Io;
    };
    let handle_id = reservation.0;
    let id = handle_id as u64;
    let sending = Sending::new(callbacks.drains());
    let task = Arc::new(Task {
        id,
        _slot: slot,
        callbacks,
        user,
        shared: Arc::downgrade(shared),
        closed: AtomicBool::new(false),
        joined: Mutex::new(false),
        idle: Condvar::new(),
        receiving: Mutex::new(Receiving::default()),
        sending: Mutex::new(sending),
    });
    let handle = Arc::new(WebviewHandle {
        task: Arc::clone(&task),
        shared: Arc::clone(shared),
    });
    if reservation.publish(HandleEntry::Webview(handle)).is_err() {
        commands.release(bytes);
        return Code::Io;
    }
    // SAFETY: each entry point checked out and its caller supplies writable storage.
    unsafe { out.write(std::ptr::without_provenance_mut(handle_id)) };
    commands.enqueue(Command::WebviewStart(task, request), Some(bytes));
    drop(commands);
    shared.wake.wake();
    Code::Ok
}
fn cancel(handle: *mut WebviewHandle, kind: TaskKind) -> Code {
    let Some(HandleEntry::Webview(handle)) = remove_handle(
        handle.addr(),
        |entry| matches!(entry, HandleEntry::Webview(handle) if handle.task.kind() == kind),
    ) else {
        return Code::Argument;
    };
    handle.task.cancel(&handle.shared);
    Code::Ok
}
/// # Safety
/// The client, input buffers, callbacks and output pointer follow ko_client.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_webview_fetch(
    client_: *const Client,
    pane: *const c_char,
    method: *const c_char,
    path: *const c_char,
    headers: *const WebviewHeader,
    count: usize,
    body: *const u8,
    len: usize,
    callbacks: *const WebviewFetchCallbacks,
    out: *mut *mut WebviewHandle,
) -> Code {
    let client = client_call!(client_);
    if out.is_null() {
        return Code::Argument;
    }
    // SAFETY: out is writable and callbacks is null or a readable callback record.
    unsafe {
        *out = std::ptr::null_mut();
    }
    // SAFETY: callbacks follows the header's storage contract.
    let Some(callbacks) = (unsafe { callbacks.as_ref() }) else {
        return Code::Argument;
    };
    let scope = ();
    // SAFETY: method is NUL-terminated for this call by contract.
    let method = unsafe { text_of(method, &scope) };
    let (Some(client), Some(method), Some(response), Some(body_fn), Some(end)) = (
        Some(client),
        method,
        callbacks.response,
        callbacks.body,
        callbacks.end,
    ) else {
        return Code::Argument;
    };
    // SAFETY: the request's pointers follow ko_client.h for this call.
    let Some(request) =
        (unsafe { request_of(&scope, pane, method, path, (headers, count), (body, len)) })
    else {
        return Code::Argument;
    };
    opened(
        &client,
        &client.shared.task_slots,
        request,
        Callbacks::Fetch {
            response,
            body: body_fn,
            end,
        },
        User(callbacks.user),
        out,
    )
}
/// # Safety
/// The handle is live and no other call uses it during cancellation.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_webview_fetch_cancel(handle: *mut WebviewHandle) -> Code {
    cancel(handle, TaskKind::Fetch)
}
/// # Safety
/// The client, strings, headers, callbacks and output pointer follow ko_client.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_webview_ws_open(
    client_: *const Client,
    pane: *const c_char,
    path: *const c_char,
    headers: *const WebviewHeader,
    count: usize,
    callbacks: *const WebviewSocketCallbacks,
    out: *mut *mut WebviewHandle,
) -> Code {
    let client = client_call!(client_);
    if out.is_null() {
        return Code::Argument;
    }
    // SAFETY: out is writable and callbacks is null or a readable callback record.
    unsafe {
        *out = std::ptr::null_mut();
    }
    // SAFETY: callbacks follows the header's storage contract.
    let Some(callbacks) = (unsafe { callbacks.as_ref() }) else {
        return Code::Argument;
    };
    let (Some(client), Some(open), Some(message), Some(close)) = (
        Some(client),
        callbacks.open,
        callbacks.message,
        callbacks.close,
    ) else {
        return Code::Argument;
    };
    let scope = ();
    // SAFETY: the request's pointers follow ko_client.h for this call.
    let Some(request) = (unsafe {
        request_of(
            &scope,
            pane,
            "GET",
            path,
            (headers, count),
            (std::ptr::null(), 0),
        )
    }) else {
        return Code::Argument;
    };
    opened(
        &client,
        &client.shared.task_slots,
        request,
        Callbacks::Socket {
            open,
            message,
            close,
            drained: callbacks.drained,
        },
        User(callbacks.user),
        out,
    )
}
/// # Safety
/// The client, pane, callbacks and output pointer follow ko_client.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_page_answer_open(
    client_: *const Client,
    pane: *const c_char,
    ask: u64,
    callbacks: *const WebviewSocketCallbacks,
    out: *mut *mut WebviewHandle,
) -> Code {
    if out.is_null() {
        return Code::Argument;
    }
    // SAFETY: out points to writable storage by contract.
    unsafe { out.write(std::ptr::null_mut()) };
    let client = client_call!(client_);
    let scope = ();
    // SAFETY: pane is NUL-terminated and callbacks is null or a readable record by contract.
    let (pane, callbacks) = unsafe { (text_of(pane, &scope), callbacks.as_ref()) };
    let (Some(Ok(pane)), Some(callbacks)) = (pane.map(str::parse), callbacks) else {
        return Code::Argument;
    };
    let (Some(open), Some(message), Some(close), Some(drained)) = (
        callbacks.open,
        callbacks.message,
        callbacks.close,
        callbacks.drained,
    ) else {
        return Code::Argument;
    };
    opened(
        &client,
        &client.shared.answer_slots,
        Request {
            route: Route::InspectPage {
                pane,
                client: None,
                session: None,
                ask: Some(AskId::new(ask)),
            },
            headers: Headers::default(),
            body: Vec::new(),
        },
        Callbacks::Socket {
            open,
            message,
            close,
            drained: Some(drained),
        },
        User(callbacks.user),
        out,
    )
}
/// # Safety
/// The handle is live; data is readable for len bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_webview_ws_send(
    handle: *const WebviewHandle,
    data: *const u8,
    len: usize,
    binary: bool,
) -> Code {
    let scope = ();
    // SAFETY: data is readable for len bytes during this call by contract.
    let data = unsafe { slice_of(data, len, &scope) };
    let Some(data) = data else {
        return Code::Argument;
    };
    let handle = webview_call!(handle, TaskKind::Socket);
    if len > protocol::EXEC_CHUNK || (len == 0 && handle.task.callbacks.drains()) {
        return Code::Invalid;
    }
    let message = match FrameKind::from(binary).into_message(data.to_vec()) {
        Ok(message) => message,
        Err(_) => return Code::Invalid,
    };
    handle.write(len, || message)
}
/// # Safety
/// The handle is live and reason is a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_webview_ws_close(
    handle: *const WebviewHandle,
    code: u16,
    reason: *const c_char,
) -> Code {
    let scope = ();
    // SAFETY: reason is NUL-terminated for this call by contract.
    let reason = unsafe { text_of(reason, &scope) };
    let (Some(reason), Ok(code)) = (reason, CloseCode::try_from(code)) else {
        return Code::Argument;
    };
    let handle = webview_call!(handle, TaskKind::Socket);
    let Ok(reason) = protocol::CloseReason::try_from(reason.to_owned()) else {
        return Code::Invalid;
    };
    handle.close(code, reason)
}
/// # Safety
/// The handle is live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_webview_ws_buffered_amount(handle: *const WebviewHandle) -> usize {
    webview_call(handle, TaskKind::Socket).map_or(0, |handle| handle.task.buffered())
}
/// # Safety
/// The handle is live and no other call uses it during cancellation.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_webview_ws_cancel(handle: *mut WebviewHandle) -> Code {
    cancel(handle, TaskKind::Socket)
}

/// # Safety
/// The client, callbacks and output pointer follow ko_client.h.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_client_forward_open(
    client_: *const Client,
    port: u16,
    callbacks: *const ForwardCallbacks,
    out: *mut *mut WebviewHandle,
) -> Code {
    if out.is_null() {
        return Code::Argument;
    }
    // SAFETY: out points to writable storage by contract.
    unsafe { out.write(std::ptr::null_mut()) };
    let client = client_call!(client_);
    let Ok(port) = ko_wire::api::Port::try_from(port) else {
        return Code::Argument;
    };
    // SAFETY: callbacks is null or points to a readable record by contract.
    let Some(callbacks) = (unsafe { callbacks.as_ref() }) else {
        return Code::Argument;
    };
    let (Some(open), Some(data), Some(eof), Some(drained), Some(close)) = (
        callbacks.open,
        callbacks.data,
        callbacks.eof,
        callbacks.drained,
        callbacks.close,
    ) else {
        return Code::Argument;
    };
    opened(
        &client,
        &client.shared.task_slots,
        Request {
            route: Route::Forward { port },
            headers: Headers::default(),
            body: Vec::new(),
        },
        Callbacks::Forward {
            open,
            data,
            eof,
            drained,
            close,
        },
        User(callbacks.user),
        out,
    )
}

/// # Safety
/// The handle is live and data is readable for len bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_forward_write(
    handle: *const WebviewHandle,
    data: *const u8,
    len: usize,
) -> Code {
    let handle = webview_call!(handle, TaskKind::Forward);
    if len == 0 || len > protocol::EXEC_CHUNK {
        return Code::Invalid;
    }
    // SAFETY: data is readable for len bytes during this call by contract.
    let Some(data) = (unsafe { slice_of(data, len, &()) }) else {
        return Code::Argument;
    };
    handle.write(len, || tungstenite::Message::binary(data.to_vec()))
}

/// # Safety
/// The handle is live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_forward_shutdown(handle: *const WebviewHandle) -> Code {
    let handle = webview_call!(handle, TaskKind::Forward);
    let mut sending = locked(&handle.task.sending);
    if !handle.shared.open() {
        return Code::Closed;
    }
    let serial = match sending.shutdown() {
        Ok(serial) => serial,
        Err(error) => return error.into(),
    };
    handle.shared.lifecycle(Lifecycle::WebviewWrite(
        Arc::clone(&handle.task),
        Write::Send {
            serial,
            message: tungstenite::Message::Binary(tungstenite::Bytes::new()),
        },
    ));
    Code::Ok
}

/// # Safety
/// The handle is live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_forward_pause(handle: *const WebviewHandle, pause: bool) -> Code {
    let handle = webview_call!(handle, TaskKind::Forward);
    if locked(&handle.task.sending).is_ended() {
        return Code::Closed;
    }
    let mut receiving = locked(&handle.task.receiving);
    if !handle.shared.open() {
        return Code::Closed;
    }
    if receiving.paused != pause {
        receiving.paused = pause;
        handle
            .shared
            .lifecycle(Lifecycle::WebviewResume(Arc::clone(&handle.task)));
    }
    Code::Ok
}

/// # Safety
/// The handle is live.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_forward_close(handle: *const WebviewHandle) -> Code {
    let handle = webview_call!(handle, TaskKind::Forward);
    handle.close(CloseCode::NORMAL, protocol::CloseReason::EMPTY)
}

/// # Safety
/// The handle is live and no other call uses it during cancellation.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ko_forward_cancel(handle: *mut WebviewHandle) -> Code {
    cancel(handle, TaskKind::Forward)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    pub(in crate::ffi) fn socket_task(bytes: usize) -> (Arc<Task>, u64) {
        unsafe extern "C" fn open(_: *mut c_void, _: u16, _: *const WebviewHeader, _: usize) {}
        unsafe extern "C" fn message(_: *mut c_void, _: *const u8, _: usize, _: bool) {}
        unsafe extern "C" fn close(_: *mut c_void, _: Code, _: u16, _: *const c_char) {}
        let task = Arc::new(Task {
            id: 0,
            _slot: Slot::acquire(&Arc::new(Mutex::new(Budget::new(1, 0)))).unwrap(),
            callbacks: Callbacks::Socket {
                open,
                message,
                close,
                drained: None,
            },
            user: User(std::ptr::null_mut()),
            shared: Weak::new(),
            closed: AtomicBool::new(false),
            joined: Mutex::new(false),
            idle: Condvar::new(),
            receiving: Mutex::new(Receiving::default()),
            sending: Mutex::new(Sending::new(false)),
        });
        assert!(task.opened());
        let serial = locked(&task.sending).reserve(bytes, false).unwrap();
        (task, serial)
    }
    #[test]
    fn a_send_after_the_socket_ends_cannot_reserve_bytes() {
        let (task, _) = socket_task(3);
        task.finish();
        assert_eq!(
            locked(&task.sending).reserve(3, false),
            Err(SendError::Closed)
        );
        assert_eq!(task.buffered(), 0);
    }
}
