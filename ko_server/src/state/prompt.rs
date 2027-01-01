use ko_pane_wire::frame::{Key, KeyAction, KeyCode};

use super::*;
use crate::authority::{self, acts_as};
use crate::pane::Pane;
use crate::pane_kind::{self, Kind, LocalKind};
use crate::person::Caller;
use crate::server::Origin;
use ko_wire::api::routes;
use ko_wire::http;
use ko_wire::ids::{MessageId, StatusId};
use ko_wire::protocol::{
    Candidate, Content, Error, ErrorKind, PromptTarget, SendPrompt, Sent, Spot, UserPrompt, Via,
};

use super::messages::{Posting, Reply};

fn not_found(pane: PaneId) -> Error {
    Error::new(ErrorKind::Invalid, format!("pane {pane} not found"))
}

const ENTER: u16 = 58;

fn enter() -> Option<Key> {
    Some(Key {
        action: KeyAction::Press,
        key: KeyCode::new(ENTER)?,
        mods: 0,
        unshifted: '\0',
        text: String::new(),
        composing: false,
    })
}

impl State {
    fn live_agent(&self, id: PaneId) -> Option<(&Pane, Kind)> {
        let pane = self.panes.find(id)?;
        let kind = pane_kind::of_pane(pane);
        (pane.dead().is_none() && kind.is_agent()).then_some((pane, kind))
    }

    pub(crate) fn resolve_prompt(
        &self,
        caller: Option<PaneId>,
        from: PaneId,
    ) -> Result<Vec<Candidate>, Error> {
        acts_as(caller, from, "prompt only from itself")?;
        let layout = self.document.layout();
        let (session, own) = layout.locate(from).ok_or_else(|| not_found(from))?;
        let own = match own {
            Spot::Tiled(window) => Some(window),
            Spot::Float(_) => None,
        };
        let ordered = own.into_iter().chain(
            session
                .windows
                .iter()
                .filter(|w| own.is_none_or(|own| w.id != own.id)),
        );
        let mut places = Vec::new();
        for window in ordered {
            let mut ids = window.panes();
            ids.sort();
            places.extend(ids.into_iter().map(|id| (id, Some(window.id))));
        }
        let mut floats: Vec<_> = session.floats.iter().map(|float| float.pane).collect();
        floats.sort();
        places.extend(floats.into_iter().map(|id| (id, None)));
        let mut found = Vec::new();
        for (id, window) in places {
            if let Some((pane, kind)) = self.live_agent(id) {
                found.push(Candidate {
                    target: PromptTarget {
                        pane: id,
                        record: StatusId::root(),
                    },
                    session: session.id,
                    window,
                    title: pane_kind::title(&kind, &pane.status_title()).unwrap_or_default(),
                });
                for record in pane.telemetry().records.published().records {
                    if !record.id.is_root() && record.promptable {
                        found.push(Candidate {
                            target: PromptTarget {
                                pane: id,
                                record: record.id.clone(),
                            },
                            session: session.id,
                            window,
                            title: record
                                .title
                                .unwrap_or_else(|| record.id.as_str().to_owned()),
                        });
                    }
                }
            }
        }
        Ok(found)
    }

    fn prompt_target(
        &self,
        caller: Option<PaneId>,
        request: &SendPrompt,
    ) -> Result<PromptTarget, Error> {
        let from = request.from;
        acts_as(caller, from, "prompt only from itself")?;
        let layout = self.document.layout();
        let (session, window) = layout.locate(from).ok_or_else(|| not_found(from))?;
        if let Some(target) = &request.target {
            let reachable = session.has(target.pane);
            let agent = self
                .live_agent(target.pane)
                .filter(|_| (caller.is_none() || target.pane != from) && reachable);
            let Some((pane, _)) = agent else {
                return Err(Error::new(
                    ErrorKind::Invalid,
                    format!(
                        "pane {} is no live agent of the session of pane {from}",
                        target.pane
                    ),
                ));
            };
            if !target.record.is_root() && !pane.telemetry().records.promptable(&target.record) {
                return Err(Error::new(
                    ErrorKind::Invalid,
                    format!(
                        "record {} of {} accepts no prompt",
                        target.record.as_str(),
                        target.pane
                    ),
                ));
            }
            return Ok(target.clone());
        }
        let shown = match window {
            Spot::Tiled(window) => window
                .panes()
                .into_iter()
                .chain(session.floats.iter().map(|float| float.pane))
                .collect(),
            Spot::Float(_) => session.panes(),
        };
        let mut agents = shown
            .into_iter()
            .filter(|&id| (caller.is_none() || id != from) && self.live_agent(id).is_some());
        match (agents.next(), agents.next()) {
            (Some(one), None) => Ok(PromptTarget {
                pane: one,
                record: StatusId::root(),
            }),
            (None, _) => Err(Error::new(ErrorKind::NoAgent, "agent not found")),
            _ => Err(Error::new(
                ErrorKind::MultipleAgents,
                "multiple agents found",
            )),
        }
    }

    pub(crate) fn send_prompt(
        &mut self,
        poll: &mut Poll,
        index: usize,
        (who, origin): (Caller, &Origin),
        request: SendPrompt,
    ) -> Option<Result<Sent, Error>> {
        let caller = who.pane();
        if request.text.is_empty() && request.images.is_empty() {
            return Some(Err(Error::new(ErrorKind::Invalid, "no prompt given")));
        }
        if request.text.len() > http::MAX_BODY {
            return Some(Err(Error::new(
                ErrorKind::Invalid,
                format!(
                    "the text is {} bytes; the limit is {} bytes",
                    request.text.len(),
                    http::MAX_BODY
                ),
            )));
        }
        let target = match self.prompt_target(caller, &request) {
            Ok(target) => target,
            Err(failure) => return Some(Err(failure)),
        };
        if request.topic.is_some() {
            if !target.record.is_root() {
                return Some(Err(Error::new(
                    ErrorKind::Invalid,
                    format!(
                        "record {} of {} takes no topic",
                        target.record.as_str(),
                        target.pane
                    ),
                )));
            }
            let koa = self
                .live_agent(target.pane)
                .is_some_and(|(_, kind)| matches!(kind.local(), Some(LocalKind::KoaAgent { .. })));
            if !koa {
                return Some(Err(Error::new(
                    ErrorKind::Invalid,
                    format!("{} is not a koa agent, so it takes no topic", target.pane),
                )));
            }
        }
        if !request.images.is_empty()
            && let Err(refused) = self.may_send_images(target.pane, &request.id)
        {
            return Some(Err(refused));
        }
        let inbox = !target.record.is_root()
            || !request.images.is_empty()
            || request.topic.is_some()
            || self.panes.find(target.pane).is_some_and(|pane| {
                pane.inbox().stream().is_some() || pane.inbox().seen(&request.id).is_some()
            });
        if inbox {
            let posting = Posting {
                caller: who,
                target: target.pane,
                id: request.id,
                content: Content::User(UserPrompt {
                    text: request.text,
                    record: target.record,
                    topic: request.topic,
                    images: request.images,
                }),
                reply: Reply::Prompt,
            };
            let relation = caller.and_then(|caller| {
                authority::relation(&self.edges(), caller.number(), target.pane.number())
            });
            return self
                .submit(poll, index, posting, relation)
                .map(|result| result.map(Sent::from));
        }
        if let Err(refused) = self.may_paste(caller, origin, target.pane) {
            return Some(Err(refused));
        }
        self.paste_prompt(poll, index, target.pane, &request.text)
    }

    fn may_send_images(&self, target: PaneId, id: &MessageId) -> Result<(), Error> {
        let Some((pane, kind)) = self.live_agent(target) else {
            return Err(not_found(target));
        };
        if pane.inbox().seen(id).is_some() {
            return Ok(());
        }
        let message = if !matches!(kind.local(), Some(LocalKind::KoaAgent { .. })) {
            format!("{target} is not a koa agent, so it takes no images")
        } else {
            match pane.inbox().takes_images() {
                Some(true) => return Ok(()),
                Some(false) => {
                    format!("the koa of {target} takes no images; restart it with a newer koa")
                }
                None => {
                    format!("{target} is not receiving messages now; send the images again later")
                }
            }
        };
        Err(Error::new(ErrorKind::Refused, message))
    }

    // A paste is input to the target's terminal, so a runtime connection may paste only where it
    // may send input: into its own runtime or into a descendant of the caller.
    fn may_paste(
        &self,
        caller: Option<PaneId>,
        origin: &Origin,
        target: PaneId,
    ) -> Result<(), Error> {
        self.live(target)?.require_terminal()?;
        let Origin::Runtime(runtime) = origin else {
            return Ok(());
        };
        if self.terminal_access(runtime, caller, target) {
            Ok(())
        } else {
            Err(Error::new(
                ErrorKind::Refused,
                format!(
                    "{target} would get a paste, which a connection of runtime {runtime} may not send there"
                ),
            ))
        }
    }

    fn paste_prompt(
        &mut self,
        poll: &mut Poll,
        index: usize,
        pane: PaneId,
        text: &str,
    ) -> Option<Result<Sent, Error>> {
        let token = self.conns[index].token;
        let sent = self.call(poll, pane, |pane, io| {
            pane.terminal_mut().map_or(Err(Refusal::Ended), |proc| {
                proc.input(
                    pane_proc::Input::Paste {
                        text,
                        check_safe: false,
                    },
                    io,
                )
            })
        });
        let (sent, events) = sent.unwrap_or((Err(Refusal::Ended), Vec::new()));
        let reply = match sent {
            Ok(Some(req)) => {
                self.owners.insert((pane, req), Owner::Prompt(token));
                self.conns[index].phase = Phase::Handling(crate::conn::Handling::Wait);
                None
            }
            Ok(None) => Some(Err(Error::new(ErrorKind::Io, "the paste has no answer"))),
            Err(refusal) => Some(Err(Error::new(ErrorKind::Io, refusal.to_string()))),
        };
        self.dispatch(poll, pane, events);
        reply
    }

    pub(super) fn prompt_pasted(
        &mut self,
        poll: &mut Poll,
        pane: PaneId,
        conn: Token,
        pasted: bool,
    ) {
        let reply = if !pasted {
            Err(Error::new(ErrorKind::Io, "the paste was not written"))
        } else if self.live_agent(pane).is_none() {
            Err(Error::new(
                ErrorKind::Refused,
                format!("{pane} is no live agent any more"),
            ))
        } else if let Some(key) = enter() {
            match self.run(poll, pane, |pane, io| {
                pane.terminal_mut().map_or(Err(Refusal::Ended), |proc| {
                    proc.input(pane_proc::Input::Key(&key), io)
                })
            }) {
                Some(Ok(_)) => Ok(Sent { via: Via::Paste }),
                Some(Err(refusal)) => Err(Error::new(ErrorKind::Io, refusal.to_string())),
                None => Err(Error::new(ErrorKind::Io, Refusal::Ended.to_string())),
            }
        } else {
            Err(Error::new(ErrorKind::Io, "no Enter key"))
        };
        router::answer::<routes::SendPrompt>(self, poll, conn, reply);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_enter_key_is_the_terminal_libraries_enter() {
        assert_eq!(super::ENTER, ko_vt::input::key::ENTER);
    }
}
