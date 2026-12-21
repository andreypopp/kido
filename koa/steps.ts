import { markdownLine } from './markdown-line.ts';
import { failedBlock, failedJob, liveSource, runParts, type Source } from './runs.ts';
import { sourceKey } from './row-wire.ts';
import { pathArg, toolArgs, type AgentCall, type Block, type NoticeData, type Step, type StepLabel, type StepPart, type WireAssistant, type WireItem, type WorkStep } from './koa-records.ts';

export function workStep(step: Step, revision: number): WorkStep {
  const { time, agent, post, label, detail, live, failed } = step;
  const state: WorkStep['state'] = live ? { type: 'live' } : { type: 'ended', ms: time.type === 'span' ? time.ms : undefined, failed };
  const start = time.type === 'span' ? time.start : time.at;
  const named = (name: string, summary: string) => ({ key: step.key, revision, start, name, summary, state });
  if (agent) return named('@' + agent.ref.name, detail || label);
  if (post) {
    return { ...named('post', post.type === 'name' ? post.name : 'New topic'), post };
  }
  if (step.job) return named('job', step.job.name);
  if (step.kind === 'notice') {
    const part = step.parts.find(part => part.kind === 'notice');
    return live ? named('compacting', '') : named(part?.row.name ?? step.kind, label);
  }
  if (!step.tool) return named(step.kind, step.kind === 'thinking' ? detail : '');
  const tool = step.tool;
  if (step.labelKind === 'command' || step.labelKind === 'path') return named(tool, label);
  return named(tool, label === tool ? '' : label.startsWith(tool + ' ') ? label.slice(tool.length + 1) : label);
}

export function noticeOf(item: WireItem): NoticeData | undefined {
  const base = { key: item.kind === 'assistant' ? item.seq + ':error' : 'notice:' + item.seq, at: item.at };
  switch (item.kind) {
    case 'assistant': return item.error ? { ...base, name: 'error', level: item.stop === 'error' ? 'error' : undefined, content: { type: 'text', text: item.error } } : undefined;
    case 'notify': return { ...base, name: 'notify', level: item.level === 'info' ? undefined : item.level, content: { type: 'text', text: item.text.text } };
    case 'notice': return { ...base, name: 'note', content: { type: 'markdown', text: item.text } };
    case 'work': return 'error' in item && item.error ? { ...base, name: 'error', level: 'error', content: { type: 'text', text: item.error } } : undefined;
    case 'summary': return { ...base, name: item.source === 'branch' ? 'branch' : 'compacted', content: { type: 'summary', lead: item.source === 'branch' ? 'branch' : 'compacted', text: item.text } };
    case 'command': return { ...base, name: 'command', level: item.result.type === 'compaction' && item.result.state.type === 'failed' ? 'error' : undefined, content: { type: 'command', seq: item.seq, result: item.result } };
    default: return undefined;
  }
}
const quantity = (value: number) => value >= 1000000 ? Number((value / 1000000).toFixed(1)) + 'M' : value >= 1000 ? Number((value / 1000).toFixed(1)) + 'k' : String(value);
export function sessionFields(result: Extract<Extract<WireItem, { kind: 'command' }>['result'], { type: 'session' }>) {
  const stats = result.stats;
  return [['name', result.name, false], ['id', stats.sessionId, true], ['file', stats.sessionFile ?? '—', true], ['model', result.model ? result.model.id + (result.thinking ? ' · thinking ' + result.thinking : '') : '—', false], ['messages', stats.totalMessages + ' · ' + stats.userMessages + ' user · ' + stats.assistantMessages + ' assistant · ' + stats.toolResults + ' tool', false], ['tokens', quantity(stats.tokens.input) + ' in · ' + quantity(stats.tokens.output) + ' out · ' + quantity(stats.tokens.cacheRead) + ' cache read · ' + quantity(stats.tokens.cacheWrite) + ' cache write', false], ['cost', '$' + stats.cost.toFixed(2), false], ['context', stats.contextUsage?.tokens === null || !stats.contextUsage ? '—' : quantity(stats.contextUsage.tokens) + ' / ' + quantity(stats.contextUsage.contextWindow) + (stats.contextUsage.percent === null ? '' : ' · ' + Math.round(stats.contextUsage.percent) + '%'), false]] as const;
}
export function noticeText(row: NoticeData): string {
  const content = row.content;
  if (content.type === 'text' || content.type === 'markdown') return content.text;
  if (content.type === 'summary') return content.lead + ' · ' + content.text;
  const result = content.result;
  switch (result.type) {
    case 'export': return 'exported ' + result.path;
    case 'session': return result.name + ' · ' + result.stats.totalMessages + ' messages · $' + result.stats.cost.toFixed(2);
    case 'compaction': switch (result.state.type) {
      case 'running': return 'compacting';
      case 'cancelled': return 'compaction cancelled';
      case 'failed': return 'compaction · ' + result.state.message;
    }
  }
}
type StepInput =
  | { kind: 'notice'; item: WireItem; row: NoticeData }
  | { kind: 'block'; block: Exclude<Block, { type: 'text' }>; item: WireAssistant }
  | { kind: 'agent'; item: Extract<WireItem, { kind: 'agent' }> }
  | { kind: 'job'; item: Extract<WireItem, { kind: 'job' }> };
type AgentCard = AgentCall | Extract<WireItem, { kind: 'agent' }>;

function stepInfo(step: StepInput & { args: Record<string, unknown> }) {
  if (step.kind === 'notice') return { label: markdownLine(noticeText(step.row).split(/\r\n?|\n/)[0]), labelKind: 'notice' as const, detail: '', failed: step.row.level === 'error' };
  const card = step.kind === 'agent' ? step.item : step.kind === 'block' && step.block.type === 'tool' ? step.block.agent : undefined;
  if (card) {
    const inbound = card.direction === 'in', ref = inbound ? card.from : card.to;
    let phrase: string = inbound ? card.inbound.form : card.call.tool === 'spawn' ? 'task' : card.call.mode === 'interrupt-and-steer' ? 'interrupt' : card.call.mode;
    if (card.direction === 'out' && card.outcome?.ok === false) phrase = card.call.tool === 'spawn' ? 'refused' : card.outcome.failure === 'refused' || card.outcome.failure === 'gone' ? card.outcome.failure : card.outcome.message;
    const direction = inbound ? 'from' : 'to';
    return { label: phrase + ' ' + direction + ' @' + ref.name, labelKind: 'agent' as const, detail: markdownLine(agentBody(card)), card };
  }
  if (step.kind === 'job') {
    const { job, event } = step.item;
    let detail: string;
    if (event.type === 'stream') detail = event.batch.text.split('\n').length + ' lines';
    else switch (event.end.type) {
      case 'exit': detail = 'exit ' + event.end.code; break;
      case 'signal': detail = 'signal ' + event.end.signal; break;
      case 'failed': detail = 'failed'; break;
      case 'stopped': detail = 'stopped'; break;
      case 'timeout': detail = 'timeout ' + event.end.seconds + 's'; break;
    }
    return { label: 'job ' + job.name, labelKind: 'job' as const, detail, job, failed: failedJob(step.item) };
  }
  if (step.kind !== 'block') throw Error('Missing agent step');
  const { block, item } = step;
  if (block.type === 'output') return { label: 'output', labelKind: 'name' as const, detail: '' };
  if (block.type === 'thinking') {
    const first = block.text.indexOf('\n');
    const second = first < 0 ? -1 : block.text.indexOf('\n', first + 1);
    return { label: 'thinking', labelKind: 'name' as const, detail: block.redacted ? 'redacted' : markdownLine(second < 0 ? block.text : block.text.slice(0, second)) };
  }
  if (block.post) return { label: '', labelKind: 'post' as const, detail: '' };
  const values = step.args;
  if (block.name === 'async_bash' && block.job && block.state.type === 'done' && !block.state.error) return { label: 'job ' + block.job.name, labelKind: 'job' as const, detail: 'started', job: block.job };
  const first = Object.values(values)[0];
  const labelKind: StepLabel = block.name === 'bash' ? 'command' : ['read', 'edit', 'write'].includes(block.name) ? 'path' : 'plain';
  const label = labelKind === 'command' ? values.command : labelKind === 'path' ? values.path : block.name + (first === undefined ? '' : ' ' + (typeof first === 'string' ? first : JSON.stringify(first)));
  let detail = '';
  if (block.name === 'read' && 'result' in block.state && block.state.result) {
    const image = block.state.result.images[0];
    detail = image ? image.mimeType.replace(/^image\//, '') + (image.width && image.height ? ' · ' + image.width + '×' + image.height : '') : block.state.result.text.split('\n').length + ' lines';
  }
  let edit, delta;
  if (block.name === 'edit' && typeof values.oldText === 'string' && typeof values.newText === 'string') {
    const old = values.oldText.split('\n'), next = values.newText.split('\n');
    let prefix = 0, suffix = 0;
    while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
    while (suffix < old.length - prefix && suffix < next.length - prefix && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
    edit = { old, next, prefix, suffix };
    delta = { added: next.length - prefix - suffix, removed: old.length - prefix - suffix };
    detail = '+' + delta.added + ' −' + delta.removed;
  }
  return { edit, delta, labelKind, label: typeof label === 'string' ? label : label === undefined ? block.name + (block.state.type === 'pending' && !item.final ? '' : ' ' + block.args.text) : JSON.stringify(label), detail, aborted: item.stop === 'aborted' && block.state.type !== 'done' };
}

const agentBody = (card: AgentCard) => card.text.text || (card.direction === 'out' && card.outcome?.ok === false ? card.outcome.message : '');

function stepParts(step: StepInput & { args: Record<string, unknown> }, info: ReturnType<typeof stepInfo>, images: boolean): StepPart[] {
  if (step.kind === 'notice') return [{ kind: 'notice', row: step.row }];
  if (info.card) return [{ kind: 'agent', text: agentBody(info.card) }];
  if (step.kind === 'job') {
    const { event, job } = step.item, text = event.type === 'stream' ? event.batch : event.tail;
    const facts = [text.cut ? text.cut + ' bytes omitted' : '', event.type === 'stream' && event.omitted ? event.omitted + ' lines omitted' : '', event.type === 'stream' && event.cut ? 'long lines truncated' : ''].filter(Boolean).join(' · ');
    return [{ kind: 'job', job, text: text.text, facts }];
  }
  if (step.kind !== 'block') return [];
  const { block } = step, parts: StepPart[] = [];
  const log = (job: NonNullable<Extract<Block, { type: 'tool' }>['job']>): StepPart => ({ kind: 'log', job });
  if (block.type === 'thinking' && block.redacted) parts.push({ kind: 'redacted', text: block.text || 'Redacted thinking' });
  else if (block.type === 'tool') {
    if (block.post) return [...block.state.type === 'done' && block.state.error && block.state.result?.text ? [{ kind: 'result' as const, text: block.state.result.text, note: true }] : [], ...typeof step.args.message === 'string' ? [{ kind: 'prose' as const, text: step.args.message }] : []];
    if (info.edit) {
      const { old, next, prefix, suffix } = info.edit;
      parts.push({ kind: 'head', text: info.label });
      old.slice(0, prefix).forEach(text => parts.push({ kind: 'diff', text, change: 'ctx' }));
      old.slice(prefix, old.length - suffix).forEach(text => parts.push({ kind: 'diff', text, change: 'del' }));
      next.slice(prefix, next.length - suffix).forEach(text => parts.push({ kind: 'diff', text, change: 'add' }));
      if (suffix) old.slice(-suffix).forEach(text => parts.push({ kind: 'diff', text, change: 'ctx' }));
    } else {
      if (block.name === 'async_bash') { if (typeof step.args.command === 'string') parts.push({ kind: 'command', text: step.args.command }); if (block.job) parts.push(log(block.job)); }
      else if (block.name === 'bash') { parts.push({ kind: 'cwd' }); if (block.job) parts.push(log(block.job)); }
      if ((block.name !== 'async_bash' || !block.job) && 'result' in block.state && block.state.result?.text) parts.push({ kind: 'result', text: block.state.result.text, note: images && block.name === 'read' });
    }
    if ('result' in block.state && block.state.result?.cut) parts.push({ kind: 'cut', text: block.state.result.cut + ' bytes omitted' });
  }
  return parts;
}

const memo = new WeakMap<WireItem | Block, { step: Step; at: number; stop?: string; endedAt?: number }>();

export function stepsOf(lookup: (seq: number) => WireItem | undefined, sources: readonly Source[], offset = 0): Step[] {
  return sources.flatMap((source): Step[] => {
    const item = lookup(source.seq);
    if (!item) return [];
    const candidate = source.kind === 'block' && item.kind === 'assistant' ? item.blocks[source.index] : undefined;
    const identity = candidate ?? item;
    const address = source.kind === 'block' && offset ? { ...source, index: source.index + offset } : source;
    const key = sourceKey(address), stop = item.kind === 'assistant' ? item.stop : undefined, endedAt = item.kind === 'assistant' ? item.ended : undefined;
    const previous = memo.get(identity);
    if (previous?.step.key === key && previous.step.final === item.final && previous.at === item.at
      && previous.stop === stop && previous.endedAt === endedAt) return [previous.step];
    let input: StepInput;
    if (source.kind === 'block') {
      if (item.kind !== 'assistant') return [];
      const block = candidate;
      if (!block || block.type === 'text') return [];
      input = { kind: 'block', block, item };
    } else if (item.kind === 'agent' || item.kind === 'job') input = item.kind === 'agent' ? { kind: 'agent', item } : { kind: 'job', item };
    else {
      const row = noticeOf(item);
      if (!row) return [];
      input = { kind: 'notice', item, row };
    }
    const block = input.kind === 'block' ? input.block : undefined;
    const tool = block?.type === 'tool' ? block : undefined;
    const value = { ...input, args: tool ? toolArgs(tool) : {} };
    const info = stepInfo(value), card = info.card;
    const agent: Step['agent'] = card?.direction === 'in'
      ? { direction: 'in', ref: card.from, relation: 'relation' in card.inbound ? card.inbound.relation : undefined }
      : card && { direction: 'out', ref: card.to };
    const images = tool && 'result' in tool.state ? tool.state.result?.images ?? [] : [];
    const ended = block?.ended ?? (info.aborted && input.kind === 'block' ? input.item.ended : undefined);
    const ms = tool?.durationMs ?? (block?.started !== undefined && ended !== undefined ? ended - block.started : undefined);
    const step: Step = {
      key, source: address,
      kind: agent ? 'agent' : tool?.post ? 'post' : block?.type ?? (input.kind === 'block' ? 'tool' : input.kind),
      tool: tool?.name,
      name: tool && !agent && (info.labelKind === 'command' || info.labelKind === 'path') ? tool.name : undefined,
      label: info.label, labelKind: info.labelKind, level: input.kind === 'notice' ? input.row.level : undefined,
      detail: info.detail, delta: info.delta, job: info.job,
      failed: !!(info.failed || block && failedBlock(block)), aborted: !!info.aborted, live: liveSource(item, source),
      time: block ? { type: 'span', start: block.started ?? item.at, ms } : { type: 'at', at: item.at },
      final: item.final, post: tool?.post, agent,
      ...(item.kind === 'agent' && item.movable && { move: { topic: item.topic } }),
      file: !!pathArg(block, value.args), images, large: !!images.length && tool?.name === 'read',
      body: block?.type === 'output' || block?.type === 'thinking' && !block.redacted
        ? { text: block.text, style: block.type === 'output' ? 'output' : 'plain' } : undefined,
      parts: stepParts(value, info, images.length > 0),
    };
    memo.set(identity, { step, at: item.at, stop, endedAt });
    return [step];
  });
}

export function stepsForItem(item: WireItem, offset = 0): Step[] {
  return stepsOf(() => item, runParts(item).flatMap(part => part.kind === 'boundary' ? [] : [part.source]), offset);
}
