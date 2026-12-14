use std::collections::BTreeMap;

use ko_client::model::{Item, Pane, Place};
use ko_client::status::{self, Mark};
use ko_config::values::RuntimeName;
use ko_wire::ids::PaneId;
use ko_wire::protocol::{Cause, ClientRuntime, Dead, LinkState};

pub(crate) const DEFAULT_WIDTH: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Tone {
    Normal,
    Dim,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Line {
    pub(crate) tone: Tone,
    pub(crate) pane: Option<PaneId>,
    pub(crate) lead: String,
    pub(crate) mark: Mark,
    pub(crate) title: String,
    pub(crate) runtime: String,
    pub(crate) selected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RuntimeLine {
    Header {
        up: usize,
    },
    Runtime {
        name: RuntimeName,
        state: LinkState,
        panes: usize,
    },
}

pub(crate) fn runtime_lines(model: &ko_client::model::Model) -> Vec<RuntimeLine> {
    let runtimes = model.runtime_section(model.current_session());
    if runtimes.is_empty() {
        return Vec::new();
    }
    let mut lines = vec![RuntimeLine::Header {
        up: runtimes
            .iter()
            .filter(|entry| entry.runtime.state == LinkState::Up)
            .count(),
    }];
    lines.extend(runtimes.into_iter().map(|entry| RuntimeLine::Runtime {
        name: entry.runtime.name.clone(),
        state: entry.runtime.state.clone(),
        panes: entry.live_panes,
    }));
    lines
}

pub(crate) fn state_glyph(state: &LinkState) -> &'static str {
    match state {
        LinkState::Starting => "…",
        LinkState::Failed { .. } => "✗",
        LinkState::Up | LinkState::Down => "",
    }
}

pub(crate) fn visible(cols: usize) -> bool {
    cols >= 100
}

pub(crate) fn pane_x(width: usize, cols: usize) -> usize {
    (width + 1).min(cols.saturating_sub(1))
}

pub(crate) fn width(requested: usize, cols: usize) -> usize {
    requested.max(10).min((cols / 2).max(1))
}

fn signal_name(signal: i32) -> String {
    let names = [
        (1, "SIGHUP"),
        (2, "SIGINT"),
        (3, "SIGQUIT"),
        (6, "SIGABRT"),
        (9, "SIGKILL"),
        (11, "SIGSEGV"),
        (13, "SIGPIPE"),
        (14, "SIGALRM"),
        (15, "SIGTERM"),
    ];
    names
        .iter()
        .find(|(number, _)| *number == signal)
        .map_or_else(
            || format!("signal {signal}"),
            |(_, name)| (*name).to_owned(),
        )
}

pub(crate) fn dead_line(dead: &Dead) -> String {
    let what = match &dead.cause {
        Cause::Exited { code } => format!("exited {code}"),
        Cause::Signaled { signal } => format!("killed by {}", signal_name(*signal)),
        Cause::Failed { message } => format!("failed: {message}"),
    };
    format!("[{what} \u{2014} Ctrl+D to remove]")
}

fn runtime_suffix(place: Option<Place>, runtimes: &[ClientRuntime]) -> String {
    let Some(place) = place else {
        return String::new();
    };
    let name = place.name();
    let state = runtimes
        .iter()
        .find(|runtime| runtime.is(name, place.source()))
        .map(|runtime| &runtime.state);
    let glyph = state.map_or("", state_glyph);
    if glyph.is_empty() {
        format!(" {name}")
    } else {
        format!(" {name} {glyph}")
    }
}

pub(crate) fn lines(
    selected: Option<PaneId>,
    items: &[Item],
    panes: &[Pane],
    mark: impl Fn(&Pane) -> Mark,
    (runtimes, place): (&[ClientRuntime], impl Fn(&Pane) -> Option<Place>),
) -> Vec<Line> {
    let mut number = 0;
    let by_id: BTreeMap<PaneId, &Pane> = panes.iter().map(|pane| (pane.row.id, pane)).collect();
    items
        .iter()
        .map(|item| match item {
            Item::ClosedSession { name, .. } => Line {
                tone: Tone::Dim,
                pane: None,
                lead: String::new(),
                mark: Mark::None,
                title: format!("{name} stopped"),
                runtime: String::new(),
                selected: false,
            },
            Item::Session { name, .. } => Line {
                tone: Tone::Normal,
                pane: None,
                lead: String::new(),
                mark: Mark::None,
                title: name.clone(),
                runtime: String::new(),
                selected: false,
            },
            Item::Pane { id, .. } | Item::Float { id } => {
                number += 1;
                let pane = by_id.get(id).copied();
                let suffix = match pane.and_then(|pane| pane.row.dead.as_ref()) {
                    Some(Dead {
                        cause: Cause::Exited { code },
                        ..
                    }) => format!(" \u{2020}{code}"),
                    Some(_) => " \u{2020}".to_owned(),
                    None => String::new(),
                };
                Line {
                    tone: Tone::Normal,
                    pane: Some(*id),
                    lead: format!("{number} "),
                    mark: pane.map_or(Mark::None, &mark),
                    title: format!(
                        "{}{suffix}",
                        pane.map_or_else(|| id.to_string(), status::title)
                    ),
                    runtime: pane
                        .map_or_else(String::new, |pane| runtime_suffix(place(pane), runtimes)),
                    selected: selected == Some(*id),
                }
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use ko_wire::protocol::Row;

    use super::*;

    fn id(number: u64) -> PaneId {
        format!("pane_{number}").parse().unwrap()
    }

    fn pane(number: u64, title: &str, dead: Option<Dead>) -> Pane {
        Pane {
            row: Row {
                surface: ko_wire::protocol::Surface::Terminal { webview: None },
                id: id(number),
                started: 0,
                pid: Some(1),
                command: vec!["/bin/sh".to_owned()],
                cwd: "/".to_owned(),
                title: title.to_owned(),
                dead,
                foreground: None,
                status: None,
                progress: None,
                parent: None,
                close: Default::default(),
                fixed_title: None,
                close_confirm: Default::default(),
                inbox: false,
                runtime: None,
            },
            vars: Default::default(),
        }
    }

    #[test]
    fn the_list_has_a_header_for_each_session_and_keeps_pane_titles_and_dead_status() {
        let dead = Dead {
            at: 0,
            cause: Cause::Exited { code: 7 },
        };
        let panes = [pane(1, "", None), pane(2, "build", Some(dead.clone()))];
        let items = [
            Item::Session {
                id: "session_1".parse().unwrap(),
                name: "work".to_owned(),
            },
            Item::Pane {
                id: id(1),
                window: "window_1".parse().unwrap(),
            },
            Item::Session {
                id: "session_2".parse().unwrap(),
                name: "play".to_owned(),
            },
            Item::Pane {
                id: id(2),
                window: "window_1".parse().unwrap(),
            },
            Item::Pane {
                id: id(3),
                window: "window_1".parse().unwrap(),
            },
        ];
        let shown: Vec<String> = lines(
            Some(id(2)),
            &items,
            &panes,
            |pane| {
                if pane.row.id == id(2) {
                    Mark::Done
                } else {
                    Mark::None
                }
            },
            (&[], |_: &Pane| None),
        )
        .iter()
        .map(|line| {
            format!(
                "{:?} {} {:?} {}{}",
                line.pane, line.selected, line.mark, line.lead, line.title
            )
        })
        .collect();
        assert_eq!(
            shown,
            [
                "None false None work",
                "Some(PaneId(1)) false None 1 sh",
                "None false None play",
                "Some(PaneId(2)) true Done 2 build \u{2020}7",
                "Some(PaneId(3)) false None 3 pane_3",
            ]
        );
    }

    #[test]
    fn a_runtime_follows_the_title_with_a_mark_for_a_link_that_is_starting_or_failed() {
        let runtime = |state| ClientRuntime {
            source: ko_wire::protocol::RuntimeSource::Config,
            name: "buildbox".parse().unwrap(),
            kind: ko_wire::protocol::RuntimeKind::Ssh,
            color: None,
            state,
        };
        let place = || {
            Some(Place::Routed {
                source: ko_wire::protocol::RuntimeSource::Config,
                name: "buildbox".parse().unwrap(),
            })
        };
        let suffixes: Vec<String> = [
            LinkState::Down,
            LinkState::Starting,
            LinkState::Up,
            LinkState::Failed {
                message: "no".to_owned(),
            },
        ]
        .into_iter()
        .map(|state| runtime_suffix(place(), &[runtime(state)]))
        .collect();
        assert_eq!(
            suffixes,
            [
                " buildbox",
                " buildbox \u{2026}",
                " buildbox",
                " buildbox \u{2717}"
            ]
        );
        assert_eq!(runtime_suffix(None, &[]), "");
        assert_eq!(runtime_suffix(place(), &[]), " buildbox");
    }

    #[test]
    fn widths_clamp_to_ten_and_half_the_terminal_rounded_down() {
        for (requested, cols, expected) in [
            (0, 100, 10),
            (24, 100, 24),
            (100, 101, 50),
            (50, 60, 30),
            (10, 19, 9),
            (24, 1, 1),
        ] {
            assert_eq!(width(requested, cols), expected);
        }
    }

    #[test]
    fn closed_rows_are_dim_and_have_no_pane_target() {
        let rows = lines(
            None,
            &[Item::ClosedSession {
                id: ko_wire::ids::SessionId::new(1),
                name: "saved".to_owned(),
            }],
            &[],
            |_| Mark::None,
            (&[], |_| None),
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].tone, Tone::Dim);
        assert_eq!(rows[0].title, "saved stopped");
        assert_eq!(rows[0].pane, None);
        assert!(!rows[0].selected);
    }

    #[test]
    fn dead_lines_name_the_cause() {
        let dead = Dead {
            at: 0,
            cause: Cause::Exited { code: 7 },
        };
        assert_eq!((visible(99), visible(100)), (false, true));
        let causes = [
            Cause::Exited { code: 0 },
            Cause::Signaled { signal: 15 },
            Cause::Signaled { signal: 99 },
            Cause::Failed {
                message: "boom".to_owned(),
            },
        ];
        let dead_lines: Vec<String> = causes
            .into_iter()
            .map(|cause| dead_line(&Dead { cause, ..dead }))
            .collect();
        assert_eq!(
            dead_lines,
            [
                "[exited 0 \u{2014} Ctrl+D to remove]",
                "[killed by SIGTERM \u{2014} Ctrl+D to remove]",
                "[killed by signal 99 \u{2014} Ctrl+D to remove]",
                "[failed: boom \u{2014} Ctrl+D to remove]",
            ]
        );
        assert_eq!(id(1).to_string(), "pane_1");
    }
}
