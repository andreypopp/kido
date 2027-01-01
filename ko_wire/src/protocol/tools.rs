#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use std::{borrow::Cow, fmt};

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};

use crate::ids::{Instance, PaneId, PaneToken, SessionId};

const PRE_AUTH_BYTES: usize = 65_536;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameLimit {
    PreAuth,
    Established,
}

impl FrameLimit {
    pub const fn bytes(self) -> usize {
        match self {
            Self::PreAuth => PRE_AUTH_BYTES,
            Self::Established => MAX_FRAME_BYTES,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    TooLarge,
    Invalid,
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::TooLarge => "service frame exceeds byte limit",
            Self::Invalid => "invalid service frame",
        })
    }
}

impl std::error::Error for FrameError {}

fn decode<T: Serialize + DeserializeOwned>(
    line: &[u8],
    limit: FrameLimit,
) -> Result<T, FrameError> {
    if line.len() > limit.bytes() {
        return Err(FrameError::TooLarge);
    }
    let body = line.strip_suffix(b"\n").ok_or(FrameError::Invalid)?;
    if body.contains(&b'\n') || body.contains(&b'\r') || std::str::from_utf8(body).is_err() {
        return Err(FrameError::Invalid);
    }
    super::decode(body).map_err(|_| FrameError::Invalid)
}

fn encode(value: &impl Serialize, limit: FrameLimit) -> Result<Vec<u8>, FrameError> {
    let mut line = serde_json::to_vec(value).map_err(|_| FrameError::Invalid)?;
    if line.len() >= limit.bytes() {
        return Err(FrameError::TooLarge);
    }
    line.push(b'\n');
    Ok(line)
}

macro_rules! frame {
    ($type:ident) => {
        impl $type {
            pub fn decode(line: &[u8]) -> Result<Self, FrameError> {
                decode(line, FrameLimit::PreAuth)
            }

            pub fn encode(&self) -> Result<Vec<u8>, FrameError> {
                encode(self, FrameLimit::PreAuth)
            }
        }
    };
    ($type:ident, $data:ident) => {
        impl $type {
            pub fn decode(line: &[u8], limit: FrameLimit) -> Result<Self, FrameError> {
                let frame: Self = decode(line, limit)?;
                frame.validate_tx()?;
                Ok(frame)
            }

            pub fn encode(&self, limit: FrameLimit) -> Result<Vec<u8>, FrameError> {
                self.validate_tx()?;
                if let Self::Data { $data, .. } = self {
                    $data.validate().map_err(|_| FrameError::Invalid)?;
                }
                encode(self, limit)
            }
        }
    };
}

frame!(ClientHello);
frame!(ServerHello);
frame!(Request, op);
frame!(Reply, outcome);

macro_rules! checked {
    ($name:ident, String, $($rest:tt)*) => { checked!(@raw $name, String, "String", $($rest)*); };
    ($name:ident, u32, $($rest:tt)*) => { checked!(@raw $name, u32, "u32", $($rest)*); };
    (@raw $name:ident, $raw:ty, $serde:literal, $ok:expr, $schema:expr $(, $debug:ident)?) => {
        $(#[derive($debug)])?
        #[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(try_from = $serde)]
        pub struct $name($raw);

        impl TryFrom<$raw> for $name {
            type Error = &'static str;

            fn try_from(value: $raw) -> Result<Self, Self::Error> {
                if ($ok)(&value) {
                    Ok(Self(value))
                } else {
                    Err(concat!("invalid ", stringify!($name)))
                }
            }
        }

        impl AsRef<$raw> for $name {
            fn as_ref(&self) -> &$raw {
                &self.0
            }
        }

        impl JsonSchema for $name {
            fn schema_name() -> Cow<'static, str> {
                stringify!($name).into()
            }

            fn json_schema(_: &mut SchemaGenerator) -> Schema {
                $schema
            }
        }
    };
}

pub mod data;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u32", into = "u32")]
pub struct Version;

impl TryFrom<u32> for Version {
    type Error = &'static str;

    fn try_from(value: u32) -> Result<Self, Self::Error> {
        if value == 1 {
            Ok(Self)
        } else {
            Err("invalid service wire version")
        }
    }
}

impl From<Version> for u32 {
    fn from(_: Version) -> Self {
        1
    }
}

impl JsonSchema for Version {
    fn schema_name() -> Cow<'static, str> {
        "ServiceWireVersion".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({"type":"integer","const":1})
    }
}

checked!(
    RequestId,
    u32,
    |value: &u32| *value != 0,
    json_schema!({"type":"integer","minimum":1,"maximum":u32::MAX}),
    Debug
);

const UUID: &str = "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";

fn lower_hex(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'a'..=b'f')
}

fn uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => lower_hex(byte),
        })
}

checked!(
    DatabaseId,
    String,
    |s: &String| uuid(s),
    json_schema!({"type":"string","pattern":UUID}),
    Debug
);
checked!(
    ServiceId,
    String,
    |s: &String| uuid(s),
    json_schema!({"type":"string","pattern":UUID}),
    Debug
);
checked!(
    ConnectionId,
    String,
    |s: &String| s.len() == 32 && s.bytes().all(lower_hex),
    json_schema!({"type":"string","pattern":"^[0-9a-f]{32}$"}),
    Debug
);

macro_rules! capability {
    ($name:ident) => {
        checked!($name, String, |s: &String| s.len() == 64 && s.bytes().all(lower_hex),
            json_schema!({"type":"string","pattern":"^[0-9a-f]{64}$"}));

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(concat!(stringify!($name), "([redacted])"))
            }
        }
    };
}

capability!(HostGrant);
capability!(EnrollmentSecret);

pub mod invoke;
pub mod tables;
pub mod transaction;

fn service_name(s: &str) -> bool {
    let (base, suffix) = s
        .split_once(':')
        .map_or((s, None), |(base, suffix)| (base, Some(suffix)));
    let mut bytes = base.bytes();
    s.len() <= 256
        && base.len() <= 48
        && bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        && suffix.is_none_or(|suffix| {
            !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        })
}

checked!(
    ServiceName,
    String,
    |s: &String| service_name(s),
    json_schema!({"type":"string","maxLength":256,"pattern":"^[a-z][a-z0-9_]{0,47}(:[A-Za-z0-9._-]+)?$"}),
    Debug
);

fn tool_name(s: &str) -> bool {
    s.rsplit_once('.').is_some_and(|(service, local)| {
        let mut bytes = local.bytes();
        service_name(service)
            && local.len() <= 48
            && bytes.next().is_some_and(|byte| byte.is_ascii_alphabetic())
            && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    })
}

checked!(
    ToolName,
    String,
    |s: &String| tool_name(s),
    json_schema!({"type":"string","maxLength":305,"pattern":"^[a-z][a-z0-9_]{0,47}(:[A-Za-z0-9._-]+)?\\.[A-Za-z][A-Za-z0-9_]{0,47}$"}),
    Debug
);
checked!(
    Title,
    String,
    |s: &String| s.len() <= 256,
    json_schema!({"type":"string","maxLength":256}),
    Debug
);
checked!(
    Description,
    String,
    |s: &String| s.len() <= 4096,
    json_schema!({"type":"string","maxLength":4096}),
    Debug
);
checked!(
    Message,
    String,
    |s: &String| (1..=1024).contains(&s.len()),
    json_schema!({"type":"string","minLength":1,"maxLength":1024}),
    Debug
);

fn utc_millis(s: &str) -> bool {
    let template = b"0000-00-00T00:00:00.000Z";
    if s.len() != template.len()
        || !s.bytes().zip(template).all(|(byte, expected)| {
            if *expected == b'0' {
                byte.is_ascii_digit()
            } else {
                byte == *expected
            }
        })
    {
        return false;
    }
    let decimal = |range: std::ops::Range<usize>| s.get(range)?.parse::<u16>().ok();
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        decimal(0..4),
        decimal(5..7),
        decimal(8..10),
        decimal(11..13),
        decimal(14..16),
        decimal(17..19),
    ) else {
        return false;
    };
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) => {
            29
        }
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day) && hour < 24 && minute < 60 && second < 60
}

checked!(
    ConnectedAt,
    String,
    |s: &String| utc_millis(s),
    json_schema!({"type":"string","format":"date-time","pattern":"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$"}),
    Debug
);

fn only_true<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    bool::deserialize(d)?
        .then_some(true)
        .ok_or_else(|| serde::de::Error::custom("only true is permitted"))
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(try_from = "String")]
#[schemars(transparent, !try_from)]
pub struct HelloToken(PaneToken);

impl From<PaneToken> for HelloToken {
    fn from(token: PaneToken) -> Self {
        Self(token)
    }
}

impl AsRef<PaneToken> for HelloToken {
    fn as_ref(&self) -> &PaneToken {
        &self.0
    }
}

impl TryFrom<String> for HelloToken {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        PaneToken::try_from(value)
            .map(Self)
            .map_err(|_| "invalid pane token")
    }
}

impl fmt::Debug for HelloToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HelloToken([redacted])")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ClientHello {
    Hello {
        version: Version,
        instance: Instance,
        session: SessionId,
        pane: PaneId,
        token: HelloToken,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "DatabaseId")]
        database: Option<DatabaseId>,
    },
    HostHello {
        version: Version,
        grant: HostGrant,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ServerHello {
    Welcome {
        version: Version,
        instance: Instance,
        session: SessionId,
        database: DatabaseId,
        connection: ConnectionId,
    },
    Refused {
        kind: ErrorKind,
        message: Message,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", try_from = "String")]
#[schemars(!try_from)]
pub enum ErrorKind {
    Invalid,
    Refused,
    Credential,
    Conflict,
    Busy,
    Unavailable,
    Internal,
    Cancelled,
    UnknownOutcome,
    /// The broker ended a silent transaction: nothing was saved, and it is closed.
    Expired,
}

impl TryFrom<String> for ErrorKind {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "invalid" => Ok(Self::Invalid),
            "refused" => Ok(Self::Refused),
            "credential" => Ok(Self::Credential),
            "conflict" => Ok(Self::Conflict),
            "busy" => Ok(Self::Busy),
            "unavailable" => Ok(Self::Unavailable),
            "internal" => Ok(Self::Internal),
            "cancelled" => Ok(Self::Cancelled),
            "unknown_outcome" => Ok(Self::UnknownOutcome),
            "expired" => Ok(Self::Expired),
            _ => Err("invalid service error kind"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Service {
    pub id: ServiceId,
    pub name: ServiceName,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Credential {
    pub service: Service,
    pub secret: EnrollmentSecret,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Enroll {
        id: RequestId,
        name: ServiceName,
        secret: EnrollmentSecret,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Title")]
        title: Option<Title>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Description")]
        description: Option<Description>,
    },
    Auth {
        id: RequestId,
        credential: Credential,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Title")]
        title: Option<Title>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "Description")]
        description: Option<Description>,
    },
    Ready {
        id: RequestId,
    },
    ListServices {
        id: RequestId,
    },
    Data {
        id: RequestId,
        op: data::Operation,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "transaction::Handle")]
        tx: Option<transaction::Handle>,
    },
    Invoke {
        id: RequestId,
        op: invoke::Operation,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "transaction::Handle")]
        tx: Option<transaction::Handle>,
    },
    Transaction {
        id: RequestId,
        op: transaction::Operation,
    },
    Cancel {
        id: RequestId,
        target: RequestId,
    },
}

impl Request {
    fn validate_tx(&self) -> Result<(), FrameError> {
        match self {
            Self::Data {
                op, tx: Some(_), ..
            } if !matches!(
                op,
                data::Operation::Execute { .. } | data::Operation::Rows { .. }
            ) =>
            {
                Err(FrameError::Invalid)
            }
            Self::Invoke {
                op, tx: Some(_), ..
            } if !matches!(op, invoke::Operation::Call { .. }) => Err(FrameError::Invalid),
            _ => Ok(()),
        }
    }

    pub fn id(&self) -> &RequestId {
        match self {
            Self::Enroll { id, .. }
            | Self::Auth { id, .. }
            | Self::Ready { id }
            | Self::ListServices { id }
            | Self::Data { id, .. }
            | Self::Invoke { id, .. }
            | Self::Transaction { id, .. }
            | Self::Cancel { id, .. } => id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ServiceRowFields {
    pub connection: ConnectionId,
    pub id: ServiceId,
    pub name: ServiceName,
    pub title: Title,
    pub description: Description,
    pub connected_at: ConnectedAt,
    pub ready: bool,
    pub tools: Vec<ToolName>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(try_from = "ServiceRowFields")]
pub struct ServiceRow(ServiceRowFields);

impl TryFrom<ServiceRowFields> for ServiceRow {
    type Error = &'static str;

    fn try_from(fields: ServiceRowFields) -> Result<Self, Self::Error> {
        if fields.tools.iter().all(|tool| {
            tool.as_ref()
                .rsplit_once('.')
                .is_some_and(|(service, _)| service == fields.name.as_ref())
        }) {
            Ok(Self(fields))
        } else {
            Err("tool name does not match service")
        }
    }
}

impl AsRef<ServiceRowFields> for ServiceRow {
    fn as_ref(&self) -> &ServiceRowFields {
        &self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reply {
    Enrolled {
        id: RequestId,
        service: Service,
    },
    Authenticated {
        id: RequestId,
        service: Service,
    },
    Ready {
        id: RequestId,
    },
    Services {
        id: RequestId,
        rows: Vec<ServiceRow>,
    },
    Data {
        id: RequestId,
        outcome: data::Outcome,
    },
    Invoke {
        id: RequestId,
        outcome: invoke::Outcome,
    },
    Transaction {
        id: RequestId,
        outcome: transaction::Outcome,
    },
    Event {
        event: invoke::Event,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        #[schemars(with = "transaction::Handle")]
        tx: Option<transaction::Handle>,
    },
    CancelAck {
        id: RequestId,
    },
    Error {
        id: RequestId,
        kind: ErrorKind,
        message: Message,
    },
}

impl Reply {
    fn validate_tx(&self) -> Result<(), FrameError> {
        match self {
            Self::Event {
                event:
                    invoke::Event::Interrupt { .. }
                    | invoke::Event::Write { .. }
                    | invoke::Event::Fetch { .. },
                tx: Some(_),
            }
            | Self::Event {
                event:
                    invoke::Event::Invoke {
                        read_only: true, ..
                    },
                tx: None,
            } => Err(FrameError::Invalid),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    enum Direction {
        ClientHello,
        ServerHello,
        Request,
        Reply,
    }

    #[derive(Debug, Deserialize)]
    struct Vector {
        label: String,
        direction: Direction,
        valid: bool,
        line: String,
    }

    #[test]
    fn shared_vectors() {
        let vectors: Vec<Vector> =
            serde_json::from_str(include_str!("../../../webview/app/tools/wire.json")).unwrap();
        for Vector {
            label,
            direction,
            valid,
            line,
        } in vectors
        {
            let bytes = line.as_bytes();
            let result = match direction {
                Direction::ClientHello => {
                    ClientHello::decode(bytes).and_then(|frame| frame.encode())
                }
                Direction::ServerHello => {
                    ServerHello::decode(bytes).and_then(|frame| frame.encode())
                }
                Direction::Request => Request::decode(bytes, FrameLimit::PreAuth)
                    .and_then(|frame| frame.encode(FrameLimit::PreAuth)),
                Direction::Reply => Reply::decode(bytes, FrameLimit::Established)
                    .and_then(|frame| frame.encode(FrameLimit::Established)),
            };
            if valid {
                let encoded = result.unwrap_or_else(|error| panic!("{label}: {error}"));
                assert_eq!(encoded.last(), Some(&b'\n'), "{label}");
                assert_eq!(
                    serde_json::from_slice::<Value>(&encoded).unwrap(),
                    serde_json::from_str::<Value>(&line).unwrap(),
                    "{label}"
                );
            } else {
                assert_eq!(result, Err(FrameError::Invalid), "{label}");
            }
        }
    }

    #[test]
    fn transaction_envelopes_limit_handle_placement() {
        let limit = FrameLimit::Established;
        let handle = "0123456789abcdef0123456789abcdef";
        for (envelope, valid) in [
            (
                r#"{"type":"data","id":1,"op":{"type":"execute","statement":{"sql":"select 1","params":[]}}}"#,
                true,
            ),
            (
                r#"{"type":"invoke","id":1,"op":{"type":"call","name":"a.run","args":"{}"}}"#,
                true,
            ),
            (
                r#"{"type":"data","id":1,"op":{"type":"unwatch","watch":"1"}}"#,
                false,
            ),
            (
                r#"{"type":"invoke","id":1,"op":{"type":"search","query":""}}"#,
                false,
            ),
            (
                r#"{"type":"invoke","id":1,"op":{"type":"return","invocation":"0123456789abcdef0123456789abcdef","outcome":{"type":"success","result":"null"}}}"#,
                false,
            ),
            (r#"{"type":"ready","id":1}"#, false),
        ] {
            let original = format!("{envelope}\n");
            assert_eq!(
                Request::decode(original.as_bytes(), limit)
                    .unwrap()
                    .encode(limit)
                    .unwrap(),
                original.as_bytes()
            );
            let prefix = envelope.strip_suffix('}').unwrap();
            let line = format!("{prefix},\"tx\":\"{handle}\"}}\n");
            let decoded = Request::decode(line.as_bytes(), limit);
            assert_eq!(decoded.is_ok(), valid, "{envelope}");
            if let Ok(frame) = decoded {
                assert_eq!(frame.encode(limit).unwrap(), line.as_bytes());
                assert!(!format!("{frame:?}").contains(handle));
            }
            let null = format!("{prefix},\"tx\":null}}\n");
            assert_eq!(
                Request::decode(null.as_bytes(), limit),
                Err(FrameError::Invalid)
            );
        }
        let call = Request::Invoke {
            id: RequestId::try_from(1).unwrap(),
            op: invoke::Operation::Search {
                query: String::new().try_into().unwrap(),
            },
            tx: Some(handle.to_owned().try_into().unwrap()),
        };
        assert_eq!(call.encode(limit), Err(FrameError::Invalid));
        let event = Reply::Event {
            event: invoke::Event::Interrupt {
                invocation: handle.to_owned().try_into().unwrap(),
            },
            tx: Some(handle.to_owned().try_into().unwrap()),
        };
        assert_eq!(event.encode(limit), Err(FrameError::Invalid));
        let interrupt = format!(
            "{{\"type\":\"event\",\"event\":{{\"type\":\"interrupt\",\"invocation\":\"{handle}\"}},\"tx\":\"{handle}\"}}\n"
        );
        assert_eq!(
            Reply::decode(interrupt.as_bytes(), limit),
            Err(FrameError::Invalid)
        );
    }

    #[test]
    fn transaction_frames_roundtrip() {
        let limit = FrameLimit::Established;
        let begin = b"{\"type\":\"transaction\",\"id\":9,\"op\":{\"type\":\"begin\"}}\n";
        let frame = Request::decode(begin, limit).unwrap();
        assert_eq!(frame.id(), &RequestId::try_from(9).unwrap());
        assert_eq!(frame.encode(limit).unwrap(), begin);
        let begun = b"{\"type\":\"transaction\",\"id\":9,\"outcome\":{\"type\":\"begun\",\"tx\":\"0123456789abcdef0123456789abcdef\"}}\n";
        assert_eq!(
            Reply::decode(begun, limit).unwrap().encode(limit).unwrap(),
            begun
        );
    }

    #[test]
    fn data_frames_check_nested_payloads() {
        let limit = FrameLimit::Established;
        let id = RequestId::try_from(9).unwrap();
        let request = Request::Data {
            tx: None,
            id: id.clone(),
            op: data::Operation::ExecuteBatch { statements: vec![] },
        };
        assert_eq!(request.encode(limit), Err(FrameError::Invalid));
        assert_eq!(
            Request::decode(b"{\"type\":\"data\",\"id\":9,\"op\":{\"type\":\"execute_batch\",\"statements\":[]}}\n", limit),
            Err(FrameError::Invalid)
        );
        let line = b"{\"type\":\"data\",\"id\":9,\"op\":{\"type\":\"unwatch\",\"watch\":\"1\"}}\n";
        let request = Request::decode(line, limit).unwrap();
        assert_eq!(request.id(), &id);
        assert_eq!(request.encode(limit).unwrap(), line);

        let reply = Reply::Data {
            id,
            outcome: data::Outcome::Defined {},
        };
        let line = b"{\"type\":\"data\",\"id\":9,\"outcome\":{\"type\":\"defined\"}}\n";
        assert_eq!(Reply::decode(line, limit), Ok(reply.clone()));
        assert_eq!(reply.encode(limit).unwrap(), line);
        let invalid = Reply::Data {
            id: RequestId::try_from(9).unwrap(),
            outcome: data::Outcome::Batch { results: vec![] },
        };
        assert_eq!(invalid.encode(limit), Err(FrameError::Invalid));
        assert_eq!(
            Reply::decode(
                b"{\"type\":\"data\",\"id\":9,\"outcome\":{\"type\":\"batch\",\"results\":[]}}\n",
                limit
            ),
            Err(FrameError::Invalid)
        );
    }

    #[test]
    fn data_frames_keep_the_phase_byte_limit() {
        let request = Request::Data {
            tx: None,
            id: RequestId::try_from(9).unwrap(),
            op: data::Operation::Execute {
                statement: data::Statement {
                    sql: "x".repeat(PRE_AUTH_BYTES),
                    params: vec![],
                },
            },
        };
        let line = request.encode(FrameLimit::Established).unwrap();
        assert_eq!(
            Request::decode(&line, FrameLimit::Established),
            Ok(request.clone())
        );
        assert_eq!(
            Request::decode(&line, FrameLimit::PreAuth),
            Err(FrameError::TooLarge)
        );
        assert_eq!(
            request.encode(FrameLimit::PreAuth),
            Err(FrameError::TooLarge)
        );
    }

    #[test]
    fn invocation_envelopes_distinguish_replies_and_unsolicited_events() {
        let request = br#"{"type":"invoke","id":1,"op":{"type":"call","name":"a.run","args":"{}"}}
"#;
        let reply = br#"{"type":"invoke","id":1,"outcome":{"type":"called","result":"42"}}
"#;
        let event = br#"{"type":"event","event":{"type":"interrupt","invocation":"00000000000000000000000000000000"}}
"#;
        let limit = FrameLimit::Established;
        assert_eq!(
            Request::decode(request, limit)
                .unwrap()
                .encode(limit)
                .unwrap(),
            request
        );
        assert_eq!(
            Reply::decode(reply, limit).unwrap().encode(limit).unwrap(),
            reply
        );
        assert_eq!(
            Reply::decode(event, limit).unwrap().encode(limit).unwrap(),
            event
        );
        assert!(Reply::decode(br#"{"type":"event","id":1,"event":{"type":"interrupt","invocation":"00000000000000000000000000000000"}}
"#, limit).is_err());
        assert!(
            Reply::decode(
                br#"{"type":"invoke","outcome":{"type":"returned"}}
"#,
                limit
            )
            .is_err()
        );
    }

    #[test]
    fn cancellation_frames_check_shape_not_request_order() {
        let phase = FrameLimit::Established;
        let id = RequestId::try_from(9).unwrap();
        let target = RequestId::try_from(10).unwrap();
        let request = Request::Cancel {
            id: id.clone(),
            target,
        };
        assert_eq!(
            request.encode(phase).unwrap(),
            b"{\"type\":\"cancel\",\"id\":9,\"target\":10}\n"
        );
        assert_eq!(
            Request::decode(&request.encode(phase).unwrap(), phase),
            Ok(request)
        );
        assert_eq!(
            Request::decode(b"{\"type\":\"cancel\",\"id\":9,\"target\":0}\n", phase),
            Err(FrameError::Invalid)
        );
        assert_eq!(
            Request::decode(b"{\"type\":\"cancel\",\"id\":9}\n", phase),
            Err(FrameError::Invalid)
        );
        let ack = Reply::CancelAck { id };
        assert_eq!(
            ack.encode(phase).unwrap(),
            b"{\"type\":\"cancel_ack\",\"id\":9}\n"
        );
        assert_eq!(Reply::decode(&ack.encode(phase).unwrap(), phase), Ok(ack));
        for (tag, kind) in [
            ("cancelled", ErrorKind::Cancelled),
            ("unknown_outcome", ErrorKind::UnknownOutcome),
            ("expired", ErrorKind::Expired),
        ] {
            let line = format!(
                "{{\"type\":\"error\",\"id\":9,\"kind\":\"{tag}\",\"message\":\"Error\"}}\n"
            );
            assert_eq!(
                Reply::decode(line.as_bytes(), phase),
                Ok(Reply::Error {
                    id: RequestId::try_from(9).unwrap(),
                    kind,
                    message: Message::try_from("Error".to_owned()).unwrap(),
                })
            );
        }
    }

    #[test]
    fn frame_limits_include_lf() {
        let hello = br#"{"type":"refused","kind":"busy","message":"Busy"}"#;
        let mut line = hello.to_vec();
        line.resize(PRE_AUTH_BYTES - 1, b' ');
        line.push(b'\n');
        assert_eq!(
            ServerHello::decode(&line),
            Ok(ServerHello::Refused {
                kind: ErrorKind::Busy,
                message: Message::try_from("Busy".to_owned()).unwrap(),
            })
        );
        line.insert(PRE_AUTH_BYTES - 1, b' ');
        assert_eq!(ServerHello::decode(&line), Err(FrameError::TooLarge));

        let tool = ToolName::try_from(format!("a.{}", "A".repeat(48))).unwrap();
        for phase in [FrameLimit::PreAuth, FrameLimit::Established] {
            let mut row = ServiceRowFields {
                connection: ConnectionId::try_from("0".repeat(32)).unwrap(),
                id: ServiceId::try_from("00000000-0000-4000-8000-000000000000".to_owned()).unwrap(),
                name: ServiceName::try_from("a".to_owned()).unwrap(),
                title: Title::try_from("a".to_owned()).unwrap(),
                description: Description::try_from(String::new()).unwrap(),
                connected_at: ConnectedAt::try_from("2000-02-29T00:00:00.000Z".to_owned()).unwrap(),
                ready: true,
                tools: Vec::new(),
            };
            let reply = |row| Reply::Services {
                id: RequestId::try_from(1).unwrap(),
                rows: vec![ServiceRow::try_from(row).unwrap()],
            };
            let base = reply(row.clone()).encode(phase).unwrap().len();
            let extra = phase.bytes() - base + 1;
            let tool_bytes = tool.as_ref().len() + 3;
            row.tools = vec![tool.clone(); extra / tool_bytes];
            let remainder = extra % tool_bytes;
            row.description = Description::try_from("x".repeat(remainder)).unwrap();
            let exact = reply(row.clone());
            let bytes = exact.encode(phase).unwrap();
            assert_eq!(bytes.len(), phase.bytes());
            assert_eq!(Reply::decode(&bytes, phase), Ok(exact));
            row.description = Description::try_from("x".repeat(remainder + 1)).unwrap();
            let over = reply(row);
            let mut line = serde_json::to_vec(&over).unwrap();
            line.push(b'\n');
            assert_eq!(over.encode(phase), Err(FrameError::TooLarge));
            assert_eq!(Reply::decode(&line, phase), Err(FrameError::TooLarge));
        }
    }

    #[test]
    fn utf8_byte_limits_for_text() {
        let mut enroll = json!({
            "type": "enroll", "id": 1, "name": "notes", "secret": "a".repeat(64),
            "title": "é".repeat(128), "description": "💾".repeat(1024),
        });
        let phase = FrameLimit::PreAuth;
        let exact = Request::decode(format!("{enroll}\n").as_bytes(), phase).unwrap();
        assert_eq!(
            Request::decode(&exact.encode(phase).unwrap(), phase),
            Ok(exact)
        );
        for key in ["title", "description"] {
            let original = enroll[key].as_str().unwrap().to_owned();
            enroll[key] = json!(format!("{original}x"));
            assert_eq!(
                Request::decode(format!("{enroll}\n").as_bytes(), phase),
                Err(FrameError::Invalid)
            );
            enroll[key] = json!(original);
        }
        let mut error =
            json!({"type":"error", "id":1, "kind":"internal", "message":"é".repeat(512)});
        let exact = Reply::decode(format!("{error}\n").as_bytes(), phase).unwrap();
        assert_eq!(
            Reply::decode(&exact.encode(phase).unwrap(), phase),
            Ok(exact)
        );
        error["message"] = json!(format!("{}x", "é".repeat(512)));
        assert_eq!(
            Reply::decode(format!("{error}\n").as_bytes(), phase),
            Err(FrameError::Invalid)
        );
        assert_eq!(
            ServerHello::decode(
                b"{\"type\":\"refused\",\"kind\":\"invalid\",\"message\":\"\xff\"}\n"
            ),
            Err(FrameError::Invalid)
        );
    }

    #[test]
    fn credential_diagnostics_are_redacted() {
        let token = "0123456789abcdef".repeat(2);
        let secret = token.repeat(2);
        let hello = json!({"type":"hello", "version":1, "session":"session_1", "pane":"pane_1",
            "instance":"f".repeat(32), "token":token});
        let decoded = ClientHello::decode(format!("{hello}\n").as_bytes()).unwrap();
        let ClientHello::Hello {
            token: extracted, ..
        } = decoded
        else {
            panic!("expected pane hello");
        };
        assert_eq!(format!("{extracted:?}"), "HelloToken([redacted])");
        let pane_token = PaneToken::try_from(token.clone()).unwrap();
        assert_eq!(HelloToken::from(pane_token.clone()), extracted);
        assert!(extracted.as_ref().matches(&pane_token));
        assert_eq!(
            HelloToken::try_from(secret.clone()),
            Err("invalid pane token")
        );
        let host = json!({"type":"host_hello", "version":1, "grant":secret});
        let host_debug = ClientHello::decode(format!("{host}\n").as_bytes()).unwrap();
        let auth = json!({"type":"auth", "id":3, "credential":{"service":{
            "id":"01234567-89ab-4cde-8fab-0123456789ab", "name":"notes"}, "secret":secret}});
        let auth_debug =
            Request::decode(format!("{auth}\n").as_bytes(), FrameLimit::PreAuth).unwrap();
        assert!(!format!("{host_debug:?} {auth_debug:?}").contains(&token));

        let mut malformed_token = hello;
        malformed_token["token"] = json!(secret);
        let mut malformed_grant = host;
        malformed_grant["grant"] = json!(token);
        let mut malformed_secret = auth;
        malformed_secret["credential"]["secret"] = json!(token);
        for error in [
            ClientHello::decode(format!("{malformed_token}\n").as_bytes()).unwrap_err(),
            ClientHello::decode(format!("{malformed_grant}\n").as_bytes()).unwrap_err(),
            Request::decode(
                format!("{malformed_secret}\n").as_bytes(),
                FrameLimit::PreAuth,
            )
            .unwrap_err(),
        ] {
            assert_eq!(error.to_string(), "invalid service frame");
        }
    }
}
