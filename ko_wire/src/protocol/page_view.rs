use std::borrow::Cow;
use std::str::FromStr;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Serialize};

use super::CloseCode;
use crate::http::Response;
use crate::ids::{ClientId, PaneId};

/// The longest inspector message and the largest picture. Each end refuses more.
pub const MAX_INSPECT_MESSAGE: usize = 64 << 20;

const PAGE_CLIENT_HEADER: &str = "Ko-Page-Client";
const PAGE_SHOWN_HEADER: &str = "Ko-Page-Shown";
const PAGE_WIDTH_HEADER: &str = "Ko-Page-Width";
const PAGE_HEIGHT_HEADER: &str = "Ko-Page-Height";
const PAGE_DARK_HEADER: &str = "Ko-Page-Dark";

/// The view that a picture shows, in the headers of its response.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PictureView {
    pub client: ClientId,
    pub shown: bool,
    pub width: u32,
    pub height: u32,
    pub dark: bool,
}

impl PictureView {
    pub fn headers(&self) -> [(&'static str, String); 5] {
        [
            (PAGE_CLIENT_HEADER, self.client.to_string()),
            (PAGE_SHOWN_HEADER, self.shown.to_string()),
            (PAGE_WIDTH_HEADER, self.width.to_string()),
            (PAGE_HEIGHT_HEADER, self.height.to_string()),
            (PAGE_DARK_HEADER, self.dark.to_string()),
        ]
    }

    /// The error is the name of the header that is missing or bad.
    pub fn from_response(response: &Response) -> Result<PictureView, &'static str> {
        fn field<T: FromStr>(response: &Response, name: &'static str) -> Result<T, &'static str> {
            response
                .header(name)
                .and_then(|value| value.parse().ok())
                .ok_or(name)
        }
        Ok(PictureView {
            client: field(response, PAGE_CLIENT_HEADER)?,
            shown: field(response, PAGE_SHOWN_HEADER)?,
            width: field(response, PAGE_WIDTH_HEADER)?,
            height: field(response, PAGE_HEIGHT_HEADER)?,
            dark: field(response, PAGE_DARK_HEADER)?,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ClientProgram {
    Kido,
    KidoIos,
    Ko,
}

impl ClientProgram {
    pub fn name(self) -> String {
        crate::api::name_of(|serializer| self.serialize(serializer))
    }
}

/// What a client does with the page of a pane.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WebviewSupport {
    /// It has no web views.
    None,
    /// It shows pages.
    Show,
    /// It shows pages and answers page_ask events.
    Inspect,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PageDocument {
    /// The pane's program does not serve its page.
    NotServing,
    Loading,
    Failed {
        reason: String,
    },
    Loaded,
}

impl PageDocument {
    /// Why there is nothing to look at.
    pub fn broken(&self, pane: PaneId) -> Option<String> {
        match self {
            PageDocument::Loaded => None,
            PageDocument::NotServing => Some(format!("{pane}'s program does not serve its page")),
            PageDocument::Loading => Some(format!("{pane}'s page still loads")),
            PageDocument::Failed { reason } => {
                Some(format!("{pane}'s page did not load: {reason}"))
            }
        }
    }
}

/// One client's web view of a pane, in CSS pixels.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PageView {
    pub document: PageDocument,
    pub width: u32,
    pub height: u32,
    pub dark: bool,
    /// The page's script stands at a breakpoint.
    pub paused: bool,
}

/// A look cannot pause the page: its client ends the session when the page pauses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    Look,
    Debug,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PageSession {
    pub kind: SessionKind,
    /// Absent for a caller outside a pane.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<PaneId>,
}

/// The view that one client has, or can load, of the page of a pane.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PageViewListing {
    pub pane: PaneId,
    pub client: ClientId,
    pub program: ClientProgram,
    /// The name of the client's machine for a person.
    pub device: String,
    /// The client reaches the server over a network.
    pub remote: bool,
    /// The client answers the picture and inspect routes.
    pub inspect: bool,
    /// The client's current window shows the pane.
    pub shown: bool,
    /// The pane is the current pane of the client, and the client has the focus.
    pub focused: bool,
    /// The server's clock, in nanoseconds, at the client's hello or its last focus, selection,
    /// switch or view input.
    pub last_active: u64,
    /// Absent when the client has not loaded the page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<PageView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<PageSession>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AskId(u64);

impl AskId {
    pub fn new(number: u64) -> AskId {
        AskId(number)
    }

    pub fn number(self) -> u64 {
        self.0
    }
}

impl JsonSchema for AskId {
    fn schema_name() -> Cow<'static, str> {
        "AskId".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({"type": "integer", "minimum": 0, "maximum": u64::MAX, "description": "The number of a page_ask event."})
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AskKind {
    Picture,
    Look,
    Debug,
}

impl From<SessionKind> for AskKind {
    fn from(kind: SessionKind) -> AskKind {
        match kind {
            SessionKind::Look => AskKind::Look,
            SessionKind::Debug => AskKind::Debug,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Inspector {
    Available,
    Unavailable { reason: String },
}

/// The view when its document is finished or failed, and whether its inspector answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct InspectReady {
    pub view: PageView,
    pub inspector: Inspector,
}

/// The one text of the answering side. It comes before the pieces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InspectAnswer {
    Ready(InspectReady),
}

/// The texts for the caller: the chosen view, then ready.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InspectEvent {
    View(PageViewListing),
    Ready(InspectReady),
}

/// Why one side of an inspect session ended, when it did not simply finish.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InspectClose {
    Resumed,
    Paused,
    Released,
    ProcessEnded,
    PaneGone,
    ClientLeft,
    CallerGone,
    Timeout,
    TooLarge,
    Protocol,
}

impl InspectClose {
    pub fn from_frame(code: CloseCode, reason: &str) -> Option<Self> {
        [
            Self::Resumed,
            Self::Paused,
            Self::Released,
            Self::ProcessEnded,
            Self::PaneGone,
            Self::ClientLeft,
            Self::CallerGone,
            Self::Timeout,
            Self::TooLarge,
            Self::Protocol,
        ]
        .into_iter()
        .find(|close| close.frame() == (code, reason))
    }

    pub fn frame(self) -> (CloseCode, &'static str) {
        match self {
            Self::Resumed => (CloseCode::NORMAL, "resumed"),
            Self::Paused => (CloseCode::NORMAL, "paused"),
            Self::Released => (CloseCode::NORMAL, "released"),
            Self::ProcessEnded => (CloseCode::AWAY, "process_ended"),
            Self::PaneGone => (CloseCode::AWAY, "pane_gone"),
            Self::ClientLeft => (CloseCode::AWAY, "client_left"),
            Self::CallerGone => (CloseCode::AWAY, "caller_gone"),
            Self::Timeout => (CloseCode::INTERNAL, "timeout"),
            Self::TooLarge => (CloseCode::SIZE, "message exceeds 64 MiB"),
            Self::Protocol => (CloseCode::PROTOCOL, "protocol"),
        }
    }
}
