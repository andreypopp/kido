import { prompt, complete, history, items, runs, sessionsList, sessionsSwitch, sessionsNew, models, model, thinking, abort, dialog, editorPath, editorOpen, editorAck, seen, topicsName, topicsArchive, topicsMerge, topicsTurn, queueClear, queueRemove, agentStart, quit, leave, jobEarlier, jobStop, metrics } from './koa-api.ts';
import type { Api } from './koa-program.ts';

export const calls = { prompt, complete, history, items, runs, sessionsList, sessionsSwitch, sessionsNew, models, model, thinking, abort, dialog, editorPath, editorOpen, editorAck, seen, topicsName, topicsArchive, topicsMerge, topicsTurn, queueClear, queueRemove, agentStart, quit, leave, jobEarlier, jobStop, metrics } satisfies Api;
