use serde::{Deserialize, Serialize};
use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;
use std::path::Path;

use ko_pane_wire::frame::{Dim, Size};

use ko_wire::ids::{Name, PaneId, SessionId, WindowId};
use ko_wire::protocol::{
    Axis, CellPixels, Cells, ClosedSession, Command, CreatePane, DraftLayout, DraftLeaf,
    DraftWindow, Float, Layout, Leaf, Node, OpenSession, PaneRef, PutLayout, Revision, Session,
    Snapshot, Spot, Tile, Window, pick,
};
use ko_wire::vars::Vars;

const UNSIZED_WINDOW: Size = Size {
    cell_px: None,
    ..Size::DEFAULT
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Ids {
    pane: NonZeroU64,
    session: NonZeroU64,
    window: NonZeroU64,
}

fn mint(counter: &mut NonZeroU64) -> Result<u64, String> {
    let id = counter.get();
    *counter = counter
        .checked_add(1)
        .ok_or_else(|| "layout id space exhausted".to_owned())?;
    Ok(id)
}

impl Ids {
    fn pane(&mut self) -> Result<PaneId, String> {
        mint(&mut self.pane).map(PaneId::new)
    }

    fn session(&mut self) -> Result<SessionId, String> {
        mint(&mut self.session).map(SessionId::new)
    }

    fn window(&mut self) -> Result<WindowId, String> {
        mint(&mut self.window).map(WindowId::new)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PutError {
    Stale,
    Invalid(String),
}

#[derive(Debug, Clone)]
pub(crate) struct Document {
    revision: Revision,
    unpublished: bool,
    pending: BTreeSet<SessionId>,
    layout: Layout,
    ids: Ids,
}

#[derive(Debug)]
pub(crate) struct Changes {
    pub(crate) sessions: BTreeSet<SessionId>,
    pub(crate) order: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Remove {
    Pane(PaneId),
    Window(WindowId),
    Session(SessionId),
}

#[derive(Debug)]
pub(crate) struct Removal {
    pub(crate) panes: Vec<PaneId>,
    pub(crate) before: Layout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Resized {
    Unknown,
    Same,
    Changed,
}

impl Document {
    pub(crate) fn restore(
        closed: Vec<ClosedSession>,
        high: (u64, u64, u64),
    ) -> Result<Document, String> {
        let next = |id: u64| {
            id.checked_add(1)
                .and_then(NonZeroU64::new)
                .ok_or_else(|| "saved id space exhausted".to_owned())
        };
        let mut document = Self::new();
        document.ids = Ids {
            session: next(high.0)?,
            window: next(high.1)?,
            pane: next(high.2)?,
        };
        document.layout.sessions = closed.into_iter().map(Session::Closed).collect();
        Ok(document)
    }

    pub(crate) fn open(&mut self, session: OpenSession) -> Result<(), PutError> {
        let mut candidate = self.layout.clone();
        let entry = candidate
            .sessions
            .iter_mut()
            .find(|entry| entry.id() == session.id)
            .filter(|entry| matches!(entry, Session::Closed(_)))
            .ok_or_else(|| PutError::Invalid(format!("{} is not closed", session.id)))?;
        *entry = Session::Open(session);
        let normalized = normalize(
            (&candidate).into(),
            &candidate,
            self.ids,
            &|| None,
            UNSIZED_WINDOW,
        )
        .map_err(PutError::Invalid)?;
        let mut layout = normalized.layout;
        for (at, entry) in candidate.sessions.iter().enumerate() {
            if matches!(entry, Session::Closed(_)) {
                layout.sessions.insert(at, entry.clone());
            }
        }
        settle(&candidate, &mut layout, &|_| None);
        self.layout = layout;
        self.ids = normalized.ids;
        self.unpublished = true;
        Ok(())
    }

    pub(crate) fn new() -> Document {
        Document {
            revision: Revision::FIRST,
            unpublished: false,
            pending: BTreeSet::new(),
            layout: Layout { sessions: vec![] },
            ids: Ids {
                pane: NonZeroU64::MIN,
                session: NonZeroU64::MIN,
                window: NonZeroU64::MIN,
            },
        }
    }

    #[cfg(test)]
    pub(crate) fn empty() -> Document {
        Document::new()
    }

    #[cfg(test)]
    pub(crate) fn put(
        &mut self,
        request: PutLayout,
        new_window: Option<Size>,
    ) -> Result<Vec<(PaneId, CreatePane, Vars)>, PutError> {
        self.put_with_shell(request, new_window, &|| base_name("sh"), &|_| None)
    }

    pub(crate) fn ids(&self) -> Ids {
        self.ids
    }

    pub(crate) fn reserve(&mut self, ids: Ids) {
        self.ids.pane = self.ids.pane.max(ids.pane);
        self.ids.session = self.ids.session.max(ids.session);
        self.ids.window = self.ids.window.max(ids.window);
    }

    pub(crate) fn layout(&self) -> &Layout {
        &self.layout
    }

    pub(crate) fn revision(&self) -> Revision {
        self.revision
    }

    pub(crate) fn snapshot(&self) -> Snapshot {
        Snapshot {
            revision: self.revision,
            layout: self.layout.clone(),
        }
    }

    pub(crate) fn put_with_shell(
        &mut self,
        request: PutLayout,
        new_window: Option<Size>,
        shell: &dyn Fn() -> Option<Name>,
        parent_of: &dyn Fn(PaneId) -> Option<PaneId>,
    ) -> Result<Vec<(PaneId, CreatePane, Vars)>, PutError> {
        if request.revision != self.revision {
            return Err(PutError::Stale);
        }
        let normalized = normalize(
            request.layout,
            &self.layout,
            self.ids,
            shell,
            new_window.unwrap_or(UNSIZED_WINDOW),
        )
        .map_err(PutError::Invalid)?;
        self.ids = normalized.ids;
        self.replace(normalized.layout, parent_of);
        Ok(normalized.created)
    }

    fn removal(
        &mut self,
        panes: Vec<PaneId>,
        parent_of: &dyn Fn(PaneId) -> Option<PaneId>,
        change: impl FnOnce(&mut Layout),
    ) -> Removal {
        let before = self.layout.clone();
        change(&mut self.layout);
        settle(&before, &mut self.layout, parent_of);
        self.unpublished = true;
        Removal { panes, before }
    }

    pub(crate) fn remove(
        &mut self,
        target: Remove,
        parent_of: &dyn Fn(PaneId) -> Option<PaneId>,
    ) -> Option<Removal> {
        if let Remove::Session(id) = target
            && matches!(self.layout.session(id), Some(Session::Closed(_)))
        {
            return Some(self.removal(vec![], parent_of, |layout| {
                layout.sessions.retain(|session| session.id() != id);
            }));
        }
        let roots = match target {
            Remove::Pane(pane) => {
                self.layout.locate(pane)?;
                vec![pane]
            }
            Remove::Window(window) => self.layout.window(window)?.1.panes(),
            Remove::Session(session) => self.layout.session(session)?.open()?.panes(),
        };
        let roots: Vec<_> = roots.into_iter().map(PaneId::number).collect();
        let mut children: BTreeMap<u64, Vec<u64>> = BTreeMap::new();
        for pane in self.layout.panes() {
            if let Some(parent) = parent_of(pane) {
                children
                    .entry(parent.number())
                    .or_default()
                    .push(pane.number());
            }
        }
        let panes: Vec<_> = crate::removal::postorder(&children, &roots)
            .into_iter()
            .map(PaneId::new)
            .collect();
        Some(self.removal(panes.clone(), parent_of, |layout| {
            for pane in panes {
                remove_pane(layout, pane);
            }
        }))
    }

    pub(crate) fn unpublished(&self) -> bool {
        self.unpublished
    }

    pub(crate) fn publish(&mut self, before: Option<&Layout>) -> Changes {
        let mut changes = Changes {
            sessions: std::mem::take(&mut self.pending),
            order: false,
        };
        if let Some(before) = before {
            changes.order = !before.sessions.iter().map(Session::id).eq(self
                .layout
                .sessions
                .iter()
                .map(Session::id));
            for session in before.sessions.iter().chain(&self.layout.sessions) {
                let id = session.id();
                if before.session(id) != self.layout.session(id)
                    && (before.session(id).and_then(Session::open).is_some()
                        || self.layout.session(id).and_then(Session::open).is_some())
                {
                    changes.sessions.insert(id);
                }
            }
        }
        if self.unpublished {
            self.unpublished = false;
            self.revision = self.revision.next();
        }
        changes
    }

    pub(crate) fn focus(&mut self, window: WindowId, pane: PaneId) -> bool {
        let Some(found) = self
            .layout
            .sessions
            .iter_mut()
            .filter_map(Session::open_mut)
            .flat_map(|session| &mut session.windows)
            .find(|candidate| candidate.id == window)
            .filter(|found| found.focus != pane && found.has(pane))
        else {
            return false;
        };
        found.focus = pane;
        true
    }

    pub(crate) fn rollback(&mut self, before: Document) {
        let ids = self.ids;
        *self = Document { ids, ..before };
    }

    pub(crate) fn resize_window(
        &mut self,
        window: WindowId,
        cols: Cells,
        rows: Cells,
        cell_px: Option<CellPixels>,
    ) -> Resized {
        let Some(found) = self
            .layout
            .sessions
            .iter_mut()
            .filter_map(Session::open_mut)
            .flat_map(|session| &mut session.windows)
            .find(|candidate| candidate.id == window)
        else {
            return Resized::Unknown;
        };
        let wanted = (usize::from(cols.get()), usize::from(rows.get()));
        if resize(found, wanted, cell_px) {
            if let Some((session, _)) = self.layout.window(window) {
                self.pending.insert(session.id);
            }
            self.unpublished = true;
            Resized::Changed
        } else {
            Resized::Same
        }
    }

    fn replace(&mut self, mut layout: Layout, parent_of: &dyn Fn(PaneId) -> Option<PaneId>) {
        let mut insert = 0;
        for session in &self.layout.sessions {
            match session {
                Session::Closed(_) => {
                    layout.sessions.insert(insert, session.clone());
                    insert += 1;
                }
                Session::Open(_) => {
                    insert = layout
                        .sessions
                        .iter()
                        .position(|candidate| candidate.id() == session.id())
                        .map_or(0, |at| at + 1);
                }
            }
        }
        settle(&self.layout, &mut layout, parent_of);
        if layout != self.layout {
            self.layout = layout;
            self.unpublished = true;
        }
    }
}

pub(crate) fn nearest<T: Copy>(order: &[T], at: usize, keep: impl Fn(&T) -> bool) -> Option<T> {
    order[at..]
        .iter()
        .chain(order[..at].iter().rev())
        .find(|item| keep(item))
        .copied()
}

pub(crate) fn shell_name(shell: &Path) -> Option<Name> {
    shell.to_str().and_then(base_name)
}

fn base_name(word: &str) -> Option<Name> {
    let base = Path::new(word).file_name()?.to_str()?;
    Name::try_from(base.to_owned()).ok()
}

fn prune(layout: &mut Layout) {
    layout.sessions.retain(|session| {
        session
            .open()
            .is_none_or(|session| !session.windows.is_empty())
    });
}

fn settle(before: &Layout, after: &mut Layout, parent_of: &dyn Fn(PaneId) -> Option<PaneId>) {
    let olds: BTreeMap<WindowId, &Window> = before
        .windows()
        .map(|(_, window)| (window.id, window))
        .collect();
    for window in after
        .sessions
        .iter_mut()
        .filter_map(Session::open_mut)
        .flat_map(|session| &mut session.windows)
    {
        let Some(old) = olds.get(&window.id) else {
            continue;
        };
        if window.has(old.focus) {
            window.focus = old.focus;
            continue;
        }
        let (now, order) = (window.panes(), old.panes());
        if let Some(parent) = std::iter::successors(parent_of(old.focus), |pane| parent_of(*pane))
            .find(|pane| now.contains(pane))
        {
            window.focus = parent;
            continue;
        }
        if let Some(pane) = order
            .iter()
            .position(|pane| *pane == old.focus)
            .and_then(|at| nearest(&order, at, |pane| now.contains(pane)))
        {
            window.focus = pane;
        }
    }
}

struct Normalized {
    layout: Layout,
    created: Vec<(PaneId, CreatePane, Vars)>,
    ids: Ids,
}

struct Raw {
    pane: PaneId,
    cols: Option<usize>,
    rows: Option<usize>,
}

impl Tile for Raw {
    fn pane_id(&self) -> Option<PaneId> {
        Some(self.pane)
    }

    fn extent(&self, axis: Axis) -> Option<usize> {
        pick(axis, self.cols, self.rows)
    }
}

fn shares(children: &[Node<Raw>], axis: Axis, total: usize) -> Vec<usize> {
    let count = children.len();
    let dividers = count.saturating_sub(1);
    let room = total.saturating_sub(dividers);
    let mut prefs: Vec<Option<usize>> = children.iter().map(|child| child.known(axis)).collect();
    if prefs.iter().all(Option::is_none) {
        prefs = (0..count)
            .map(|index| Some(room / count + usize::from(index < room % count)))
            .collect();
    }
    for index in 0..count {
        if prefs[index].is_some() {
            continue;
        }
        let donor = (0..index)
            .rev()
            .chain(index + 1..count)
            .find(|&other| prefs[other].is_some());
        let given = match donor.and_then(|other| prefs[other].map(|size| (other, size))) {
            Some((other, size)) if size >= 3 => {
                let given = size.div_ceil(2) - 1;
                prefs[other] = Some(size - 1 - given);
                given
            }
            _ => 1,
        };
        prefs[index] = Some(given);
    }
    let sizes: Vec<usize> = prefs.into_iter().flatten().collect();
    let sum = sizes.iter().sum::<usize>();
    let mins: Vec<usize> = children.iter().map(|child| child.minimum(axis)).collect();
    let mut left = total;
    let mut out = Vec::with_capacity(count);
    for (index, size) in sizes.iter().enumerate() {
        let share = if index + 1 == count {
            left
        } else {
            let after = count - 1 - index;
            let reserve = mins[index + 1..].iter().sum::<usize>() + after;
            (size * room / sum)
                .min(left.saturating_sub(reserve))
                .max(mins[index])
        };
        left = left.saturating_sub(share + 1);
        out.push(share);
    }
    out
}

fn fit(node: Node<Raw>, cols: usize, rows: usize) -> Node<Leaf> {
    match node {
        Node::Leaf(raw) => Node::Leaf(Leaf {
            pane: raw.pane,
            cols: Cells::clamped(cols),
            rows: Cells::clamped(rows),
        }),
        Node::Split { split, children } => {
            let along = shares(&children, split, pick(split, cols, rows));
            Node::Split {
                split,
                children: children
                    .into_iter()
                    .zip(along)
                    .map(|(child, share)| match split {
                        Axis::Horizontal => fit(child, share, rows),
                        Axis::Vertical => fit(child, cols, share),
                    })
                    .collect(),
            }
        }
    }
}

fn first_leaf<L>(node: &Node<L>) -> Option<&L> {
    match node {
        Node::Leaf(leaf) => Some(leaf),
        Node::Split { children, .. } => children.iter().find_map(first_leaf),
    }
}

fn extent<L>(tree: &Node<L>, (cols, rows): (usize, usize)) -> (usize, usize) {
    (
        cols.max(tree.minimum(Axis::Horizontal)),
        rows.max(tree.minimum(Axis::Vertical)),
    )
}

fn resize(window: &mut Window, wanted: (usize, usize), cell_px: Option<CellPixels>) -> bool {
    let (cols, rows) = extent(&window.tree, wanted);
    let mut tree = window.tree.clone();
    resize_axis(&mut tree, Axis::Horizontal, cols);
    resize_axis(&mut tree, Axis::Vertical, rows);
    let cell_px = cell_px.or(window.cell_px);
    let (cols, rows) = (Cells::clamped(cols), Cells::clamped(rows));
    let changed =
        tree != window.tree || (cols, rows, cell_px) != (window.cols, window.rows, window.cell_px);
    if changed {
        window.tree = tree;
        (window.cols, window.rows, window.cell_px) = (cols, rows, cell_px);
    }
    changed
}

fn tiled_size(node: &Node<Leaf>, axis: Axis) -> usize {
    match node {
        Node::Leaf(leaf) => usize::from(pick(axis, leaf.cols, leaf.rows).get()),
        Node::Split { split, children } => {
            let sizes = children.iter().map(|child| tiled_size(child, axis));
            if *split == axis {
                sizes.sum::<usize>() + children.len().saturating_sub(1)
            } else {
                sizes.fold(1, usize::max)
            }
        }
    }
}

fn resize_axis(node: &mut Node<Leaf>, axis: Axis, wanted: usize) {
    let wanted = wanted.max(node.minimum(axis));
    match node {
        Node::Leaf(leaf) => match axis {
            Axis::Horizontal => leaf.cols = Cells::clamped(wanted),
            Axis::Vertical => leaf.rows = Cells::clamped(wanted),
        },
        Node::Split { split, children } if *split == axis => {
            let mut sizes: Vec<_> = children
                .iter()
                .map(|child| (tiled_size(child, axis), child.minimum(axis)))
                .collect();
            let current = sizes.iter().map(|(size, _)| size).sum::<usize>() + children.len() - 1;
            let mut left = current.abs_diff(wanted);
            while left > 0 {
                for (child, (size, minimum)) in children.iter_mut().zip(&mut sizes) {
                    if left == 0 {
                        break;
                    }
                    if wanted > current {
                        *size += 1;
                    } else if *size > *minimum {
                        *size -= 1;
                    } else {
                        continue;
                    }
                    resize_axis(child, axis, *size);
                    left -= 1;
                }
            }
        }
        Node::Split { children, .. } => {
            for child in children {
                resize_axis(child, axis, wanted);
            }
        }
    }
}

fn remove_leaf(node: Node<Leaf>, pane: PaneId) -> Option<Node<Leaf>> {
    match node {
        Node::Leaf(leaf) if leaf.pane == pane => None,
        Node::Leaf(_) => Some(node),
        Node::Split {
            split,
            mut children,
        } => {
            let Some(index) = children.iter().position(|child| child.contains(pane)) else {
                return Some(Node::Split { split, children });
            };
            let child = children.remove(index);
            match child {
                Node::Leaf(leaf) => {
                    let freed = pick(
                        split,
                        usize::from(leaf.cols.get()),
                        usize::from(leaf.rows.get()),
                    ) + 1;
                    let neighbour = index.min(children.len() - 1);
                    let child = &mut children[neighbour];
                    let wanted = tiled_size(child, split) + freed;
                    resize_axis(child, split, wanted);
                }
                Node::Split { .. } => {
                    if let Some(node) = remove_leaf(child, pane) {
                        children.insert(index, node);
                    }
                }
            }
            if children.len() == 1 {
                children.pop()
            } else {
                Some(Node::Split { split, children })
            }
        }
    }
}

fn remove_pane(layout: &mut Layout, pane: PaneId) {
    let Some((session, spot)) = layout.locate(pane) else {
        return;
    };
    let Some(s) = layout
        .sessions
        .iter()
        .position(|candidate| candidate.id() == session.id)
    else {
        return;
    };
    match spot {
        Spot::Float(float) => {
            let Some(at) = session
                .floats
                .iter()
                .position(|candidate| candidate.pane == float.pane)
            else {
                return;
            };
            let Some(session) = layout.sessions.get_mut(s).and_then(Session::open_mut) else {
                return;
            };
            session.floats.remove(at);
            for (float, z) in session.floats.iter_mut().zip(0..) {
                float.z = z;
            }
        }
        Spot::Tiled(window) => {
            let Some(at) = session
                .windows
                .iter()
                .position(|candidate| candidate.id == window.id)
            else {
                return;
            };
            let Some(session) = layout.sessions.get_mut(s).and_then(Session::open_mut) else {
                return;
            };
            let last = session.windows.len() == 1;
            let target = &mut session.windows[at];
            let tree = std::mem::replace(
                &mut target.tree,
                Node::Split {
                    split: Axis::Horizontal,
                    children: vec![],
                },
            );
            match remove_leaf(tree, pane) {
                Some(tree) => target.tree = tree,
                None if last && !session.floats.is_empty() => {
                    let float = session.floats.remove(0);
                    target.tree = Node::Leaf(Leaf {
                        pane: float.pane,
                        cols: target.cols,
                        rows: target.rows,
                    });
                    target.focus = float.pane;
                    for (float, z) in session.floats.iter_mut().zip(0..) {
                        float.z = z;
                    }
                }
                None => {
                    session.windows.remove(at);
                }
            }
            if let Some(target) = session.windows.get_mut(at)
                && target.zoom == Some(pane)
            {
                target.zoom = None;
            }
        }
    }
    prune(layout);
}

struct Claims<'a> {
    current: &'a Layout,
    shell: &'a dyn Fn() -> Option<Name>,
    shell_name: OnceCell<Option<Name>>,
    live: &'a BTreeSet<PaneId>,
    seen: BTreeSet<PaneId>,
    ids: Ids,
    created: Vec<(PaneId, CreatePane, Vars)>,
}

impl Claims<'_> {
    fn default_name(&self, first: &PaneRef) -> Option<Name> {
        let shell = || self.shell_name.get_or_init(self.shell).clone();
        let word = match first {
            PaneRef::Existing(pane) => {
                return self
                    .current
                    .locate(*pane)
                    .and_then(|(_, spot)| match spot {
                        Spot::Tiled(window) => Some(window.name.clone()),
                        Spot::Float(_) => None,
                    })
                    .or_else(shell);
            }
            PaneRef::New { new } => match &new.command {
                None => return shell(),
                Some(Command::Argv { argv } | Command::Page { argv }) => {
                    argv.first().map(String::as_str)
                }
                Some(Command::Shell { command }) => command.split_whitespace().next(),
                Some(Command::Koa { .. }) => Some("koa"),
            },
        };
        word.and_then(base_name).or_else(shell)
    }

    fn pane(&mut self, reference: PaneRef) -> Result<PaneId, String> {
        let pane = match reference {
            PaneRef::Existing(pane) if self.live.contains(&pane) => pane,
            PaneRef::Existing(pane) => return Err(format!("{pane} is not a live pane")),
            PaneRef::New { mut new } => {
                let vars = Vars::checked(std::mem::take(&mut new.vars))?;
                let pane = self.ids.pane()?;
                self.created.push((pane, *new, vars));
                pane
            }
        };
        if !self.seen.insert(pane) {
            return Err(format!("{pane} is in the layout twice"));
        }
        Ok(pane)
    }

    fn node(&mut self, node: Node<DraftLeaf>) -> Result<Node<Raw>, String> {
        match node {
            Node::Leaf(leaf) => Ok(Node::Leaf(Raw {
                pane: self.pane(leaf.pane)?,
                cols: leaf.cols.map(|cells| usize::from(cells.get())),
                rows: leaf.rows.map(|cells| usize::from(cells.get())),
            })),
            Node::Split { split, children } => {
                let mut children = children
                    .into_iter()
                    .map(|child| self.node(child))
                    .collect::<Result<Vec<_>, _>>()?;
                match children.len() {
                    0 => Err("a split needs a child".to_owned()),
                    1 => Ok(children.remove(0)),
                    _ => Ok(Node::Split { split, children }),
                }
            }
        }
    }
}

fn window(
    draft: DraftWindow,
    id: WindowId,
    previous: Option<&Window>,
    new_window: Size,
    claims: &mut Claims<'_>,
) -> Result<Window, String> {
    let name = match (draft.name, previous) {
        (Some(name), _) => name,
        (None, Some(old)) => old.name.clone(),
        (None, None) => first_leaf(&draft.tree)
            .and_then(|leaf| claims.default_name(&leaf.pane))
            .ok_or("the window needs a name")?,
    };
    let tree = claims.node(draft.tree)?;
    let focus = first_leaf(&tree).ok_or("a window needs a pane")?.pane;
    let wanted = |given: Option<Cells>, old: Option<Cells>, default: Dim| {
        usize::from(given.or(old).map_or(default.get(), Cells::get))
    };
    let (cols, rows) = extent(
        &tree,
        (
            wanted(draft.cols, previous.map(|old| old.cols), new_window.cols),
            wanted(draft.rows, previous.map(|old| old.rows), new_window.rows),
        ),
    );
    if cols > usize::from(Dim::MAX.get()) || rows > usize::from(Dim::MAX.get()) {
        return Err(format!(
            "{id} needs {cols}x{rows} cells, more than the limit"
        ));
    }
    let built = Window {
        id,
        name,
        vars: Vars::checked(draft.vars)?,
        cols: Cells::clamped(cols),
        rows: Cells::clamped(rows),
        cell_px: draft
            .cell_px
            .or(previous.map_or(new_window.cell_px.map(CellPixels), |old| old.cell_px)),
        zoom: draft.zoom,
        focus,
        tree: fit(tree, cols, rows),
    };
    match built.zoom {
        Some(zoom) if !built.has(zoom) => Err(format!("{zoom} is not in {id}")),
        _ => Ok(built),
    }
}

fn normalize(
    draft: DraftLayout,
    current: &Layout,
    ids: Ids,
    shell: &dyn Fn() -> Option<Name>,
    new_window: Size,
) -> Result<Normalized, String> {
    let live = current.panes();
    let mut claims = Claims {
        current,
        shell,
        shell_name: OnceCell::new(),
        live: &live,
        seen: BTreeSet::new(),
        ids,
        created: vec![],
    };
    let mut session_ids = BTreeSet::new();
    let mut window_ids = BTreeSet::new();
    let mut sessions = vec![];
    for draft in draft.sessions {
        let id = match draft.id {
            Some(id) if current.session(id).and_then(Session::open).is_some() => id,
            Some(id) => return Err(format!("{id} is not a session")),
            None => claims.ids.session()?,
        };
        if !session_ids.insert(id) {
            return Err(format!("{id} is in the layout twice"));
        }
        if draft.windows.is_empty() {
            return Err(format!("{id} needs a window"));
        }
        let mut windows = vec![];
        for draft in draft.windows {
            let id = match draft.id {
                Some(id) if current.window(id).is_some() => id,
                Some(id) => return Err(format!("{id} is not a window")),
                None => claims.ids.window()?,
            };
            if !window_ids.insert(id) {
                return Err(format!("{id} is in the layout twice"));
            }
            windows.push(self::window(
                draft,
                id,
                current.window(id).map(|(_, window)| window),
                new_window,
                &mut claims,
            )?);
        }
        let mut floats = draft
            .floats
            .into_iter()
            .map(|float| {
                Ok(Float {
                    pane: claims.pane(float.pane)?,
                    x: float.x,
                    y: float.y,
                    cols: float.cols,
                    rows: float.rows,
                    cell_px: float.cell_px,
                    z: float.z.unwrap_or(u32::MAX),
                    border: float.border,
                    title: float.title,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        floats.sort_by_key(|float| float.z);
        for (float, z) in floats.iter_mut().zip(0..) {
            float.z = z;
        }
        sessions.push(Session::Open(OpenSession {
            id,
            name: draft.name,
            vars: Vars::checked(draft.vars)?,
            windows,
            floats,
        }));
    }
    if let Some(pane) = live.iter().find(|pane| !claims.seen.contains(pane)) {
        return Err(format!("{pane} is not in the layout"));
    }
    Ok(Normalized {
        layout: Layout { sessions },
        created: claims.created,
        ids: claims.ids,
    })
}

#[cfg(test)]
mod tests {

    use proptest::prelude::*;
    use serde_json::{Value, json};

    use super::*;
    use ko_config::values::AbsPath;
    use ko_wire::protocol::Cwd;

    #[test]
    fn session_floats_survive_window_close_resize_and_promote() {
        let mut document = Document::empty();
        let mut draft = session(vec![
            window(unsized_leaf(new_pane())),
            window(unsized_leaf(new_pane())),
        ]);
        draft["floats"] = json!([
            {"pane": new_pane(), "x": 500, "y": 400, "cols": 300, "rows": 200, "z": 8},
            {"pane": new_pane(), "x": 1, "y": 2, "cols": 20, "rows": 10, "z": 0}
        ]);
        document.put(request(&document, vec![draft]), None).unwrap();
        let floats = first_session(&document).floats.clone();
        assert_eq!(floats.len(), 2);
        let windows: Vec<_> = document.layout().windows().map(|(_, w)| w.id).collect();
        document.resize_window(
            windows[0],
            Cells::new(10).unwrap(),
            Cells::new(5).unwrap(),
            None,
        );
        assert_eq!(first_session(&document).floats, floats);
        document
            .remove(Remove::Window(windows[0]), &|_| None)
            .unwrap();
        assert_eq!(document.layout().windows().count(), 1);
        assert_eq!(first_session(&document).floats, floats);
        let promoted = floats[0].pane;
        document
            .remove(Remove::Window(windows[1]), &|_| None)
            .unwrap();
        let kept = first_window(&document);
        assert_eq!(kept.id, windows[1]);
        assert_eq!(kept.focus, promoted);
        assert_eq!(
            kept.tree,
            Node::Leaf(Leaf {
                pane: promoted,
                cols: kept.cols,
                rows: kept.rows
            })
        );
        let mut remaining = floats[1].clone();
        remaining.z = 0;
        assert_eq!(first_session(&document).floats, vec![remaining]);
    }

    #[test]
    fn publication_reports_only_the_resized_session_and_an_order_only_edit() {
        let mut document = Document::new();
        document.put(ko_wire::protocol::decode(br#"{"revision":0,"layout":{"sessions":[{"name":"a","windows":[{"tree":{"pane":{"new":{}}}}]},{"name":"b","windows":[{"tree":{"pane":{"new":{}}}}]}]}}"#).unwrap(), None).unwrap();
        document.publish(None);
        let first = document.layout().open_sessions().next().unwrap();
        let id = first.id;
        let window = first.windows[0].id;
        assert_eq!(
            document.resize_window(window, Cells::clamped(101), Cells::clamped(31), None),
            Resized::Changed
        );
        let changes = document.publish(None);
        assert_eq!(changes.sessions, BTreeSet::from([id]));
        assert!(!changes.order);
        let before = document.layout().clone();
        let mut draft = DraftLayout::from(&before);
        draft.sessions.reverse();
        document
            .put(
                PutLayout {
                    revision: document.revision(),
                    layout: draft,
                },
                None,
            )
            .unwrap();
        let changes = document.publish(Some(&before));
        assert!(changes.sessions.is_empty());
        assert!(changes.order);
    }

    #[test]
    fn opening_preserves_ids_focus_and_geometry_and_is_a_put_fixed_point() {
        let source = document_of(window(split(
            "h",
            vec![leaf(new_pane(), 40, 24), leaf(new_pane(), 39, 24)],
        )));
        let saved = source.layout().sessions[0].open().unwrap().clone();
        let closed = ClosedSession {
            id: saved.id,
            name: saved.name.clone(),
            windows: saved
                .windows
                .iter()
                .map(|window| window.name.clone())
                .collect(),
        };
        let other = ClosedSession {
            id: SessionId::new(9),
            name: base_name("other").unwrap(),
            windows: vec![],
        };
        let mut restored = Document::restore(vec![closed, other], (9, 1, 2)).unwrap();
        restored.open(saved.clone()).unwrap();
        assert_eq!(
            restored.layout().session(saved.id).unwrap().open(),
            Some(&saved)
        );
        restored.publish(None);
        let before = restored.snapshot();
        restored
            .put(
                PutLayout {
                    revision: before.revision,
                    layout: (&before.layout).into(),
                },
                None,
            )
            .unwrap();
        restored.publish(None);
        assert_eq!(restored.snapshot(), before);
        let mut draft = ko_wire::protocol::DraftLayout::from(restored.layout());
        draft.sessions.insert(
            0,
            ko_wire::protocol::DraftSession::single(
                base_name("new").unwrap(),
                &serde_json::from_value(json!({})).unwrap(),
            ),
        );
        let created = restored
            .put(
                PutLayout {
                    revision: restored.revision(),
                    layout: draft,
                },
                None,
            )
            .unwrap();
        assert_eq!(created[0].0, PaneId::new(3));
        assert_eq!(
            restored
                .layout()
                .sessions
                .iter()
                .map(Session::id)
                .collect::<Vec<_>>(),
            vec![SessionId::new(10), saved.id, SessionId::new(9)]
        );
    }

    #[test]
    fn deleting_a_closed_session_has_no_panes() {
        let closed = ClosedSession {
            id: SessionId::new(9),
            name: base_name("closed").unwrap(),
            windows: vec![],
        };
        let mut document = Document::restore(vec![closed], (9, 0, 0)).unwrap();
        assert!(
            document
                .remove(Remove::Session(SessionId::new(9)), &|_| None)
                .unwrap()
                .panes
                .is_empty()
        );
        assert!(document.layout().sessions.is_empty());
        assert!(Document::restore(vec![], (u64::MAX, 0, 0)).is_err());
    }

    #[test]
    fn session_float_cannot_zoom_or_duplicate_a_leaf() {
        let mut document = document_of(window(unsized_leaf(new_pane())));
        let mut draft = session(vec![window(unsized_leaf(json!("pane_1")))]);
        draft["floats"] = json!([{"pane":"pane_1","x":0,"y":0,"cols":200,"rows":100}]);
        assert_eq!(
            invalid(&mut document, vec![draft]),
            "pane_1 is in the layout twice"
        );
        let mut draft = session(vec![window(unsized_leaf(json!("pane_1")))]);
        draft["floats"] = json!([{"pane":new_pane(),"x":0,"y":0,"cols":200,"rows":100}]);
        draft["windows"][0]["zoom"] = json!("pane_2");
        assert!(invalid(&mut document, vec![draft]).contains("is not in"));
    }

    fn new_pane() -> Value {
        json!({"new": {}})
    }

    fn leaf(pane: Value, cols: u16, rows: u16) -> Value {
        json!({"pane": pane, "cols": cols, "rows": rows})
    }

    fn unsized_leaf(pane: Value) -> Value {
        json!({"pane": pane})
    }

    fn split(axis: &str, children: Vec<Value>) -> Value {
        json!({"split": axis, "children": children})
    }

    fn window(tree: Value) -> Value {
        json!({"name": "w", "tree": tree})
    }

    fn session(windows: Vec<Value>) -> Value {
        json!({"name":"s", "windows":windows, "floats":[]})
    }

    fn first_session(document: &Document) -> &OpenSession {
        document.layout().open_sessions().next().unwrap()
    }

    fn request(document: &Document, sessions: Vec<Value>) -> PutLayout {
        serde_json::from_value(json!({
            "revision": document.snapshot().revision,
            "layout": {"sessions": sessions},
        }))
        .unwrap()
    }

    fn document_of(window: Value) -> Document {
        document(session(vec![window]))
    }

    fn document(session: Value) -> Document {
        let mut document = Document::empty();
        document
            .put(request(&document, vec![session]), None)
            .unwrap();
        document.publish(None);
        document
    }

    fn edit(
        document: &mut Document,
        tree: Value,
    ) -> Result<Vec<(PaneId, CreatePane, Vars)>, PutError> {
        let mut edited = window(tree);
        edited["id"] = json!("window_1");
        let mut named = session(vec![edited]);
        named["id"] = json!("session_1");
        let created = document.put(request(document, vec![named]), None)?;
        document.publish(None);
        Ok(created)
    }

    fn first_window(document: &Document) -> Window {
        document.snapshot().layout.sessions[0]
            .open()
            .unwrap()
            .windows[0]
            .clone()
    }

    fn shape(node: &Node<Leaf>) -> String {
        match node {
            Node::Leaf(leaf) => format!(
                "{}:{}x{}",
                leaf.pane.to_string().trim_start_matches("pane_"),
                leaf.cols.get(),
                leaf.rows.get()
            ),
            Node::Split { split, children } => format!(
                "{}[{}]",
                match split {
                    Axis::Horizontal => "h",
                    Axis::Vertical => "v",
                },
                children.iter().map(shape).collect::<Vec<_>>().join(" ")
            ),
        }
    }

    fn tree_shape(document: &Document) -> String {
        shape(&first_window(document).tree)
    }

    fn invalid(document: &mut Document, sessions: Vec<Value>) -> String {
        match document.put(request(document, sessions), None) {
            Err(PutError::Invalid(message)) => message,
            other => panic!("expected invalid, got {other:?}"),
        }
    }

    fn dims(node: &Node<Leaf>) -> (usize, usize) {
        match node {
            Node::Leaf(leaf) => (usize::from(leaf.cols.get()), usize::from(leaf.rows.get())),
            Node::Split { split, children } => {
                assert!(children.len() >= 2);
                let sizes: Vec<_> = children.iter().map(dims).collect();
                let count = sizes.len() - 1;
                match split {
                    Axis::Horizontal => {
                        assert!(sizes.iter().all(|size| size.1 == sizes[0].1));
                        (
                            sizes.iter().map(|size| size.0).sum::<usize>() + count,
                            sizes[0].1,
                        )
                    }
                    Axis::Vertical => {
                        assert!(sizes.iter().all(|size| size.0 == sizes[0].0));
                        (
                            sizes[0].0,
                            sizes.iter().map(|size| size.1).sum::<usize>() + count,
                        )
                    }
                }
            }
        }
    }

    fn check(layout: &Layout) {
        let mut seen = BTreeSet::new();
        for window in layout.open_sessions().flat_map(|session| &session.windows) {
            assert_eq!(
                dims(&window.tree),
                (
                    usize::from(window.cols.get()),
                    usize::from(window.rows.get())
                )
            );
            let panes = window.panes();
            assert!(panes.iter().all(|pane| seen.insert(*pane)));
            assert!(window.zoom.is_none_or(|zoom| panes.contains(&zoom)));
        }
        for session in layout.open_sessions() {
            for (z, float) in session.floats.iter().enumerate() {
                assert!(seen.insert(float.pane));
                assert_eq!(usize::try_from(float.z).unwrap(), z);
            }
        }
    }

    #[test]
    fn recorded_trees_come_back_unchanged() {
        let recorded = [
            (
                split(
                    "h",
                    vec![leaf(new_pane(), 40, 24), leaf(new_pane(), 39, 24)],
                ),
                (80, 24),
                "h[1:40x24 2:39x24]",
            ),
            (
                split(
                    "v",
                    vec![leaf(new_pane(), 80, 12), leaf(new_pane(), 80, 11)],
                ),
                (80, 24),
                "v[1:80x12 2:80x11]",
            ),
            (
                split(
                    "v",
                    vec![
                        split(
                            "h",
                            vec![leaf(new_pane(), 20, 20), leaf(new_pane(), 179, 20)],
                        ),
                        leaf(new_pane(), 200, 59),
                    ],
                ),
                (200, 80),
                "v[h[1:20x20 2:179x20] 3:200x59]",
            ),
        ];
        for (tree, (cols, rows), expected) in recorded {
            let mut tree_window = window(tree);
            tree_window["cols"] = json!(cols);
            tree_window["rows"] = json!(rows);
            let mut document = document_of(tree_window);
            assert_eq!(tree_shape(&document), expected);
            let before = document.snapshot();
            document
                .put(
                    serde_json::from_value(json!({
                        "revision": before.revision,
                        "layout": before.layout,
                    }))
                    .unwrap(),
                    None,
                )
                .unwrap();
            assert_eq!(document.snapshot(), before);
        }
    }

    #[test]
    fn a_recorded_float_keeps_its_place_above_a_split() {
        let mut floating = session(vec![window(split(
            "v",
            vec![leaf(new_pane(), 80, 12), leaf(new_pane(), 80, 11)],
        ))]);
        floating["floats"] = json!([{"pane": new_pane(), "x": 6, "y": 4, "cols": 28, "rows": 8}]);
        let document = document(floating);
        let window = first_window(&document);
        assert_eq!(shape(&window.tree), "v[1:80x12 2:80x11]");
        assert_eq!(
            serde_json::to_value(&first_session(&document).floats).unwrap(),
            json!([{"pane": "pane_3", "x": 6, "y": 4, "cols": 28, "rows": 8, "z": 0,
                    "border": false, "title": ""}])
        );
    }

    #[test]
    fn a_new_leaf_beside_an_old_one_takes_half() {
        let old = || leaf(json!("pane_1"), 80, 24);
        for (children, expected) in [
            (vec![old(), unsized_leaf(new_pane())], "h[1:40x24 2:39x24]"),
            (vec![unsized_leaf(new_pane()), old()], "h[2:39x24 1:40x24]"),
        ] {
            let mut document = document_of(window(unsized_leaf(new_pane())));
            assert_eq!(tree_shape(&document), "1:80x24");
            edit(&mut document, split("h", children)).unwrap();
            assert_eq!(tree_shape(&document), expected);
        }
        let mut document = document_of(window(unsized_leaf(new_pane())));
        let nested = split(
            "v",
            vec![
                old(),
                split(
                    "h",
                    vec![unsized_leaf(new_pane()), unsized_leaf(new_pane())],
                ),
            ],
        );
        edit(&mut document, nested).unwrap();
        assert_eq!(tree_shape(&document), "v[1:80x12 h[2:40x11 3:39x11]]");
    }

    #[test]
    fn ids_are_minted_in_document_order() {
        let mut document = document_of(window(unsized_leaf(new_pane())));
        let created = edit(
            &mut document,
            split(
                "h",
                vec![
                    leaf(json!("pane_1"), 80, 24),
                    unsized_leaf(json!({"new": {"cwd": "/tmp"}})),
                ],
            ),
        )
        .unwrap();
        assert_eq!(
            created
                .iter()
                .map(|(pane, ..)| pane.to_string())
                .collect::<Vec<_>>(),
            ["pane_2"]
        );
        assert_eq!(
            created[0].1.cwd,
            Some(Cwd::Path(AbsPath::try_from("/tmp".to_owned()).unwrap()))
        );
    }

    #[test]
    fn children_without_sizes_share_equally_and_the_first_take_the_remainder() {
        let three = |cols: u16| {
            let mut tree_window = window(split(
                "h",
                (0..3).map(|_| unsized_leaf(new_pane())).collect(),
            ));
            tree_window["cols"] = json!(cols);
            document_of(tree_window)
        };
        assert_eq!(tree_shape(&three(80)), "h[1:26x24 2:26x24 3:26x24]");
        assert_eq!(tree_shape(&three(81)), "h[1:27x24 2:26x24 3:26x24]");
    }

    #[test]
    fn sizes_that_do_not_fit_scale_proportionally_without_the_dividers() {
        let mut tree_window = window(split(
            "h",
            vec![leaf(new_pane(), 40, 24), leaf(new_pane(), 39, 24)],
        ));
        tree_window["cols"] = json!(100);
        tree_window["rows"] = json!(30);
        assert_eq!(tree_shape(&document_of(tree_window)), "h[1:50x30 2:49x30]");
        let mut tree_window = window(split(
            "h",
            vec![leaf(new_pane(), 60, 24), leaf(new_pane(), 20, 24)],
        ));
        tree_window["cols"] = json!(40);
        assert_eq!(tree_shape(&document_of(tree_window)), "h[1:29x24 2:10x24]");
    }

    #[test]
    fn a_window_grows_to_hold_one_cell_per_pane() {
        let mut tree_window = window(split(
            "h",
            (0..4).map(|_| unsized_leaf(new_pane())).collect(),
        ));
        tree_window["cols"] = json!(3);
        let document = document_of(tree_window);
        assert_eq!(tree_shape(&document), "h[1:1x24 2:1x24 3:1x24 4:1x24]");
        assert_eq!(first_window(&document).cols.get(), 7);
    }

    #[test]
    fn session_floats_keep_geometry_and_are_ordered_by_z() {
        let mut draft = session(vec![window(unsized_leaf(new_pane()))]);
        draft["floats"] = json!([
            {"pane": new_pane(), "x":70, "y":20, "cols":300, "rows":40, "z":9},
            {"pane": new_pane(), "x":0, "y":0, "cols":200, "rows":200, "z":2, "border":true, "title":"t"}
        ]);
        let mut document = Document::empty();
        document.put(request(&document, vec![draft]), None).unwrap();
        let floats = &first_session(&document).floats;
        assert_eq!(
            (
                floats[0].pane,
                floats[0].x,
                floats[0].y,
                floats[0].cols.get(),
                floats[0].rows.get(),
                floats[0].z
            ),
            (PaneId::new(3), 0, 0, 200, 200, 0)
        );
        assert_eq!(
            (
                floats[1].pane,
                floats[1].x,
                floats[1].y,
                floats[1].cols.get(),
                floats[1].rows.get(),
                floats[1].z
            ),
            (PaneId::new(2), 70, 20, 300, 40, 1)
        );
    }

    #[test]
    fn a_broken_structure_is_refused_and_changes_nothing() {
        let mut document = document_of(window(split(
            "h",
            vec![unsized_leaf(new_pane()), unsized_leaf(new_pane())],
        )));
        let before = document.snapshot();
        let with_ids = |tree: Value| {
            let mut edited = window(tree);
            edited["id"] = json!("window_1");
            let mut named = session(vec![edited]);
            named["id"] = json!("session_1");
            vec![named]
        };
        let bare = |pane: &str| unsized_leaf(json!(pane));
        let cases = [
            (with_ids(bare("pane_1")), "pane_2 is not in the layout"),
            (
                with_ids(split(
                    "h",
                    vec![bare("pane_1"), bare("pane_1"), bare("pane_2")],
                )),
                "pane_1 is in the layout twice",
            ),
            (
                with_ids(split("h", vec![bare("pane_1"), bare("pane_9")])),
                "pane_9 is not a live pane",
            ),
            (with_ids(split("h", vec![])), "a split needs a child"),
            (vec![json!({"name": "s", "windows": []})], "needs a window"),
        ];
        for (sessions, message) in cases {
            assert!(
                invalid(&mut document, sessions.clone()).contains(message),
                "{sessions:?}"
            );
        }
        let mut stray = with_ids(split("h", vec![bare("pane_1"), bare("pane_2")]));
        stray[0]["windows"][0]["id"] = json!("window_9");
        assert_eq!(
            invalid(&mut document, stray.clone()),
            "window_9 is not a window"
        );
        stray[0]["windows"][0]["id"] = json!("window_1");
        stray[0]["windows"][0]["zoom"] = json!("pane_7");
        assert_eq!(
            invalid(&mut document, stray.clone()),
            "pane_7 is not in window_1"
        );
        stray[0]["windows"][0]["zoom"] = Value::Null;
        stray[0]["id"] = json!("session_8");
        assert_eq!(invalid(&mut document, stray), "session_8 is not a session");
        assert_eq!(document.snapshot(), before);
    }

    #[test]
    fn a_window_too_big_is_refused() {
        let mut document = Document::empty();
        let wide = split("h", (0..2100).map(|_| unsized_leaf(new_pane())).collect());
        assert!(
            invalid(&mut document, vec![session(vec![window(wide)])])
                .contains("more than the limit")
        );
        assert_eq!(document.snapshot().layout.sessions.len(), 0);
    }

    #[test]
    fn names_and_sizes_are_checked_when_the_body_decodes() {
        let body = |name: &str, cols: u16| {
            json!({"revision": 0, "layout": {"sessions": [{"name": name, "windows": [
                {"name": "w", "cols": cols, "tree": {"pane": {"new": {}}}}]}]}})
            .to_string()
        };
        assert!(ko_wire::protocol::decode::<PutLayout>(body("ok", 80).as_bytes()).is_ok());
        for bad in [
            body("a\nb", 80),
            body(&"x".repeat(257), 80),
            body("ok", 0),
            body("ok", 4097),
        ] {
            assert!(
                ko_wire::protocol::decode::<PutLayout>(bad.as_bytes()).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_rollback_keeps_the_ids_that_were_handed_out() {
        let mut document = document_of(window(unsized_leaf(new_pane())));
        let before = document.clone();
        let created = edit(
            &mut document,
            split(
                "h",
                vec![leaf(json!("pane_1"), 80, 24), unsized_leaf(new_pane())],
            ),
        )
        .unwrap();
        assert_eq!(created[0].0.to_string(), "pane_2");
        document.rollback(before);
        assert_eq!(document.revision(), Revision::FIRST.next());
        assert!(!document.unpublished());
        assert_eq!(tree_shape(&document), "1:80x24");
        let created = edit(
            &mut document,
            split(
                "h",
                vec![leaf(json!("pane_1"), 80, 24), unsized_leaf(new_pane())],
            ),
        )
        .unwrap();
        assert_eq!(created[0].0.to_string(), "pane_3");
    }

    #[test]
    fn a_stale_revision_is_refused_and_an_unchanged_document_keeps_its_revision() {
        let mut document = document_of(window(unsized_leaf(new_pane())));
        let first = document.snapshot().revision;
        let stale = request(&document, vec![]);
        assert_eq!(
            document.put(
                PutLayout {
                    revision: Revision::FIRST,
                    ..stale
                },
                None
            ),
            Err(PutError::Stale)
        );
        let again = json!({"revision": first, "layout": document.snapshot().layout});
        document
            .put(serde_json::from_value(again).unwrap(), None)
            .unwrap();
        assert_eq!(document.snapshot().revision, first);
        edit(
            &mut document,
            split(
                "h",
                vec![leaf(json!("pane_1"), 80, 24), unsized_leaf(new_pane())],
            ),
        )
        .unwrap();
        assert_eq!(document.snapshot().revision, first.next());
    }

    #[test]
    fn removing_a_pane_gives_its_cells_to_the_sibling_and_collapses_the_split() {
        let mut tree_window = window(split(
            "v",
            vec![
                split(
                    "h",
                    vec![leaf(new_pane(), 20, 20), leaf(new_pane(), 179, 20)],
                ),
                leaf(new_pane(), 200, 59),
            ],
        ));
        tree_window["cols"] = json!(200);
        tree_window["rows"] = json!(80);
        let mut document = document_of(tree_window);
        let revision = document.snapshot().revision;
        assert!(
            document
                .remove(crate::layout::Remove::Pane(PaneId::new(1)), &|_| None)
                .is_some()
        );
        assert_eq!(tree_shape(&document), "v[2:200x20 3:200x59]");
        assert_eq!(document.snapshot().revision, revision);
        document.publish(None);
        assert_eq!(document.snapshot().revision, revision.next());
        assert!(
            document
                .remove(crate::layout::Remove::Pane(PaneId::new(1)), &|_| None)
                .is_none()
        );
        assert!(
            document
                .remove(crate::layout::Remove::Pane(PaneId::new(3)), &|_| None)
                .is_some()
        );
        assert_eq!(tree_shape(&document), "2:200x80");
        assert!(
            document
                .remove(crate::layout::Remove::Pane(PaneId::new(2)), &|_| None)
                .is_some()
        );
        assert_eq!(document.snapshot().layout.sessions, vec![]);
    }

    #[test]
    fn a_neighbour_that_is_a_split_takes_the_cells_on_its_own_axis() {
        let mut tree_window = window(split(
            "h",
            vec![
                leaf(new_pane(), 10, 24),
                split(
                    "v",
                    vec![leaf(new_pane(), 69, 12), leaf(new_pane(), 69, 11)],
                ),
            ],
        ));
        tree_window["cols"] = json!(80);
        let mut document = document_of(tree_window);
        document.remove(crate::layout::Remove::Pane(PaneId::new(1)), &|_| None);
        assert_eq!(tree_shape(&document), "v[2:80x12 3:80x11]");
        let mut tree_window = window(split(
            "h",
            vec![
                split(
                    "h",
                    vec![leaf(new_pane(), 10, 24), leaf(new_pane(), 10, 24)],
                ),
                leaf(new_pane(), 58, 24),
            ],
        ));
        tree_window["cols"] = json!(80);
        let mut document = document_of(tree_window);
        document.remove(crate::layout::Remove::Pane(PaneId::new(3)), &|_| None);
        assert_eq!(tree_shape(&document), "h[1:40x24 2:39x24]");
    }

    #[test]
    fn removing_a_float_or_the_last_tiled_pane_keeps_the_rest_of_the_window() {
        let mut draft = session(vec![window(unsized_leaf(new_pane()))]);
        draft["floats"] = json!([{"pane": new_pane(), "x":0,"y":0,"cols":40,"rows":12}, {"pane": new_pane(), "x":0,"y":0,"cols":40,"rows":12,"z": 5}]);
        let mut document = document(draft);
        assert!(
            document
                .remove(crate::layout::Remove::Pane(PaneId::new(2)), &|_| None)
                .is_some()
        );
        assert_eq!(first_session(&document).floats.len(), 1);
        assert!(
            document
                .remove(crate::layout::Remove::Pane(PaneId::new(1)), &|_| None)
                .is_some()
        );
        let window = first_window(&document);
        assert_eq!(shape(&window.tree), "3:80x24");
        assert_eq!(first_session(&document).floats, vec![]);
    }

    #[test]
    fn removing_the_zoomed_pane_ends_the_zoom_and_the_last_window_takes_its_session() {
        let mut first = window(split(
            "h",
            vec![unsized_leaf(new_pane()), unsized_leaf(new_pane())],
        ));
        first["zoom"] = json!("pane_1");
        let mut document = Document::empty();
        document
            .put(
                request(
                    &document,
                    vec![session(vec![first, window(unsized_leaf(new_pane()))])],
                ),
                None,
            )
            .unwrap();
        document.remove(crate::layout::Remove::Pane(PaneId::new(1)), &|_| None);
        assert_eq!(first_window(&document).zoom, None);
        document.remove(crate::layout::Remove::Pane(PaneId::new(2)), &|_| None);
        let remaining = &document.layout().sessions[0].open().unwrap().windows;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id.to_string(), "window_2");
    }

    #[test]
    fn window_resize_matches_tmux_cell_order() {
        let pair = split(
            "h",
            vec![leaf(new_pane(), 40, 24), leaf(new_pane(), 39, 24)],
        );
        let triple = split(
            "h",
            vec![
                leaf(new_pane(), 10, 24),
                leaf(new_pane(), 20, 24),
                leaf(new_pane(), 30, 24),
            ],
        );
        let small = split(
            "h",
            vec![
                leaf(new_pane(), 1, 24),
                leaf(new_pane(), 5, 24),
                leaf(new_pane(), 9, 24),
            ],
        );
        let nested = split(
            "h",
            vec![
                split(
                    "h",
                    vec![leaf(new_pane(), 10, 24), leaf(new_pane(), 10, 24)],
                ),
                leaf(new_pane(), 20, 24),
            ],
        );
        let crossed = split(
            "h",
            vec![
                split(
                    "v",
                    vec![leaf(new_pane(), 10, 10), leaf(new_pane(), 10, 13)],
                ),
                leaf(new_pane(), 20, 24),
            ],
        );
        let clamped = split(
            "h",
            vec![
                split("v", vec![leaf(new_pane(), 10, 1), leaf(new_pane(), 10, 22)]),
                leaf(new_pane(), 20, 24),
            ],
        );
        let cases = [
            (&pair, 80, 81, 24, "h[1:41x24 2:39x24]"),
            (&pair, 80, 79, 24, "h[1:39x24 2:39x24]"),
            (&pair, 80, 85, 24, "h[1:43x24 2:41x24]"),
            (&triple, 62, 67, 24, "h[1:12x24 2:22x24 3:31x24]"),
            (&triple, 62, 57, 24, "h[1:8x24 2:18x24 3:29x24]"),
            (&small, 17, 10, 24, "h[1:1x24 2:1x24 3:6x24]"),
            (&small, 17, 1, 1, "h[1:1x1 2:1x1 3:1x1]"),
            (&nested, 42, 46, 24, "h[h[1:12x24 2:10x24] 3:22x24]"),
            (&nested, 42, 38, 24, "h[h[1:8x24 2:10x24] 3:18x24]"),
            (&crossed, 31, 36, 27, "h[v[1:13x12 2:13x14] 3:22x27]"),
            (&clamped, 31, 26, 20, "h[v[1:7x1 2:7x18] 3:18x20]"),
        ];
        for (tree, initial_cols, cols, rows, expected) in cases {
            let mut initial = window(tree.clone());
            initial["cols"] = json!(initial_cols);
            initial["rows"] = json!(24);
            let mut document = document_of(initial);
            document.resize_window(
                WindowId::new(1),
                Cells::new(cols).unwrap(),
                Cells::new(rows).unwrap(),
                None,
            );
            assert_eq!(tree_shape(&document), expected);
        }
        for (tree, cols) in [(pair, 80), (nested, 42)] {
            let mut initial = window(tree);
            initial["cols"] = json!(cols);
            initial["rows"] = json!(24);
            let mut document = document_of(initial);
            let before = tree_shape(&document);
            document.resize_window(
                WindowId::new(1),
                Cells::new(cols + 5).unwrap(),
                Cells::new(24).unwrap(),
                None,
            );
            document.resize_window(
                WindowId::new(1),
                Cells::new(cols).unwrap(),
                Cells::new(24).unwrap(),
                None,
            );
            assert_eq!(tree_shape(&document), before);
        }
    }

    #[test]
    fn removing_a_pane_distributes_freed_cells_through_nested_splits_in_order() {
        let mut initial = window(split(
            "h",
            vec![
                leaf(new_pane(), 3, 24),
                split(
                    "h",
                    vec![
                        split(
                            "h",
                            vec![leaf(new_pane(), 10, 24), leaf(new_pane(), 10, 24)],
                        ),
                        leaf(new_pane(), 20, 24),
                    ],
                ),
            ],
        ));
        initial["cols"] = json!(46);
        let mut document = document_of(initial);
        document.remove(crate::layout::Remove::Pane(PaneId::new(1)), &|_| None);
        assert_eq!(tree_shape(&document), "h[h[2:12x24 3:10x24] 4:22x24]");
    }

    #[test]
    fn resizing_distributes_cells_and_keeps_floats_and_pixels() {
        let tree_window = window(split(
            "h",
            vec![leaf(new_pane(), 40, 24), leaf(new_pane(), 39, 24)],
        ));
        let mut draft = session(vec![tree_window]);
        draft["floats"] = json!([{"pane": new_pane(), "x": 60, "y": 10, "cols": 20, "rows": 10}]);
        let mut document = document(draft);
        let pixels = CellPixels(ko_pane_wire::frame::CellPx::DEFAULT);
        let size = |count| Cells::new(count).unwrap();
        assert_eq!(
            document.resize_window(WindowId::new(1), size(100), size(30), Some(pixels)),
            Resized::Changed
        );
        let resized = first_window(&document);
        assert_eq!(shape(&resized.tree), "h[1:50x30 2:49x30]");
        assert_eq!(
            (
                first_session(&document).floats[0].x,
                first_session(&document).floats[0].y
            ),
            (60, 10)
        );
        assert_eq!(resized.cell_px, Some(pixels));
        assert_eq!(
            document.resize_window(WindowId::new(1), size(30), size(8), None),
            Resized::Changed
        );
        let resized = first_window(&document);
        assert_eq!(shape(&resized.tree), "h[1:15x8 2:14x8]");
        assert_eq!(
            (
                first_session(&document).floats[0].x,
                first_session(&document).floats[0].y,
                first_session(&document).floats[0].cols.get()
            ),
            (60, 10, 20)
        );
        assert_eq!(resized.cell_px, Some(pixels));
        assert_eq!(
            document.resize_window(WindowId::new(9), size(30), size(8), None),
            Resized::Unknown
        );
        assert_eq!(
            document.resize_window(WindowId::new(1), size(30), size(8), None),
            Resized::Same
        );
    }

    fn two_sessions() -> Document {
        let mut document = Document::empty();
        document
            .put(
                request(
                    &document,
                    vec![
                        session(vec![
                            window(split(
                                "h",
                                vec![unsized_leaf(new_pane()), unsized_leaf(new_pane())],
                            )),
                            window(unsized_leaf(new_pane())),
                        ]),
                        session(vec![window(unsized_leaf(new_pane()))]),
                    ],
                ),
                None,
            )
            .unwrap();
        document.publish(None);
        document
    }

    #[test]
    fn deleting_a_window_or_a_session_is_one_change_that_returns_its_panes() {
        let mut document = two_sessions();
        let revision = document.revision();
        assert_eq!(
            document
                .remove(crate::layout::Remove::Window(WindowId::new(9)), &|_| None)
                .map(|removed| removed.panes),
            None
        );
        assert_eq!(
            document
                .remove(crate::layout::Remove::Session(SessionId::new(9)), &|_| None)
                .map(|removed| removed.panes),
            None
        );
        assert_eq!(document.revision(), revision);
        assert_eq!(
            document
                .remove(crate::layout::Remove::Window(WindowId::new(1)), &|_| None)
                .map(|removed| removed.panes),
            Some(vec![PaneId::new(1), PaneId::new(2)])
        );
        document.publish(None);
        assert_eq!(document.revision(), revision.next());
        assert_eq!(
            document.layout().sessions[0].open().unwrap().windows.len(),
            1
        );
        assert_eq!(
            document
                .remove(crate::layout::Remove::Window(WindowId::new(3)), &|_| None)
                .map(|removed| removed.panes),
            Some(vec![PaneId::new(4)])
        );
        document.publish(None);
        assert_eq!(document.revision(), revision.next().next());
        assert_eq!(document.layout().sessions.len(), 1);
        assert_eq!(
            document
                .remove(crate::layout::Remove::Window(WindowId::new(2)), &|_| None)
                .map(|removed| removed.panes),
            Some(vec![PaneId::new(3)])
        );
        assert_eq!(document.layout().sessions, vec![]);
        let mut document = two_sessions();
        assert_eq!(
            document
                .remove(crate::layout::Remove::Session(SessionId::new(1)), &|_| None)
                .map(|removed| removed.panes),
            Some(vec![PaneId::new(1), PaneId::new(2), PaneId::new(3)])
        );
        assert_eq!(document.layout().sessions.len(), 1);
        assert_eq!(document.layout().sessions[0].id(), SessionId::new(2));
    }

    #[test]
    fn deleting_a_window_removes_its_children_in_other_sessions_first() {
        let mut document = two_sessions();
        let parent = |id: PaneId| match id.number() {
            2 => Some(PaneId::new(1)),
            4 => Some(PaneId::new(2)),
            _ => None,
        };
        let result = document
            .remove(Remove::Window(WindowId::new(1)), &parent)
            .unwrap();
        assert_eq!(
            result
                .panes
                .into_iter()
                .map(PaneId::number)
                .collect::<Vec<_>>(),
            [4, 2, 1]
        );
        assert_eq!(
            document.layout().panes(),
            [PaneId::new(3)].into_iter().collect()
        );
        assert_eq!(document.layout().sessions.len(), 1);
    }

    #[test]
    fn a_window_is_focused_on_the_first_pane_until_a_focus_is_noted_and_a_put_cannot_change_it() {
        let mut document = two_sessions();
        let window = WindowId::new(1);
        let focus = |document: &Document| document.layout().window(window).unwrap().1.focus;
        assert_eq!(focus(&document), PaneId::new(1));
        let revision = document.revision();
        assert!(!document.focus(window, PaneId::new(1)));
        assert!(!document.focus(window, PaneId::new(3)));
        assert_eq!(document.revision(), revision);
        assert!(document.focus(window, PaneId::new(2)));
        assert_eq!(focus(&document), PaneId::new(2));
        assert!(!document.unpublished());
        assert_eq!(document.revision(), revision);

        let mut sent = serde_json::to_value(document.snapshot()).unwrap();
        sent["layout"]["sessions"][0]["windows"][0]["focus"] = json!("pane_1");
        sent["layout"]["sessions"][0]["windows"][1]["focus"] = json!("pane_99");
        document
            .put(serde_json::from_value(sent).unwrap(), None)
            .unwrap();
        assert_eq!(focus(&document), PaneId::new(2));
        assert!(!document.unpublished());
        assert_eq!(document.revision(), revision);
    }

    #[test]
    fn the_focus_passes_to_the_next_pane_in_order_when_its_pane_goes() {
        let source = document_of(window(split(
            "h",
            vec![
                unsized_leaf(new_pane()),
                unsized_leaf(new_pane()),
                unsized_leaf(new_pane()),
            ],
        )));
        for (focused, gone, expected) in [(2, 2, 3), (3, 3, 2), (1, 1, 2), (2, 3, 2)] {
            let mut document = source.clone();
            document.focus(WindowId::new(1), PaneId::new(focused));
            document.remove(crate::layout::Remove::Pane(PaneId::new(gone)), &|_| None);
            assert_eq!(
                first_window(&document).focus,
                PaneId::new(expected),
                "{focused} {gone}"
            );
        }
    }

    #[test]
    fn the_focus_of_a_pane_moved_out_of_its_window_falls_to_a_pane_that_stays() {
        let mut document = two_sessions();
        document.focus(WindowId::new(1), PaneId::new(2));
        let mut moved = serde_json::to_value(document.snapshot()).unwrap();
        let tree = moved["layout"]["sessions"][0]["windows"][1]["tree"].take();
        moved["layout"]["sessions"][0]["windows"][1]["tree"] =
            split("h", vec![tree, unsized_leaf(json!("pane_2"))]);
        moved["layout"]["sessions"][0]["windows"][0]["tree"] = unsized_leaf(json!("pane_1"));
        document
            .put(serde_json::from_value(moved).unwrap(), None)
            .unwrap();
        let windows = &document.layout().sessions[0].open().unwrap().windows;
        assert_eq!(windows[0].focus, PaneId::new(1));
        assert_eq!(windows[1].focus, PaneId::new(3));
    }

    #[test]
    fn a_new_window_without_a_name_takes_its_first_panes_program_and_an_old_one_keeps_its_name() {
        let named = |command: Value| {
            let pane = json!({"new": {"command": command}});
            json!({"tree": split("h", vec![json!({"pane": pane}), unsized_leaf(new_pane())])})
        };
        let argv = |words: &[&str]| json!({"type": "argv", "argv": words});
        let mut document = Document::empty();
        let created = json!({"name": "s", "windows": [
            named(argv(&["/usr/bin/vim", "a"])),
            named(json!({"type": "shell", "command": "ls -l | wc"})),
            {"tree": unsized_leaf(new_pane())},
            named(argv(&["/"])),
            {"name": "given", "tree": unsized_leaf(new_pane())},
        ]});
        document
            .put(request(&document, vec![created]), None)
            .unwrap();
        let names = |document: &Document| -> Vec<String> {
            document.layout().sessions[0]
                .open()
                .unwrap()
                .windows
                .iter()
                .map(|window| String::from(window.name.clone()))
                .collect()
        };
        let created_names = names(&document);
        assert_eq!(created_names, ["vim", "ls", "sh", "sh", "given"]);

        let mut edited = serde_json::to_value(document.snapshot()).unwrap();
        let windows = edited["layout"]["sessions"][0]["windows"]
            .as_array_mut()
            .unwrap();
        windows[0].as_object_mut().unwrap().remove("name");
        windows[1]["name"] = json!("renamed");
        windows[4]["name"] = json!("given");
        document
            .put(serde_json::from_value(edited).unwrap(), None)
            .unwrap();
        let renamed_names = names(&document);
        assert_eq!(renamed_names, ["vim", "renamed", "sh", "sh", "given"]);

        let mut moved = serde_json::to_value(document.snapshot()).unwrap();
        moved["layout"]["sessions"][0]["windows"]
            .as_array_mut()
            .unwrap()
            .push(json!({"tree": {"pane": "pane_1"}}));
        let first = moved["layout"]["sessions"][0]["windows"][0]["tree"]["children"]
            .as_array_mut()
            .unwrap();
        first.remove(0);
        document
            .put(serde_json::from_value(moved).unwrap(), None)
            .unwrap();
        let windows = &document.layout().sessions[0].open().unwrap().windows;
        assert_eq!(String::from(windows[5].name.clone()), "vim");
    }

    #[derive(Debug, Clone)]
    enum Shape {
        Leaf(Option<(u16, u16)>),
        Split(bool, Vec<Shape>),
    }

    fn shapes() -> impl Strategy<Value = Shape> {
        let leaf = prop::option::of((1u16..120, 1u16..60)).prop_map(Shape::Leaf);
        leaf.prop_recursive(4, 24, 5, |inner| {
            (any::<bool>(), prop::collection::vec(inner, 1..5))
                .prop_map(|(horizontal, children)| Shape::Split(horizontal, children))
        })
    }

    fn tree_json(shape: &Shape) -> Value {
        match shape {
            Shape::Leaf(None) => unsized_leaf(new_pane()),
            Shape::Leaf(Some((cols, rows))) => leaf(new_pane(), *cols, *rows),
            Shape::Split(horizontal, children) => split(
                if *horizontal { "h" } else { "v" },
                children.iter().map(tree_json).collect(),
            ),
        }
    }

    fn windows() -> impl Strategy<Value = Value> {
        let float = (
            0u16..200,
            0u16..80,
            1u16..200,
            1u16..80,
            prop::option::of(0u32..5),
            any::<bool>(),
        )
            .prop_map(|(x, y, cols, rows, z, border)| {
                json!({"pane": new_pane(), "x": x, "y": y, "cols": cols, "rows": rows,
                       "z": z, "border": border})
            });
        (
            shapes(),
            prop::option::of(1u16..200),
            prop::option::of(1u16..80),
            prop::collection::vec(float, 0..4),
        )
            .prop_map(|(shape, cols, rows, floats)| {
                let mut generated = window(tree_json(&shape));
                generated["cols"] = json!(cols);
                generated["rows"] = json!(rows);
                let mut draft = session(vec![generated]);
                draft["floats"] = json!(floats);
                draft
            })
    }

    fn unsize(node: &mut Node<DraftLeaf>) {
        match node {
            Node::Leaf(leaf) => (leaf.cols, leaf.rows) = (None, None),
            Node::Split { children, .. } => children.iter_mut().for_each(unsize),
        }
    }

    fn equalizing(document: &Document) -> PutLayout {
        let mut layout = DraftLayout::from(document.layout());
        for window in layout
            .sessions
            .iter_mut()
            .flat_map(|session| &mut session.windows)
        {
            unsize(&mut window.tree);
        }
        PutLayout {
            revision: document.revision(),
            layout,
        }
    }

    fn pane_count(layout: &Layout) -> usize {
        layout.panes().len()
    }

    proptest! {
            #[test]
            fn any_draft_normalizes_to_a_consistent_document(generated in windows()) {
                let mut document = Document::empty();
                let created = document
                    .put(request(&document, vec![generated]), None)
                    .unwrap();
                let layout = document.snapshot().layout;
                check(&layout);
                prop_assert_eq!(pane_count(&layout), created.len());
                prop_assert_eq!(
                    layout.panes(),
                    created.iter().map(|(pane, ..)| *pane).collect::<BTreeSet<_>>()
                );
            }

            #[test]
            fn a_normalized_document_is_a_fixed_point(generated in windows()) {
                let mut document = document(generated);
                let before = document.snapshot();
                let created = document
                    .put(
                        serde_json::from_value(json!({
                            "revision": before.revision,
                            "layout": before.layout,
                        }))
                        .unwrap(),
                    None,
    )
                    .unwrap();
                prop_assert!(created.is_empty());
                prop_assert_eq!(document.snapshot(), before);
            }

            #[test]
            fn omitting_every_size_equalizes_into_a_consistent_fixed_point(generated in windows()) {
                let mut document = document(generated);
                let before = document.snapshot().layout;
                let created = document.put(equalizing(&document), None).unwrap();
                prop_assert!(created.is_empty());
                let equalized = document.snapshot().layout;
                check(&equalized);
                prop_assert_eq!(equalized.panes(), before.panes());
                let (old, new) = (&before.sessions[0].open().unwrap().windows[0], &equalized.sessions[0].open().unwrap().windows[0]);
                prop_assert_eq!((new.cols, new.rows), (old.cols, old.rows));
                let (mut leaves, mut was) = (vec![], vec![]);
                new.tree.leaves(&mut leaves);
                old.tree.leaves(&mut was);
                prop_assert_eq!(
                    leaves.iter().map(|leaf| leaf.pane).collect::<Vec<_>>(),
                    was.iter().map(|leaf| leaf.pane).collect::<Vec<_>>()
                );
                prop_assert!(leaves.iter().all(|leaf| leaf.cols.get() >= 1 && leaf.rows.get() >= 1));
                let again = document.put(equalizing(&document), None).unwrap();
                prop_assert!(again.is_empty());
                prop_assert_eq!(document.snapshot().layout, equalized);
            }

            #[test]
            fn omitting_the_sizes_of_a_flat_split_shares_its_axis_within_one_cell(
                sizes in prop::collection::vec((1u16..60, 1u16..40), 2..7),
                horizontal in any::<bool>(),
                cols in 1u16..200,
                rows in 1u16..80,
            ) {
                let leaves = sizes.iter().map(|(c, r)| leaf(new_pane(), *c, *r)).collect();
                let mut generated = window(split(if horizontal { "h" } else { "v" }, leaves));
                generated["cols"] = json!(cols);
                generated["rows"] = json!(rows);
                let mut document = document_of(generated);
                document.put(equalizing(&document), None).unwrap();
                let (mut shared, tree) = (vec![], first_window(&document).tree);
                tree.leaves(&mut shared);
                let along: Vec<_> = shared
                    .iter()
                    .map(|leaf| usize::from(if horizontal { leaf.cols } else { leaf.rows }.get()))
                    .collect();
                let (low, high) = (along.iter().min().unwrap(), along.iter().max().unwrap());
                prop_assert!(high - low <= 1, "{along:?}");
            }

            #[test]
            fn scaling_keeps_every_rule_and_returns_from_the_smallest_size(
                generated in windows(),
                cols in 1u16..300,
                rows in 1u16..100,
            ) {
                let mut document = document(generated);
                let start = first_window(&document);
                let size = |count| Cells::new(count).unwrap();
                document.resize_window(start.id, size(cols), size(rows), None);
                check(&document.snapshot().layout);
                document.resize_window(start.id, size(1), size(1), None);
                let smallest = first_window(&document);
                check(&document.snapshot().layout);
                let outer = 1;
                prop_assert_eq!(
                    (usize::from(smallest.cols.get()), usize::from(smallest.rows.get())),
                    (
                        smallest.tree.minimum(Axis::Horizontal).max(outer),
                        smallest.tree.minimum(Axis::Vertical).max(outer)
                    )
                );
                document.resize_window(start.id, start.cols, start.rows, None);
                let back = first_window(&document);
                check(&document.snapshot().layout);
                prop_assert_eq!((back.cols, back.rows), (start.cols, start.rows));
                prop_assert_eq!(back.panes().len(), start.panes().len());
            }

            #[test]
            fn removing_any_pane_leaves_a_consistent_document(
                generated in windows(),
                pick in any::<prop::sample::Index>(),
            ) {
                let mut document = document(generated);
                let before = document.snapshot().layout;
                let panes: Vec<_> = before.panes().into_iter().collect();
                let victim = panes[pick.index(panes.len())];
                prop_assert!(document.remove(crate::layout::Remove::Pane(victim), &|_| None).is_some());
                let after = document.snapshot().layout;
                check(&after);
                let mut expected = before.panes();
                expected.remove(&victim);
                prop_assert_eq!(after.panes(), expected);
                let order = |layout: &Layout| {
                    let mut panes = vec![];
                    if let Some(window) = layout.open_sessions().next().and_then(|session| session.windows.first()) {
                        let mut tiled = vec![];
                        window.tree.leaves(&mut tiled);
                        panes.extend(tiled.into_iter().map(|leaf| leaf.pane));
                    }
                    panes
                };
                let mut tiled = order(&before);
                let promoted = order(&after).len() == 1 && tiled.len() == 1;
                tiled.retain(|pane| *pane != victim);
                if !promoted {
                    prop_assert_eq!(order(&after), tiled);
                }
                if let Some(window) = after.open_sessions().next().and_then(|session| session.windows.first()) {
                    let old = &before.sessions[0].open().unwrap().windows[0];
                    prop_assert_eq!((window.cols, window.rows), (old.cols, old.rows));
                }
            }
        }
}
