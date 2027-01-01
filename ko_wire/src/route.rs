use std::fmt;

use schemars::{JsonSchema, Schema, SchemaGenerator};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::http::Status;
use crate::ids::PaneId;
use crate::protocol::{self, Method};

pub(crate) type SchemaFn = fn(&mut SchemaGenerator) -> Schema;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Invalid {
    NoRoute,
    Message(String),
}

impl Invalid {
    pub(crate) fn message(message: impl Into<String>) -> Invalid {
        Invalid::Message(message.into())
    }
}

impl fmt::Display for Invalid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Invalid::NoRoute => f.write_str("resource not found"),
            Invalid::Message(message) => f.write_str(message),
        }
    }
}

impl Method {
    pub(crate) const GET: Method = Method::Get;
    pub(crate) const PUT: Method = Method::Put;
    pub(crate) const POST: Method = Method::Post;
    pub(crate) const PATCH: Method = Method::Patch;
    pub(crate) const DELETE: Method = Method::Delete;
    pub(crate) const WS: Method = Method::Get;
}

pub(crate) fn captures<'a>(
    template: &'static str,
    path: &'a str,
    rest: bool,
) -> Option<impl Iterator<Item = &'a str>> {
    let path = path.strip_prefix('/')?;
    let template = template.strip_prefix('/')?;
    let count = if rest {
        template.split('/').count()
    } else {
        usize::MAX
    };
    let mut parts = path.splitn(count, '/');
    for shape in template.split('/') {
        let part = parts.next()?;
        if !shape.starts_with('{') && part != shape {
            return None;
        }
    }
    parts.next().is_none().then(|| {
        path.splitn(count, '/')
            .zip(template.split('/'))
            .filter(|(_, shape)| shape.starts_with('{'))
            .map(|(part, _)| part)
    })
}

type Pairs<'a> = Vec<(&'a str, &'a str)>;

pub(crate) fn split_target(target: &str) -> Result<(&str, Pairs<'_>), Invalid> {
    let mut parts = target.split('?');
    let path = parts.next().unwrap_or_default();
    let query = parts.next();
    if parts.next().is_some() {
        return Err(Invalid::message("invalid target"));
    }
    let args = match query {
        None => Vec::new(),
        Some(query) => query
            .split('&')
            .map(|pair| {
                let mut sides = pair.split('=');
                match (sides.next(), sides.next(), sides.next()) {
                    (Some(key), Some(value), None) => Ok((key, value)),
                    _ => Err(Invalid::message("invalid query")),
                }
            })
            .collect::<Result<_, _>>()?,
    };
    Ok((path, args))
}

pub(crate) fn arg<'a>(query: &[(&str, &'a str)], name: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(key, _)| *key == name)
        .map(|(_, value)| *value)
}

pub(crate) trait Param: Sized {
    const EXAMPLE: &'static str;
    const REST: bool = false;
    const REQUIRED: bool = true;

    fn parse(value: &str) -> Result<Self, Invalid>;
    fn render(&self) -> String;

    fn schema(generator: &mut SchemaGenerator) -> Schema;

    fn absent() -> Option<Self> {
        None
    }

    fn pane(&self) -> Option<PaneId> {
        None
    }
}

impl<T: Param> Param for Option<T> {
    const EXAMPLE: &'static str = T::EXAMPLE;
    const REQUIRED: bool = false;

    fn parse(value: &str) -> Result<Option<T>, Invalid> {
        T::parse(value).map(Some)
    }

    fn render(&self) -> String {
        self.as_ref().map(T::render).unwrap_or_default()
    }

    fn schema(generator: &mut SchemaGenerator) -> Schema {
        T::schema(generator)
    }

    fn absent() -> Option<Option<T>> {
        Some(None)
    }
}

pub(crate) fn query<T: Param>(value: Option<&str>, default: Option<T>) -> Result<T, Invalid> {
    match value {
        Some(value) => T::parse(value),
        None => default
            .or_else(T::absent)
            .ok_or_else(|| Invalid::message("missing parameter")),
    }
}

pub(crate) fn push_query<T: Param + PartialEq>(
    target: &mut String,
    name: &str,
    value: &T,
    default: Option<T>,
) {
    if default.or_else(T::absent).as_ref() != Some(value) {
        target.push(if target.contains('?') { '&' } else { '?' });
        target.push_str(name);
        target.push('=');
        target.push_str(&value.render());
    }
}

/// How the server takes the body of a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intake {
    Stream,
    Buffer { limit: usize },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BodyFormat {
    Json,
    Binary,
    Stream,
}

pub(crate) trait Body: Sized {
    const FORMAT: BodyFormat = BodyFormat::Json;
    fn decode(payload: &[u8]) -> Result<Self, Invalid>;
}

impl<T: Serialize + DeserializeOwned> Body for T {
    fn decode(payload: &[u8]) -> Result<T, Invalid> {
        protocol::decode(payload).map_err(|error| Invalid::message(error.to_string()))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamBody;

impl Body for StreamBody {
    const FORMAT: BodyFormat = BodyFormat::Stream;

    fn decode(payload: &[u8]) -> Result<Self, Invalid> {
        match payload {
            [] => Ok(Self),
            _ => Err(Invalid::message("this body must be streamed")),
        }
    }
}

impl JsonSchema for StreamBody {
    fn schema_name() -> std::borrow::Cow<'static, str> {
        "StreamBody".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        schemars::json_schema!({"type":"string","format":"binary"})
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawBody(pub Vec<u8>);

impl Body for RawBody {
    const FORMAT: BodyFormat = BodyFormat::Binary;
    fn decode(payload: &[u8]) -> Result<Self, Invalid> {
        Ok(RawBody(payload.to_vec()))
    }
}

impl JsonSchema for RawBody {
    fn schema_name() -> std::borrow::Cow<'static, str> {
        "WebviewBody".into()
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        schemars::json_schema!({"type":"string","format":"binary","maxLength":crate::http::MAX_BODY})
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum Content {
    Json(SchemaFn),
    Text,
    Binary,
    Png,
    Pixels(SchemaFn),
}

pub(crate) trait Media {
    const CONTENT: Content;
}

pub(crate) fn json<T: JsonSchema>(generator: &mut SchemaGenerator) -> Schema {
    generator.subschema_for::<T>()
}

impl<T: JsonSchema> Media for T {
    const CONTENT: Content = Content::Json(json::<T>);
}

#[allow(non_camel_case_types)]
#[derive(Debug)]
pub struct text;

impl Media for text {
    const CONTENT: Content = Content::Text;
}

#[allow(non_camel_case_types)]
#[derive(Debug)]
pub struct binary;

impl Media for binary {
    const CONTENT: Content = Content::Binary;
}

#[allow(non_camel_case_types)]
#[derive(Debug)]
pub struct png;

impl Media for png {
    const CONTENT: Content = Content::Png;
}

// An image frame: the pixels as a body, or a JSON description of a shared memory object.
#[allow(non_camel_case_types)]
#[derive(Debug)]
pub struct pixels;

impl Media for pixels {
    const CONTENT: Content = Content::Pixels(json::<protocol::ImageShm>);
}

pub trait Endpoint {
    type Reply;
}

pub trait Alt<const CODE: u16>: Endpoint {
    const STATUS: Status;
    type Body;
}

#[allow(clippy::panic)]
pub(crate) const fn declared(code: u16) -> Status {
    match Status::of(code) {
        Some(status) => status,
        None => panic!("an error status of a route must be a known status"),
    }
}

pub(crate) fn no_body(payload: &[u8]) -> Result<(), Invalid> {
    match payload {
        [] => Ok(()),
        _ => Err(Invalid::message("this route takes no body")),
    }
}

#[derive(Debug)]
pub(crate) struct ParamInfo {
    pub(crate) name: &'static str,
    pub(crate) required: bool,
    pub(crate) schema: SchemaFn,
    pub(crate) example: &'static str,
    pub(crate) default: Option<fn() -> String>,
}

#[derive(Debug)]
pub(crate) enum Kind {
    Proxy {
        reply: Option<Content>,
        errors: &'static [(u16, SchemaFn)],
    },
    Http {
        reply: Option<Content>,
        errors: &'static [(u16, SchemaFn)],
    },
    Ws {
        send: &'static [Content],
        recv: &'static [Content],
    },
}

#[derive(Debug)]
pub(crate) struct RouteInfo {
    pub(crate) name: &'static str,
    pub(crate) method: Method,
    pub(crate) path: &'static str,
    pub(crate) docs: &'static [&'static str],
    pub(crate) path_params: &'static [ParamInfo],
    pub(crate) query: &'static [ParamInfo],
    pub(crate) body: Option<(SchemaFn, BodyFormat)>,
    pub(crate) limit: usize,
    pub(crate) caller: Caller,
    pub(crate) kind: Kind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Caller {
    Absent,
    Optional,
}

macro_rules! caller_of {
    () => {
        $crate::route::Caller::Absent
    };
    (optional) => {
        $crate::route::Caller::Optional
    };
}
pub(crate) use caller_of;

macro_rules! error_body {
    () => {
        $crate::protocol::Error
    };
    ($body:ty) => {
        $body
    };
}
pub(crate) use error_body;

macro_rules! method {
    (PROXY($method:ident)) => {
        $crate::protocol::Method::$method
    };
    ($method:ident) => {
        $crate::protocol::Method::$method
    };
}
pub(crate) use method;

macro_rules! kind {
    (WS { reply: [], errors: [], send: [$($send:ty),+], recv: [$($recv:ty),+] }) => {
        $crate::route::Kind::Ws {
            send: &[$(<$send as $crate::route::Media>::CONTENT),+],
            recv: &[$(<$recv as $crate::route::Media>::CONTENT),+],
        }
    };
    (WS $($rest:tt)*) => {
        compile_error!("a WS route declares send and recv, and no reply or errors")
    };
    (PROXY($verb:ident) {
        reply: [$($reply:ty)?],
        errors: [$($es:literal $(: $et:ty)?),*],
        send: [], recv: []
    }) => {
        $crate::route::Kind::Proxy {
            reply: $crate::route::reply_of!($($reply)?),
            errors: &[$(($es, $crate::route::json::<$crate::route::error_body!($($et)?)>)),*],
        }
    };
    ($method:ident {
        reply: [$($reply:ty)?],
        errors: [$($es:literal $(: $et:ty)?),*],
        send: [],
        recv: []
    }) => {
        $crate::route::Kind::Http {
            reply: $crate::route::reply_of!($($reply)?),
            errors: &[$(($es, $crate::route::json::<$crate::route::error_body!($($et)?)>)),*],
        }
    };
}
pub(crate) use kind;

macro_rules! reply_of {
    () => {
        None
    };
    ($reply:ty) => {
        Some(<$reply as $crate::route::Media>::CONTENT)
    };
}
pub(crate) use reply_of;

macro_rules! body_of {
    () => {
        None
    };
    ($body:ty) => {
        Some((
            $crate::route::json::<$body>,
            <$body as $crate::route::Body>::FORMAT,
        ))
    };
}
pub(crate) use body_of;

macro_rules! limit_of {
    () => {
        $crate::http::MAX_BODY
    };
    ($limit:ident) => {
        $limit
    };
}
pub(crate) use limit_of;

macro_rules! default_of {
    ($ty:ty) => {
        None
    };
    ($ty:ty, $default:ident) => {
        Some(|| $crate::route::Param::render(&<$ty>::$default))
    };
}
pub(crate) use default_of;

macro_rules! decoded {
    ($payload:expr) => {
        $crate::route::no_body($payload)?
    };
    ($payload:expr, $body:ty) => {
        <$body as $crate::route::Body>::decode($payload)?
    };
}
pub(crate) use decoded;

macro_rules! routes {
    ($(
        $(#[doc = $doc:literal])*
        $name:ident {
            method: $method:ident $(($verb:ident))?,
            path: $( / $( $lit:ident )? $( { $pn:ident : $pt:ty } )? )*
            $(, query: { $( $qn:ident : $qt:ty $( = $qd:ident )? ),* $(,)? } )?
            $(, body: $bt:ty )?
            $(, limit: $limit:ident )?
            $(, caller: $caller:ident )?
            $(, reply: $reply:ty )?
            $(, errors: { $( $es:literal $( : $et:ty )? ),* $(,)? } )?
            $(, send: $send:ty $( | $send_more:ty )*, recv: $recv:ty $( | $more:ty )* )?
            $(,)?
        }
    )*) => {
        #[derive(Debug, Clone, PartialEq, Eq)]
        pub enum Route {
            $(
                $(#[doc = $doc])*
                $name { $( $( $pn: $pt, )? )* $( $( $qn: $qt, )* )? },
            )*
        }

        #[derive(Debug, Clone, PartialEq, Eq)]
        pub enum Request {
            $(
                $(#[doc = $doc])*
                $name { $( $( $pn: $pt, )? )* $( $( $qn: $qt, )* )? $( body: $bt, )? },
            )*
        }

        pub mod routes {
            $( $(
                #[doc = concat!("The route replies with ", stringify!($reply), ".")]
                #[derive(Debug)]
                pub struct $name;
            )? )*
        }

        $(
            $(
                impl $crate::route::Endpoint for routes::$name {
                    type Reply = $reply;
                }
            )?
            $( $(
                impl $crate::route::Alt<$es> for routes::$name {
                    const STATUS: $crate::http::Status = $crate::route::declared($es);
                    type Body = $crate::route::error_body!($($et)?);
                }
            )* )?
        )*

        #[derive(Debug)]
        enum RouteIndex { $( $name, )* }

        pub(crate) const ROUTES: &[$crate::route::RouteInfo] = &[
            $(
                $crate::route::RouteInfo {
                    name: stringify!($name),
                    method: $crate::route::method!($method $(($verb))?),
                    path: concat!( $( "/", $( stringify!($lit), )? $( "{", stringify!($pn), "}", )? )* ),
                    docs: &[ $( $doc, )* ],
                    path_params: &[ $( $(
                        $crate::route::ParamInfo {
                            name: stringify!($pn),
                            required: true,
                            schema: <$pt as $crate::route::Param>::schema,
                            example: <$pt as $crate::route::Param>::EXAMPLE,
                            default: None,
                        },
                    )? )* ],
                    query: &[ $( $(
                        $crate::route::ParamInfo {
                            name: stringify!($qn),
                            required: <$qt as $crate::route::Param>::REQUIRED,
                            schema: <$qt as $crate::route::Param>::schema,
                            example: <$qt as $crate::route::Param>::EXAMPLE,
                            default: $crate::route::default_of!($qt $(, $qd)?),
                        },
                    )* )? ],
                    body: $crate::route::body_of!($($bt)?),
                    limit: $crate::route::limit_of!($($limit)?),
                    caller: $crate::route::caller_of!($($caller)?),
                    kind: $crate::route::kind!($method $(($verb))? {
                        reply: [$($reply)?],
                        errors: [$($($es $(: $et)?),*)?],
                        send: [$($send $(, $send_more)*)?],
                        recv: [$($recv $(, $more)*)?]
                    }),
                },
            )*
        ];

        impl Route {
            #[allow(unused_mut, unused_variables)]
            pub fn of_request(
                method: &str,
                target: &str,
            ) -> Result<Route, $crate::route::Invalid> {
                $(
                    let rest = false $( $( || <$pt as $crate::route::Param>::REST )? )*;
                    let path = if rest { target } else { target.split_once('?').map_or(target, |(path, _)| path) };
                    if let Some(mut captured) = $crate::route::captures(
                        concat!( $( "/", $( stringify!($lit), )? $( "{", stringify!($pn), "}", )? )* ),
                        path,
                        rest,
                    ) {
                        let query = if rest { Vec::new() } else { $crate::route::split_target(target)?.1 };
                        $( $(
                            let $pn = <$pt as $crate::route::Param>::parse(
                                captured.next().unwrap_or_default(),
                            )?;
                        )? )*
                        if method == $crate::route::method!($method $(($verb))?).http() {
                            return Ok(Route::$name {
                                $( $( $pn, )? )*
                                $( $(
                                    $qn: $crate::route::query::<$qt>(
                                        $crate::route::arg(&query, stringify!($qn)),
                                        None $( .or(Some(<$qt>::$qd)) )?,
                                    )?,
                                )* )?
                            });
                        }
                    }
                )*
                Err($crate::route::Invalid::NoRoute)
            }

            #[allow(unused_mut)]
            pub fn to_request(&self) -> (&'static str, $crate::protocol::RequestTarget) {
                match self {
                    $(
                        Route::$name { $( $( $pn, )? )* $( $( $qn, )* )? } => {
                            let mut target = String::new();
                            $(
                                $( target.push('/'); target.push_str(stringify!($lit)); )?
                                $( target.push('/'); target.push_str(&$crate::route::Param::render($pn)); )?
                            )*
                            $( $(
                                $crate::route::push_query::<$qt>(
                                    &mut target,
                                    stringify!($qn),
                                    $qn,
                                    None $( .or(Some(<$qt>::$qd)) )?,
                                );
                            )* )?
                            ($crate::route::method!($method $(($verb))?).http(), $crate::protocol::RequestTarget::rendered(target))
                        }
                    )*
                }
            }

            pub fn method(&self) -> $crate::protocol::Method { match self { $( Route::$name { .. } => $crate::route::method!($method $(($verb))?), )* } }

            #[cfg(test)]
            fn name(&self) -> &'static str {
                match self { $( Route::$name { .. } => stringify!($name), )* }
            }

            pub(crate) fn kind(&self) -> &'static $crate::route::Kind {
                match self { $( Route::$name { .. } => &ROUTES[RouteIndex::$name as usize].kind, )* }
            }

            pub fn intake(method: &str, target: &str) -> $crate::route::Intake {
                let path = target.split('?').next().unwrap_or_default();
                let found = ROUTES.iter().find(|route| {
                    route.method.http() == method
                        && $crate::route::captures(route.path, path, false).is_some()
                });
                match found {
                    Some(route) if matches!(route.body, Some((_, $crate::route::BodyFormat::Stream))) => {
                        $crate::route::Intake::Stream
                    }
                    found => $crate::route::Intake::Buffer {
                        limit: found.map_or($crate::http::MAX_BODY, |route| route.limit),
                    },
                }
            }

            pub fn is_proxy(&self) -> bool {
                matches!(self.kind(), $crate::route::Kind::Proxy { .. })
            }

            pub fn upgrade(&self) -> Option<$crate::protocol::Upgrade> {
                match self.kind() {
                    $crate::route::Kind::Ws { .. } => Some(match self {
                        Route::Forward { .. } => $crate::protocol::Upgrade::Forward,
                        _ => $crate::protocol::Upgrade::Control,
                    }),
                    $crate::route::Kind::Proxy { .. } if self.method() == $crate::protocol::Method::Get => Some($crate::protocol::Upgrade::Page),
                    _ => None,
                }
            }

            pub fn websocket(&self) -> bool {
                matches!(self.kind(), $crate::route::Kind::Ws { .. })
            }

            #[allow(unused_variables)]
            pub fn pane(&self) -> Option<$crate::ids::PaneId> {
                match self {
                    $(
                        Route::$name { $( $( $pn, )? )* .. } => {
                            None $( $( .or($crate::route::Param::pane($pn)) )? )*
                        }
                    )*
                }
            }

            #[allow(unused_variables)]
            pub fn with_body(
                self,
                payload: &[u8],
            ) -> Result<Request, $crate::route::Invalid> {
                Ok(match self {
                    $(
                        Route::$name { $( $( $pn, )? )* $( $( $qn, )* )? } => {
                            let body = $crate::route::decoded!(payload $(, $bt)?);
                            Request::$name {
                                $( $( $pn, )? )*
                                $( $( $qn, )* )?
                                $( body: $crate::route::same::<$bt>(body), )?
                            }
                        }
                    )*
                })
            }
        }
    };
}
pub(crate) use routes;

pub(crate) fn same<T>(value: T) -> T {
    value
}
