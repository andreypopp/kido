import type { Item, FullItem as WireItem } from '../koa-records.ts';
import { firstTopic, topicList, messageTopic, postMessage, resolveTopic, type Topics } from './reference-topics.ts';
import type { RootSelection, TopicId } from '../records.ts';
import { projectRows, segmentTopics, countedMessage, runParts, runs, sourceKey, placeInTopic, fileSegments, segmentContext, isWork, type Placed } from './reference-runs.ts';

export function referenceWindow(items: readonly Item[], topics: Topics, before: number, selection: RootSelection) {
    const tools = new Map(items.flatMap(item => item.kind === 'assistant' ? item.blocks.flatMap(block => block.type === 'tool' ? [[block.id, block] as const] : []) : []));
    const itemTopic = (item: Item): TopicId | undefined => {
      switch (item.kind) {
        case 'user': return messageTopic(topics, item.at, item.index);
        case 'assistant': {
          if (!item.post) return;
          const post = tools.get(item.post.call)?.post;
          return postMessage(topics, item.post.call)?.topic ?? (post?.type === 'topic' ? resolveTopic(topics, post.topic) : undefined);
        }
        case 'job': case 'agent': case 'notice': case 'bash': case 'notify': case 'command': return item.topic ? resolveTopic(topics, item.topic) : undefined;
        default: return;
      }
    };
    const wireItem = (item: Item): WireItem => {
      const topic = itemTopic(item), owner = topic ? { topic } : {};
      switch (item.kind) {
        case 'assistant': {
          const { lifecycle: _lifecycle, ...wire } = item;
          return { ...wire, ...owner, blocks: wire.blocks.map(block => block.type === 'tool' && block.post?.type === 'topic' ? { ...block, post: { type: 'topic', topic: resolveTopic(topics, block.post.topic) } } : block) };
        }
        case 'user': { const { index: _index, ...wire } = item; return { ...wire, ...owner }; }
        case 'agent': { const { index: _index, topic: _topic, ...wire } = item; return { ...wire, ...owner }; }
        case 'job': case 'notice': case 'bash': case 'notify': case 'command': { const { topic: _topic, ...wire } = item; return { ...wire, ...owner }; }
        default: return item;
      }
    };
    const end = Math.min(before, items.length);
    const placed = (item: Item): Placed => ({ kind: item.kind, topic: itemTopic(item), ...('starts' in item && { starts: item.starts }), ...(item.kind === 'assistant' ? { stop: item.stop, error: item.error, blocks: item.blocks, final: item.final } : item.kind === 'agent' ? { inbound: item.inbound } : {}) });
    const live = new Set(topicList(topics).filter(row => !row.archived).map(row => row.id));
    const filing = fileSegments(items, placed), primary = selection.type === 'topic' && firstTopic(topics) === selection.topic;
    const joinedPosts = new Map([...new Set(filing.folded.values())].flatMap(segment =>
      segment.end.type === 'posts' ? segment.end.messages.map(post => [post.seq, segment] as const) : []));
    const projected = projectRows(items.slice(0, end), placed, item => item.kind === 'annotations' ? item.reply.seq : undefined, selection, live, primary ? 0 : undefined, filing);
    const selected = projected.rows, positions = new Map(selected.map((item, index) => [item.seq, index]));
    let start = selected.length, messages = 0;
    while (start > 0 && messages < 100) { start--; if (countedMessage(selected[start])) messages++; }
    const part = runParts(selected[start])[0];
    if (part && part.kind !== 'boundary') { const owner = runs(selected, projected.breaks, filing).owners.get(sourceKey(part.source)); if (owner) start = positions.get(owner.seq) ?? start; }
    if (selection.type === 'all') {
      const tail = selected.slice(start), from = start > 0 ? tail[0]?.seq ?? 0 : 0, answer = new Map(tail.map(row => [row.seq, row]));
      for (const row of tail) for (const seq of segmentContext(filing.segments.get(row.seq) ?? joinedPosts.get(row.seq))) { const item = items[seq]; if (item) answer.set(item.seq, item); }
      return { items: [...answer.values()].sort((a, b) => a.seq - b.seq).map(wireItem), visible: tail.map(wireItem), from, more: start > 0 };
    }
    const topic = selection.topic, filed = (item: Parameters<typeof placed>[0]): Placed => ({ ...placed(item), filed: segmentTopics(filing.segments.get(item.seq)) });
    const own = (item: Item) => placeInTopic(filed(item), topic) === 'own';
    let first = selected.slice(start).find(own)?.seq;
    if (!primary && first === undefined) {
      const last = selected.findLastIndex(own);
      if (last >= 0) { start = last; first = selected[last].seq; }
    }
    const tail = selected.slice(start);
    const rows = primary ? tail : tail.filter(item => placeInTopic(filed(item), topic) !== 'wide' || first !== undefined && item.seq >= first), from = rows[0]?.seq ?? before;
    const shown = new Set(rows.map(row => row.seq)), edges = new Map<number, Item>();
    for (const row of rows) for (const seq of segmentContext(isWork(placed(row)) ? filing.segments.get(row.seq) : joinedPosts.get(row.seq))) { const item = items[seq]; if (item && !shown.has(seq)) edges.set(seq, item); }
    const answer = [...rows, ...edges.values()].sort((a, b) => a.seq - b.seq);
    return { items: answer.map(wireItem), visible: rows.map(wireItem), from, more: items.some(item => item.seq < from && (placeInTopic(filed(item), topic) === 'own' || primary && placeInTopic(filed(item), topic) === 'wide')) };
}
