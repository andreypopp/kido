use std::fmt::Write;

use crate::copy;
use ko_client::status::Mark;
use ko_vt::render::{Attribute, Attributes, Cell, Colour, CursorShape, Frame, Style};
use ko_vt::unicode::{clusters, width};
use ko_wire::ids::{PaneId, WindowId};
use ko_wire::protocol::{LinkState, OpenSession as Session, Window};

use crate::differ::Differ;
use crate::geometry::{Connections, Geometry, Rect};
use crate::keys::{HELP, Kill, Mode, Rename, State};
use crate::modes::Modes;
use crate::sidebar::{Line, RuntimeLine};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Status {
    pub(crate) left: String,
    pub(crate) right: String,
    pub(crate) people: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RightNotice<'a> {
    None,
    Webview,
    Reconnecting(&'a str),
}

pub(crate) fn status(
    shown: Option<(&Session, &Window)>,
    last: Option<WindowId>,
    state: &State,
    mode: Mode,
    notice: RightNotice<'_>,
) -> Status {
    let mut left = String::new();
    if let Some((session, window)) = shown {
        let _ = write!(left, "[{}]", session.name.as_str());
        for (at, found) in session.windows.iter().enumerate() {
            let flag = if found.id == window.id {
                "*"
            } else if Some(found.id) == last {
                "-"
            } else {
                ""
            };
            let _ = write!(left, " {at}:{}{flag}", found.name.as_str());
        }
    }
    let mut right = String::new();
    let _ = match (notice, state, mode) {
        (RightNotice::Reconnecting(host), _, _) => {
            write!(right, "[reconnecting to {host} \u{2014} C-a d to detach]")
        }
        (_, State::Prefix, _) => right.write_str("C-a"),
        (_, State::Rename { of, text }, _) => {
            let what = match of {
                Rename::Session => "rename-session",
                Rename::Window => "rename-window",
            };
            write!(right, "({what}) {text}")
        }
        (_, State::Confirm(Kill::Window), _) => write!(
            right,
            "kill-window {}? (y/n)",
            shown.map_or("", |(_, window)| window.name.as_str())
        ),
        (_, State::Confirm(Kill::Pane), _) => right.write_str("kill-pane? (y/n)"),
        (_, State::Normal | State::Repeat { .. }, Mode::Sidebar(_)) => right.write_str("[sidebar]"),
        (_, State::Normal | State::Repeat { .. }, Mode::Resize | Mode::SidebarResize(_)) => {
            right.write_str("[resize]")
        }
        (RightNotice::Webview, State::Normal | State::Repeat { .. }, Mode::Pane) => {
            right.write_str("[webview]")
        }
        (_, _, _) => Ok(()),
    };
    Status {
        left,
        right,
        people: Vec::new(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Layout {
    pub(crate) cols: usize,
    pub(crate) rows: usize,
    pub(crate) pane_x: usize,
    pub(crate) pane_rows: usize,
    pub(crate) status: Status,
    pub(crate) help: bool,
    pub(crate) resizing: Option<Resizing>,
    pub(crate) copy: Option<(PaneId, copy::Mode)>,
    pub(crate) geometry: std::rc::Rc<Geometry>,
    pub(crate) active: Option<PaneId>,
    pub(crate) sidebar: Vec<Line>,
    pub(crate) runtimes: Vec<RuntimeLine>,
    pub(crate) choosing: Option<usize>,
}

impl Layout {
    fn runtime_rows(&self) -> &[RuntimeLine] {
        if self.sidebar.len() + 1 + self.runtimes.len() <= self.pane_rows {
            &self.runtimes
        } else {
            &[]
        }
    }

    pub(crate) fn tree_rows(&self) -> usize {
        let footer = self.runtime_rows();
        if footer.is_empty() {
            self.pane_rows
        } else {
            self.pane_rows.saturating_sub(footer.len() + 1)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cursor {
    Hidden,
    Visible(usize, usize, CursorShape),
}

#[derive(Debug)]
pub(crate) struct PaneFrame<'a> {
    pub(crate) pane: PaneId,
    pub(crate) serial: u64,
    pub(crate) content: PaneContent<'a>,
}

#[derive(Debug)]
pub(crate) enum PaneContent<'a> {
    Terminal {
        frame: &'a Frame,
        dead: Option<&'a str>,
    },
    Page {
        title: &'a str,
    },
}

impl<'a> PaneFrame<'a> {
    fn terminal(&self) -> Option<(&'a Frame, Option<&'a str>)> {
        match &self.content {
            PaneContent::Terminal { frame, dead } => Some((*frame, *dead)),
            PaneContent::Page { .. } => None,
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct Renderer {
    differ: Differ,
    layout: Option<Layout>,
    frames: Vec<(PaneId, u64)>,
    ui: Vec<Cell>,
    cells: Vec<Cell>,
    cursor: Option<Cursor>,
}

fn blank() -> Cell {
    Cell {
        text: String::new(),
        width: 1,
        style: Style::default(),
    }
}

fn put(grid: &mut [Cell], cols: usize, x: usize, y: usize, cell: &Cell) {
    if x >= cols {
        return;
    }
    let at = y * cols + x;
    if cell.width != 0 {
        if grid.get(at).is_some_and(|cell| cell.width == 0)
            && x > 0
            && let Some(left) = grid.get_mut(at - 1)
        {
            left.text.clear();
            left.width = 1;
        }
        if grid.get(at).is_some_and(|cell| cell.width == 2)
            && x + 1 < cols
            && let Some(right) = grid.get_mut(at + 1)
        {
            right.text.clear();
            right.width = 1;
        }
    }
    if let Some(slot) = grid.get_mut(at) {
        slot.clone_from(cell);
    }
}

fn line_glyph(connection: Connections) -> &'static str {
    match connection {
        Connections::VERTICAL => "│",
        Connections::HORIZONTAL => "─",
        Connections::TOP_LEFT => "┌",
        Connections::TOP_RIGHT => "┐",
        Connections::BOTTOM_LEFT => "└",
        Connections::BOTTOM_RIGHT => "┘",
        Connections::BRANCH_RIGHT => "├",
        Connections::BRANCH_LEFT => "┤",
        Connections::BRANCH_DOWN => "┬",
        Connections::BRANCH_UP => "┴",
        Connections::CROSS => "┼",
        _ => "",
    }
}

fn draw_row(
    grid: &mut [Cell],
    cols: usize,
    (x, y): (usize, usize),
    width: usize,
    base: Style,
    parts: &[(&str, Style)],
) {
    for at in 0..width {
        let blank = Cell {
            text: " ".to_owned(),
            width: 1,
            style: base,
        };
        put(grid, cols, x + at, y, &blank);
    }
    let mut at = x;
    for (text, style) in parts {
        for (cluster, wide) in clusters(text) {
            if at + usize::from(wide) > x + width {
                return;
            }
            let cell = |text: &str, width| Cell {
                text: text.to_owned(),
                width,
                style: *style,
            };
            put(grid, cols, at, y, &cell(cluster, wide.max(1)));
            if wide == 2 {
                put(grid, cols, at + 1, y, &cell("", 0));
            }
            at += usize::from(wide);
        }
    }
}

fn reversed() -> Style {
    Style {
        attrs: Attributes::default().with(Attribute::Inverse),
        ..Style::default()
    }
}

fn draw_line(
    grid: &mut [Cell],
    cols: usize,
    at: (usize, usize),
    width: usize,
    base: Style,
    text: &str,
) {
    draw_row(grid, cols, at, width, base, &[(text, base)]);
}

fn draw_status(grid: &mut [Cell], cols: usize, y: usize, status: &Status) {
    let base = Style {
        fg: Colour::Indexed(0),
        bg: Colour::Indexed(2),
        ..Style::default()
    };
    let right = width(&status.right).min(cols);
    draw_line(grid, cols, (0, y), cols - right, base, &status.left);
    draw_line(grid, cols, (cols - right, y), right, base, &status.right);
    let room = (cols - right).saturating_sub(width(&status.left) + 3);
    let text = crate::people::fit(&status.people, room);
    let people = width(&text);
    if people > 0 {
        let at = cols - right - usize::from(right > 0) - people;
        let dim = Style {
            attrs: Attributes::default().with(Attribute::Dim),
            ..base
        };
        draw_line(grid, cols, (at, y), people, dim, &text);
    }
}

fn glyph(mark: Mark) -> (&'static str, Style) {
    let colour = |index, bold: bool| Style {
        fg: Colour::Indexed(index),
        attrs: if bold {
            Attributes::default().with(Attribute::Bold)
        } else {
            Attributes::default()
        },
        ..Style::default()
    };
    match mark {
        Mark::None => (" ", Style::default()),
        Mark::Running => ("\u{25fc}", colour(2, false)),
        Mark::Waiting => ("\u{25c6}", colour(3, true)),
        Mark::Done => ("\u{2713}", colour(2, true)),
        Mark::Failed => ("\u{25fc}", colour(1, false)),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Resizing {
    Panes,
    Sidebar,
}

fn draw_ui(l: &Layout) -> Vec<Cell> {
    let mut grid = vec![blank(); l.cols * l.rows];
    if l.pane_x > 0 {
        for y in 0..l.pane_rows {
            draw_line(
                &mut grid,
                l.cols,
                (0, y),
                l.pane_x - 1,
                Style::default(),
                "",
            );
            let bar = Cell {
                text: "\u{2502}".to_owned(),
                width: 1,
                style: if l.resizing == Some(Resizing::Sidebar) {
                    Style {
                        fg: Colour::Indexed(3),
                        ..Style::default()
                    }
                } else {
                    Style::default()
                },
            };
            put(&mut grid, l.cols, l.pane_x - 1, y, &bar);
        }
    }
    let footer = l.runtime_rows();
    let footer_top = l.pane_rows.saturating_sub(footer.len());
    let dim = Style {
        attrs: Attributes::default().with(Attribute::Dim),
        ..Style::default()
    };
    for (y, line) in l.sidebar.iter().enumerate().take(l.tree_rows()) {
        let inverse = l.choosing.map_or(line.selected, |chosen| chosen == y);
        let (mark, style) = glyph(line.mark);
        let base = if inverse {
            reversed()
        } else {
            Style::default()
        };
        let part = |text, own| (text, if inverse { base } else { own });
        draw_row(
            &mut grid,
            l.cols,
            (0, y),
            l.pane_x.saturating_sub(1),
            base,
            &[
                part(line.lead.as_str(), Style::default()),
                part(mark, style),
                part(
                    line.title.as_str(),
                    match line.tone {
                        crate::sidebar::Tone::Normal => Style::default(),
                        crate::sidebar::Tone::Dim => dim,
                    },
                ),
                part(line.runtime.as_str(), dim),
            ],
        );
    }
    for (i, line) in footer.iter().enumerate() {
        let (name, state, style, name_style) = match line {
            RuntimeLine::Header { up } => ("runtimes", format!("{up} up"), dim, dim),
            RuntimeLine::Runtime { name, state, panes } => {
                let (text, style) = match state {
                    LinkState::Up => (
                        if *panes > 0 {
                            format!("up {panes}")
                        } else {
                            "up".to_owned()
                        },
                        dim,
                    ),
                    LinkState::Down => ("down".to_owned(), dim),
                    LinkState::Starting => (
                        format!("starting {}", crate::sidebar::state_glyph(state)),
                        dim,
                    ),
                    LinkState::Failed { .. } => (
                        format!("failed {}", crate::sidebar::state_glyph(state)),
                        Style {
                            fg: Colour::Indexed(1),
                            ..Style::default()
                        },
                    ),
                };
                (name.as_str(), text, style, Style::default())
            }
        };
        let cols = l.pane_x.saturating_sub(1);
        let right = width(&state).min(cols);
        draw_line(
            &mut grid,
            l.cols,
            (0, footer_top + i),
            cols.saturating_sub(right + 1),
            name_style,
            name,
        );
        draw_line(
            &mut grid,
            l.cols,
            (cols - right, footer_top + i),
            right,
            style,
            &state,
        );
    }
    if l.help {
        for (y, text) in HELP.iter().enumerate().take(l.pane_rows) {
            let width = l.cols.saturating_sub(l.pane_x);
            draw_line(
                &mut grid,
                l.cols,
                (l.pane_x, y),
                width,
                Style::default(),
                text,
            );
        }
    }
    if let Some(y) = l.rows.checked_sub(1) {
        let status = if let Some((_, mode)) = &l.copy {
            Status {
                left: l.status.left.clone(),
                people: l.status.people.clone(),
                right: match mode.search_state() {
                    copy::SearchState::Normal => "[copy]".to_owned(),
                    copy::SearchState::Prompt(direction, text) => format!(
                        "{}{text}",
                        if *direction == copy::Direction::Forward {
                            '/'
                        } else {
                            '?'
                        }
                    ),
                    copy::SearchState::Searching(..) => "searching".to_owned(),
                    copy::SearchState::NoMatch => "no match".to_owned(),
                },
            }
        } else {
            l.status.clone()
        };
        draw_status(&mut grid, l.cols, y, &status);
    }
    grid
}

impl Renderer {
    pub(crate) fn invalidate(&mut self) {
        self.differ.invalidate();
        self.layout = None;
        self.cursor = None;
    }

    pub(crate) fn paint(
        &mut self,
        modes: &mut Modes,
        layout: &Layout,
        frames: &[PaneFrame<'_>],
        out: &mut String,
    ) -> bool {
        let ui_changed = self.layout.as_ref() != Some(layout);
        let serials = frames.iter().map(|pane| (pane.pane, pane.serial));
        if !ui_changed && self.frames.iter().copied().eq(serials) {
            return false;
        }
        let l = layout;
        self.frames.clear();
        self.frames
            .extend(frames.iter().map(|pane| (pane.pane, pane.serial)));
        if ui_changed {
            self.layout = Some(l.clone());
            self.ui = draw_ui(l);
        }
        self.cells.clone_from(&self.ui);
        let area = Rect {
            x: 0,
            y: 0,
            cols: l.cols.saturating_sub(l.pane_x),
            rows: l.pane_rows,
        };
        if !l.help {
            for divider in &l.geometry.dividers {
                let style = Style {
                    fg: if l.active.is_some_and(|pane| divider.panes.contains(&pane)) {
                        Colour::Indexed(if l.resizing == Some(Resizing::Panes) {
                            3
                        } else {
                            2
                        })
                    } else {
                        Colour::Default
                    },
                    ..Style::default()
                };
                for (at, connection) in divider.connections.iter().enumerate() {
                    let x = divider.rect.x + at % divider.rect.cols;
                    let y = divider.rect.y + at / divider.rect.cols;
                    if area.contains(x, y) {
                        put(
                            &mut self.cells,
                            l.cols,
                            l.pane_x + x,
                            y,
                            &Cell {
                                text: line_glyph(*connection).to_owned(),
                                width: 1,
                                style,
                            },
                        );
                    }
                }
            }
            for pane in &l.geometry.panes {
                let r = pane.rect;
                let shown = frames.iter().find(|frame| frame.pane == pane.pane);
                let copy = l
                    .copy
                    .as_ref()
                    .filter(|(id, _)| *id == pane.pane)
                    .map(|(_, mode)| mode);
                let span = copy.and_then(copy::Mode::range);
                if let Some(title) = &pane.border {
                    let outer = pane.outer();
                    for y in outer.y..outer.y + outer.rows {
                        for x in outer.x..outer.x + outer.cols {
                            if !area.contains(x, y) || r.contains(x, y) {
                                continue;
                            }
                            let connection = match (
                                r.x > 0 && x == outer.x,
                                x == r.x + r.cols,
                                r.y > 0 && y == outer.y,
                                y == r.y + r.rows,
                            ) {
                                (true, _, true, _) => Connections::TOP_LEFT,
                                (_, true, true, _) => Connections::TOP_RIGHT,
                                (true, _, _, true) => Connections::BOTTOM_LEFT,
                                (_, true, _, true) => Connections::BOTTOM_RIGHT,
                                (_, _, true, _) | (_, _, _, true) => Connections::HORIZONTAL,
                                _ => Connections::VERTICAL,
                            };
                            put(
                                &mut self.cells,
                                l.cols,
                                l.pane_x + x,
                                y,
                                &Cell {
                                    text: line_glyph(connection).to_owned(),
                                    width: 1,
                                    style: Style::default(),
                                },
                            );
                        }
                    }
                    if r.y > 0 && area.contains(r.x, r.y - 1) {
                        draw_line(
                            &mut self.cells,
                            l.cols,
                            (l.pane_x + r.x, r.y - 1),
                            r.cols.min(area.cols.saturating_sub(r.x)),
                            Style::default(),
                            title,
                        );
                    }
                }
                let terminal = shown.and_then(PaneFrame::terminal);
                let drop_first = terminal.is_some_and(|(frame, dead)| {
                    dead.is_some()
                        && frame
                            .cells
                            .chunks(usize::from(frame.cols).max(1))
                            .nth(r.rows.saturating_sub(1))
                            .is_some_and(|row| row.iter().any(|cell| !cell.text.is_empty()))
                });
                for y in 0..r.rows.min(area.rows.saturating_sub(r.y)) {
                    for x in 0..r.cols.min(area.cols.saturating_sub(r.x)) {
                        let source = terminal.and_then(|(f, _)| {
                            let source_y = y + usize::from(drop_first);
                            (x < usize::from(f.cols) && source_y < usize::from(f.rows))
                                .then(|| f.cells.get(source_y * usize::from(f.cols) + x))
                                .flatten()
                        });
                        let empty = blank();
                        let cell = source.unwrap_or(&empty);
                        let mut style = cell.style;
                        let col = u16::try_from(x).unwrap_or(u16::MAX);
                        let row = u32::try_from(y).unwrap_or(u32::MAX);
                        match copy.map_or(copy::Highlight::None, |mode| {
                            mode.highlight(span, col, row, cell.width)
                        }) {
                            copy::Highlight::None => {}
                            copy::Highlight::Selected => {
                                style.attrs = style.attrs.with(Attribute::Inverse)
                            }
                            highlight @ (copy::Highlight::Match | copy::Highlight::Current) => {
                                style.bg = Colour::Indexed(3);
                                style.fg = Colour::Indexed(0);
                                if highlight == copy::Highlight::Current {
                                    style.attrs = style.attrs.with(Attribute::Bold);
                                }
                            }
                        }
                        let clipped = (cell.width == 2
                            && (x + 1 >= r.cols || !area.contains(r.x + x + 1, r.y + y)))
                            || (cell.width == 0 && x == 0);
                        if clipped {
                            put(
                                &mut self.cells,
                                l.cols,
                                l.pane_x + r.x + x,
                                r.y + y,
                                &Cell { style, ..blank() },
                            );
                        } else {
                            put(&mut self.cells, l.cols, l.pane_x + r.x + x, r.y + y, cell);
                            if let Some(cell) =
                                self.cells.get_mut((r.y + y) * l.cols + l.pane_x + r.x + x)
                            {
                                cell.style = style;
                            }
                        }
                    }
                }
                if let Some(PaneFrame {
                    content: PaneContent::Page { title },
                    ..
                }) = shown
                {
                    for (line, text, attribute) in [
                        (0, *title, Attribute::Bold),
                        (
                            1,
                            "This pane shows a page. Open it in Kido.app.",
                            Attribute::Dim,
                        ),
                    ] {
                        if line < r.rows && area.contains(r.x, r.y + line) {
                            draw_line(
                                &mut self.cells,
                                l.cols,
                                (l.pane_x + r.x, r.y + line),
                                r.cols.min(area.cols.saturating_sub(r.x)),
                                Style {
                                    attrs: Attributes::default().with(attribute),
                                    ..Style::default()
                                },
                                text,
                            );
                        }
                    }
                }
                if let Some(copy) = copy
                    && r.rows > 0
                    && area.contains(r.x, r.y)
                {
                    let available = r.cols.min(area.cols.saturating_sub(r.x));
                    let indicator = format!("[{}/{}]", copy.offset(), copy.history());
                    let length = width(&indicator).min(available);
                    draw_line(
                        &mut self.cells,
                        l.cols,
                        (l.pane_x + r.x + available - length, r.y),
                        length,
                        Style {
                            fg: Colour::Indexed(3),
                            ..Style::default()
                        },
                        &indicator,
                    );
                }
                if let Some(dead) = terminal.and_then(|(_, dead)| dead)
                    && r.rows > 0
                    && area.contains(r.x, r.y + r.rows - 1)
                {
                    draw_line(
                        &mut self.cells,
                        l.cols,
                        (l.pane_x + r.x, r.y + r.rows - 1),
                        r.cols.min(area.cols.saturating_sub(r.x)),
                        reversed(),
                        dead,
                    );
                }
            }
        }
        let active = frames
            .iter()
            .find(|frame| Some(frame.pane) == l.active)
            .and_then(|pane| {
                pane.terminal()
                    .map(|(frame, dead)| (pane.pane, frame, dead))
            });
        let start = out.len();
        out.push_str("\x1b[?2026h");
        let prefix = out.len();
        if let Some((_, frame, _)) = active {
            modes.apply(frame.mouse, frame.keyboard, out);
        } else {
            modes.apply(ko_vt::render::MouseTracking::Off, Default::default(), out);
        }
        let before = out.len();
        self.differ.draw(l.cols, &mut self.cells, out);
        let drew = out.len() > before;
        let cursor = active
            .and_then(|(pane, frame, dead)| {
                let r = l
                    .geometry
                    .panes
                    .iter()
                    .find(|placement| placement.pane == pane)?
                    .rect;
                let c = frame.cursor?;
                let (x, y) = (usize::from(c.x), usize::from(c.y));
                if dead.is_some()
                    || l.help
                    || l.copy.as_ref().is_some_and(|(id, _)| *id == pane)
                    || x >= r.cols
                    || y >= r.rows
                    || !area.contains(r.x + x, r.y + y)
                {
                    return None;
                }
                let top = l.geometry.top(r.x + x, r.y + y)?;
                (top.pane == pane).then_some(Cursor::Visible(l.pane_x + r.x + x, r.y + y, c.shape))
            })
            .unwrap_or(Cursor::Hidden);
        if drew || self.cursor != Some(cursor) {
            match cursor {
                Cursor::Hidden => out.push_str("\x1b[?25l"),
                Cursor::Visible(x, y, shape) => {
                    let shape = match shape {
                        CursorShape::Bar => 6,
                        CursorShape::Underline => 4,
                        CursorShape::Block | CursorShape::HollowBlock => 2,
                    };
                    out.push_str(&format!("\x1b[{shape} q\x1b[{};{}H\x1b[?25h", y + 1, x + 1));
                }
            }
            self.cursor = Some(cursor);
        }
        if out.len() == prefix {
            out.truncate(start);
        } else {
            out.push_str("\x1b[?2026l");
        }
        true
    }
}

#[cfg(test)]
mod tests {

    use super::*;

    fn pane_id() -> PaneId {
        "pane_1".parse().unwrap()
    }

    fn frames(serial: u64, frame: &Frame) -> Vec<PaneFrame<'_>> {
        vec![PaneFrame {
            pane: pane_id(),
            serial,
            content: PaneContent::Terminal { frame, dead: None },
        }]
    }

    fn geometry(cols: usize, rows: usize) -> Geometry {
        Geometry {
            panes: vec![crate::geometry::Pane {
                pane: pane_id(),
                rect: crate::geometry::Rect {
                    x: 0,
                    y: 0,
                    cols,
                    rows,
                },
                border: None,
            }],
            dividers: Vec::new(),
        }
    }

    fn quiet() -> Status {
        Status {
            left: String::new(),
            right: String::new(),
            people: Vec::new(),
        }
    }

    fn line(number: u64, title: &str, selected: bool) -> Line {
        Line {
            tone: crate::sidebar::Tone::Normal,
            pane: Some(format!("pane_{number}").parse().unwrap()),
            lead: format!("{number} "),
            mark: Mark::None,
            title: title.to_owned(),
            runtime: String::new(),
            selected,
        }
    }

    #[test]
    fn copy_status_indicator_selection_and_cursor_are_drawn() {
        let copy = copy::Mode::open(
            ko_vt::Cursor {
                x: 2,
                y: 0,
                visible: true,
                pending_wrap: false,
            },
            12,
            4,
            (20, 3),
            copy::Entry::Here,
            |_| {
                Ok(copy::Row {
                    text: String::new(),
                    wraps: false,
                })
            },
        )
        .unwrap();
        let layout = Layout {
            cols: 20,
            rows: 4,
            pane_x: 0,
            pane_rows: 3,
            status: status(None, None, &State::Normal, Mode::Pane, RightNotice::None),
            help: false,
            resizing: None,
            copy: Some((pane_id(), copy)),
            geometry: std::rc::Rc::new(geometry(20, 3)),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let frame = composed(&layout, &[]);
        let row = |y: usize| {
            frame.cells[y * 20..(y + 1) * 20]
                .iter()
                .map(|cell| cell.text.as_str())
                .collect::<String>()
        };
        assert!(row(0).ends_with("[4/9]"));
        assert!(row(3).ends_with("[copy]"));
        assert_eq!(frame.cells[19].style.fg, Colour::Indexed(3));
        assert!(frame.cells[42].style.attrs.has(Attribute::Inverse));
        assert_eq!(frame.cursor, None);
        let mut layout = layout;
        let mode = &mut layout.copy.as_mut().unwrap().1;
        let mut events = Vec::new();
        crate::input::Input::default().feed(b"h/needle\r", std::time::Instant::now(), &mut events);
        for event in events {
            if let crate::input::Event::Key(key) = event {
                mode.feed(
                    &key,
                    |_| {
                        Ok(copy::Row {
                            text: String::new(),
                            wraps: false,
                        })
                    },
                    |_| Ok(false),
                )
                .unwrap();
            }
        }
        let at = |row, col| ko_pane_wire::frame::Cell { row, col };
        mode.search_done(
            vec![
                ko_pane_wire::frame::Match {
                    start: at(4, 18),
                    end: at(5, 2),
                },
                ko_pane_wire::frame::Match {
                    start: at(6, 2),
                    end: at(6, 3),
                },
            ],
            |_| Ok(false),
        )
        .unwrap();
        let frame = composed(&layout, &[]);
        assert_eq!(frame.cells[20].style.bg, Colour::Indexed(3));
        assert!(!frame.cells[20].style.attrs.has(Attribute::Bold));
        assert_eq!(frame.cells[43].style.bg, Colour::Indexed(3));
        assert!(frame.cells[43].style.attrs.has(Attribute::Bold));
        assert!(frame.cells[42].style.attrs.has(Attribute::Inverse));
        assert_eq!(frame.cells[42].style.bg, Colour::Default);
    }

    #[test]
    fn only_the_highlighted_row_is_reversed_and_the_bar_sits_left_of_the_pane() {
        let layout = Layout {
            cols: 30,
            rows: 3,
            pane_x: 25,
            pane_rows: 2,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: Default::default(),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: vec![line(1, "\u{754c}", true), line(2, "/tmp", false)],
            choosing: Some(1),
        };
        let grid = draw_ui(&layout);
        let shown: Vec<String> = (0..2)
            .map(|y| {
                let row = &grid[y * 30..(y + 1) * 30];
                let reversed = row
                    .iter()
                    .filter(|c| c.style.attrs.has(Attribute::Inverse))
                    .count();
                format!("row {y}: {reversed} reversed; bar={}", row[24].text)
            })
            .collect();
        assert_eq!(
            shown,
            [
                "row 0: 0 reversed; bar=\u{2502}",
                "row 1: 24 reversed; bar=\u{2502}"
            ]
        );
    }

    #[test]
    fn runtime_rows_are_pinned_below_the_tree_with_a_blank_row_and_a_red_failure() {
        use ko_wire::protocol::LinkState;
        let layout = Layout {
            cols: 30,
            rows: 10,
            pane_x: 25,
            pane_rows: 9,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: Default::default(),
            active: None,
            choosing: None,
            sidebar: vec![line(1, "shell", true); 3],
            runtimes: vec![
                RuntimeLine::Header { up: 1 },
                RuntimeLine::Runtime {
                    name: "buildbox".parse().unwrap(),
                    state: LinkState::Up,
                    panes: 3,
                },
                RuntimeLine::Runtime {
                    name: "py311".parse().unwrap(),
                    state: LinkState::Down,
                    panes: 0,
                },
                RuntimeLine::Runtime {
                    name: "gpu-1".parse().unwrap(),
                    state: LinkState::Failed {
                        message: "refused".into(),
                    },
                    panes: 0,
                },
                RuntimeLine::Runtime {
                    name: "e2e".parse().unwrap(),
                    state: LinkState::Starting,
                    panes: 0,
                },
            ],
        };
        let grid = draw_ui(&layout);
        let rows: Vec<String> = (3..9)
            .map(|y| {
                grid[y * 30..y * 30 + 24]
                    .iter()
                    .map(|cell| cell.text.as_str())
                    .collect()
            })
            .collect();
        assert_eq!(
            rows,
            [
                "                        ",
                "runtimes            1 up",
                "buildbox            up 3",
                "py311               down",
                "gpu-1           failed ✗",
                "e2e           starting …",
            ]
        );
        assert_eq!(grid[7 * 30 + 16].style.fg, Colour::Indexed(1));
        assert_eq!(layout.runtime_rows().len(), 5);
        assert_eq!(layout.tree_rows(), 3);
        let cramped = Layout {
            pane_rows: 8,
            ..layout
        };
        assert_eq!(cramped.runtime_rows(), []);
        assert_eq!(cramped.tree_rows(), 8);
        let grid = draw_ui(&cramped);
        let bottom: String = grid[7 * 30..7 * 30 + 24]
            .iter()
            .map(|cell| cell.text.as_str())
            .collect();
        assert_eq!(bottom, "                        ");
        let crowded = Layout {
            sidebar: vec![line(1, "shell", false); 8],
            choosing: Some(7),
            ..cramped
        };
        assert_eq!(crowded.tree_rows(), 8);
        let grid = draw_ui(&crowded);
        assert!(grid[7 * 30].style.attrs.has(Attribute::Inverse));
    }

    #[test]
    fn a_mark_has_its_own_colour_except_on_the_reversed_row_and_titles_stay_aligned() {
        let marked = |number: u64, mark: Mark, selected: bool| Line {
            mark,
            ..line(number, "zsh", selected)
        };
        let layout = Layout {
            cols: 30,
            rows: 4,
            pane_x: 25,
            pane_rows: 3,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: Default::default(),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: vec![
                marked(1, Mark::Running, false),
                marked(2, Mark::Waiting, true),
                marked(3, Mark::None, false),
            ],
            choosing: None,
        };
        let grid = draw_ui(&layout);
        let at = |y: usize, x: usize| &grid[y * 30 + x];
        let seen: Vec<(String, Colour, bool, bool)> = (0..3)
            .map(|y| {
                let cell = at(y, 2);
                (
                    cell.text.clone(),
                    cell.style.fg,
                    cell.style.attrs.has(Attribute::Bold),
                    cell.style.attrs.has(Attribute::Inverse),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                ("\u{25fc}".to_owned(), Colour::Indexed(2), false, false),
                ("\u{25c6}".to_owned(), Colour::Default, false, true),
                (" ".to_owned(), Colour::Default, false, false),
            ]
        );
        assert!((0..3).all(|y| at(y, 3).text == "z" && at(y, 3).style.fg == Colour::Default));
    }

    #[test]
    fn a_one_column_terminal_draws_no_negative_width() {
        let layout = Layout {
            cols: 1,
            rows: 2,
            pane_x: 0,
            pane_rows: 1,
            status: Status {
                left: "kido".to_owned(),
                ..quiet()
            },
            help: false,
            resizing: None,
            copy: None,
            geometry: Default::default(),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: vec![line(1, "sh", true)],
            choosing: None,
        };
        assert_eq!(draw_ui(&layout)[1].text, "k");
    }

    #[test]
    fn a_frame_and_a_cursor_paint_once_inside_synchronized_output() {
        let layout = Layout {
            cols: 4,
            rows: 3,
            pane_x: 0,
            pane_rows: 2,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: std::rc::Rc::new(geometry(4, 2)),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let cells = vec![
            Cell {
                text: "a".to_owned(),
                width: 1,
                style: Style::default(),
            };
            4
        ];
        let frame = Frame {
            cols: 2,
            rows: 2,
            cells,
            cursor: Some(ko_vt::render::FrameCursor {
                x: 1,
                y: 0,
                shape: CursorShape::Bar,
            }),
            mouse: ko_vt::render::MouseTracking::Off,
            keyboard: 0,
        };
        let (mut renderer, mut modes) = (Renderer::default(), Modes::default());
        let (mut first, mut second, mut third) = (String::new(), String::new(), String::new());
        let painted = [
            renderer.paint(&mut modes, &layout, &frames(1, &frame), &mut first),
            renderer.paint(&mut modes, &layout, &frames(1, &frame), &mut second),
            renderer.paint(&mut modes, &layout, &frames(2, &frame), &mut third),
        ];
        assert_eq!(painted, [true, false, true]);
        assert!(
            first.starts_with("\x1b[?2026h") && first.ends_with("\x1b[?2026l"),
            "{first:?}"
        );
        assert!(first.contains("\x1b[6 q\x1b[1;2H\x1b[?25h"), "{first:?}");
        assert_eq!(third, "");
    }

    #[test]
    fn a_pane_larger_than_its_region_is_clipped_and_a_smaller_one_is_padded() {
        let layout = Layout {
            cols: 6,
            rows: 4,
            pane_x: 0,
            pane_rows: 3,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: std::rc::Rc::new(geometry(6, 3)),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let frame = |cols: u16, rows: u16| Frame {
            cols,
            rows,
            cells: vec![
                Cell {
                    text: "a".to_owned(),
                    width: 1,
                    style: Style::default(),
                };
                usize::from(cols) * usize::from(rows)
            ],
            cursor: Some(ko_vt::render::FrameCursor {
                x: cols - 1,
                y: rows - 1,
                shape: CursorShape::Block,
            }),
            mouse: ko_vt::render::MouseTracking::Off,
            keyboard: 0,
        };
        let drawn = |frame: &Frame| {
            let (mut renderer, mut modes) = (Renderer::default(), Modes::default());
            let mut out = String::new();
            renderer.paint(&mut modes, &layout, &frames(1, frame), &mut out);
            (out.matches('a').count(), out.contains("\x1b[?25h"))
        };
        assert_eq!(drawn(&frame(8, 5)), (18, false));
        assert_eq!(drawn(&frame(2, 1)), (2, true));
    }

    #[test]
    fn the_status_line_is_green_with_the_left_text_and_the_right_field_at_the_edge() {
        let layout = Layout {
            cols: 20,
            rows: 3,
            pane_x: 0,
            pane_rows: 2,
            status: Status {
                left: "[s] 0:a* 1:b-".to_owned(),
                right: "C-a".to_owned(),
                people: Vec::new(),
            },
            help: false,
            resizing: None,
            copy: None,
            geometry: Default::default(),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let grid = draw_ui(&layout);
        let row = &grid[40..60];
        let text: String = row.iter().map(|cell| cell.text.as_str()).collect();
        assert_eq!(text, "[s] 0:a* 1:b-    C-a");
        assert!(
            row.iter()
                .all(|cell| cell.style.bg == Colour::Indexed(2)
                    && cell.style.fg == Colour::Indexed(0))
        );
        assert!(
            grid[..40]
                .iter()
                .all(|cell| cell.style.bg == Colour::Default)
        );
    }

    #[test]
    fn the_people_stand_dim_at_the_end_and_go_first_on_a_narrow_line() {
        let row = |cols: usize, right: &str, people: &str| {
            let mut grid = vec![blank(); cols];
            let status = Status {
                left: "[s] 0:a*".to_owned(),
                right: right.to_owned(),
                people: people.split_whitespace().map(str::to_owned).collect(),
            };
            draw_status(&mut grid, cols, 0, &status);
            grid
        };
        let text = |cells: &[Cell]| -> String { cells.iter().map(|c| c.text.as_str()).collect() };
        let alone = row(20, "", "Ana");
        assert_eq!(text(&alone), "[s] 0:a*         Ana");
        assert!(alone[17].style.attrs.has(Attribute::Dim));
        assert!(!alone[16].style.attrs.has(Attribute::Dim));
        assert_eq!(text(&row(20, "C-a", "Ana")), "[s] 0:a*     Ana C-a");
        assert_eq!(text(&row(14, "", "Ana")), "[s] 0:a*   Ana");
        assert_eq!(text(&row(13, "", "Ana")), "[s] 0:a*   A\u{2026}");
        assert_eq!(row(12, "", "Ana"), row(12, "", ""));
        assert_eq!(text(&row(17, "", "Ana Bo")), "[s] 0:a*   Ana +1");
        assert_eq!(row(15, "C-a", "Ana"), row(15, "C-a", ""));
        let wide = row(20, "", "\u{5b89}");
        assert_eq!(wide[18].text.as_str(), "\u{5b89}");
    }

    #[test]
    fn the_help_covers_the_pane_and_the_pane_frame_is_not_drawn() {
        let layout = Layout {
            cols: 40,
            rows: 20,
            pane_x: 0,
            pane_rows: 19,
            status: quiet(),
            help: true,
            resizing: None,
            copy: None,
            geometry: std::rc::Rc::new(geometry(40, 19)),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let frame = Frame {
            cols: 40,
            rows: 19,
            cells: vec![
                Cell {
                    text: "Z".to_owned(),
                    width: 1,
                    style: Style::default(),
                };
                40 * 19
            ],
            cursor: None,
            mouse: ko_vt::render::MouseTracking::Off,
            keyboard: 0,
        };
        let (mut renderer, mut modes) = (Renderer::default(), Modes::default());
        let mut out = String::new();
        renderer.paint(&mut modes, &layout, &frames(1, &frame), &mut out);
        assert!(out.contains("C-a C-a"), "{out:?}");
        assert!(!out.contains('Z'), "{out:?}");
    }

    fn composed(layout: &Layout, frames: &[PaneFrame<'_>]) -> Frame {
        let mut output = String::new();
        Renderer::default().paint(&mut Modes::default(), layout, frames, &mut output);
        let mut vt = ko_vt::Terminal::new(
            ko_pane_wire::frame::Dim::new(u16::try_from(layout.cols).unwrap()).unwrap(),
            ko_pane_wire::frame::Dim::new(u16::try_from(layout.rows).unwrap()).unwrap(),
            ko_server::config::default_limits(),
        )
        .unwrap();
        vt.watch().unwrap();
        vt.write(output.as_bytes());
        let mut frame = Frame::default();
        vt.render_into(&mut frame).unwrap();
        frame
    }

    #[test]
    fn page_placeholder_has_a_bold_title_and_dim_clipped_sentence() {
        let layout = Layout {
            cols: 20,
            rows: 4,
            pane_x: 0,
            pane_rows: 3,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: std::rc::Rc::new(geometry(20, 3)),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let frame = composed(
            &layout,
            &[PaneFrame {
                pane: pane_id(),
                serial: 1,
                content: PaneContent::Page {
                    title: "Page title",
                },
            }],
        );
        let row = |index: usize| {
            frame.cells[index * 20..(index + 1) * 20]
                .iter()
                .map(|cell| cell.text.as_str())
                .collect::<String>()
        };
        assert_eq!(row(0).trim_end(), "Page title");
        assert_eq!(row(1), "This pane shows a pa");
        assert!(frame.cells[0].style.attrs.has(Attribute::Bold));
        assert!(frame.cells[20].style.attrs.has(Attribute::Dim));
        assert!(frame.cursor.is_none());
    }

    #[test]
    fn a_death_footer_uses_a_blank_bottom_row_without_discarding_the_first_row() {
        let layout = Layout {
            cols: 8,
            rows: 3,
            pane_x: 0,
            pane_rows: 2,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: std::rc::Rc::new(geometry(8, 2)),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let mut frame = Frame {
            cols: 8,
            rows: 2,
            cells: vec![blank(); 16],
            ..Frame::default()
        };
        for (cell, text) in frame.cells.iter_mut().zip("error".chars()) {
            cell.text = text.to_string();
        }
        let mut input = frames(1, &frame);
        if let PaneContent::Terminal { dead, .. } = &mut input[0].content {
            *dead = Some("dead");
        }
        let got = composed(&layout, &input);
        assert_eq!(
            got.cells[..5]
                .iter()
                .map(|cell| cell.text.as_str())
                .collect::<String>(),
            "error"
        );
        frame.cells[8].text = "T".to_owned();
        let mut input = frames(2, &frame);
        if let PaneContent::Terminal { dead, .. } = &mut input[0].content {
            *dead = Some("dead");
        }
        assert_eq!(composed(&layout, &input).cells[0].text, "T");
    }

    #[test]
    fn dividers_follow_the_active_pane_and_small_frames_leave_blank_cells() {
        let window: Window = ko_wire::protocol::decode(br#"{"id":"window_1","name":"w","vars":{},"cols":9,"rows":5,"focus":"pane_1","tree":{"split":"h","children":[{"pane":"pane_1","cols":4,"rows":5},{"split":"v","children":[{"pane":"pane_2","cols":4,"rows":2},{"pane":"pane_3","cols":4,"rows":2}]}]}}"#).unwrap();
        let mut layout = Layout {
            cols: 9,
            rows: 6,
            pane_x: 0,
            pane_rows: 5,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: std::rc::Rc::new(crate::geometry::window(&window, &[])),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let small = Frame {
            cols: 1,
            rows: 1,
            cells: vec![Cell {
                text: "A".to_owned(),
                width: 1,
                style: Style::default(),
            }],
            ..Frame::default()
        };
        let input = frames(1, &small);
        let frame = composed(&layout, &input);
        let at = |x: usize, y: usize| &frame.cells[y * 9 + x];
        assert_eq!(
            (at(4, 0).text.as_str(), at(4, 0).style.fg),
            ("│", Colour::Indexed(2))
        );
        assert_eq!(
            (at(4, 2).text.as_str(), at(4, 2).style.fg),
            ("├", Colour::Indexed(2))
        );
        assert_eq!(
            (at(5, 2).text.as_str(), at(5, 2).style.fg),
            ("─", Colour::Default)
        );
        assert_eq!(at(0, 0).text, "A");
        assert_eq!(at(1, 0).text.trim(), "");
        assert_eq!(at(0, 1).text.trim(), "");

        layout.resizing = Some(Resizing::Panes);
        let frame = composed(&layout, &input);
        assert_eq!(frame.cells[4].style.fg, Colour::Indexed(3));
        assert_eq!(frame.cells[2 * 9 + 4].style.fg, Colour::Indexed(3));
        assert_eq!(frame.cells[2 * 9 + 5].style.fg, Colour::Default);
        layout.resizing = None;
        layout.active = Some("pane_2".parse().unwrap());
        let frame = composed(&layout, &input);
        assert_eq!(frame.cells[2 * 9 + 4].style.fg, Colour::Indexed(2));
        assert_eq!(frame.cells[2 * 9 + 5].style.fg, Colour::Indexed(2));
        assert_eq!(frame.cells[4 * 9 + 4].style.fg, Colour::Default);

        let floats = vec![ko_wire::protocol::Float {
            pane: "pane_4".parse().unwrap(),
            x: 3,
            y: 2,
            cols: ko_wire::protocol::Cells::try_from(3u16).unwrap(),
            rows: ko_wire::protocol::Cells::try_from(1u16).unwrap(),
            cell_px: None,
            z: 1,
            border: true,
            title: "pop".to_owned(),
        }];
        layout.geometry = std::rc::Rc::new(crate::geometry::window(&window, &floats));
        let floating = Frame {
            cols: 3,
            rows: 1,
            cells: vec![
                Cell {
                    text: "F".to_owned(),
                    width: 1,
                    style: Style::default()
                };
                3
            ],
            ..Frame::default()
        };
        let mut input = input;
        input.push(PaneFrame {
            pane: "pane_4".parse().unwrap(),
            serial: 2,
            content: PaneContent::Terminal {
                frame: &floating,
                dead: None,
            },
        });
        let frame = composed(&layout, &input);
        let row = |y: usize| {
            frame.cells[y * 9..(y + 1) * 9]
                .iter()
                .map(|cell| cell.text.as_str())
                .collect::<String>()
        };
        assert_eq!(row(1).chars().skip(2).take(5).collect::<String>(), "┌pop┐");
        assert_eq!(frame.cells[2 * 9 + 4].text, "F");
        assert_eq!(frame.cells[3 * 9 + 2].text, "└");
    }

    #[test]
    fn a_float_blanks_both_halves_of_occluded_wide_cells_on_each_paint() {
        let underlying = pane_id();
        let floating = "pane_2".parse().unwrap();
        let geometry = Geometry {
            panes: vec![
                crate::geometry::Pane {
                    pane: underlying,
                    rect: Rect {
                        x: 0,
                        y: 0,
                        cols: 10,
                        rows: 3,
                    },
                    border: None,
                },
                crate::geometry::Pane {
                    pane: floating,
                    rect: Rect {
                        x: 3,
                        y: 1,
                        cols: 3,
                        rows: 1,
                    },
                    border: Some(String::new()),
                },
            ],
            dividers: Vec::new(),
        };
        let layout = Layout {
            cols: 10,
            rows: 4,
            pane_x: 0,
            pane_rows: 3,
            status: quiet(),
            help: false,
            resizing: None,
            copy: None,
            geometry: std::rc::Rc::new(geometry),
            active: Some(floating),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let mut tree = Frame {
            cols: 10,
            rows: 3,
            cells: vec![blank(); 30],
            ..Frame::default()
        };
        let float = Frame {
            cols: 3,
            rows: 1,
            cells: vec![
                Cell {
                    text: "F".to_owned(),
                    width: 1,
                    style: Style::default()
                };
                3
            ],
            ..Frame::default()
        };
        let mut vt = ko_vt::Terminal::new(
            ko_pane_wire::frame::Dim::new(10).unwrap(),
            ko_pane_wire::frame::Dim::new(4).unwrap(),
            ko_server::config::default_limits(),
        )
        .unwrap();
        vt.watch().unwrap();
        let (mut renderer, mut modes) = (Renderer::default(), Modes::default());
        for (serial, text) in [(1, "界"), (2, "語")] {
            for y in 0..3 {
                for x in [1, 6] {
                    tree.cells[y * 10 + x] = Cell {
                        text: text.to_owned(),
                        width: 2,
                        style: Style::default(),
                    };
                    tree.cells[y * 10 + x + 1] = Cell {
                        text: String::new(),
                        width: 0,
                        style: Style::default(),
                    };
                }
            }
            let frames = [
                PaneFrame {
                    pane: underlying,
                    serial,
                    content: PaneContent::Terminal {
                        frame: &tree,
                        dead: None,
                    },
                },
                PaneFrame {
                    pane: floating,
                    serial: 1,
                    content: PaneContent::Terminal {
                        frame: &float,
                        dead: None,
                    },
                },
            ];
            let mut output = String::new();
            renderer.paint(&mut modes, &layout, &frames, &mut output);
            vt.write(output.as_bytes());
            let mut frame = Frame::default();
            vt.render_into(&mut frame).unwrap();
            assert_eq!(frame.cells[11].text.trim(), "");
            assert_eq!(frame.cells[12].text, "│");
            assert_eq!(frame.cells[16].text, "│");
            assert_eq!(frame.cells[17].text.trim(), "");
            assert_eq!((frame.cells[11].width, frame.cells[17].width), (1, 1));
        }
    }

    fn session() -> Session {
        let window = |id: u32, name: &str| {
            format!(
                r#"{{"id":"window_{id}","name":"{name}","vars":{{}},"cols":80,"rows":24,"focus":"pane_{id}","tree":{{"pane":"pane_{id}","cols":80,"rows":24}}}}"#
            )
        };
        let text = format!(
            r#"{{"id":"session_1","name":"s","vars":{{}},"windows":[{},{},{}],"floats":[]}}"#,
            window(1, "a"),
            window(2, "b"),
            window(3, "c")
        );
        ko_wire::protocol::decode(text.as_bytes()).unwrap()
    }

    #[test]
    fn the_status_names_the_windows_marks_shown_and_last_and_fills_the_right_field() {
        let session = session();
        let window = |at: usize| &session.windows[at];
        let shown = Some((&session, window(0)));
        let last = Some(window(1).id);
        let right = |state: &State, notice| status(shown, last, state, Mode::Pane, notice).right;
        assert_eq!(
            status(shown, last, &State::Normal, Mode::Pane, RightNotice::None,).left,
            "[s] 0:a* 1:b- 2:c"
        );
        assert_eq!(
            status(None, last, &State::Normal, Mode::Pane, RightNotice::None,).left,
            ""
        );
        assert_eq!(right(&State::Normal, RightNotice::None), "");
        assert_eq!(
            status(
                shown,
                last,
                &State::Normal,
                Mode::Pane,
                RightNotice::Webview,
            )
            .right,
            "[webview]"
        );
        assert_eq!(
            status(
                shown,
                last,
                &State::Normal,
                Mode::Resize,
                RightNotice::Webview,
            )
            .right,
            "[resize]"
        );
        assert_eq!(right(&State::Prefix, RightNotice::None), "C-a");
        assert_eq!(
            status(shown, last, &State::Normal, Mode::Resize, RightNotice::None,).right,
            "[resize]"
        );
        assert_eq!(
            status(
                shown,
                last,
                &State::Normal,
                Mode::Sidebar("pane_1".parse().unwrap()),
                RightNotice::None,
            )
            .right,
            "[sidebar]"
        );
        assert_eq!(
            right(
                &State::Rename {
                    of: Rename::Session,
                    text: "x".to_owned()
                },
                RightNotice::None
            ),
            "(rename-session) x"
        );
        assert_eq!(
            right(&State::Confirm(Kill::Window), RightNotice::None),
            "kill-window a? (y/n)"
        );
        assert_eq!(
            right(&State::Confirm(Kill::Pane), RightNotice::None),
            "kill-pane? (y/n)"
        );
        for mode in [Mode::Resize, Mode::Sidebar("pane_1".parse().unwrap())] {
            for (state, expected) in [
                (State::Prefix, "C-a"),
                (
                    State::Rename {
                        of: Rename::Session,
                        text: "x".to_owned(),
                    },
                    "(rename-session) x",
                ),
                (State::Confirm(Kill::Pane), "kill-pane? (y/n)"),
            ] {
                assert_eq!(
                    status(shown, last, &state, mode, RightNotice::None).right,
                    expected
                );
            }
        }
        assert_eq!(
            right(&State::Prefix, RightNotice::Reconnecting("box")),
            "[reconnecting to box \u{2014} C-a d to detach]"
        );
    }

    #[test]
    fn a_wide_name_that_meets_the_right_field_leaves_no_half_cell() {
        let layout = Layout {
            cols: 10,
            rows: 2,
            pane_x: 0,
            pane_rows: 1,
            status: Status {
                left: "ab\u{754c}\u{754c}\u{754c}".to_owned(),
                right: "C-a".to_owned(),
                people: Vec::new(),
            },
            help: false,
            resizing: None,
            copy: None,
            geometry: Default::default(),
            active: Some(pane_id()),
            runtimes: Vec::new(),
            sidebar: Vec::new(),
            choosing: None,
        };
        let row: Vec<(String, u8)> = draw_ui(&layout)[10..]
            .iter()
            .map(|cell| (cell.text.clone(), cell.width))
            .collect();
        let text: String = row.iter().map(|(text, _)| text.as_str()).collect();
        assert_eq!(text, "ab\u{754c}\u{754c} C-a");
        assert_eq!(row[6], (" ".to_owned(), 1));
    }
}
