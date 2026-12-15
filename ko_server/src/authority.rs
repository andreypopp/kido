use std::collections::BTreeMap;

use ko_wire::ids::PaneId;
use ko_wire::protocol::{Error, ErrorKind, Relation};
use vstd::prelude::*;

verus! {

#[verifier::external_type_specification]
#[allow(dead_code, unreachable_pub)]
pub struct ExRelation(Relation);

#[derive(Debug, Clone, Copy)]
pub(crate) struct Edge {
    pub(crate) parent: Option<u64>,
    pub(crate) session: u64,
}

spec fn parent(m: Map<u64, Edge>, child: u64) -> Option<u64> {
    if m.contains_key(child) && m[child].parent is Some && m.contains_key(m[child].parent->Some_0) {
        m[child].parent
    } else {
        None
    }
}

pub(crate) closed spec fn above(m: Map<u64, Edge>, child: u64, ancestor: u64) -> bool
    decreases child,
{
    match parent(m, child) {
        Some(p) if p < child => p == ancestor || above(m, p, ancestor),
        _ => false,
    }
}

spec fn keys(ids: Seq<(u64, Edge)>) -> Seq<u64> {
    ids.map_values(|pair: (u64, Edge)| pair.0)
}

spec fn valid_ancestry(m: Map<u64, Edge>, child: u64, ids: Seq<(u64, Edge)>) -> bool {
    &&& forall|a: u64| #[trigger] keys(ids).contains(a) <==> above(m, child, a)
    &&& forall|j: int| 0 <= j < ids.len() ==> m.contains_key(#[trigger] ids[j].0) && m[ids[j].0] == ids[j].1
}

fn ancestry(m: &BTreeMap<u64, Edge>, child: u64) -> (ids: Vec<(u64, Edge)>)
    ensures valid_ancestry(m@, child, ids@), forall|a: u64| #[trigger] keys(ids@).contains(a) ==> a < child,
{
    let mut ids = Vec::new();
    let mut at = child;
    let mut edge = m.get(&at);
    loop
        invariant
            at <= child,
            edge is Some <==> m@.contains_key(at),
            edge is Some ==> *edge->Some_0 == m@[at],
            forall|a: u64| #[trigger] keys(ids@).contains(a) ==> a < child,
            forall|a: u64| #[trigger] above(m@, child, a) <==> keys(ids@).contains(a) || above(m@, at, a),
            forall|j: int| 0 <= j < ids@.len() ==> m@.contains_key(#[trigger] ids@[j].0) && m@[ids@[j].0] == ids@[j].1,
        decreases at,
    {
        let next = match edge {
            Some(Edge { parent: Some(p), .. }) if *p < at => (Some(*p), m.get(p)),
            _ => (None, None),
        };
        let (Some(p), Some(found)) = next else {
            assert forall|a: u64| #[trigger] keys(ids@).contains(a) <==> above(m@, child, a) by {
                assert(!above(m@, at, a));
            }
            return ids;
        };
        let ghost prior = ids@;
        ids.push((p, *found));
        assert(keys(ids@) =~= keys(prior).push(p));
        assert forall|a: u64| #[trigger] keys(ids@).contains(a) <==> keys(prior).contains(a) || a == p by {
            vstd::seq_lib::lemma_seq_contains_after_push(keys(prior), p, a);
        }
        assert forall|a: u64| #[trigger] above(m@, child, a) <==> keys(ids@).contains(a) || above(m@, p, a) by {
            assert(above(m@, at, a) <==> a == p || above(m@, p, a));
        }
        at = p;
        edge = Some(found);
    }
}

spec fn peers(m: Map<u64, Edge>, a: u64, b: u64) -> bool {
    m.contains_key(a) && m.contains_key(b) && m[a].session == m[b].session && m[a].parent == m[b].parent
}

spec fn ancestor_peer(m: Map<u64, Edge>, s: u64, r: u64) -> bool {
    exists|a: u64| #[trigger] above(m, s, a) && peers(m, a, r)
}

spec fn eligible(m: Map<u64, Edge>, s: u64, r: u64) -> bool {
    s != r && m.contains_key(s) && m.contains_key(r) && m[s].session == m[r].session
}

pub(crate) closed spec fn scope(m: Map<u64, Edge>, s: u64, r: u64) -> bool {
    eligible(m, s, r) && (m[r].parent == Some(s) || m[s].parent == Some(r)
        || peers(m, s, r) || above(m, s, r) || ancestor_peer(m, s, r))
}

pub(crate) closed spec fn relationship(m: Map<u64, Edge>, s: u64, r: u64) -> Option<Relation> {
    if !eligible(m, s, r) { None }
    else if m[r].parent == Some(s) { Some(Relation::Parent) }
    else if m[s].parent == Some(r) { Some(Relation::Child) }
    else if peers(m, s, r) { Some(Relation::Sibling) }
    else if above(m, s, r) { Some(Relation::Descendant) }
    else if ancestor_peer(m, s, r) { Some(Relation::SiblingDescendant) }
    else { None }
}

pub(crate) fn relation(m: &BTreeMap<u64, Edge>, s: u64, r: u64) -> (out: Option<Relation>)
    ensures out == relationship(m@, s, r), out.is_some() <==> scope(m@, s, r),
{
    relation_with_ancestry(m, s, r, &ancestry(m, s))
}

fn relation_with_ancestry(
    m: &BTreeMap<u64, Edge>, s: u64, r: u64, ids: &[(u64, Edge)],
) -> (out: Option<Relation>)
    requires valid_ancestry(m@, s, ids@),
    ensures out == relationship(m@, s, r), out.is_some() <==> scope(m@, s, r),
{
    let (Some(from), Some(to)) = (m.get(&s), m.get(&r)) else { return None; };
    if s == r || from.session != to.session { return None; }
    if to.parent == Some(s) { return Some(Relation::Parent); }
    if from.parent == Some(r) { return Some(Relation::Child); }
    if from.parent == to.parent { return Some(Relation::Sibling); }
    let mut sibling = false;
    let mut i = 0;
    while i < ids.len()
        invariant
            i <= ids@.len(), eligible(m@, s, r), *to == m@[r],
            m@[r].parent != Some(s), m@[s].parent != Some(r), !peers(m@, s, r),
            valid_ancestry(m@, s, ids@),
            forall|j: int| 0 <= j < i ==> #[trigger] ids@[j].0 != r,
            sibling <==> exists|j: int| 0 <= j < i && peers(m@, #[trigger] ids@[j].0, r),
        decreases ids@.len() - i,
    {
        let (a, edge) = ids[i];
        assert(keys(ids@)[i as int] == a);
        if a == r {
            assert(keys(ids@).contains(r));
            return Some(Relation::Descendant);
        }
        sibling = sibling || (edge.session == to.session && edge.parent == to.parent);
        assert(sibling <==> exists|j: int| 0 <= j <= i && peers(m@, #[trigger] ids@[j].0, r));
        i += 1;
    }
    assert(!keys(ids@).contains(r));
    assert(sibling <==> ancestor_peer(m@, s, r)) by {
        if sibling {
            let j = choose|j: int| 0 <= j < i && peers(m@, #[trigger] ids@[j].0, r);
            assert(keys(ids@)[j] == ids@[j].0);
            assert(keys(ids@).contains(ids@[j].0));
        } else if ancestor_peer(m@, s, r) {
            let a = choose|a: u64| #[trigger] above(m@, s, a) && peers(m@, a, r);
            assert(keys(ids@).contains(a));
            let j = choose|j: int| 0 <= j < keys(ids@).len() && #[trigger] keys(ids@)[j] == a;
            assert(peers(m@, ids@[j].0, r));
        }
    }
    if sibling { Some(Relation::SiblingDescendant) } else { None }
}

fn is_descendant(m: &BTreeMap<u64, Edge>, caller: u64, target: u64) -> (out: bool)
    ensures out <==> above(m@, target, caller), out ==> caller < target,
{
    let ids = ancestry(m, target);
    let mut i = 0;
    while i < ids.len()
        invariant i <= ids@.len(),
            keys(ids@).contains(caller) <==> above(m@, target, caller),
            keys(ids@).contains(caller) ==> caller < target,
            forall|j: int| 0 <= j < i ==> #[trigger] ids@[j].0 != caller,
        decreases ids@.len() - i,
    {
        if ids[i].0 == caller {
            assert(keys(ids@)[i as int] == caller);
            assert(keys(ids@).contains(caller));
            return true;
        }
        i += 1;
    }
    assert(!keys(ids@).contains(caller));
    false
}

pub(crate) fn may_reach(m: &BTreeMap<u64, Edge>, caller: Option<u64>, target: u64)
    -> (out: Result<Option<Relation>, u64>)
    ensures
        out == match caller {
            None => Ok(None),
            Some(s) => if scope(m@, s, target) { Ok(relationship(m@, s, target)) } else { Err(s) },
        },
{
    let Some(s) = caller else { return Ok(None); };
    match relation(m, s, target) {
        Some(r) => Ok(Some(r)),
        None => Err(s),
    }
}

fn owns(caller: Option<u64>, target: u64) -> (out: bool)
    ensures out <==> caller is None || caller == Some(target),
{
    caller.is_none() || caller == Some(target)
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum Origin { Host, Runtime }

#[derive(Debug, Clone, Copy)]
pub(crate) enum Headers {
    Absent,
    TokenOnly,
    InvalidPane,
    PaneOnly,
    Both(u64, Option<Credential>),
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Credential {
    pub(crate) live: bool,
    pub(crate) own_matches: bool,
    pub(crate) membership: Membership,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum Membership {
    None,
    Born { same_runtime: bool },
    Visit { same_runtime: bool, visit_matches: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Denial { TokenOnly, InvalidPane, PaneOnly, TokenMismatch, RuntimeIdentity }

pub(crate) closed spec fn live_with_token(origin: Origin, credential: Option<Credential>) -> bool {
    match credential {
        Some(c) => c.live && match (origin, c.membership) {
            (Origin::Runtime, Membership::Visit { visit_matches, .. }) => visit_matches,
            _ => c.own_matches,
        },
        None => false,
    }
}

pub(crate) closed spec fn runtime_member(membership: Membership) -> bool {
    match membership {
        Membership::None => false,
        Membership::Born { same_runtime } | Membership::Visit { same_runtime, .. } => same_runtime,
    }
}

pub(crate) fn authenticate(origin: Origin, headers: Headers) -> (out: Result<Option<u64>, Denial>)
    ensures
        out == Ok(None) <==> origin is Host && headers is Absent,
        match headers {
            Headers::Both(id, Some(c)) => (out == Ok(Some(id))) <==> c.live && match (origin, c.membership) {
                (Origin::Host, _) => c.own_matches,
                (Origin::Runtime, Membership::None) => false,
                (Origin::Runtime, Membership::Born { same_runtime }) => same_runtime && c.own_matches,
                (Origin::Runtime, Membership::Visit { same_runtime, visit_matches }) => same_runtime && visit_matches,
            },
            _ => !(out is Ok && out->Ok_0 is Some),
        },
        out is Ok && out->Ok_0 is Some ==> headers is Both && out->Ok_0->Some_0 == headers->Both_0,
        out == Err(Denial::TokenOnly) <==> headers is TokenOnly,
        out == Err(Denial::InvalidPane) <==> headers is InvalidPane,
        out == Err(Denial::PaneOnly) <==> headers is PaneOnly,
        out == Err(Denial::TokenMismatch) <==> headers is Both && !live_with_token(origin, headers->Both_1),
        out == Err(Denial::RuntimeIdentity) <==> origin is Runtime && (
            headers is Absent || headers is Both && live_with_token(origin, headers->Both_1)
                && !runtime_member(headers->Both_1->Some_0.membership)
        ),
{
    let runtime = matches!(origin, Origin::Runtime);
    let (id, c) = match headers {
        Headers::Absent if !runtime => return Ok(None),
        Headers::Absent => return Err(Denial::RuntimeIdentity),
        Headers::TokenOnly => return Err(Denial::TokenOnly),
        Headers::InvalidPane => return Err(Denial::InvalidPane),
        Headers::PaneOnly => return Err(Denial::PaneOnly),
        Headers::Both(id, Some(c)) if c.live => (id, c),
        Headers::Both(..) => return Err(Denial::TokenMismatch),
    };
    let (matches, member) = match (origin, c.membership) {
        (Origin::Host, _) => (c.own_matches, true),
        (Origin::Runtime, Membership::None) => (c.own_matches, false),
        (Origin::Runtime, Membership::Born { same_runtime }) => (c.own_matches, same_runtime),
        (Origin::Runtime, Membership::Visit { same_runtime, visit_matches }) => (visit_matches, same_runtime),
    };
    if !matches { Err(Denial::TokenMismatch) }
    else if !member { Err(Denial::RuntimeIdentity) }
    else { Ok(Some(id)) }
}

pub(crate) fn read(m: &BTreeMap<u64, Edge>, caller: u64, target: u64, member: bool) -> (out: bool)
    ensures out <==> member || scope(m@, caller, target),
{
    member || relation(m, caller, target).is_some()
}

pub(crate) fn terminal(m: &BTreeMap<u64, Edge>, caller: Option<u64>, target: u64, member: bool) -> (out: bool)
    ensures out <==> member || match caller {
        Some(caller) => above(m@, target, caller),
        None => false,
    },
{
    member || match caller {
        Some(caller) => is_descendant(m, caller, target),
        None => false,
    }
}

pub(crate) closed spec fn visible_prefix(m: Map<u64, Edge>, caller: u64, rows: Seq<(u64, bool)>, n: nat) -> Seq<u64>
    decreases n,
{
    if n == 0 { Seq::empty() } else {
        let prior = visible_prefix(m, caller, rows, (n - 1) as nat);
        let (id, member) = rows[n - 1];
        if member || scope(m, caller, id) { prior.push(id) } else { prior }
    }
}

pub(crate) fn visible(m: &BTreeMap<u64, Edge>, caller: u64, rows: &[(u64, bool)]) -> (out: Vec<u64>)
    ensures out@ == visible_prefix(m@, caller, rows@, rows@.len()),
{
    let ids = ancestry(m, caller);
    let mut out = Vec::new();
    let mut i = 0;
    while i < rows.len()
        invariant i <= rows@.len(), valid_ancestry(m@, caller, ids@),
            out@ == visible_prefix(m@, caller, rows@, i as nat),
        decreases rows@.len() - i,
    {
        let (id, member) = rows[i];
        if member || relation_with_ancestry(m, caller, id, &ids).is_some() {
            out.push(id);
        }
        i += 1;
    }
    out
}

}

pub(crate) fn acts_as(caller: Option<PaneId>, target: PaneId, what: &str) -> Result<(), Error> {
    let allowed = owns(caller.map(PaneId::number), target.number());
    match caller {
        Some(caller) if !allowed => Err(Error::new(
            ErrorKind::Refused,
            format!("{caller} may {what}, not {target}"),
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(extra: &[(u64, Option<u64>, u64)]) -> BTreeMap<u64, Edge> {
        [
            (1, None, 1),
            (2, None, 1),
            (3, Some(1), 1),
            (4, Some(1), 1),
            (5, Some(3), 1),
            (6, None, 2),
            (7, Some(1), 2),
        ]
        .into_iter()
        .chain(extra.iter().copied())
        .map(|(id, parent, session)| (id, Edge { parent, session }))
        .collect()
    }

    #[test]
    fn the_relation_is_what_the_sender_is_to_the_receiver() {
        let edges = fixture(&[]);
        let of = |sender, receiver| relation(&edges, sender, receiver);
        assert_eq!(of(1, 3), Some(Relation::Parent));
        assert_eq!(of(3, 5), Some(Relation::Parent));
        assert_eq!(of(3, 1), Some(Relation::Child));
        assert_eq!(of(5, 3), Some(Relation::Child));
        assert_eq!(of(3, 4), Some(Relation::Sibling));
        assert_eq!(of(1, 2), Some(Relation::Sibling));
        assert_eq!(of(5, 1), Some(Relation::Descendant));
        assert_eq!(of(5, 4), Some(Relation::SiblingDescendant));
        assert_eq!(of(5, 2), Some(Relation::SiblingDescendant));
        assert_eq!(of(3, 2), Some(Relation::SiblingDescendant));
        assert_eq!(of(1, 5), None, "a pane cannot reach its descendants");
        assert_eq!(of(4, 5), None);
        assert_eq!(of(6, 1), None, "another session");
        assert_eq!(of(7, 1), None, "another session");
        assert_eq!(of(3, 3), None);
        assert_eq!(of(9, 1), None);
    }

    #[test]
    fn the_scope_is_children_siblings_ancestors_and_their_siblings_in_one_session() {
        let edges = fixture(&[]);
        let scope_of = |pane| {
            edges
                .keys()
                .copied()
                .filter(|&target| may_reach(&edges, Some(pane), target).is_ok())
                .collect::<Vec<_>>()
        };
        assert_eq!(scope_of(2), [1]);
        assert_eq!(scope_of(4), [1, 2, 3]);
        assert_eq!(scope_of(5), [1, 2, 3, 4]);
        assert_eq!(scope_of(7), Vec::<u64>::new());
        assert_eq!(scope_of(3), [1, 2, 4, 5]);
        assert_eq!(scope_of(1), [2, 3, 4]);
        assert_eq!(scope_of(6), Vec::<u64>::new());
        assert_eq!(scope_of(9), Vec::<u64>::new());
    }

    #[test]
    fn strict_descent_crosses_sessions_but_stops_at_a_missing_parent() {
        let edges = fixture(&[(8, Some(7), 1), (10, Some(9), 1)]);
        let is = |caller, target| is_descendant(&edges, caller, target);
        assert_eq!(
            [is(1, 3), is(1, 5), is(2, 3), is(3, 5)],
            [true, true, false, true]
        );
        assert_eq!([is(3, 1), is(1, 2), is(1, 1), is(1, 9)], [false; 4]);
        assert_eq!([is(1, 8), is(7, 8), is(9, 10)], [true, true, false]);
        assert_eq!(relation(&edges, 8, 1), Some(Relation::Descendant));
        assert_eq!(relation(&edges, 8, 2), Some(Relation::SiblingDescendant));
        assert_eq!(relation(&edges, 8, 3), None);
        assert_eq!(relation(&edges, 8, 7), None);
        assert_eq!(relation(&edges, 10, 9), None);
        assert_eq!((owns(None, 8), owns(Some(8), 8)), (true, true));
        assert_eq!(may_reach(&edges, Some(8), 8), Err(8));
    }
}
