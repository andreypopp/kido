import { isRelation, parseTopicId, type AgentDetails, type AgentRef, type Inbound, type JobEnd, type JobPlace, type JobRef, type NoticeDetails, type StreamDetails } from './records.ts';
import { isRecord } from './text.ts';

export const MESSAGE_CUSTOM_TYPE = 'ko-message', STEER_CUSTOM_TYPE = 'ko-steer';
export const agentInput = (type: unknown) => type === MESSAGE_CUSTOM_TYPE || type === STEER_CUSTOM_TYPE;

export function outbound(name: string, value: unknown) {
  if (!isRecord(value)) return;
  if (name === 'spawn_agent' && typeof value.name === 'string') return { to: { name: value.name }, text: typeof value.task === 'string' ? value.task : '',
    call: { tool: 'spawn' as const, fork: value.fork === true, ...(typeof value.model === 'string' ? { model: value.model } : {}), ...(typeof value.runtime === 'string' ? { runtime: value.runtime } : {}) } };
  if (name !== 'message_agent' || typeof value.to !== 'string' || typeof value.message !== 'string') return;
  const mode = value.mode ?? 'message';
  if (mode !== 'message' && mode !== 'steer' && mode !== 'interrupt-and-steer') return;
  return { to: { name: value.to.replace(/^@/, '') }, text: value.message, call: { tool: 'message', mode } as const };
}

export function agentRef(value: unknown): AgentRef | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name || value.session !== undefined && typeof value.session !== 'string' || value.pane !== undefined && typeof value.pane !== 'string') return;
  return { name: value.name, ...(typeof value.session === 'string' ? { session: value.session } : {}), ...(typeof value.pane === 'string' ? { pane: value.pane } : {}) };
}
function inbound(value: unknown): Inbound | undefined {
  if (!isRecord(value) || value.relation !== undefined && !isRelation(value.relation)) return;
  const related = isRelation(value.relation) ? { relation: value.relation } : {};
  switch (value.form) {
    case 'message': return isRelation(value.relation) && (value.runtime === undefined || typeof value.runtime === 'string') ? { form: 'message', relation: value.relation, ...(typeof value.runtime === 'string' ? { runtime: value.runtime } : {}) } : undefined;
    case 'steer': return { form: 'steer', ...related };
    case 'report': return { form: 'report', ...related };
    case 'notice': return { form: 'notice' };
    default: return;
  }
}
export function agentDetails(value: unknown): AgentDetails | undefined {
  if (!isRecord(value) || typeof value.body !== 'string') return;
  const agent = agentRef(value.agent), form = inbound(value.inbound);
  return agent && form ? { agent, body: value.body, inbound: form, topic: parseTopicId(value.topic) } : undefined;
}
export function jobRef(value: unknown): JobRef | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || typeof value.log !== 'string' || typeof value.service !== 'boolean') return;
  const where = value.place;
  const place: JobPlace | undefined = !isRecord(where) ? undefined : where.type === 'runtime' && typeof where.name === 'string' ? { type: 'runtime', name: where.name } : where.type === 'remote' && typeof where.host === 'string' ? { type: 'remote', host: where.host } : where.type === 'mac' || where.type === 'machine' ? { type: where.type } : undefined;
  if (typeof value.command !== 'string' || typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt) || !place) return;
  return { id: value.id, name: value.name, log: value.log, service: value.service, command: value.command, startedAt: value.startedAt, place };
}
function jobEnd(value: unknown): JobEnd | undefined {
  if (!isRecord(value)) return;
  switch (value.type) {
    case 'exit': return typeof value.code === 'number' && Number.isInteger(value.code) ? { type: 'exit', code: value.code } : undefined;
    case 'signal': return typeof value.signal === 'string' ? { type: 'signal', signal: value.signal } : undefined;
    case 'failed': return typeof value.message === 'string' ? { type: 'failed', message: value.message } : undefined;
    case 'stopped': return { type: 'stopped' };
    case 'timeout': return typeof value.seconds === 'number' && Number.isFinite(value.seconds) && value.seconds >= 0 ? { type: 'timeout', seconds: value.seconds } : undefined;
    default: return;
  }
}
export function noticeDetails(value: unknown): Extract<NoticeDetails, { kind: 'job' }> | undefined {
  if (!isRecord(value)) return;
  const job = jobRef(value.job), end = isRecord(value.job) ? jobEnd(value.job.end) : undefined;
  return value.kind === 'job' && job && end && typeof value.tail === 'string' ? { kind: 'job', job: { ...job, end }, tail: value.tail } : undefined;
}
export function streamDetails(value: unknown): StreamDetails | undefined {
  if (!isRecord(value)) return;
  const job = jobRef(value.job);
  return job && typeof value.batch === 'string' && typeof value.omitted === 'number' && Number.isSafeInteger(value.omitted) && value.omitted >= 0 && typeof value.cut === 'boolean' ? { job, batch: value.batch, omitted: value.omitted, cut: value.cut } : undefined;
}
