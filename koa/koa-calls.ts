import { attach, detach, prompt, complete, history, items, runs, sessionsList, sessionsSwitch, sessionsNew, models, model, thinking, abort, dialog, editorPath, editorOpen, editorAck, seen, topicsName, topicsArchive, topicsMerge, topicsTurn, queueClear, queueRemove, agentStart, quit, leave, jobEarlier, jobStop, metrics } from './koa-api.ts';
import { attachment, image, stepFile, pathPreview, jobLog } from './koa-files.ts';
import type { Api, Files } from './koa-program.ts';

export const files = { attachment, image, stepFile, pathPreview, jobLog } satisfies Files;
export const calls = { attach, detach, prompt, complete, history, items, runs, sessionsList, sessionsSwitch, sessionsNew, models, model, thinking, abort, dialog, editorPath, editorOpen, editorAck, seen, topicsName, topicsArchive, topicsMerge, topicsTurn, queueClear, queueRemove, agentStart, quit, leave, jobEarlier, jobStop, metrics } satisfies Api;
