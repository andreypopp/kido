use super::RequestTarget;
use std::{borrow::Cow, collections::BTreeMap};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Page {
    pub path: PagePath,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Webview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<Page>,
    pub serving: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rest(String);

impl Rest {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_target(self) -> RequestTarget {
        RequestTarget::rendered(format!("/{}", self.0))
    }
}

impl TryFrom<String> for Rest {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        if super::request_target_bytes(&value) {
            Ok(Self(value))
        } else {
            Err("invalid request target")
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct PagePath(ko_pane_wire::frame::OwnedWebviewPath);

impl TryFrom<String> for PagePath {
    type Error = String;
    fn try_from(path: String) -> Result<Self, Self::Error> {
        ko_pane_wire::frame::OwnedWebviewPath::try_from(path).map(Self)
    }
}
impl From<PagePath> for ko_pane_wire::frame::OwnedWebviewPath {
    fn from(path: PagePath) -> Self {
        path.0
    }
}
impl From<PagePath> for String {
    fn from(path: PagePath) -> Self {
        path.0.into()
    }
}
impl From<ko_pane_wire::frame::WebviewPath<'_>> for PagePath {
    fn from(path: ko_pane_wire::frame::WebviewPath<'_>) -> Self {
        Self(path.into())
    }
}
impl JsonSchema for PagePath {
    fn schema_name() -> Cow<'static, str> {
        "WebviewPath".into()
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({"type":"string","minLength":1,"maxLength":ko_pane_wire::frame::WEBVIEW_PATH_MAX_BYTES,"pattern":r"^/[\x20-\x7e]*$"})
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct PageLocation(PagePath);

impl TryFrom<String> for PageLocation {
    type Error = String;
    fn try_from(path: String) -> Result<Self, Self::Error> {
        if path.contains('#') {
            return Err("fragment in page location".to_owned());
        }
        PagePath::try_from(path).map(Self)
    }
}
impl From<PageLocation> for String {
    fn from(path: PageLocation) -> Self {
        path.0.into()
    }
}
impl From<PageLocation> for PagePath {
    fn from(path: PageLocation) -> Self {
        path.0
    }
}
impl JsonSchema for PageLocation {
    fn schema_name() -> Cow<'static, str> {
        "PageLocation".into()
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({"type":"string","minLength":1,"maxLength":ko_pane_wire::frame::WEBVIEW_PATH_MAX_BYTES,"pattern":r"^/[\x20-\x22\x24-\x7e]*$"})
    }
}

pub const MAX_IN_FLIGHT: usize = 16;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Serialize};

use super::{
    CloseCode, CloseReason,
    binary::{self, Error, Kind},
};
use crate::protocol::Method;
use tungstenite::Message;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Vec<(String, String)>", into = "Vec<(String, String)>")]
pub struct Headers(Vec<(String, String)>);

impl JsonSchema for Headers {
    fn schema_name() -> Cow<'static, str> {
        "WebviewHeaders".into()
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({
            "type":"array",
            "items": {"type":"array","minItems":2,"maxItems":2,"prefixItems":[
                {"type":"string","minLength":1,"pattern":r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$"},
                {"type":"string","pattern":r"^[^\u0000-\u0008\u000a-\u001f\u007f]*$"}
            ]}
        })
    }
}

impl TryFrom<Vec<(String, String)>> for Headers {
    type Error = &'static str;
    fn try_from(pairs: Vec<(String, String)>) -> Result<Self, Self::Error> {
        for (name, value) in &pairs {
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
                || !value
                    .bytes()
                    .all(|b| b == b'\t' || (b >= 0x20 && b != 0x7f))
            {
                return Err("invalid webview headers");
            }
        }
        Ok(Self(pairs))
    }
}

impl From<Headers> for Vec<(String, String)> {
    fn from(value: Headers) -> Self {
        value.0
    }
}

impl Headers {
    pub fn pairs(&self) -> &[(String, String)] {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u16", into = "u16")]
pub struct Status(u16);

impl TryFrom<u16> for Status {
    type Error = &'static str;
    fn try_from(code: u16) -> Result<Self, Self::Error> {
        if code == 101 || (200..=599).contains(&code) {
            Ok(Self(code))
        } else {
            Err("invalid webview response status")
        }
    }
}

impl From<Status> for u16 {
    fn from(value: Status) -> Self {
        value.0
    }
}

impl JsonSchema for Status {
    fn schema_name() -> Cow<'static, str> {
        "WebviewStatus".into()
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({"anyOf":[{"const":101,"type":"integer"},{"type":"integer","minimum":200,"maximum":599}]})
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    Text,
    Binary,
}

impl FrameKind {
    pub fn into_message(
        self,
        bytes: Vec<u8>,
    ) -> Result<tungstenite::Message, std::string::FromUtf8Error> {
        match self {
            Self::Binary => Ok(tungstenite::Message::Binary(bytes.into())),
            Self::Text => {
                String::from_utf8(bytes).map(|text| tungstenite::Message::Text(text.into()))
            }
        }
    }
    pub fn from_message(
        message: tungstenite::Message,
    ) -> Result<(Self, Vec<u8>), tungstenite::Message> {
        match message {
            tungstenite::Message::Text(text) => {
                Ok((Self::Text, Vec::from(tungstenite::Bytes::from(text))))
            }
            tungstenite::Message::Binary(bytes) => Ok((Self::Binary, Vec::from(bytes))),
            other => Err(other),
        }
    }
}

impl From<bool> for FrameKind {
    fn from(binary: bool) -> Self {
        if binary { Self::Binary } else { Self::Text }
    }
}
impl From<FrameKind> for bool {
    fn from(kind: FrameKind) -> Self {
        matches!(kind, FrameKind::Binary)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServeOut {
    Surface {
        surface: super::Surface,
    },
    Supported {
        supported: bool,
    },
    Request {
        req: u64,
        method: Method,
        path: RequestTarget,
        headers: Headers,
    },
    #[serde(skip)]
    Body {
        req: u64,
        data: Vec<u8>,
        more: bool,
    },
    Cancel {
        req: u64,
    },
    Upgrade {
        req: u64,
        path: RequestTarget,
        headers: Headers,
    },
    #[serde(skip)]
    Frame {
        req: u64,
        data: Vec<u8>,
        binary: FrameKind,
    },
    Close {
        req: u64,
        code: CloseCode,
        reason: CloseReason,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServeStatus {
    Surface { surface: super::Surface },
    Supported { supported: bool },
}

pub const ATTACH_LINE_MAX: usize = 1 << 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AttachStub {
    Attach {
        args: Vec<String>,
        cwd: String,
        env: BTreeMap<String, String>,
        pid: u32,
    },
    #[serde(untagged)]
    Status(ServeStatus),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AttachHost {
    Socket {
        path: String,
    },
    Show {
        path: PagePath,
    },
    Hide {},
    Output {
        data: String,
    },
    Exit {
        code: u8,
        message: String,
    },
    Restart {
        args: Vec<String>,
        /// The whole environment of the new process.
        env: BTreeMap<String, String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AbortReason {
    Encoded { coding: String },
    Program,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServeIn {
    Abort {
        req: u64,
        reason: AbortReason,
    },
    Response {
        req: u64,
        status: Status,
        headers: Headers,
    },
    #[serde(skip)]
    Body {
        req: u64,
        data: Vec<u8>,
        more: bool,
    },
    #[serde(skip)]
    Frame {
        req: u64,
        data: Vec<u8>,
        binary: FrameKind,
    },
    Close {
        req: u64,
        code: CloseCode,
        reason: CloseReason,
    },
}

macro_rules! serve_codec {
    ($message:ident, $body:ident) => {
        impl $message {
            pub fn encode(&self) -> Result<Message, Error> {
                let (kind, data) = match self {
                    Self::Body { req, more, data } => (
                        Kind::$body {
                            req: *req,
                            more: *more,
                        },
                        data,
                    ),
                    Self::Frame { req, binary, data } => (
                        Kind::Frame {
                            req: *req,
                            kind: *binary,
                        },
                        data,
                    ),
                    control => return Ok(Message::Text(super::json(control).into())),
                };
                Ok(Message::Binary(kind.encode(data)?.into()))
            }

            pub fn decode_binary(bytes: &[u8]) -> Result<Self, Error> {
                let (message, data) = binary::decode(bytes)?;
                match message {
                    Kind::$body { req, more } => Ok(Self::Body {
                        req,
                        more,
                        data: data.to_vec(),
                    }),
                    Kind::Frame { req, kind } => Ok(Self::Frame {
                        req,
                        binary: kind,
                        data: data.to_vec(),
                    }),
                    _ => Err(Error::Direction),
                }
            }
        }
    };
}

serve_codec!(ServeIn, Response);
serve_codec!(ServeOut, Request);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serve_out_request_targets_are_checked() {
        for kind in ["request", "upgrade"] {
            for path in [
                "",
                "relative",
                "/space here",
                "/\t",
                "/\r",
                "/\n",
                "/\0",
                "/\x7f",
                "/é",
            ] {
                let value = serde_json::json!({"type":kind,"req":1,"method":"GET","path":path,"headers":[]});
                assert!(
                    crate::protocol::decode::<ServeOut>(&serde_json::to_vec(&value).unwrap())
                        .is_err(),
                    "{kind}: {path:?}"
                );
            }
            for path in ["/", "/query?q=a%20b&x=%ff"] {
                let value = serde_json::json!({"type":kind,"req":1,"method":"GET","path":path,"headers":[]});
                crate::protocol::decode::<ServeOut>(&serde_json::to_vec(&value).unwrap()).unwrap();
            }
        }
    }
}
