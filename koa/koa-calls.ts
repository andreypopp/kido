import { childClose, attach, detach, prompt, drafts, draftsSave, complete, history, rows, runs, sessionsList, sessionsSwitch, sessionsNew, models, model, thinking, abort, dialog, editorPath, editorOpen, editorAck, seen, noticesRead, topicsName, topicsArchive, topicsMerge, topicsTurn, queueClear, queueRemove, agentStart, quit, leave, jobEarlier, jobStop, metrics } from './koa-api.ts';

import type { Api } from './koa-program.ts';


export const calls = { childClose, attach, detach, prompt, drafts, draftsSave, complete, history, rows, runs, sessionsList, sessionsSwitch, sessionsNew, models, model, thinking, abort, dialog, editorPath, editorOpen, editorAck, seen, noticesRead, topicsName, topicsArchive, topicsMerge, topicsTurn, queueClear, queueRemove, agentStart, quit, leave, jobEarlier, jobStop, metrics } satisfies Api;
