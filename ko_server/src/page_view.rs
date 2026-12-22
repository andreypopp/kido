use ko_sys::event::{Poll, Timer, Token};
use ko_wire::ids::{ClientId, PaneId};
use ko_wire::protocol::page_view::{AskId, AskKind, PageSession, PageViewListing, SessionKind};

pub(crate) const MAX_PICTURES: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NoChoice {
    Nobody,
    Several,
}

fn order(view: &PageViewListing) -> (u8, bool, u64, ClientId) {
    let group = match (view.shown, &view.view) {
        (true, _) => 2,
        (false, Some(_)) => 1,
        (false, None) => 0,
    };
    (group, view.focused, view.last_active, view.client)
}

pub(crate) fn choose(
    views: &[PageViewListing],
    kind: AskKind,
) -> Result<&PageViewListing, NoChoice> {
    let candidates = || views.iter().filter(|view| view.inspect);
    let loaded = candidates().filter(|view| view.view.is_some()).count();
    if kind == AskKind::Debug && loaded > 1 {
        return Err(NoChoice::Several);
    }
    candidates()
        .max_by_key(|view| order(view))
        .ok_or(NoChoice::Nobody)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Side {
    Caller,
    Answer,
}

#[derive(Debug)]
pub(crate) enum PictureStage {
    Asked {
        timer: Timer,
    },
    Joined {
        timer: Timer,
        answer: Token,
    },
    Ready {
        timer: Timer,
        answer: Token,
        head: Vec<u8>,
    },
    Sending {
        timer: Timer,
        answer: Token,
        accepted: u64,
    },
}

#[derive(Debug)]
pub(crate) enum SessionStage {
    Asked { timer: Timer, response: Vec<u8> },
    Joined { timer: Timer, answer: Token },
    Open { answer: Token },
}

#[derive(Debug)]
pub(crate) enum Stage {
    Picture(PictureStage),
    Session {
        kind: SessionKind,
        stage: SessionStage,
    },
}

impl Stage {
    pub(crate) fn kind(&self) -> AskKind {
        match self {
            Stage::Picture(_) => AskKind::Picture,
            Stage::Session { kind, .. } => (*kind).into(),
        }
    }

    pub(crate) fn answer(&self) -> Option<Token> {
        match self {
            Stage::Picture(PictureStage::Asked { .. })
            | Stage::Session {
                stage: SessionStage::Asked { .. },
                ..
            } => None,
            Stage::Picture(
                PictureStage::Joined { answer, .. }
                | PictureStage::Ready { answer, .. }
                | PictureStage::Sending { answer, .. },
            )
            | Stage::Session {
                stage: SessionStage::Joined { answer, .. } | SessionStage::Open { answer },
                ..
            } => Some(*answer),
        }
    }

    pub(crate) fn timer(&self) -> Option<Timer> {
        match self {
            Stage::Picture(
                PictureStage::Asked { timer }
                | PictureStage::Joined { timer, .. }
                | PictureStage::Ready { timer, .. }
                | PictureStage::Sending { timer, .. },
            )
            | Stage::Session {
                stage: SessionStage::Asked { timer, .. } | SessionStage::Joined { timer, .. },
                ..
            } => Some(*timer),
            Stage::Session {
                stage: SessionStage::Open { .. },
                ..
            } => None,
        }
    }
}

#[derive(Debug)]
pub(crate) struct Inspect {
    pub(crate) ask: AskId,
    pub(crate) view: PageViewListing,
    pub(crate) caller: Option<PaneId>,
    pub(crate) conn: Token,
    pub(crate) stage: Stage,
}

impl Inspect {
    pub(crate) fn is_of(&self, pane: PaneId, client: ClientId) -> bool {
        self.view.pane == pane && self.view.client == client
    }

    pub(crate) fn session(&self) -> Option<PageSession> {
        match self.stage {
            Stage::Picture(_) => None,
            Stage::Session { kind, .. } => Some(PageSession {
                kind,
                caller: self.caller,
            }),
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct Inspects {
    open: Vec<Inspect>,
    next: u64,
}

impl Inspects {
    pub(crate) fn mint(&mut self) -> AskId {
        let ask = AskId::new(self.next);
        self.next = self.next.saturating_add(1);
        ask
    }

    pub(crate) fn push(&mut self, inspect: Inspect) {
        self.open.push(inspect);
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &Inspect> {
        self.open.iter()
    }

    pub(crate) fn of_timer(&mut self, timer: Timer) -> Option<&mut Inspect> {
        self.open
            .iter_mut()
            .find(|inspect| inspect.stage.timer() == Some(timer))
    }

    pub(crate) fn find_mut(&mut self, ask: AskId) -> Option<&mut Inspect> {
        self.open.iter_mut().find(|inspect| inspect.ask == ask)
    }

    pub(crate) fn peer(&self, ask: AskId, side: Side) -> Option<Token> {
        let inspect = self.open.iter().find(|inspect| inspect.ask == ask)?;
        match side {
            Side::Caller => match inspect.stage {
                Stage::Session {
                    stage: SessionStage::Joined { answer, .. } | SessionStage::Open { answer },
                    ..
                } => Some(answer),
                Stage::Picture(_)
                | Stage::Session {
                    stage: SessionStage::Asked { .. },
                    ..
                } => None,
            },
            Side::Answer => Some(inspect.conn),
        }
    }

    pub(crate) fn take_where(
        &mut self,
        poll: &mut Poll,
        matching: impl Fn(&Inspect) -> bool,
    ) -> Option<Inspect> {
        let at = self.open.iter().position(matching)?;
        let inspect = self.open.swap_remove(at);
        if let Some(timer) = inspect.stage.timer() {
            poll.free(timer);
        }
        Some(inspect)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ko_wire::protocol::page_view::{ClientProgram, PageDocument, PageView};

    fn view(client: u64, shown: bool, loaded: bool, focused: bool, last: u64) -> PageViewListing {
        PageViewListing {
            pane: PaneId::new(1),
            client: ClientId::new(client),
            program: ClientProgram::Kido,
            device: String::new(),
            remote: false,
            inspect: true,
            shown,
            focused,
            last_active: last,
            view: loaded.then_some(PageView {
                document: PageDocument::Loaded,
                width: 1,
                height: 1,
                dark: false,
                paused: false,
            }),
            session: None,
        }
    }

    #[test]
    fn a_look_takes_shown_then_loaded_then_focused_then_the_last_active() {
        let pick = |views: &[PageViewListing]| {
            choose(views, AskKind::Look).map(|view| view.client.to_string())
        };
        let unloaded = view(1, false, false, true, 90);
        let loaded = view(2, false, true, false, 80);
        let shown = view(3, true, true, false, 10);
        let later = view(4, true, true, false, 20);
        let focused = view(5, true, true, true, 5);
        let deaf = PageViewListing {
            inspect: false,
            ..view(6, true, true, true, 99)
        };
        let mut views = vec![deaf, unloaded, loaded, shown, later, focused];
        for expected in [
            Ok("client_5"),
            Ok("client_4"),
            Ok("client_3"),
            Ok("client_2"),
            Ok("client_1"),
            Err(NoChoice::Nobody),
        ] {
            assert_eq!(pick(&views), expected.map(str::to_owned));
            views.pop();
        }
    }
}
