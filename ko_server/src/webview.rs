use crate::person::Caller;
use ko_sys::event::Token;
use ko_wire::http::Head;
use ko_wire::ids::{ClientId, PaneId};
use ko_wire::protocol::webview::{Rest, ServeOut};
use ko_wire::protocol::{Error, Method};
use std::collections::{BTreeMap, VecDeque};

#[derive(Debug)]
pub(crate) enum Location {
    Terminal {
        page: Option<ko_wire::protocol::webview::Page>,
    },
    Page {
        path: ko_wire::protocol::webview::PageLocation,
    },
}

#[derive(Debug)]
pub(crate) struct PaneWebview {
    pub(crate) location: Location,
    pub(crate) serial: u64,
    pub(crate) serving: Option<Serving>,
}

#[derive(Debug)]
pub(crate) struct Serving {
    pub(crate) token: Token,
    pub(crate) sent_supported: Option<bool>,
    pub(crate) waits: BTreeMap<u64, Wait>,
    pub(crate) pending: VecDeque<ServeOut>,
}

impl PaneWebview {
    pub(crate) fn page_location(&self) -> Option<&ko_wire::protocol::webview::PageLocation> {
        match &self.location {
            Location::Page { path } => Some(path),
            Location::Terminal { .. } => None,
        }
    }

    pub(crate) fn set_location(
        &mut self,
        next: ko_wire::protocol::webview::PageLocation,
    ) -> Option<bool> {
        match &mut self.location {
            Location::Page { path } => {
                let changed = *path != next;
                *path = next;
                Some(changed)
            }
            Location::Terminal { .. } => None,
        }
    }

    pub(crate) fn stream(&self) -> Option<Token> {
        self.serving.as_ref().map(|serving| serving.token)
    }
}

#[derive(Debug)]
pub(crate) struct ProxyRequest {
    pub(crate) who: Caller,
    pub(crate) client: Option<ClientId>,
    pub(crate) pane: PaneId,
    pub(crate) method: Method,
    pub(crate) path: Rest,
    pub(crate) body: Vec<u8>,
    pub(crate) head: Head,
}

#[derive(Debug)]
pub(crate) enum Refusal {
    Error(Error),
    Full,
    Unavailable,
    Exhausted,
}
impl From<Error> for Refusal {
    fn from(error: Error) -> Self {
        Self::Error(error)
    }
}

#[derive(Debug)]
pub(crate) enum Phase {
    Head,
    Body { allowed: bool },
    Upgrade(String),
    Socket,
}

#[derive(Debug)]
pub(crate) struct Wait {
    pub(crate) conn: Token,
    pub(crate) phase: Phase,
}
