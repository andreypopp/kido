use std::collections::{BTreeMap, BTreeSet};

use vstd::prelude::*;

verus! {

#[derive(Debug, Clone, Copy)]
enum Frame { Enter(u64), Finish(u64) }

impl Frame {
    spec fn pane(self) -> u64 {
        match self { Self::Enter(id) | Self::Finish(id) => id }
    }
}

spec fn edge(m: Map<u64, Vec<u64>>, p: u64, c: u64) -> bool {
    p < c && m.contains_key(p) && m[p]@.contains(c)
}

spec fn closed_under(m: Map<u64, Vec<u64>>, set: Set<u64>) -> bool {
    forall|p: u64, c: u64| #[trigger] edge(m, p, c) && set.contains(p) ==> set.contains(c)
}

pub(crate) closed spec fn reaches(m: Map<u64, Vec<u64>>, roots: Set<u64>, pane: u64) -> bool {
    forall|set: Set<u64>| #![trigger set.contains(pane)]
        roots.subset_of(set) && closed_under(m, set) ==> set.contains(pane)
}

proof fn reaches_child(m: Map<u64, Vec<u64>>, roots: Set<u64>, p: u64, c: u64)
    requires reaches(m, roots, p), edge(m, p, c),
    ensures reaches(m, roots, c),
{
    assert forall|set: Set<u64>| #![trigger set.contains(c)]
        roots.subset_of(set) && closed_under(m, set) implies set.contains(c) by {
        assert(set.contains(p));
    }
}

spec fn after(p: u64) -> spec_fn(u64) -> bool {
    |c: u64| p < c
}

spec fn accepted(rows: Seq<u64>, parent: Option<u64>) -> Seq<u64> {
    match parent {
        Some(p) => rows.filter(after(p)),
        None => rows,
    }
}

spec fn enter_frames(rows: Seq<u64>) -> Seq<Frame> {
    rows.reverse().map_values(|id: u64| Frame::Enter(id))
}

fn push_entries(stack: &mut Vec<Frame>, rows: &[u64], parent: Option<u64>)
    ensures final(stack)@ == old(stack)@ + enter_frames(accepted(rows@, parent)),
{
    let mut i = rows.len();
    while i > 0
        invariant i <= rows@.len(), stack@ == old(stack)@ + enter_frames(accepted(rows@.skip(i as int), parent)),
        decreases i,
    {
        i -= 1;
        let child = rows[i];
        let ghost prior = accepted(rows@.skip(i + 1), parent);
        let ghost rest = rows@.skip(i + 1);
        assert(rows@.skip(i as int) =~= seq![child] + rest);
        proof {
            if let Some(p) = parent { rest.lemma_filter_prepend(child, after(p)); }
        }
        if match parent { Some(p) => p < child, None => true } {
            stack.push(Frame::Enter(child));
            assert(enter_frames(seq![child] + prior) =~= enter_frames(prior).push(Frame::Enter(child)));
            assert(stack@ =~= old(stack)@ + enter_frames(accepted(rows@.skip(i as int), parent)));
        }
    }
    assert(rows@.skip(0) =~= rows@);
}

spec fn ordered_stack(stack: Seq<Frame>) -> bool {
    forall|i: int, j: int| 0 <= i < j < stack.len() && #[trigger] stack[i] is Finish
        ==> stack[i].pane() < #[trigger] stack[j].pane()
}

spec fn children_first(m: Map<u64, Vec<u64>>, out: Seq<u64>) -> bool {
    forall|i: int, c: u64| 0 <= i < out.len() && #[trigger] edge(m, out[i], c) ==> out.take(i).contains(c)
}

pub(crate) closed spec fn descendants_first(m: Map<u64, Vec<u64>>, out: Seq<u64>) -> bool {
    forall|i: int, c: u64| 0 <= i < out.len() && c != out[i]
        && #[trigger] reaches(m, Set::empty().insert(out[i]), c) ==> out.take(i).contains(c)
}

proof fn transitive_order(m: Map<u64, Vec<u64>>, out: Seq<u64>)
    requires children_first(m, out),
    ensures descendants_first(m, out),
{
    assert forall|i: int, c: u64| 0 <= i < out.len() && c != out[i]
        && #[trigger] reaches(m, Set::empty().insert(out[i]), c) implies out.take(i).contains(c) by {
        let prefix = out.take(i + 1).to_set();
        assert(out.take(i + 1)[i] == out[i]);
        assert(out.take(i + 1).contains(out[i]));
        assert(prefix.contains(out[i]));
        assert(Set::empty().insert(out[i]).subset_of(prefix));
        assert forall|p: u64, child: u64| #[trigger] edge(m, p, child) && prefix.contains(p)
            implies prefix.contains(child) by {
            let j = choose|j: int| 0 <= j <= i && #[trigger] out[j] == p;
            assert(out.take(j).contains(child));
        }
        assert(prefix.contains(c));
    }
}

#[verifier::rlimit(20)]
pub(crate) fn postorder(children: &BTreeMap<u64, Vec<u64>>, roots: &[u64]) -> (out: Vec<u64>)
    ensures out@.no_duplicates(), descendants_first(children@, out@),
        forall|p: u64| #[trigger] out@.contains(p) <==> reaches(children@, roots@.to_set(), p),
{
    broadcast use vstd::seq_lib::lemma_seq_contains_after_push;
    broadcast use vstd::std_specs::btree::axiom_spec_btree_set_len;
    let mut stack = Vec::new();
    push_entries(&mut stack, roots, None);
    let mut seen: BTreeSet<u64> = BTreeSet::new();
    let mut out = Vec::new();
    assert forall|p: u64| #[trigger] roots@.contains(p) implies stack@.contains(Frame::Enter(p)) by {
        let j = choose|j: int| 0 <= j < roots@.len() && roots@[j] == p;
        assert(stack@[roots@.len() - 1 - j] == Frame::Enter(p));
    }
    assert forall|j: int| 0 <= j < stack@.len() implies #[trigger] stack@[j] is Enter
        && roots@.contains(stack@[j].pane()) by {
        assert(roots@[roots@.len() - 1 - j] == stack@[j].pane());
    }
    loop
        invariant
            ordered_stack(stack@), out@.no_duplicates(), children_first(children@, out@),
            forall|p: u64| #[trigger] roots@.contains(p) ==> seen@.contains(p) || stack@.contains(Frame::Enter(p)),
            forall|p: u64| #[trigger] seen@.contains(p) <==> out@.contains(p) || stack@.contains(Frame::Finish(p)),
            forall|p: u64| #[trigger] stack@.contains(Frame::Finish(p)) ==> !out@.contains(p),
            forall|p: u64| #[trigger] seen@.contains(p) ==> reaches(children@, roots@.to_set(), p),
            forall|j: int| 0 <= j < stack@.len() ==> reaches(children@, roots@.to_set(), #[trigger] stack@[j].pane()),
            forall|p: u64, c: u64| #[trigger] edge(children@, p, c) && out@.contains(p) ==> out@.contains(c),
            forall|j: int, c: u64| 0 <= j < stack@.len() && stack@[j] is Finish
                && #[trigger] edge(children@, stack@[j].pane(), c) ==> seen@.contains(c)
                || exists|k: int| j < k < stack@.len() && #[trigger] stack@[k] == Frame::Enter(c),
        decreases usize::MAX as int - seen.len() as int, stack@.len(),
    {
        let ghost before = stack@;
        let Some(frame) = stack.pop() else {
            proof {
                let set = out@.to_set();
                assert(before.len() == 0);
                assert forall|p: u64| #[trigger] roots@.to_set().contains(p) implies set.contains(p) by {
                    assert(roots@.contains(p));
                    assert(!before.contains(Frame::Enter(p)));
                    assert(seen@.contains(p));
                }
                assert(closed_under(children@, set));
                assert forall|p: u64| #[trigger] out@.contains(p) <==> reaches(children@, roots@.to_set(), p) by {
                    if reaches(children@, roots@.to_set(), p) { assert(set.contains(p)); }
                    if out@.contains(p) { assert(seen@.contains(p)); }
                }
                transitive_order(children@, out@);
            }
            return out;
        };
        let ghost rest = stack@;
        let ghost finished = out@;
        let ghost visited = seen@;
        assert(before == rest.push(frame));
        assert(before[rest.len() as int] == frame);
        assert(reaches(children@, roots@.to_set(), frame.pane()));
        match frame {
            Frame::Finish(p) => {
                assert(before.contains(Frame::Finish(p)));
                assert(!rest.contains(Frame::Finish(p))) by {
                    if rest.contains(Frame::Finish(p)) {
                        let j = choose|j: int| 0 <= j < rest.len() && #[trigger] rest[j] == Frame::Finish(p);
                        assert(before[j].pane() < before.last().pane());
                    }
                }
                assert forall|c: u64| #[trigger] edge(children@, p, c) implies finished.contains(c) by {
                    assert(edge(children@, before[rest.len() as int].pane(), c));
                    assert(seen@.contains(c));
                    assert(c > p);
                    if rest.contains(Frame::Finish(c)) {
                        let j = choose|j: int| 0 <= j < rest.len() && #[trigger] rest[j] == Frame::Finish(c);
                        assert(before[j].pane() < before.last().pane());
                    }
                    assert(!before.contains(Frame::Finish(c)));
                }
                out.push(p);
                assert forall|i: int, c: u64| 0 <= i < out@.len() && #[trigger] edge(children@, out@[i], c)
                    implies out@.take(i).contains(c) by {
                    assert(out@.take(i) =~= finished.take(i));
                    if i < finished.len() {
                        assert(finished.take(i).contains(c));
                    } else {
                        assert(out@[i] == p);
                        assert(finished.take(i) =~= finished);
                    }
                }
                assert forall|a: u64| #[trigger] rest.contains(Frame::Finish(a)) implies !out@.contains(a) by {
                    assert(a != p);
                    assert(before.contains(Frame::Finish(a)));
                }
                assert forall|a: u64| #[trigger] seen@.contains(a) <==> out@.contains(a) || rest.contains(Frame::Finish(a)) by {
                    assert(seen@.contains(a) == (finished.contains(a) || before.contains(Frame::Finish(a))));
                    assert(before.contains(Frame::Finish(a)) <==> rest.contains(Frame::Finish(a)) || a == p);
                    vstd::seq_lib::lemma_seq_contains_after_push(finished, p, a);
                }
            }
            Frame::Enter(p) => {
                if seen.insert(p) {
                    stack.push(Frame::Finish(p));
                    if let Some(rows) = children.get(&p) {
                        push_entries(&mut stack, rows, Some(p));
                    }
                    let ghost all = if children@.contains_key(p) { children@[p]@ } else { Seq::empty() };
                    let ghost rows = accepted(all, Some(p));
                    assert(stack@ =~= rest.push(Frame::Finish(p)) + enter_frames(rows));
                    assert forall|j: int| rest.len() < j < stack@.len() implies #[trigger] stack@[j] is Enter
                        && edge(children@, p, stack@[j].pane()) by {
                        assert(rows[rows.len() + rest.len() - j] == stack@[j].pane());
                        assert(rows.contains(stack@[j].pane()));
                        all.lemma_filter_contains_rev(after(p), stack@[j].pane());
                    }
                    assert forall|c: u64| #[trigger] edge(children@, p, c) implies
                        exists|j: int| rest.len() < j < stack@.len() && #[trigger] stack@[j] == Frame::Enter(c) by {
                        let index = choose|index: int| 0 <= index < all.len() && #[trigger] all[index] == c;
                        all.lemma_filter_contains(after(p), index);
                        let k = choose|k: int| 0 <= k < rows.len() && #[trigger] rows[k] == c;
                        assert(stack@[rest.len() + rows.len() - k] == Frame::Enter(c));
                        reaches_child(children@, roots@.to_set(), p, c);
                    }
                    assert forall|a: u64| #[trigger] stack@.contains(Frame::Finish(a)) <==> rest.contains(Frame::Finish(a)) || a == p by {
                        if stack@.contains(Frame::Finish(a)) {
                            let j = choose|j: int| 0 <= j < stack@.len() && #[trigger] stack@[j] == Frame::Finish(a);
                            assert(j <= rest.len());
                            if j < rest.len() { assert(rest[j] == Frame::Finish(a)); }
                        } else if a == p {
                            assert(stack@[rest.len() as int] == Frame::Finish(a));
                        } else if rest.contains(Frame::Finish(a)) {
                            let j = choose|j: int| 0 <= j < rest.len() && #[trigger] rest[j] == Frame::Finish(a);
                            assert(stack@[j] == Frame::Finish(a));
                        }
                    }
                    assert forall|a: u64| #[trigger] seen@.contains(a) <==> out@.contains(a) || stack@.contains(Frame::Finish(a)) by {
                        assert(visited.contains(a) <==> out@.contains(a) || before.contains(Frame::Finish(a)));
                        assert(before.contains(Frame::Finish(a)) == rest.contains(Frame::Finish(a)));
                    }
                    assert forall|a: u64| #[trigger] stack@.contains(Frame::Finish(a)) implies !out@.contains(a) by {
                        if a == p { assert(!visited.contains(p)); }
                        else { assert(before.contains(Frame::Finish(a))); }
                    }
                    proof { vstd::set::lemma_set_insert_len(visited, p); }
                }
            }
        }
        assert forall|j: int, c: u64| 0 <= j < stack@.len() && stack@[j] is Finish
            && #[trigger] edge(children@, stack@[j].pane(), c) implies seen@.contains(c)
                || exists|k: int| j < k < stack@.len() && #[trigger] stack@[k] == Frame::Enter(c) by {
            if !seen@.contains(c) && j < rest.len() {
                assert(before[j] == stack@[j]);
                assert(edge(children@, before[j].pane(), c));
                assert(!visited.contains(c));
                let k = choose|k: int| j < k < before.len() && #[trigger] before[k] == Frame::Enter(c);
                assert(k < rest.len()) by {
                    if k == rest.len() { assert(frame == Frame::Enter(c)); }
                }
                assert(stack@[k] == before[k]);
            }
        }
        assert forall|a: u64| #[trigger] stack@.contains(Frame::Finish(a)) implies !out@.contains(a) by {
            if rest.contains(Frame::Finish(a)) {
                assert(before.contains(Frame::Finish(a)));
                assert(!finished.contains(a));
                if frame is Finish { assert(frame != Frame::Finish(a)); }
            } else {
                assert(frame == Frame::Enter(a));
                assert(!visited.contains(a));
                assert(out@ == finished);
            }
        }
        assert forall|a: u64| #[trigger] roots@.contains(a) implies seen@.contains(a) || stack@.contains(Frame::Enter(a)) by {
            if !seen@.contains(a) {
                assert(before.contains(Frame::Enter(a)));
                assert(rest.contains(Frame::Enter(a)));
                let j = choose|j: int| 0 <= j < rest.len() && #[trigger] rest[j] == Frame::Enter(a);
                assert(stack@[j] == rest[j]);
            }
        }
    }
}

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_roots_keep_their_order_without_repeating_descendants() {
        let children = BTreeMap::from([(1, vec![2, 3]), (2, vec![4]), (3, vec![1, 3])]);
        assert_eq!(postorder(&children, &[1, 2, 3, 5]), [4, 2, 3, 1, 5]);
        assert_eq!(postorder(&children, &[5, 3, 2, 1]), [5, 3, 4, 2, 1]);
    }
}
