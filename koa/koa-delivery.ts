import { isRelation, parseTopicId, type AgentDetails, type AgentRef, type Inbound } from './records.ts';
import { isRecord } from './text.ts';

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
