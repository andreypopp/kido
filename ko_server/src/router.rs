use std::sync::Arc;

use ko_sys::event::{Poll, Token};
use serde::Serialize;

use crate::authority::{self, Denial, Headers, acts_as};
use crate::client::Client;
use crate::conn::{Conn, Payload, Phase, Request as Incoming};
use crate::link::{Link, Role};
use crate::page_view::{PictureStage, SessionStage, Stage};
use crate::pane_proc::{Life, Refusal};
use crate::person::{self, Caller};
use crate::runtime::exec::Session;
use crate::server::Origin;
use crate::state::{Owner, PutFailure, State};
use crate::view::View;
use crate::ws::{self, Ws};
use ko_pane_wire::frame::ImageKey;
use ko_sys::mapping::Named;
use ko_wire::api::{Offset, Request, Route, routes};
use ko_wire::http::{self, LAST_CHUNK, Status};
use ko_wire::ids::{ClientId, PaneId, PaneToken};
use ko_wire::protocol::{
    self, ACCEPT_SHM_HEADER, Empty, Error, ErrorKind, IMAGE_FORMAT_HEADER, IMAGE_FRAMES_HEADER,
    IMAGE_GAP_HEADER, IMAGE_GENERATION_HEADER, IMAGE_HEIGHT_HEADER, IMAGE_WIDTH_HEADER, ImageShm,
    InputResult, PROTOCOL_HEADER, PasteResult, ServerVersion, VT_HEADER, check_version,
};
use ko_wire::route::{self, Alt, Endpoint, Invalid};

fn reply<E: Endpoint>(conn: &mut Conn, result: Result<E::Reply, Error>)
where
    E::Reply: Serialize,
{
    match result {
        Ok(value) => ok::<E>(conn, &value),
        Err(Error { kind, message }) => error(conn, kind, message),
    }
}

fn respond(conn: &mut Conn, status: Status, body: &str) {
    conn.out
        .send(http::json_response(status, body, http::Policy::Control));
}

fn ok<E: Endpoint>(conn: &mut Conn, value: &E::Reply)
where
    E::Reply: Serialize,
{
    respond(conn, Status::Ok, &protocol::json(value));
}

fn alt<E: Alt<CODE>, const CODE: u16>(conn: &mut Conn, body: &E::Body, policy: http::Policy)
where
    E::Body: Serialize,
{
    conn.out.send(http::json_response(
        E::STATUS,
        &protocol::json(body),
        policy,
    ));
}

pub(crate) fn error(conn: &mut Conn, kind: ErrorKind, message: impl Into<String>) {
    let status = kind.status();
    conn.out.send(http::error_reply(
        &Error::new(kind, message),
        status,
        http::Policy::Control,
    ));
}

pub(crate) fn uploaded(conn: &mut Conn, result: std::io::Result<protocol::Dropped>) {
    match result {
        Ok(value) => ok::<routes::UploadDrop>(conn, &value),
        Err(failure) => error(conn, ErrorKind::Io, failure.to_string()),
    }
}

fn proxy_refusal<E: Alt<429, Body = Error> + Alt<502, Body = Error> + Alt<503, Body = Error>>(
    conn: &mut Conn,
    refusal: crate::webview::Refusal,
) {
    use crate::webview::Refusal;
    match refusal {
        Refusal::Full => alt::<E, 429>(
            conn,
            &Error::new(ErrorKind::Refused, "too many webview requests"),
            http::Policy::Webview,
        ),
        Refusal::Unavailable => alt::<E, 503>(
            conn,
            &Error::new(ErrorKind::Unavailable, "the program is not serving"),
            http::Policy::Webview,
        ),
        Refusal::Exhausted => alt::<E, 502>(
            conn,
            &Error::new(ErrorKind::Io, "webview request serial exhausted"),
            http::Policy::Webview,
        ),
        Refusal::Error(error) => conn.out.send(http::error_reply(
            &error,
            error.kind.status(),
            http::Policy::Webview,
        )),
    }
}

fn handshake(state: &mut State, index: usize, head: &http::Head) -> Option<Vec<u8>> {
    let response = ws::handshake(head)
        .map(|accept| http::switching_protocols(&accept, &[], http::Policy::Control));
    if response.is_none() {
        error(
            &mut state.conns[index],
            ErrorKind::Invalid,
            "Didn't pass scrutiny",
        );
    }
    response
}

pub(crate) fn upgrade(
    state: &mut State,
    poll: &mut Poll,
    index: usize,
    response: Vec<u8>,
    role: Role,
    ws: Ws,
) {
    let Some(conn) = state.conns.get_mut(index) else {
        return;
    };
    conn.out.send(response);
    if matches!(role, Role::View(_)) {
        conn.out.view(
            Arc::clone(&state.spill_dir),
            state.config.view_queue.spill_bytes,
            ws::overflow_close(),
        );
    }
    conn.phase = Phase::Ws(Box::new(Link { ws, role }));
    let _ = poll.start(conn.timer, ws::PING_INTERVAL, None);
}

fn acting(
    state: &State,
    (pane, token): (Option<&str>, Option<&str>),
    origin: &Origin,
) -> Result<Option<PaneId>, Error> {
    let (origin, runtime) = match origin {
        Origin::Host | Origin::Proxy => (authority::Origin::Host, None),
        Origin::Runtime(runtime) => (authority::Origin::Runtime, Some(runtime)),
    };
    let headers = match (pane.map(str::parse::<PaneId>), token) {
        (None, None) => Headers::Absent,
        (None, Some(_)) => Headers::TokenOnly,
        (Some(Err(_)), _) => Headers::InvalidPane,
        (Some(Ok(_)), None) => Headers::PaneOnly,
        (Some(Ok(pane)), Some(token)) => Headers::Both(
            pane.number(),
            token
                .parse::<PaneToken>()
                .ok()
                .zip(state.panes.find(pane))
                .map(|(given, pane)| pane.credential(runtime, &given)),
        ),
    };
    authority::authenticate(origin, headers)
        .map(|id| id.map(PaneId::new))
        .map_err(|denial| {
            let (kind, message) = match denial {
                Denial::TokenOnly => (ErrorKind::Refused, "Ko-Pane-Token needs Ko-Pane"),
                Denial::InvalidPane => (ErrorKind::Invalid, "invalid Ko-Pane"),
                Denial::PaneOnly => (ErrorKind::Refused, "Ko-Pane needs Ko-Pane-Token"),
                Denial::TokenMismatch => {
                    (ErrorKind::Refused, "Ko-Pane-Token does not match Ko-Pane")
                }
                Denial::RuntimeIdentity => (
                    ErrorKind::Refused,
                    "a runtime connection must act as one of its panes",
                ),
            };
            Error::new(kind, message)
        })
}

pub(crate) fn handle(state: &mut State, poll: &mut Poll, index: usize, incoming: Incoming) {
    let Incoming {
        head,
        body: payload,
    } = incoming;
    let Some(conn) = state.conns.get_mut(index) else {
        return;
    };
    let route = match Route::of_request(&head.method, &head.target) {
        Ok(route) => Some(route),
        Err(Invalid::NoRoute) => None,
        Err(invalid) => return error(conn, ErrorKind::Invalid, invalid.to_string()),
    };
    let policy = if route.as_ref().is_some_and(|route| route.is_proxy()) {
        http::Policy::Webview
    } else {
        http::Policy::Control
    };
    let ours = protocol::version();
    let admitted = (|| -> Result<_, Error> {
        let discovery = route == Some(Route::Version {});
        check_version(
            head.header(PROTOCOL_HEADER)
                .or(discovery.then_some(ours.protocol.as_str())),
            head.header(VT_HEADER)
                .or(discovery.then_some(ours.vt.as_str())),
        )?;
        if head.header("origin").is_some() && policy != http::Policy::Webview {
            return Err(Error::new(
                ErrorKind::Refused,
                "Origin is not permitted on this unix server",
            ));
        }
        let client = head
            .header(protocol::CLIENT_HEADER)
            .map(|text| text.parse::<ClientId>().ok());
        if client.is_some_and(|client| !client.is_some_and(|client| state.registered(client))) {
            return Err(Error::new(ErrorKind::Gone, "client is closed"));
        }
        let client = client.flatten();
        let origin = &state.conns[index].origin;
        let caller = acting(
            state,
            (
                head.header(protocol::PANE_HEADER),
                head.header(protocol::PANE_TOKEN_HEADER),
            ),
            origin,
        )?;
        let person = person::of_request(origin, &head, &state.owner)?;
        let who = match caller {
            Some(pane) => Caller::Pane(pane),
            None => Caller::User(person),
        };
        let route = route.ok_or_else(|| Error::new(ErrorKind::Missing, "resource not found"))?;
        if route
            .pane()
            .is_some_and(|pane| state.panes.find(pane).is_none())
        {
            return Err(Error::new(ErrorKind::Missing, "pane not found"));
        }
        if let (Origin::Runtime(runtime), Some(caller)) = (origin, caller) {
            state.runtime_gate(runtime, caller, &route)?;
        }
        match &route {
            Route::View { id, .. }
            | Route::Input { id, .. }
            | Route::Screen { id, .. }
            | Route::Search { id, .. }
            | Route::Image { id, .. }
            | Route::ClearHistory { id } => {
                state.pane(*id)?.require_terminal()?;
            }
            Route::Forward { .. } if caller.is_some() => {
                return Err(Error::new(
                    ErrorKind::Refused,
                    "port forwarding is for the user",
                ));
            }
            Route::UploadDrop { id, .. } => {
                acts_as(caller, *id, "upload only to itself")?;
                state.live(*id)?.require_terminal()?;
            }
            _ => {}
        }
        let bytes = match &payload {
            Payload::Bytes(bytes) => bytes.as_slice(),
            Payload::Oversized { length, limit } => {
                return Err(Error::new(
                    ErrorKind::Invalid,
                    format!("the body is {length} bytes; the limit is {limit} bytes"),
                ));
            }
            Payload::Stream(_) => &[],
        };
        let method = route.method();
        let request = route
            .with_body(bytes)
            .map_err(|invalid| Error::new(ErrorKind::Invalid, invalid.to_string()))?;
        Ok((request, who, client, method))
    })();
    let (request, who, client, method) = match admitted {
        Ok(admitted) => admitted,
        Err(error) => {
            state.conns[index]
                .out
                .send(http::error_reply(&error, error.kind.status(), policy));
            return;
        }
    };
    let caller = who.pane();
    state.conns[index].caller = Some(who.clone());
    let Some(token) = state.token(index) else {
        return;
    };
    let origin = state.conns[index].origin.clone();
    match request {
        Request::UploadDrop {
            id,
            name,
            ssh,
            body: _,
        } => {
            let Payload::Stream(length) = payload else {
                return error(
                    &mut state.conns[index],
                    ErrorKind::Invalid,
                    "this body must be streamed",
                );
            };
            let admitted = acts_as(caller, id, "upload only to itself")
                .and_then(|()| state.begin_upload(poll, index, id, name, ssh, length));
            if let Err(failure) = admitted {
                error(&mut state.conns[index], failure.kind, failure.message);
            }
        }
        Request::Version {} => {
            let version = ServerVersion {
                version: ours,
                instance: state.instance().clone(),
                status_record_limit: protocol::MAX_STATUS_RECORDS,
                status_record_byte_limit: protocol::MAX_STATUS_BYTES,
            };
            ok::<routes::Version>(&mut state.conns[index], &version);
        }
        Request::ListClients {} => {
            let clients = state.list_clients();
            ok::<routes::ListClients>(&mut state.conns[index], &clients);
        }
        Request::ListPanes {} => {
            let listing = match (&origin, caller) {
                (Origin::Runtime(runtime), Some(caller)) => {
                    state
                        .visible_layout(&state.visible_to(runtime, caller))
                        .panes
                }
                _ => state.layout_panes().panes,
            };
            ok::<routes::ListPanes>(&mut state.conns[index], &listing);
        }
        Request::GetPane { id } => {
            if let Some(listing) = state.pane_listing(id) {
                ok::<routes::GetPane>(&mut state.conns[index], &listing);
            }
        }
        Request::GetLayout {} => {
            let layout = match (&origin, caller) {
                (Origin::Runtime(runtime), Some(caller)) => {
                    state.visible_layout(&state.visible_to(runtime, caller))
                }
                _ => state.layout_panes(),
            };
            ok::<routes::GetLayout>(&mut state.conns[index], &layout);
        }
        Request::PutLayout { body } => match state.put_layout(poll, body, caller) {
            Ok(snapshot) => ok::<routes::PutLayout>(&mut state.conns[index], &snapshot),
            Err(PutFailure::Stale(snapshot)) => {
                alt::<routes::PutLayout, 409>(
                    &mut state.conns[index],
                    &snapshot,
                    http::Policy::Control,
                );
            }
            Err(failure) => {
                reply::<routes::PutLayout>(&mut state.conns[index], Err(failure.into()));
            }
        },
        Request::NewPane { body } => {
            let result = state.new_pane(poll, caller, &origin, body);
            reply::<routes::NewPane>(&mut state.conns[index], result);
        }
        Request::StopPane { id, body } => {
            if let Some(result) = state.stop_route(poll, index, caller, id, body.wait_ms) {
                reply::<routes::StopPane>(&mut state.conns[index], result);
            }
        }
        Request::ClearHistory { id } => {
            state.clear_history(poll, id);
            ok::<routes::ClearHistory>(&mut state.conns[index], &Empty {});
        }
        Request::Client {} => {
            let Some(response) = handshake(state, index, &head) else {
                return;
            };
            let id = state.client_id();
            let ws = Ws::new(state.conns[index].rest());
            upgrade(
                state,
                poll,
                index,
                response,
                Role::Client(Client::new(id)),
                ws,
            );
            state.read_ws(poll, index);
        }
        Request::Forward { port } => {
            let Some(response) = handshake(state, index, &head) else {
                return;
            };
            let ws = Ws::forward(state.conns[index].rest());
            upgrade(
                state,
                poll,
                index,
                response,
                Role::Forward(crate::state::forward::Forward::new()),
                ws,
            );
            state.start_forward(poll, index, port);
        }
        Request::PostMessage { id, body } => {
            if let Some(result) = state.post_message(poll, index, who, id, body) {
                reply::<routes::PostMessage>(&mut state.conns[index], result);
            }
        }
        Request::ListPageViews { pane } => {
            let result = state.list_page_views(&origin, pane);
            reply::<routes::ListPageViews>(&mut state.conns[index], result);
        }
        Request::PagePicture { pane, client } => {
            if let Err(Error { kind, message }) =
                state.ask_page_view(poll, index, (pane, client, caller), |timer| {
                    Stage::Picture(PictureStage::Asked { timer })
                })
            {
                error(&mut state.conns[index], kind, message);
            }
        }
        Request::InspectPage {
            pane,
            client: named,
            session,
            ask,
        } => {
            let Some(response) = handshake(state, index, &head) else {
                return;
            };
            let result = match ask {
                None => state.ask_page_view(poll, index, (pane, named, caller), |timer| {
                    Stage::Session {
                        kind: session.unwrap_or(protocol::page_view::SessionKind::Look),
                        stage: SessionStage::Asked { timer, response },
                    }
                }),
                Some(_) if named.is_some() || session.is_some() => Err(Error::new(
                    ErrorKind::Invalid,
                    "ask takes no client or session",
                )),
                Some(ask) => {
                    state.answer_page_ask(poll, index, (pane, ask), (caller, client), response)
                }
            };
            if let Err(Error { kind, message }) = result {
                error(&mut state.conns[index], kind, message);
            }
        }
        Request::WebviewServe { id } => {
            if let Err(Error { kind, message }) =
                state.admit_stream(caller, id, crate::state::Stream::Webview)
            {
                return error(&mut state.conns[index], kind, message);
            }
            let Some(response) = handshake(state, index, &head) else {
                return;
            };
            let ws = Ws::flow(state.conns[index].rest());
            upgrade(state, poll, index, response, Role::WebviewServe(id), ws);
            state.open_webview(id, token);
            state.read_ws(poll, index);
        }
        Request::WebviewGet { id, path, body }
        | Request::WebviewPost { id, path, body }
        | Request::WebviewPut { id, path, body }
        | Request::WebviewPatch { id, path, body }
        | Request::WebviewDelete { id, path, body } => {
            if let Err(refusal) = state.proxy_webview(
                index,
                crate::webview::ProxyRequest {
                    caller,
                    client,
                    pane: id,
                    method,
                    path,
                    body: body.0,
                    head,
                },
            ) {
                match method {
                    protocol::Method::Get => {
                        proxy_refusal::<routes::WebviewGet>(&mut state.conns[index], refusal)
                    }
                    protocol::Method::Post => {
                        proxy_refusal::<routes::WebviewPost>(&mut state.conns[index], refusal)
                    }
                    protocol::Method::Put => {
                        proxy_refusal::<routes::WebviewPut>(&mut state.conns[index], refusal)
                    }
                    protocol::Method::Patch => {
                        proxy_refusal::<routes::WebviewPatch>(&mut state.conns[index], refusal)
                    }
                    protocol::Method::Delete => {
                        proxy_refusal::<routes::WebviewDelete>(&mut state.conns[index], refusal)
                    }
                }
            }
        }
        Request::Messages { id, images } => {
            if let Err(Error { kind, message }) =
                state.admit_stream(caller, id, crate::state::Stream::Messages)
            {
                return error(&mut state.conns[index], kind, message);
            }
            let Some(response) = handshake(state, index, &head) else {
                return;
            };
            let ws = Ws::new(state.conns[index].rest());
            upgrade(state, poll, index, response, Role::Messages(id), ws);
            state.open_stream(id, token, images == Some(true));
            state.read_ws(poll, index);
        }
        Request::PatchPane { id, body } => {
            let result = state.patch_pane(caller, id, body).map(|()| Empty {});
            reply::<routes::PatchPane>(&mut state.conns[index], result);
        }
        Request::DeletePane { id } => {
            state.delete(
                poll,
                crate::layout::Remove::Pane(id),
                crate::saved::Cause::Change,
            );
            ok::<routes::DeletePane>(&mut state.conns[index], &Empty {});
        }
        Request::DeleteWindow { id } => {
            let deleted = state.delete(
                poll,
                crate::layout::Remove::Window(id),
                crate::saved::Cause::Change,
            );
            ok_or_missing::<routes::DeleteWindow>(&mut state.conns[index], deleted, "window");
        }
        Request::DeleteSession { id } => {
            let deleted = state.delete(
                poll,
                crate::layout::Remove::Session(id),
                crate::saved::Cause::Change,
            );
            ok_or_missing::<routes::DeleteSession>(&mut state.conns[index], deleted, "session");
        }
        Request::Input { id, body } => {
            state.record_input(id, crate::diagnostics::InputSource::Http, &body);
            let (sent, events) =
                state.input(poll, id, &body, |paste| Owner::HttpPaste(token, paste));
            let conn = &mut state.conns[index];
            match sent {
                Ok(None) => ok::<routes::Input>(conn, &InputResult::Sent(Empty {})),
                Ok(Some(_)) => conn.phase = Phase::Handling(crate::conn::Handling::Wait),
                Err(Refusal::Ended) => error(conn, ErrorKind::Io, Refusal::Ended.to_string()),
                Err(refusal @ Refusal::TooLarge(_)) => {
                    error(conn, ErrorKind::Invalid, refusal.to_string());
                }
            }
            state.dispatch(poll, id, events);
        }
        Request::Screen {
            id,
            format,
            history,
        } => state.screen(poll, index, id, format, history),
        Request::SetStatus { id, body } => {
            if let Err(refused) = acts_as(caller, id, "change only its own status") {
                return reply::<routes::SetStatus>(&mut state.conns[index], Err(refused));
            }
            if matches!(&body, protocol::StatusReport::ReplaceSubtrees { replacement } if !replacement.fits_capacity())
            {
                return reply::<routes::SetStatus>(
                    &mut state.conns[index],
                    Err(Error::new(
                        ErrorKind::Refused,
                        "status record capacity exceeded",
                    )),
                );
            }
            let result = state
                .set_status(poll, id, body, crate::telemetry::Writer::Route)
                .map(|()| Empty {})
                .map_err(|_| Error::new(ErrorKind::Refused, "status record capacity exceeded"));
            reply::<routes::SetStatus>(&mut state.conns[index], result);
        }
        Request::SetVar { id, name, body } => {
            if let Err(refused) = acts_as(caller, id, "change only its own variables") {
                return reply::<routes::SetVar>(&mut state.conns[index], Err(refused));
            }
            match state
                .set_var(poll, id, name, body.0)
                .map_err(|refusal| refusal.to_string())
            {
                Ok(()) => ok::<routes::SetVar>(&mut state.conns[index], &Empty {}),
                Err(message) => error(&mut state.conns[index], ErrorKind::Invalid, message),
            }
        }
        Request::DeleteVars { id, body } => {
            if let Err(refused) = acts_as(caller, id, "change only its own variables") {
                return reply::<routes::DeleteVars>(&mut state.conns[index], Err(refused));
            }
            if state.delete_vars(poll, id, body) {
                ok::<routes::DeleteVars>(&mut state.conns[index], &Empty {});
            } else {
                error(
                    &mut state.conns[index],
                    ErrorKind::PreconditionFailed,
                    "variable does not have the expected value",
                );
            }
        }
        Request::DeleteVar { id, name } => {
            if let Err(refused) = acts_as(caller, id, "change only its own variables") {
                return reply::<routes::DeleteVar>(&mut state.conns[index], Err(refused));
            }
            state.delete_var(poll, id, name);
            ok::<routes::DeleteVar>(&mut state.conns[index], &Empty {});
        }
        Request::ListRuntimes {} => {
            let result = state.list_runtimes(caller);
            reply::<routes::ListRuntimes>(&mut state.conns[index], result);
        }
        Request::PutRuntime { name, body } => {
            let result = state.put_runtime(caller, name, body);
            reply::<routes::PutRuntime>(&mut state.conns[index], result);
        }
        Request::GetRuntime { name, session } => {
            let result = state
                .runtime_key(caller, session, &name)
                .map(|(key, settings)| state.runtime_info(&key, &settings));
            reply::<routes::GetRuntime>(&mut state.conns[index], result);
        }
        Request::WaitRuntime { name, timeout_ms } => {
            if let Some(result) = state.wait_runtime(poll, index, caller, name, timeout_ms) {
                reply::<routes::WaitRuntime>(&mut state.conns[index], result);
            }
        }
        Request::UpRuntime { name, session } => {
            let result = state
                .runtime_key(caller, session, &name)
                .and_then(|(key, _)| state.start_runtime(poll, &key))
                .map(|()| Empty {});
            state.runtimes_changed(poll);
            reply::<routes::UpRuntime>(&mut state.conns[index], result);
        }
        Request::DownRuntime {
            name,
            session,
            body,
        } => {
            let result = state
                .runtime_key(caller, session, &name)
                .and_then(|(key, _)| state.down_runtime(poll, &key, body.force))
                .map(|()| Empty {});
            reply::<routes::DownRuntime>(&mut state.conns[index], result);
        }
        Request::DeleteRuntime { name, session } => {
            let result = state
                .runtime_key(caller, session, &name)
                .and_then(|(key, settings)| state.delete_runtime(poll, &key, &settings));
            reply::<routes::DeleteRuntime>(&mut state.conns[index], result);
        }
        Request::VisitRuntime { name } => {
            let visit = match state.prepare_visit(caller, &name) {
                Ok(visit) => visit,
                Err(Error { kind, message }) => {
                    return error(&mut state.conns[index], kind, message);
                }
            };
            let Some(response) = ws::handshake(&head)
                .map(|accept| http::switching_protocols(&accept, &[], http::Policy::Control))
            else {
                return error(
                    &mut state.conns[index],
                    ErrorKind::Invalid,
                    "Didn't pass scrutiny",
                );
            };
            let ws = Ws::new(state.conns[index].rest());
            upgrade(state, poll, index, response, Role::Visit(visit), ws);
            state.read_ws(poll, index);
        }
        Request::Exec { name, session } => {
            let Some(response) = ws::handshake(&head)
                .map(|accept| http::switching_protocols(&accept, &[], http::Policy::Control))
            else {
                return error(
                    &mut state.conns[index],
                    ErrorKind::Invalid,
                    "Didn't pass scrutiny",
                );
            };
            let name = match state.runtime_key(caller, session, &name) {
                Ok((key, _)) => key,
                Err(Error { kind, message }) => {
                    return error(&mut state.conns[index], kind, message);
                }
            };
            let ws = Ws::new(state.conns[index].rest());
            upgrade(
                state,
                poll,
                index,
                response,
                Role::Exec(Session::new(name)),
                ws,
            );
            state.read_ws(poll, index);
        }
        Request::PromptResolve { from } => {
            let result = state.resolve_prompt(caller, from);
            reply::<routes::PromptResolve>(&mut state.conns[index], result);
        }
        Request::SendPrompt { body } => {
            let result = if body.images.is_empty() {
                state.send_prompt(poll, index, (who, &origin), body)
            } else {
                Some(Err(Error::new(
                    ErrorKind::Invalid,
                    "send images to /prompt/images",
                )))
            };
            if let Some(result) = result {
                reply::<routes::SendPrompt>(&mut state.conns[index], result);
            }
        }
        Request::SendPromptImages { body } => {
            let result = if body.images.is_empty() {
                Some(Err(Error::new(
                    ErrorKind::Invalid,
                    "no images given; send a prompt without images to /prompt",
                )))
            } else {
                state.send_prompt(poll, index, (who, &origin), body)
            };
            if let Some(result) = result {
                reply::<routes::SendPromptImages>(&mut state.conns[index], result);
            }
        }
        Request::Image {
            id,
            image,
            frame,
            generation,
        } => {
            let shm = head.header(ACCEPT_SHM_HEADER) == Some("1");
            let key = ImageKey {
                image: image.get(),
                frame: frame.get(),
                generation: generation.get(),
            };
            state.fetch_image(poll, index, id, key, shm);
        }
        Request::Search { id, needle } => {
            let Some(response) = handshake(state, index, &head) else {
                return;
            };
            match state.start_search(poll, token, id, needle.as_str()) {
                Some(search) => {
                    let ws = Ws::new(state.conns[index].rest());
                    upgrade(state, poll, index, response, Role::Search(search), ws);
                    state.read_ws(poll, index);
                }
                None => error(
                    &mut state.conns[index],
                    ErrorKind::Io,
                    Refusal::Ended.to_string(),
                ),
            }
        }

        Request::View {
            id,
            history,
            offset,
            ..
        } => {
            let opened = state
                .panes
                .find(id)
                .and_then(crate::pane::Pane::terminal)
                .filter(|proc| proc.life() == Life::Open)
                .and_then(|proc| proc.delivery())
                .map(|delivery| View::new(id, client, history, delivery));
            let Some(view) = opened else {
                return error(
                    &mut state.conns[index],
                    ErrorKind::Gone,
                    Refusal::Ended.to_string(),
                );
            };
            let Some(response) = handshake(state, index, &head) else {
                return;
            };
            let ws = Ws::new(state.conns[index].rest());
            upgrade(state, poll, index, response, Role::View(view), ws);
            state.open_view(poll, index, offset.map(Offset::get));
            state.read_ws(poll, index);
        }
    }
}

fn ok_or_missing<E: Endpoint<Reply = Empty>>(conn: &mut Conn, found: bool, what: &str) {
    if found {
        ok::<E>(conn, &Empty {});
    } else {
        error(conn, ErrorKind::Missing, format!("{what} not found"));
    }
}

pub(crate) fn finish(
    state: &mut State,
    poll: &mut Poll,
    conn: Token,
    reply: impl FnOnce(&mut Conn),
) {
    let Some(index) = state.conns.iter().position(|found| found.token == conn) else {
        return;
    };
    poll.stop(state.conns[index].timer);
    reply(&mut state.conns[index]);
    if matches!(state.conns[index].phase, Phase::Handling(_)) {
        state.conns[index].phase = Phase::Head;
        state.serve(poll, index);
    }
}

pub(crate) fn screen<E: Endpoint<Reply = route::text>>(
    _route: E,
    state: &mut State,
    poll: &mut Poll,
    conn: Token,
    started: bool,
    chunk: &[u8],
    last: bool,
) {
    let mut out = Vec::new();
    if !started {
        out = http::response(
            Status::Ok,
            &[
                ("content-type", "text/plain; charset=utf-8"),
                ("transfer-encoding", "chunked"),
            ],
            b"",
            http::Policy::Control,
        );
    }
    if !chunk.is_empty() {
        out.extend_from_slice(http::chunk_header(chunk.len()).as_bytes());
        out.extend_from_slice(chunk);
        out.extend_from_slice(b"\r\n");
    }
    if last {
        out.extend_from_slice(LAST_CHUNK);
        finish(state, poll, conn, |conn| conn.out.send(out));
    } else if let Some(found) = state.conns.iter_mut().find(|found| found.token == conn) {
        found.out.send(out);
    }
}

pub(crate) fn answer<E: Endpoint>(
    state: &mut State,
    poll: &mut Poll,
    conn: Token,
    result: Result<E::Reply, Error>,
) where
    E::Reply: Serialize,
{
    finish(state, poll, conn, |conn| reply::<E>(conn, result));
}

pub(crate) enum ImageReply<'a> {
    Missing,
    Shm(&'a ImageShm),
    Pixels(&'a ImageShm, Named),
}

pub(crate) fn image<E: Endpoint<Reply = route::pixels>>(
    _route: E,
    state: &mut State,
    poll: &mut Poll,
    conn: Token,
    reply: ImageReply<'_>,
) {
    finish(state, poll, conn, |conn| match reply {
        ImageReply::Missing => error(conn, ErrorKind::Missing, "image not found"),
        ImageReply::Shm(shm) => respond(conn, Status::Ok, &protocol::json(shm)),
        ImageReply::Pixels(shm, map) => {
            let numbers = [
                shm.length,
                u64::from(shm.width),
                u64::from(shm.height),
                shm.generation,
                u64::from(shm.gap_ms),
                u64::from(shm.frames),
            ]
            .map(|number| number.to_string());
            let [length, width, height, generation, gap, frames] = &numbers;
            let head = http::response(
                Status::Ok,
                &[
                    ("content-type", "application/octet-stream"),
                    ("content-length", length),
                    (IMAGE_FORMAT_HEADER, shm.format.header()),
                    (IMAGE_WIDTH_HEADER, width),
                    (IMAGE_HEIGHT_HEADER, height),
                    (IMAGE_GENERATION_HEADER, generation),
                    (IMAGE_GAP_HEADER, gap),
                    (IMAGE_FRAMES_HEADER, frames),
                ],
                b"",
                http::Policy::Control,
            );
            conn.out.send_pixels(head, map);
            if conn.out.streaming() {
                conn.phase = Phase::Streaming;
            }
        }
    });
}

pub(crate) fn pasted(state: &mut State, poll: &mut Poll, conn: Token, result: PasteResult) {
    finish(state, poll, conn, |conn| {
        ok::<routes::Input>(conn, &InputResult::Pasted(result));
    });
}

pub(crate) fn failed(
    state: &mut State,
    poll: &mut Poll,
    conn: Token,
    started: bool,
    message: &str,
) {
    finish(state, poll, conn, |conn| {
        if started {
            conn.out.close();
        } else {
            error(conn, ErrorKind::Io, message);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fuzz::Rig;
    use crate::server::Verified;
    use ko_sys::event::Mode;
    use ko_wire::protocol::{ClientEvent, Title, version_headers};
    use ko_wire::ws::masked;
    use proptest::prelude::*;
    use std::io::Write;
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;

    type Harness = Rig;

    fn harness(name: &str) -> Harness {
        Rig::new(
            PathBuf::from(format!("/tmp/ko-router-{name}-{}", std::process::id())),
            PathBuf::from(
                std::env::var_os("KO_PANE_EXE")
                    .expect("KO_PANE_EXE names ko-pane; make test builds it and sets it"),
            ),
            "stty raw -echo; exec cat",
        )
    }

    impl Harness {
        fn reply(&mut self, request: &str, rest: &str) -> String {
            let request = format!("{request} HTTP/1.1\r\n{}{rest}", ko_headers());
            String::from_utf8_lossy(self.exchange(request.as_bytes())).into_owned()
        }

        fn status(&mut self, request: &str, rest: &str) -> String {
            let reply = self.reply(request, rest);
            reply[..reply.len().min(12)].to_owned()
        }
    }

    fn ko_headers() -> String {
        let mut headers = "Host: ko\r\n".to_owned();
        for (name, value) in version_headers() {
            headers.push_str(&format!("{name}: {value}\r\n"));
        }
        headers
    }

    #[test]
    fn acting_uses_the_memberships_token_only_on_its_runtime_connection() {
        use crate::runtime::RuntimeKey;
        let mut server = harness("visit-identity");
        let id = server.pane;
        let host = server.state.panes.find(id).unwrap().token().to_string();
        let visit = PaneToken::mint().unwrap();
        let visiting = visit.to_string();
        let key = RuntimeKey::config("dev".parse().unwrap());
        let (socket, _peer) = UnixStream::pair().unwrap();
        let conn = server.poll.watch(
            std::os::fd::AsFd::as_fd(&socket),
            ko_sys::event::Interest::Read,
        );
        server
            .state
            .panes
            .find_mut(id)
            .unwrap()
            .begin_visit(key.clone(), visit, conn);
        let pane = id.to_string();
        for (origin, token, accepted) in [
            (Origin::Host, host.as_str(), true),
            (Origin::Host, visiting.as_str(), false),
            (Origin::Runtime(key.clone()), host.as_str(), false),
            (Origin::Runtime(key.clone()), visiting.as_str(), true),
        ] {
            assert_eq!(
                acting(&server.state, (Some(&pane), Some(token)), &origin).is_ok(),
                accepted
            );
        }
        server.state.panes.find_mut(id).unwrap().end_visit();
        assert!(
            acting(
                &server.state,
                (Some(&pane), Some(&visiting)),
                &Origin::Runtime(key.clone())
            )
            .is_err()
        );
    }

    #[test]
    fn refusals_are_the_bytes_of_the_reference_server() {
        let mut server = harness("refusals");
        let ours = protocol::version();
        let version = protocol::json(&ServerVersion {
            version: ours.clone(),
            instance: server.state.instance().clone(),
            status_record_limit: protocol::MAX_STATUS_RECORDS,
            status_record_byte_limit: protocol::MAX_STATUS_BYTES,
        });
        let mismatch = format!(
            r#"{{"kind":"protocol_mismatch","protocol":"{}","vt":"{}","build":"{}","message":"protocol major mismatch"}}"#,
            ours.protocol, ours.vt, ours.build
        );
        let json = |status: &str, body: &str| {
            format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            )
        };
        let replies = [
            server.reply("GET /version", "Bad Header\r\n\r\n"),
            String::from_utf8_lossy(
                server.exchange(b"\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03\r\n\r\n"),
            )
            .into_owned(),
            server.reply("PUT /layout", "Content-Length: abc\r\n\r\n{}"),
            server.reply(
                "PUT /layout",
                "Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}x",
            ),
            server.reply("PUT /layout", "Transfer-Encoding: chunked\r\n\r\n{}"),
            server.reply(
                &format!("GET /version HTTP/1.1\r\n{}", "A: b\r\n".repeat(4000)),
                "\r\n",
            ),
            server.reply(
                "PUT /layout",
                &format!(
                    "Content-Length: 1048577\r\n\r\n{}GET /version HTTP/1.1\r\n{}\r\n",
                    "x".repeat(1_048_577),
                    ko_headers()
                ),
            ),
            server.reply("GET /client", "\r\n"),
            String::from_utf8_lossy(
                server.exchange(
                    format!(
                        "GET /panes HTTP/1.1\r\nHost: ko\r\nKo-Protocol: 0.9\r\nKo-Vt: {}\r\n\r\n",
                        ours.vt
                    )
                    .as_bytes(),
                ),
            )
            .into_owned(),
        ];
        assert_eq!(
            replies,
            [
                String::from_utf8_lossy(http::BAD_REQUEST).into_owned(),
                String::new(),
                String::from_utf8_lossy(http::BAD_REQUEST).into_owned(),
                String::from_utf8_lossy(http::BAD_REQUEST).into_owned(),
                "HTTP/1.1 411 Length Required\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"
                    .to_owned(),
                "HTTP/1.1 431 Request Header Fields Too Large\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"
                    .to_owned(),
                json("400 Bad Request", r#"{"kind":"invalid","message":"the body is 1048577 bytes; the limit is 1048576 bytes"}"#)
                    + &json("200 OK", &version),
                json("400 Bad Request", r#"{"kind":"invalid","message":"Didn't pass scrutiny"}"#),
                json("426 Upgrade Required", &mismatch),
            ]
        );
    }

    fn upgrade(path: &str) -> Vec<u8> {
        format!(
            "GET {path} HTTP/1.1\r\n{}Upgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            ko_headers()
        )
        .into_bytes()
    }

    #[test]
    fn a_view_of_a_pane_whose_process_ended_is_gone() {
        let mut server = harness("ended-view-upgrade");
        let pane = server.pane;
        server
            .state
            .panes
            .find_mut(pane)
            .unwrap()
            .shutdown(&mut crate::pane_proc::Io {
                poll: &mut server.poll,
                events: &mut Vec::new(),
                sink: &mut |_| {},
            });
        let reply =
            String::from_utf8_lossy(server.exchange(&upgrade(&format!("/panes/{pane}/view"))));
        let (head, body) = reply.split_once("\r\n\r\n").unwrap();
        let error: protocol::Error = protocol::decode(body.as_bytes()).unwrap();
        assert_eq!(
            (head.lines().next(), error.kind),
            (Some("HTTP/1.1 410 Gone"), ErrorKind::Gone)
        );
    }

    fn text(text: &str) -> Vec<u8> {
        masked(1, true, text.as_bytes(), [9, 8, 7, 6], 0)
    }

    impl Harness {
        fn connect(&mut self, bytes: &[u8]) -> UnixStream {
            let (ours, mut theirs) = UnixStream::pair().unwrap();
            self.state
                .accept(&mut self.poll, Verified::admit(ours).unwrap());
            theirs.write_all(bytes).unwrap();
            for _ in 0..20 {
                self.step(Mode::Peek);
            }
            theirs
        }
    }

    #[test]
    fn a_record_sent_as_an_array_is_refused_and_changes_nothing() {
        let mut server = harness("arrays");
        let panes = server.state.panes.len();
        let revision = server.state.layout_panes().snapshot.revision;
        let create = server.status("PUT /layout", "Content-Length: 10\r\n\r\n[\"/tmp\"]  ");
        let nested = format!(
            r#"{{"revision":{},"layout":{{"sessions":[["s",[]]]}}}}"#,
            serde_json::to_string(&revision).unwrap()
        );
        let array_layout = server.status(
            "PUT /layout",
            &format!("Content-Length: {}\r\n\r\n{nested}", nested.len()),
        );
        let text_input = r#"{"type":"text","data":"aGk="}"#;
        let input = server.status(
            "POST /panes/pane_1/input",
            &format!("Content-Length: {}\r\n\r\n{text_input}", text_input.len()),
        );
        let hello = r#"["hello",["t","pane_1",true,{"cols":7,"rows":7},false]]"#;
        let _array_hello = server.connect(&[upgrade("/client"), text(hello)].concat());
        let size_hello = r#"{"type":"hello","webview":"none","program":"ko","device":"t","remote":false,"pane":"pane_1","focused":false,"sizing":{"type":"windows","viewport":[80,24],"windows":[]}}"#;
        let _array_size = server.connect(&[upgrade("/client"), text(size_hello)].concat());
        let key = r#"{"type":"input","input":["key",["press",20,0,97,"a",false]]}"#;
        let _array_key = server.connect(&[upgrade("/panes/pane_1/view"), text(key)].concat());
        assert_eq!(
            (
                create.as_str(),
                array_layout.as_str(),
                input.as_str(),
                server.state.panes.len(),
                server.state.layout_panes().snapshot.revision,
                server.state.conns.len()
            ),
            (
                "HTTP/1.1 400",
                "HTTP/1.1 400",
                "HTTP/1.1 200",
                panes,
                revision,
                0
            )
        );
    }

    #[test]
    fn a_client_that_never_reads_is_closed_before_its_queue_grows_without_bound() {
        let mut server = harness("unread");
        let long = ClientEvent::Title(Title {
            pane: ko_wire::ids::PaneId::new(1),
            title: "x".repeat(400_000),
        });
        let hello = r#"{"type":"hello","webview":"none","program":"ko","device":"t","remote":false,"focused":false,"sizing":{"type":"disabled"}}"#;
        let client = server.connect(&[upgrade("/client"), text(hello)].concat());
        let registered = server.state.registered(ClientId::new(1));
        let closed_at = (1..400).find(|_| {
            server.state.announce(&long);
            server.step(Mode::Peek);
            !server.state.registered(ClientId::new(1))
        });
        assert!(
            registered && closed_at.is_some_and(|at| at > 100),
            "{closed_at:?}"
        );
        drop(client);
    }

    #[test]
    fn bad_bodies_are_answered_with_400_or_411_not_a_crash_or_a_500() {
        let mut server = harness("bodies");
        let chunked = server.status("PUT /layout", "Transfer-Encoding: chunked\r\n\r\n{}");
        let revision =
            serde_json::to_string(&server.state.layout_panes().snapshot.revision).unwrap();
        let layout = r#"{"sessions":[{"id":"session_1","name":"s","windows":[{"id":"window_1","name":"w","tree":{"split":"h","children":[{"pane":"pane_1"},{"pane":{"new":{"cwd":"/nonexistent"}}}]}}]}]}"#;
        let body = format!(r#"{{"revision":{revision},"layout":{layout}}}"#);
        let cwd = server.status(
            "PUT /layout",
            &format!("Content-Length: {}\r\n\r\n{body}", body.len()),
        );
        assert_eq!(
            (chunked.as_str(), cwd.as_str()),
            ("HTTP/1.1 411", "HTTP/1.1 400")
        );
    }

    fn message() -> impl Strategy<Value = Vec<u8>> {
        prop_oneof![
            4 => prop::sample::select(vec![
                r#"{"type":"hello","webview":"none","program":"ko","device":"t","remote":false,"focused":true,"sizing":{"type":"disabled"}}"#,
                r#"{"type":"hello","webview":"none","program":"ko","device":"t","remote":false,"pane":"pane_1","focused":false,"sizing":{"type":"windows","viewport":{"cols":4097,"rows":24},"windows":[]}}"#,
                r#"{"type":"select","request":1,"pane":"pane_1"}"#,
                r#"{"type":"select","request":1,"pane":"pane_99"}"#,
                r#"{"type":"size","sizing":{"type":"windows","viewport":{"cols":50,"rows":10,"cell_px":{"width":8,"height":16}},"windows":[]}}"#,
                r#"{"type":"focused","focused":true}"#,
                r#"{"type":"resync","history":"all","images":"none"}"#,
                r#"{"type":"input","input":{"type":"text","data":"aGk="}}"#,
                r#"{"type":"input","input":{"type":"text","data":"!!"}}"#,
                r#"{"type":"input","input":{"type":"paste","text":"x","check_safe":true,"id":3}}"#,
                r#"{"type":"input","input":{"type":"key","action":"press","key":20,"mods":0,"unshifted_codepoint":97,"text":"a","composing":false}}"#,
                r#"{"type":"input","input":{"type":"mouse","action":"press","button":"left","col":3,"row":4,"mods":1}}"#,
                r#"{"type":"input","input":{"type":"focus","focused":false}}"#,
                r#"{"command":{"type":"argv","argv":["/bin/true"]},"cwd":"/tmp"}"#,
                r#"{"cwd":"/nonexistent"}"#,
                r#"["invalid"]"#,
                "{",
                "",
            ])
            .prop_map(|text| text.as_bytes().to_vec()),
            1 => prop::collection::vec(any::<u8>(), 0..12),
        ]
    }

    fn frame() -> impl Strategy<Value = Vec<u8>> {
        (
            prop::sample::select(vec![1u8, 1, 1, 1, 0, 2, 8, 9, 9, 10, 3, 11, 15]),
            prop::bool::weighted(0.85),
            prop_oneof![6 => message(), 1 => prop::collection::vec(any::<u8>(), 130..2000)],
            any::<[u8; 4]>(),
            prop_oneof![12 => Just(0i64), 1 => 1i64..200, 1 => Just(-1i64)],
        )
            .prop_map(|(opcode, fin, payload, key, lie)| masked(opcode, fin, &payload, key, lie))
    }

    fn request() -> impl Strategy<Value = Vec<u8>> {
        let ours = protocol::version();
        let vt = ours.vt.clone();
        let versions = prop_oneof![
            30 => Just(ko_headers()),
            1 => Just(format!("Ko-Protocol: 0.9\r\nKo-Vt: {vt}\r\n")),
            1 => Just(format!("Ko-Protocol: {}\r\n", ours.protocol)),
            1 => Just(String::new()),
        ];
        let extra = prop::sample::select(vec![
            "",
            "",
            "",
            "",
            "",
            "",
            "Ko-Client: client_1\r\n",
            "Ko-Client: c99\r\n",
            "Origin: https://evil.example\r\n",
            "X-a: b\r\n",
        ]);
        let target = prop::sample::select(vec![
            "/version",
            "/panes",
            "/client",
            "/panes/pane_1",
            "/panes/pane_1/input",
            "/panes/pane_1/screen",
            "/panes/pane_1/screen?history=all&format=ansi",
            "/panes/pane_1/screen?history=7",
            "/panes/pane_1/view?history=all",
            "/panes/pane_1/view?history=none&offset=0",
            "/panes/pane_1/view?offset=99999999999",
            "/panes/pane_99/view",
            "/panes/pane_x",
            "/panes/pane_1/view?images=all",
            "/%00",
            "/panes?x",
            "/x?a=b?c",
        ]);
        let method = prop::sample::select(vec![
            "GET", "GET", "GET", "POST", "POST", "DELETE", "PUT", "HEAD", "G\0T",
        ]);
        (
            method,
            target,
            versions,
            extra,
            message(),
            prop::sample::select(vec![0u8, 0, 0, 0, 0, 0, 1, 2, 2, 2]),
            prop::collection::vec(frame(), 1..6),
        )
            .prop_map(|(method, target, versions, extra, body, framing, frames)| {
                let mut request = format!("{method} {target} HTTP/1.1\r\nHost: ko\r\n{versions}{extra}").into_bytes();
                match framing {
                    1 => {
                        request.extend_from_slice(b"Transfer-Encoding: chunked\r\n\r\n");
                        request.extend_from_slice(&body);
                    }
                    2 => {
                        request.extend_from_slice(
                            b"Upgrade: websocket\r\nConnection: Upgrade\r\n\
                              Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
                        );
                        request.extend(frames.concat());
                    }
                    _ => {
                        request.extend_from_slice(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes());
                        request.extend_from_slice(&body);
                    }
                }
                request
            })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(40))]
        #[test]
        fn the_server_answers_any_request_with_a_status_or_a_close_and_stays_healthy(
            requests in prop::collection::vec(request(), 1..6),
        ) {
            let mut server = harness("http");
            for request in &requests {
                let reply = server.exchange(request);
                prop_assert!(!reply.starts_with(b"HTTP/1.1 5"), "{:?}: {:?}", String::from_utf8_lossy(request), String::from_utf8_lossy(reply));
            }
            prop_assert_eq!(server.status("GET /version", "\r\n"), "HTTP/1.1 200");
        }
    }

    struct Peer {
        stream: UnixStream,
        pending: Vec<u8>,
        upgraded: bool,
    }

    impl Peer {
        fn events(&mut self, server: &mut Harness) -> Vec<serde_json::Value> {
            use std::io::Read;
            for _ in 0..10 {
                server.step(Mode::Peek);
            }
            let mut chunk = [0; 65536];
            loop {
                match self.stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => self.pending.extend_from_slice(&chunk[..count]),
                }
            }
            if !self.upgraded
                && let Some(end) = self.pending.windows(4).position(|w| w == b"\r\n\r\n")
            {
                self.pending.drain(..end + 4);
                self.upgraded = true;
            }
            let mut found = Vec::new();
            while self.upgraded
                && let Some(frame) = ko_wire::ws::parse_frame(&self.pending)
                && self.pending.len() >= frame.header + frame.length
            {
                let bytes: Vec<u8> = self.pending.drain(..frame.header + frame.length).collect();
                if frame.opcode == 1 {
                    found.push(serde_json::from_slice(&bytes[frame.header..]).unwrap());
                }
            }
            found
        }

        fn send(&mut self, server: &mut Harness, message: &str) {
            self.stream.write_all(&text(message)).unwrap();
            server.step(Mode::Peek);
        }
    }

    impl Harness {
        fn peer(&mut self, hello: &str) -> Peer {
            let stream = self.connect(&[upgrade("/client"), text(hello)].concat());
            stream.set_nonblocking(true).unwrap();
            Peer {
                stream,
                pending: Vec::new(),
                upgraded: false,
            }
        }

        fn put(&mut self, edit: impl FnOnce(&mut serde_json::Value)) -> String {
            let mut snapshot = serde_json::to_value(self.state.layout_panes().snapshot).unwrap();
            edit(&mut snapshot["layout"]);
            let body = snapshot.to_string();
            self.reply(
                "PUT /layout",
                &format!("Content-Length: {}\r\n\r\n{body}", body.len()),
            )
        }

        fn current(&self, client: u64) -> Option<crate::client::Current> {
            self.state
                .conns
                .iter()
                .filter_map(crate::state::client_of)
                .find(|found| found.id == ClientId::new(client))
                .and_then(|found| found.current())
        }
    }

    fn hello(
        id_space: &ko_wire::ids::IdSpace,
        extra: &str,
        focused: bool,
        cols: u16,
        rows: u16,
    ) -> String {
        let extra = extra.trim_end_matches(',');
        let extra = if extra.is_empty() {
            String::new()
        } else {
            format!(",{extra}")
        };
        format!(
            r#"{{"type":"hello","webview":"none","program":"ko","device":"t","remote":false,"selection":{{"id_space":"{id_space}"{extra}}},"focused":{focused},"sizing":{{"type":"windows","viewport":{{"cols":{cols},"rows":{rows}}},"windows":[]}}}}"#
        )
    }

    fn cat() -> serde_json::Value {
        json!({"command": {"type": "shell", "command": "exec cat"}})
    }

    fn kinds(events: &[serde_json::Value]) -> Vec<String> {
        events
            .iter()
            .filter(|event| {
                !matches!(
                    event["type"].as_str(),
                    Some("status" | "foreground" | "pid")
                )
            })
            .map(|event| {
                let kind = event["type"].as_str().unwrap_or_default();
                match event["pane"].as_str() {
                    Some(pane) if kind == "selected" => format!("selected {pane}"),
                    _ => kind.to_owned(),
                }
            })
            .collect()
    }

    fn windows(server: &Harness) -> Vec<(String, String, Vec<String>)> {
        let layout = server.state.layout_panes().snapshot.layout;
        layout
            .windows()
            .map(|(session, window)| {
                (
                    session.id.to_string(),
                    window.id.to_string(),
                    window.panes().iter().map(ToString::to_string).collect(),
                )
            })
            .collect()
    }

    fn three_windows(server: &mut Harness) {
        let reply = server.put(|layout| {
            let new_window = |name: &str| json!({"name": name, "tree": {"pane": {"new": cat()}}});
            layout["sessions"][0]["windows"]
                .as_array_mut()
                .unwrap()
                .push(new_window("second"));
            layout["sessions"].as_array_mut().unwrap().push(json!({
                "name": "other", "windows": [new_window("third")]
            }));
        });
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
    }

    use serde_json::{Value, json};

    #[test]
    fn a_client_gets_the_layout_after_its_welcome_and_every_change_after_that() {
        let mut server = harness("layout-events");
        let mut peer = server.peer(&hello(server.state.saved.id_space(), "", false, 80, 24));
        let joined = peer.events(&mut server);
        assert_eq!(kinds(&joined), ["welcome", "layout", "selected"]);
        assert_eq!(joined[2], json!({"type": "selected"}));
        let reply = server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"}, {"pane": {"new": cat()}}]});
        });
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        let events = peer.events(&mut server);
        assert_eq!(kinds(&events), ["layout"]);
        assert_eq!(events[0]["revision"], 2);
        assert_eq!(
            events[0]["layout"]["sessions"][0]["windows"][0]["tree"]["children"][1]["cols"],
            39
        );
    }

    #[test]
    fn a_put_with_a_stale_revision_gets_409_and_the_current_document() {
        let mut server = harness("stale");
        let current = serde_json::to_value(server.state.layout_panes().snapshot).unwrap();
        let stale = json!({"revision": 0, "layout": current["layout"]}).to_string();
        let reply = server.reply(
            "PUT /layout",
            &format!("Content-Length: {}\r\n\r\n{stale}", stale.len()),
        );
        let (head, body) = reply.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 409"), "{head}");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            current
        );
        let get = server.reply("GET /layout", "\r\n");
        let (_, body) = get.split_once("\r\n\r\n").unwrap();
        let mut listed = serde_json::from_str::<serde_json::Value>(body).unwrap();
        assert_eq!(listed["panes"][0]["id"], "pane_1");
        listed.as_object_mut().unwrap().remove("panes");
        assert_eq!(listed, current);
    }

    #[test]
    fn a_failed_pane_start_rolls_the_whole_put_back() {
        let mut server = harness("rollback");
        let mut peer = server.peer(&hello(server.state.saved.id_space(), "", false, 80, 24));
        peer.events(&mut server);
        let before = server.state.layout_panes().snapshot;
        let reply = server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"}, {"pane": {"new": cat()}},
                {"pane": {"new": {"cwd": "/nonexistent"}}}]});
        });
        assert!(reply.starts_with("HTTP/1.1 400"), "{reply}");
        assert_eq!(server.state.layout_panes().snapshot, before);
        assert_eq!(server.state.panes.len(), 1);
        assert_eq!(
            kinds(&peer.events(&mut server)),
            Vec::<String>::new(),
            "a pane that was never published has no event, not even its death in the cleanup"
        );
    }

    #[test]
    fn a_switch_answers_selected_when_the_window_does_not_change_or_none_remain() {
        let mut server = harness("switch-answer");
        server.put(|layout| {
            layout["sessions"] = json!([{"name":"s","windows":[{"tree":{"pane":{"new":cat()}}}]}])
        });
        let mut peer = server.peer(&hello(server.state.saved.id_space(), "", false, 80, 24));
        peer.events(&mut server);
        peer.send(
            &mut server,
            r#"{"type":"switch","request":1,"over":"window","direction":"next"}"#,
        );
        let selected = peer
            .events(&mut server)
            .into_iter()
            .filter(|event| event["type"] == "selected")
            .collect::<Vec<_>>();
        assert_eq!(
            selected,
            [
                json!({"type":"selected","request":1,"session":"session_1","window":"window_1","pane":"pane_1"})
            ]
        );
        let removed = server.reply("DELETE /panes/pane_1", "\r\n");
        assert!(removed.starts_with("HTTP/1.1 200"), "{removed}");
        peer.events(&mut server);
        peer.send(
            &mut server,
            r#"{"type":"switch","request":1,"over":"window","direction":"previous"}"#,
        );
        let selected = peer
            .events(&mut server)
            .into_iter()
            .filter(|event| event["type"] == "selected")
            .collect::<Vec<_>>();
        assert_eq!(selected, [json!({"type":"selected","request":1})]);
    }

    #[test]
    fn select_switch_and_the_selected_event_move_only_the_one_client() {
        let mut server = harness("select");
        three_windows(&mut server);
        assert_eq!(windows(&server).len(), 3);
        let mut a = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_1","#,
            false,
            80,
            24,
        ));
        let mut b = server.peer(&hello(server.state.saved.id_space(), "", false, 80, 24));
        let joined = a.events(&mut server);
        assert_eq!(kinds(&joined), ["welcome", "layout", "selected pane_1"]);
        assert_eq!(
            joined[2],
            json!({"type": "selected", "session": "session_1", "window": "window_1", "pane": "pane_1"})
        );
        assert_eq!(
            kinds(&b.events(&mut server)),
            ["welcome", "layout", "selected"]
        );
        assert_eq!(server.current(2), None);
        let window_of = |server: &Harness, client| {
            server
                .current(client)
                .map(|c| (c.window.to_string(), c.pane.to_string()))
        };
        a.send(
            &mut server,
            r#"{"type":"switch","request":1,"over":"window","direction":"next"}"#,
        );
        assert_eq!(kinds(&a.events(&mut server)), ["selected pane_2"]);
        a.send(
            &mut server,
            r#"{"type":"switch","request":1,"over":"session","direction":"next"}"#,
        );
        assert_eq!(kinds(&a.events(&mut server)), ["selected pane_3"]);
        a.send(
            &mut server,
            r#"{"type":"switch","request":1,"over":"window","direction":"next"}"#,
        );
        assert_eq!(kinds(&a.events(&mut server)), ["selected pane_1"]);
        a.send(
            &mut server,
            r#"{"type":"switch","request":1,"over":"session","direction":"previous"}"#,
        );
        assert_eq!(
            window_of(&server, 1),
            Some(("window_3".to_owned(), "pane_3".to_owned()))
        );
        a.send(
            &mut server,
            r#"{"type":"switch","request":1,"over":"session","direction":"previous"}"#,
        );
        assert_eq!(
            window_of(&server, 1),
            Some(("window_1".to_owned(), "pane_1".to_owned()))
        );
        a.events(&mut server);
        a.send(
            &mut server,
            r#"{"type":"select","request":1,"pane":"pane_2"}"#,
        );
        assert_eq!(kinds(&a.events(&mut server)), ["selected pane_2"]);
        a.send(
            &mut server,
            r#"{"type":"select","request":1,"pane":"pane_2"}"#,
        );
        assert_eq!(
            kinds(&a.events(&mut server)),
            ["selected pane_2"],
            "also for the pane that is current"
        );
        a.send(
            &mut server,
            r#"{"type":"select","request":1,"session":"session_1"}"#,
        );
        assert_eq!(kinds(&a.events(&mut server)), ["selected pane_2"]);
        a.send(
            &mut server,
            r#"{"type":"select","request":1,"window":"window_9"}"#,
        );
        assert!(kinds(&b.events(&mut server)).is_empty());
        assert_eq!(server.current(2), None);
        b.send(
            &mut server,
            r#"{"type":"select","request":1,"window":"window_3"}"#,
        );
        assert_eq!(kinds(&b.events(&mut server)), ["selected pane_3"]);
        assert!(kinds(&a.events(&mut server)).is_empty());
    }

    #[test]
    fn removing_the_current_pane_or_window_moves_the_client_and_ends_the_empty_window() {
        let mut server = harness("remove");
        three_windows(&mut server);
        server.put(|layout| {
            layout["sessions"][0]["windows"][1]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_2"}, {"pane": {"new": cat()}}]});
        });
        let mut peer = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_2","#,
            false,
            80,
            24,
        ));
        peer.events(&mut server);
        assert_eq!(
            server.reply("DELETE /panes/pane_2", "\r\n")[..12].to_owned(),
            "HTTP/1.1 200"
        );
        assert_eq!(
            kinds(&peer.events(&mut server)),
            ["layout", "selected pane_4"]
        );
        server.reply("DELETE /panes/pane_4", "\r\n");
        assert_eq!(
            kinds(&peer.events(&mut server)),
            ["layout", "selected pane_1"]
        );
        assert_eq!(
            windows(&server)
                .iter()
                .map(|w| w.1.clone())
                .collect::<Vec<_>>(),
            ["window_1", "window_3"]
        );
        server.reply("DELETE /panes/pane_3", "\r\n");
        server.reply("DELETE /panes/pane_1", "\r\n");
        assert_eq!(server.state.layout_panes().snapshot.layout.sessions, vec![]);
        assert_eq!(server.current(1), None);
        assert_eq!(server.state.panes.len(), 0);
    }

    #[test]
    fn a_pane_whose_process_fails_leaves_the_document_but_an_exited_program_stays() {
        let mut server = harness("death");
        three_windows(&mut server);
        server
            .state
            .panes
            .find(ko_wire::ids::PaneId::new(3))
            .unwrap()
            .require_terminal()
            .unwrap()
            .kill()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while windows(&server).len() == 3 && std::time::Instant::now() < deadline {
            server.step(Mode::Wait);
        }
        assert_eq!(windows(&server).len(), 2);
    }

    #[test]
    fn a_program_sees_focus_while_a_focused_client_shows_its_pane() {
        let mut server = harness("focus");
        three_windows(&mut server);
        let focused = |server: &Harness| -> Vec<bool> {
            (1..=3)
                .map(|pane| {
                    server
                        .state
                        .panes
                        .find(ko_wire::ids::PaneId::new(pane))
                        .unwrap()
                        .focused()
                })
                .collect()
        };
        assert_eq!(focused(&server), [false, false, false]);
        let mut a = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_1","#,
            true,
            80,
            24,
        ));
        a.events(&mut server);
        assert_eq!(focused(&server), [true, false, false]);
        let mut b = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_1","#,
            false,
            80,
            24,
        ));
        b.events(&mut server);
        a.send(
            &mut server,
            r#"{"type":"select","request":1,"pane":"pane_2"}"#,
        );
        assert_eq!(focused(&server), [false, true, false]);
        b.send(&mut server, r#"{"type":"focused","focused":true}"#);
        assert_eq!(focused(&server), [true, true, false]);
        a.send(&mut server, r#"{"type":"focused","focused":false}"#);
        assert_eq!(focused(&server), [true, false, false]);
        drop(b);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while focused(&server) != [false, false, false] {
            assert!(
                std::time::Instant::now() < deadline,
                "wait for the hangup to clear the focus"
            );
            server.step(Mode::Wait);
        }
    }

    #[test]
    fn a_window_returns_a_client_to_the_pane_that_was_focused_last() {
        let mut server = harness("last-focused");
        three_windows(&mut server);
        server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"}, {"pane": {"new": cat()}}]});
        });
        let mut peer = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_4","#,
            true,
            80,
            24,
        ));
        peer.events(&mut server);
        peer.send(
            &mut server,
            r#"{"type":"select","request":1,"window":"window_2"}"#,
        );
        peer.events(&mut server);
        peer.send(
            &mut server,
            r#"{"type":"select","request":1,"window":"window_1"}"#,
        );
        assert_eq!(kinds(&peer.events(&mut server)), ["selected pane_4"]);
    }

    #[test]
    fn only_a_client_with_a_focused_terminal_changes_the_last_focused_pane_of_a_window() {
        let mut server = harness("focus-notes");
        three_windows(&mut server);
        server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"}, {"pane": {"new": cat()}}]});
        });
        let pane_of = |server: &Harness, client| server.current(client).unwrap().pane.to_string();
        let _unfocused = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_1","#,
            false,
            80,
            24,
        ));
        let _focused = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_4","#,
            true,
            80,
            24,
        ));
        let _third = server.peer(&hello(
            server.state.saved.id_space(),
            r#""window":"window_1","#,
            false,
            80,
            24,
        ));
        assert_eq!(pane_of(&server, 3), "pane_4");
        let mut gains = server.peer(&hello(
            server.state.saved.id_space(),
            r#""pane":"pane_1","#,
            false,
            80,
            24,
        ));
        gains.send(
            &mut server,
            r#"{"type":"select","request":1,"pane":"pane_4"}"#,
        );
        let _fourth = server.peer(&hello(
            server.state.saved.id_space(),
            r#""window":"window_1","#,
            false,
            80,
            24,
        ));
        assert_eq!(
            pane_of(&server, 5),
            "pane_4",
            "an unfocused select notes nothing"
        );
        gains.send(
            &mut server,
            r#"{"type":"select","request":1,"pane":"pane_1"}"#,
        );
        gains.send(&mut server, r#"{"type":"focused","focused":true}"#);
        let _fifth = server.peer(&hello(
            server.state.saved.id_space(),
            r#""window":"window_1","#,
            false,
            80,
            24,
        ));
        assert_eq!(
            pane_of(&server, 6),
            "pane_1",
            "gaining focus notes the shown pane"
        );
    }

    #[test]
    fn a_failed_put_keeps_the_ids_it_handed_out() {
        let mut server = harness("ids");
        let reply = server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"}, {"pane": {"new": cat()}},
                {"pane": {"new": {"cwd": "/nonexistent"}}}]});
        });
        assert!(reply.starts_with("HTTP/1.1 400"), "{reply}");
        assert_eq!(server.state.panes.len(), 1);
        let reply = server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"}, {"pane": {"new": cat()}}]});
        });
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        let panes = windows(&server)[0].2.clone();
        assert_eq!(panes, ["pane_1", "pane_4"]);
    }

    #[test]
    fn clearing_the_history_answers_an_empty_object_and_an_unknown_pane_is_not_found() {
        let mut server = harness("clear-history");
        let ok = server.reply("POST /panes/pane_1/clear_history", "\r\n");
        assert!(ok.starts_with("HTTP/1.1 200") && ok.ends_with("{}"), "{ok}");
        assert_eq!(
            server.status("POST /panes/pane_9/clear_history", "\r\n"),
            "HTTP/1.1 404"
        );
    }

    #[test]
    fn a_new_pane_arrives_in_its_layout_event_before_any_event_of_its_own() {
        let mut server = harness("pane-order");
        let mut peer = server.peer(&hello(server.state.saved.id_space(), "", false, 80, 24));
        peer.events(&mut server);
        let revision = server.state.layout_panes().snapshot.revision;
        let titled = json!({
            "command": {"type": "shell", "command": "printf '\\033]0;fresh\\007'; exec cat"},
            "vars": {"a": 1}
        });
        let reply = server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"}, {"pane": {"new": titled}}]});
        });
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        let mut events = peer.events(&mut server);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !events.iter().any(|event| event["type"] == "title")
            && std::time::Instant::now() < deadline
        {
            server.step(Mode::Wait);
            events.extend(peer.events(&mut server));
        }
        let layout = events
            .iter()
            .position(|event| event["type"] == "layout")
            .expect("a layout event");
        let title = events
            .iter()
            .position(|event| event["type"] == "title" && event["pane"] == "pane_2")
            .expect("a title event of the new pane");
        assert!(layout < title, "{events:?}");
        assert_eq!(
            events[..layout]
                .iter()
                .filter(|event| event["pane"] == "pane_2")
                .count(),
            0,
            "no event of the new pane comes before its row: {events:?}"
        );
        let panes = events[layout]["panes"].as_array().unwrap();
        assert_eq!(panes.len(), 1, "only the pane that this revision adds");
        assert_eq!(panes[0]["id"], "pane_2");
        assert_eq!(panes[0]["vars"], json!({"a": 1}));
        assert!(events[layout]["revision"].as_u64() > Some(revision.get()));

        let moved = server.state.layout_panes().snapshot.revision;
        let var = "Content-Length: 1\r\n\r\n2";
        assert_eq!(
            server.status("PUT /panes/pane_2/vars/b", var),
            "HTTP/1.1 200"
        );
        let after = peer.events(&mut server);
        assert_eq!(kinds(&after), ["var"]);
        assert_eq!(server.state.layout_panes().snapshot.revision, moved);
    }

    #[test]
    fn the_server_wide_variable_budget_refuses_what_the_limit_of_one_pane_allows() {
        let mut server = harness("vars-budget");
        three_windows(&mut server);
        let big = format!("\"{}\"", "x".repeat(1_040_000));
        let set = |server: &mut Harness, pane: &str, name: &str| {
            server.reply(
                &format!("PUT /panes/{pane}/vars/{name}"),
                &format!("Content-Length: {}\r\n\r\n{big}", big.len()),
            )
        };
        for pane in ["pane_1", "pane_2"] {
            for index in 0..8 {
                let reply = set(&mut server, pane, &format!("v{index}"));
                assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
            }
        }
        let refused = set(&mut server, "pane_3", "v");
        assert!(refused.starts_with("HTTP/1.1 400"), "{refused}");
        assert!(
            refused.contains("variables of the server too large"),
            "{refused}"
        );
        let revision = server.state.layout_panes().snapshot.revision;
        let reply = server.put(|layout| {
            layout["sessions"][0]["windows"][0]["tree"] = json!({"split": "h", "children": [
                {"pane": "pane_1"},
                {"pane": {"new": {"vars": {"w": serde_json::from_str::<Value>(&big).unwrap()}}}}]});
        });
        assert!(reply.starts_with("HTTP/1.1 400"), "{reply}");
        assert!(
            reply.contains("variables of the server too large"),
            "{reply}"
        );
        assert_eq!(
            (
                server.state.panes.len(),
                server.state.layout_panes().snapshot.revision
            ),
            (3, revision),
            "a refused put changes nothing"
        );
        server.reply("DELETE /panes/pane_1/vars/v0", "\r\n");
        let reply = set(&mut server, "pane_3", "v");
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
    }

    fn koa_pane(name: &str) -> Value {
        let vars = json!({"koa.session": format!("session-{name}"), "koa.name": name});
        json!({"command": {"type": "shell", "command":
            "stty raw -echo; printf '\\033]7501;state=idle:app=koa\\007'; exec cat"}, "vars": vars})
    }

    fn add_window(server: &mut Harness, name: &str, pane: Value) -> String {
        let reply = server.put(|layout| {
            layout["sessions"][0]["windows"]
                .as_array_mut()
                .unwrap()
                .push(json!({"name": name, "tree": {"pane": {"new": pane}}}));
        });
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        windows(server).last().unwrap().2[0].clone()
    }

    fn prompt_call(server: &mut Harness, request: &str, body: &Value) -> (String, Value) {
        let body = if body.is_null() {
            String::new()
        } else {
            body.to_string()
        };
        let reply = server.reply(
            request,
            &format!("Content-Length: {}\r\n\r\n{body}", body.len()),
        );
        let json = reply
            .split_once("\r\n\r\n")
            .and_then(|(_, body)| serde_json::from_str(body).ok())
            .unwrap_or(Value::Null);
        (reply[9..12].to_owned(), json)
    }

    fn wait_for_root(server: &mut Harness, pane: &str) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let (_, candidates) =
                prompt_call(server, "GET /prompt/resolve?from=pane_1", &json!(null));
            if candidates
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["target"]["pane"] == pane)
            {
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{pane} never showed a koa root"
            );
            server.step(Mode::Peek);
        }
    }

    #[test]
    fn a_prompt_goes_to_an_agent_of_the_session_by_paste() {
        let mut server = harness("prompt");
        let paste = add_window(&mut server, "paste", koa_pane("Paster"));
        wait_for_root(&mut server, &paste);

        let (status, candidates) =
            prompt_call(&mut server, "GET /prompt/resolve?from=pane_1", &json!(null));
        assert_eq!(status, "200");
        let panes: Vec<&str> = candidates
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["target"]["pane"].as_str().unwrap())
            .collect();
        assert_eq!(panes, [paste.as_str()], "pane_1 is a terminal");
        assert_eq!(candidates[0]["title"], "Paster");
        assert_eq!(candidates[0]["session"], "session_1");

        let send = |server: &mut Harness, target: &str, text: &str| {
            prompt_call(
                server,
                "POST /prompt",
                &json!({"from": "pane_1", "id": "prompt-0001", "target": {"pane":target,"record":""}, "text": text}),
            )
        };
        assert_eq!(
            send(&mut server, &paste, "one two"),
            ("200".to_owned(), json!({"via": {"type": "paste"}}))
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let screen = server.reply(&format!("GET /panes/{paste}/screen"), "\r\n");
            if screen.contains("two") {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "{screen}");
            server.step(Mode::Peek);
        }
        assert_eq!(
            send(&mut server, "pane_1", "x").0,
            "400",
            "a terminal is no candidate"
        );
        assert_eq!(send(&mut server, &paste, "").0, "400");
        assert_eq!(server.status("GET /prompt/resolve", "\r\n"), "HTTP/1.1 400");
    }
}
