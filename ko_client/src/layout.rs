use crate::endpoint::Resolved;

use ko_sys::event::Wake;
use ko_wire::api::Route;
use ko_wire::ids::{Name, PaneId, SessionId, WindowId};
use ko_wire::protocol::{
    self, CreatePane, DraftLayout, LayoutPanes, Node, PutLayout, Revision, Snapshot,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::fmt::Display;

use crate::edit::{Edit, Refusal, apply};
use crate::wire::{self, Rejected, Who, text};

const ATTEMPTS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Document {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<Revision>,
    pub layout: DraftLayout,
}

pub(crate) type Put = Result<Snapshot, Snapshot>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Target {
    Session { session: SessionId },
    Window { window: WindowId },
    Pane { pane: PaneId },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
pub struct Edited {
    pub snapshot: Snapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Target>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditError {
    Refused(Refusal),
    Rejected(Rejected),
    Exhausted,
}

impl Display for EditError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EditError::Refused(refusal) => refusal.fmt(formatter),
            EditError::Rejected(rejected) => rejected.fmt(formatter),
            EditError::Exhausted => formatter.write_str("the layout kept changing"),
        }
    }
}

impl From<Rejected> for EditError {
    fn from(rejected: Rejected) -> Self {
        if let Rejected::Status {
            status: 400, body, ..
        } = &rejected
            && let Ok(error) = protocol::decode::<protocol::Error>(body)
            && error.kind == protocol::ErrorKind::Invalid
        {
            return Self::Refused(Refusal::Invalid(error.message));
        }
        Self::Rejected(rejected)
    }
}

fn decoded<T: Serialize + serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, Rejected> {
    protocol::decode(body).map_err(|error| Rejected::Io(text(error)))
}

fn fetch(socket: &Resolved, who: Who, cancel: Option<&Wake>) -> Result<Snapshot, Rejected> {
    decoded::<LayoutPanes>(&wire::request(
        socket,
        who,
        &Route::GetLayout {},
        b"",
        cancel,
    )?)
    .map(|layout| layout.snapshot)
}

pub(crate) fn send(
    socket: &Resolved,
    who: Who,
    revision: Revision,
    layout: DraftLayout,
    cancel: Option<&Wake>,
) -> Result<Put, Rejected> {
    let request = PutLayout { revision, layout };
    let (method, target) = Route::PutLayout {}.to_request();
    let response = wire::exchange(
        socket,
        who,
        (method, &target),
        &[],
        protocol::json(&request).as_bytes(),
        (wire::Limit::Idle(wire::READ_TIMEOUT), cancel),
        wire::MAX_REPLY,
    )?;
    match response.status {
        200 => Ok(Ok(decoded(&response.body)?)),
        409 => Ok(Err(decoded(&response.body)?)),
        status => Err(Rejected::Status {
            status,
            reason: response.reason,
            body: response.body,
        }),
    }
}

fn target(draft: &DraftLayout, done: &Snapshot) -> Option<Target> {
    let layout = &done.layout;
    let drafted = || draft.sessions.iter().flat_map(|session| &session.windows);
    let session = layout
        .open_sessions()
        .map(|session| session.id)
        .find(|id| !draft.sessions.iter().any(|known| known.id == Some(*id)));
    let window = || {
        layout
            .windows()
            .map(|(_, window)| window.id)
            .find(|id| !drafted().any(|known| known.id == Some(*id)))
    };
    let pane = || {
        layout
            .panes()
            .into_iter()
            .find(|id| draft.locate(*id).is_none())
    };
    session
        .map(|session| Target::Session { session })
        .or_else(|| window().map(|window| Target::Window { window }))
        .or_else(|| pane().map(|pane| Target::Pane { pane }))
}

// Applies the edit to `first`, and again to each newer document that a conflict returns.
pub(crate) fn edit_from(
    first: Snapshot,
    edit: &Edit,
    mut put: impl FnMut(Revision, DraftLayout) -> Result<Put, Rejected>,
) -> Result<Edited, EditError> {
    let mut current = first;
    for _ in 0..ATTEMPTS {
        if matches!(edit, Edit::EnsureSession { .. }) && !current.layout.sessions.is_empty() {
            let target = if current.layout.open_sessions().next().is_some() {
                None
            } else {
                current
                    .layout
                    .sessions
                    .first()
                    .map(|session| Target::Session {
                        session: session.id(),
                    })
            };
            return Ok(Edited {
                snapshot: current,
                target,
            });
        }
        let mut layout = DraftLayout::from(&current.layout);
        apply(&mut layout, edit).map_err(EditError::Refused)?;
        match put(current.revision, layout.clone()).map_err(EditError::from)? {
            Ok(done) => {
                return Ok(Edited {
                    target: target(&layout, &done),
                    snapshot: done,
                });
            }
            Err(newer) => current = newer,
        }
    }
    Err(EditError::Exhausted)
}

pub fn edit(socket: &Resolved, who: Who, edit: &Edit) -> Result<Edited, EditError> {
    let first = fetch(socket, who.clone(), None).map_err(EditError::from)?;
    edit_from(first, edit, |revision, layout| {
        send(socket, who.clone(), revision, layout, None)
    })
}

pub(crate) fn replace(
    socket: &Resolved,
    who: Who,
    document: &Document,
    cancel: Option<&Wake>,
) -> Result<Snapshot, String> {
    let mut revision = match document.revision {
        Some(revision) => revision,
        None => fetch(socket, who.clone(), cancel)?.revision,
    };
    for _ in 0..ATTEMPTS {
        match send(
            socket,
            who.clone(),
            revision,
            document.layout.clone(),
            cancel,
        )? {
            Ok(done) => return Ok(done),
            Err(newer) => revision = newer.revision,
        }
    }
    Err(EditError::Exhausted.to_string())
}

fn ko_name() -> Result<Name, String> {
    Name::try_from("ko".to_owned()).map_err(str::to_owned)
}

// The one pane of the session or window that the edit made.
fn single(edited: &Edited) -> Result<PaneId, String> {
    let layout = &edited.snapshot.layout;
    let window = match edited.target {
        Some(Target::Session { session }) => layout
            .session(session)
            .and_then(protocol::Session::open)
            .and_then(|session| session.windows.first()),
        Some(Target::Window { window }) => layout.window(window).map(|(_, window)| window),
        Some(Target::Pane { .. }) | None => None,
    };
    match window.map(|window| &window.tree) {
        Some(Node::Leaf(leaf)) => Ok(leaf.pane),
        _ => Err("the new pane is missing from the layout".to_owned()),
    }
}

pub fn add_session(socket: &Resolved, who: Who, request: &CreatePane) -> Result<PaneId, String> {
    let edit = Edit::AddSession {
        name: ko_name()?,
        new: request.clone(),
    };
    single(&self::edit(socket, who, &edit).map_err(|error| error.to_string())?)
}

pub fn add_window(
    socket: &Resolved,
    who: Who,
    (session, after): (SessionId, WindowId),
    request: &CreatePane,
) -> Result<PaneId, String> {
    let edit = Edit::AddWindow {
        session,
        after,
        new: request.clone(),
    };
    single(&self::edit(socket, who, &edit).map_err(|error| error.to_string())?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::{BreakWindow, Edge};
    use ko_wire::protocol::{Axis, Cells, Leaf, Node};

    fn busy(revision: u64, extra: bool) -> Snapshot {
        let more = if extra {
            r#",{"state":"open","id":"session_2","name":"other","vars":{},"windows":[{"id":"window_3","name":"w","vars":{},"cols":80,"rows":24,"focus":"pane_5","tree":{"pane":"pane_5","cols":80,"rows":24}}],"floats":[]}"#
        } else {
            ""
        };
        let text = format!(
            r#"{{"revision":{revision},"layout":{{"sessions":[{{"state":"open","id":"session_1","name":"main","vars":{{}},"windows":[{{"id":"window_1","name":"a","vars":{{}},"cols":80,"rows":24,"focus":"pane_1","tree":{{"split":"h","children":[{{"pane":"pane_1","cols":40,"rows":24}},{{"pane":"pane_2","cols":39,"rows":24}}]}}}},{{"id":"window_2","name":"b","vars":{{}},"cols":80,"rows":24,"focus":"pane_3","tree":{{"pane":"pane_3","cols":80,"rows":24}}}}],"floats":[{{"pane":"pane_4","x":1,"y":1,"cols":10,"rows":5,"z":1,"border":false,"title":""}}]}}{more}]}}}}"#
        );
        protocol::decode(text.as_bytes()).unwrap()
    }

    fn pane(number: u64) -> PaneId {
        format!("pane_{number}").parse().unwrap()
    }

    #[test]
    fn ensure_session_does_not_duplicate_the_session_created_by_a_competing_client() {
        let first: Snapshot =
            protocol::decode(br#"{"revision":0,"layout":{"sessions":[]}}"#).unwrap();
        let edit: Edit =
            protocol::decode(br#"{"type":"ensure_session","name":"first","new":{}}"#).unwrap();
        let mut sent = Vec::new();
        let done = edit_from(first, &edit, |revision, layout| {
            sent.push((revision, layout));
            Ok(if sent.len() == 1 {
                Err(busy(1, false))
            } else {
                Ok(busy(2, false))
            })
        })
        .unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, busy(0, false).revision);
        assert_eq!(sent[0].1.sessions.len(), 1);
        assert_eq!(sent[0].1.sessions[0].id, None);
        assert_eq!(done.snapshot, busy(1, false));
        assert_eq!(done.target, None);
        assert_eq!(done.snapshot.layout.sessions.len(), 1);
    }

    #[test]
    fn ensure_session_selects_closed_without_put_and_leaves_open_sessions_alone() {
        let closed: Snapshot = protocol::decode(br#"{"revision":1,"layout":{"sessions":[{"state":"closed","id":"session_8","name":"saved","windows":["work"]}]}}"#).unwrap();
        let edit: Edit =
            protocol::decode(br#"{"type":"ensure_session","name":"first","new":{}}"#).unwrap();
        let done = edit_from(closed.clone(), &edit, |_, _| panic!("unexpected PUT")).unwrap();
        assert_eq!(
            done.target,
            Some(Target::Session {
                session: SessionId::new(8)
            })
        );
        assert_eq!(done.snapshot, closed);
        assert!(single(&done).is_err());
        let open = busy(1, false);
        let done = edit_from(open.clone(), &edit, |_, _| panic!("unexpected PUT")).unwrap();
        assert_eq!(done.target, None);
        assert_eq!(done.snapshot, open);
    }

    #[test]
    fn every_kind_of_edit_is_applied_again_to_the_newer_document_after_a_conflict() {
        let name = |text: &str| Name::try_from(text.to_owned()).unwrap();
        let target = || CreatePane {
            cwd: None,
            command: None,
            env: Vec::new(),
            vars: Default::default(),
            parent: None,
            close: Default::default(),
            fixed_title: None,
            close_confirm: Default::default(),
            runtime: None,
        };
        let edge = Edge::Right;
        let cells = |count| Cells::new(count).unwrap();
        let edits = [
            Edit::Split {
                pane: pane(2),
                axis: Axis::Vertical,
                before: false,
                new: target(),
            },
            Edit::ResizeBy {
                pane: pane(1),
                edge,
                delta: cells(3),
            },
            Edit::ResizePair {
                first: pane(1),
                second: pane(2),
                first_size: cells(10),
            },
            Edit::Equalize { pane: pane(1) },
            Edit::Zoom {
                window: "window_1".parse().unwrap(),
                pane: Some(pane(2)),
            },
            Edit::ToggleZoom { pane: pane(2) },
            Edit::Swap {
                pane: pane(1),
                other: pane(3),
            },
            Edit::Dock {
                pane: pane(3),
                target: pane(1),
                edge,
            },
            Edit::DockWindow {
                pane: pane(3),
                window: "window_1".parse().unwrap(),
                edge,
            },
            Edit::Float {
                pane: pane(4),
                x: Some(7),
                y: None,
                cols: None,
                rows: None,
                cell_px: None,
                z: Some(3),
                border: None,
                title: None,
            },
            Edit::Unfloat {
                pane: pane(4),
                target: pane(2),
                edge,
            },
            Edit::BreakPane {
                pane: pane(2),
                session: SessionId::new(1),
                source: Some(BreakWindow {
                    window: "window_1".parse().unwrap(),
                    zoom: None,
                }),
            },
            Edit::BreakPane {
                pane: pane(4),
                session: SessionId::new(1),
                source: None,
            },
            Edit::AddWindow {
                session: "session_1".parse().unwrap(),
                after: "window_1".parse().unwrap(),
                new: target(),
            },
            Edit::AddSession {
                name: name("fresh"),
                new: target(),
            },
            Edit::RenameSession {
                session: "session_1".parse().unwrap(),
                name: name("renamed"),
            },
            Edit::RenameWindow {
                window: "window_2".parse().unwrap(),
                name: name("renamed"),
            },
            Edit::ReorderSessions {
                order: vec!["session_2".parse().unwrap()],
            },
            Edit::ReorderWindows {
                session: "session_1".parse().unwrap(),
                order: vec!["window_2".parse().unwrap()],
            },
        ];
        for edit in edits {
            let mut sent = Vec::new();
            let done = edit_from(busy(1, false), &edit, |revision, layout| {
                sent.push((revision, layout));
                Ok(if sent.len() == 1 {
                    Err(busy(2, true))
                } else {
                    Ok(busy(3, true))
                })
            })
            .unwrap();
            let expected = |snapshot: &Snapshot| {
                let mut layout = DraftLayout::from(&snapshot.layout);
                apply(&mut layout, &edit).unwrap();
                layout
            };
            assert_eq!(sent.len(), 2, "{edit:?}");
            assert_eq!(
                sent[0],
                (busy(1, false).revision, expected(&busy(1, false))),
                "{edit:?}"
            );
            assert_eq!(
                sent[1],
                (busy(2, true).revision, expected(&busy(2, true))),
                "{edit:?}"
            );
            assert_eq!(done.snapshot.revision, busy(3, true).revision);
            assert!(
                sent[1].1.sessions.len()
                    > sent[0].1.sessions.len()
                        - usize::from(matches!(edit, Edit::AddSession { .. })),
                "{edit:?}"
            );
        }
    }

    #[test]
    fn break_pane_refuses_a_conflict_that_changes_its_source() {
        #[derive(Debug, Clone, Copy)]
        enum Change {
            Session,
            Window,
            ToFloat,
            ToTiled,
            ZoomIn,
            ZoomOther,
            ZoomOut,
            Alone,
            Gone,
        }
        for (change, refusal) in [
            (
                Change::Session,
                Refusal::Invalid("the pane changed session".into()),
            ),
            (
                Change::Window,
                Refusal::Invalid("the pane changed window".into()),
            ),
            (
                Change::ToFloat,
                Refusal::Invalid("the pane changed layer".into()),
            ),
            (
                Change::ToTiled,
                Refusal::Invalid("the pane changed layer".into()),
            ),
            (
                Change::ZoomIn,
                Refusal::Invalid("the window changed zoom".into()),
            ),
            (
                Change::ZoomOther,
                Refusal::Invalid("the window changed zoom".into()),
            ),
            (
                Change::ZoomOut,
                Refusal::Invalid("the window changed zoom".into()),
            ),
            (
                Change::Alone,
                Refusal::Invalid("the pane is alone in the window".into()),
            ),
            (Change::Gone, Refusal::Gone("pane_2".into())),
        ] {
            let mut first = busy(1, true);
            let mut newer = busy(2, true);
            let session = newer.layout.sessions[0].open_mut().unwrap();
            let original = &mut session.windows[0];
            let expected_zoom =
                matches!(change, Change::ZoomOther | Change::ZoomOut).then_some(pane(2));
            first.layout.sessions[0].open_mut().unwrap().windows[0].zoom = expected_zoom;
            let tiled = !matches!(change, Change::ToTiled);
            let edit = Edit::BreakPane {
                pane: pane(if tiled { 2 } else { 4 }),
                session: SessionId::new(1),
                source: tiled.then_some(BreakWindow {
                    window: original.id,
                    zoom: expected_zoom,
                }),
            };
            match change {
                Change::Session => {
                    let window = session.windows.remove(0);
                    newer.layout.sessions[1]
                        .open_mut()
                        .unwrap()
                        .windows
                        .push(window);
                }
                Change::Window => {
                    let (first, rest) = session.windows.split_at_mut(1);
                    std::mem::swap(&mut first[0].tree, &mut rest[0].tree);
                    std::mem::swap(&mut first[0].focus, &mut rest[0].focus);
                }
                Change::ToFloat | Change::ToTiled => {
                    let Node::Split { children, .. } = &mut original.tree else {
                        unreachable!()
                    };
                    let Node::Leaf(leaf) = &mut children[1] else {
                        unreachable!()
                    };
                    std::mem::swap(&mut leaf.pane, &mut session.floats[0].pane);
                }
                Change::ZoomIn | Change::ZoomOther => original.zoom = Some(pane(1)),
                Change::ZoomOut => original.zoom = None,
                Change::Alone | Change::Gone => {
                    original.focus = pane(if matches!(change, Change::Alone) {
                        2
                    } else {
                        1
                    });
                    original.tree = Node::Leaf(Leaf {
                        pane: original.focus,
                        cols: original.cols,
                        rows: original.rows,
                    });
                }
            }
            let expected_revision = first.revision;
            let mut puts = 0;
            let result = edit_from(first, &edit, |revision, _| {
                puts += 1;
                assert_eq!(revision, expected_revision, "{change:?}");
                Ok(Err(newer.clone()))
            });
            assert_eq!(
                result.unwrap_err(),
                EditError::Refused(refusal),
                "{change:?}"
            );
            assert_eq!(puts, 1, "{change:?}");
        }
    }

    #[test]
    fn an_edit_whose_target_vanished_with_the_newer_document_stops_with_the_id() {
        let edit = Edit::RenameSession {
            session: "session_2".parse().unwrap(),
            name: Name::try_from("x".to_owned()).unwrap(),
        };
        let failed = edit_from(busy(1, true), &edit, |_, _| Ok(Err(busy(2, false))));
        assert_eq!(
            failed.unwrap_err(),
            EditError::Refused(Refusal::Gone("session_2".to_owned()))
        );
    }

    #[test]
    fn a_layout_that_keeps_changing_stops_after_the_attempts() {
        let mut attempts = 0;
        let edit = Edit::Equalize {
            pane: "pane_1".parse().unwrap(),
        };
        let failed = edit_from(busy(1, false), &edit, |_, _| {
            attempts += 1;
            Ok(Err(busy(2, false)))
        });
        assert_eq!(failed.unwrap_err().to_string(), "the layout kept changing");
        assert_eq!(attempts, ATTEMPTS);
    }

    #[test]
    fn an_edit_names_the_outermost_thing_that_it_made() {
        let target = |edit: Edit, done: Snapshot| {
            edit_from(busy(1, false), &edit, |_, _| Ok(Ok(done.clone())))
                .unwrap()
                .target
        };
        let new = || CreatePane {
            cwd: None,
            command: None,
            env: Vec::new(),
            vars: Default::default(),
            parent: None,
            close: Default::default(),
            fixed_title: None,
            close_confirm: Default::default(),
            runtime: None,
        };
        assert_eq!(
            target(
                Edit::AddSession {
                    name: Name::try_from("other".to_owned()).unwrap(),
                    new: new(),
                },
                busy(2, true)
            ),
            Some(Target::Session {
                session: "session_2".parse().unwrap()
            })
        );
        let split: Snapshot = protocol::decode(
            protocol::json(&busy(2, false))
                .replace(r#"{"pane":"pane_3","cols":80,"rows":24}"#, r#"{"split":"h","children":[{"pane":"pane_3","cols":40,"rows":24},{"pane":"pane_9","cols":39,"rows":24}]}"#)
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(
            target(
                Edit::Split {
                    pane: "pane_3".parse().unwrap(),
                    axis: ko_wire::protocol::Axis::Horizontal,
                    before: false,
                    new: new(),
                },
                split
            ),
            Some(Target::Pane {
                pane: "pane_9".parse().unwrap()
            })
        );
        let mut floating = busy(2, false);
        floating.layout.sessions[0]
            .open_mut()
            .unwrap()
            .floats
            .push(protocol::Float {
                pane: "pane_9".parse().unwrap(),
                x: 7,
                y: 9,
                cols: protocol::Cells::new(80).unwrap(),
                rows: protocol::Cells::new(24).unwrap(),
                cell_px: None,
                z: 0,
                border: false,
                title: String::new(),
            });
        assert_eq!(
            target(
                Edit::AddFloat {
                    session: floating.layout.sessions[0].open().unwrap().id,
                    cell_px: None,
                    new: new(),
                    x: 7,
                    y: 9,
                    cols: protocol::Cells::new(80).unwrap(),
                    rows: protocol::Cells::new(24).unwrap(),
                },
                floating
            ),
            Some(Target::Pane {
                pane: "pane_9".parse().unwrap()
            })
        );
        assert_eq!(
            target(
                Edit::Equalize {
                    pane: "pane_1".parse().unwrap()
                },
                busy(2, false)
            ),
            None
        );
    }
}
