import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { COMPACTION_WRAPPER } from './extension/entries.ts';
import { fromPi } from './koa-tools.ts';
import { contentText, isRecord, isString } from './text.ts';

type FileLists = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/utils.js');

const LISTS = /(?:\n\n<read-files>\n([^<]+)\n<\/read-files>)?(?:\n\n<modified-files>\n([^<]+)\n<\/modified-files>)?$/;

// pi ends a summary with the files that the model read and changed, also those of the summaries before it.
async function fileLists(covered: readonly Message[]): Promise<string> {
  const { createFileOps, extractFileOpsFromMessage, computeFileLists, formatFileOperations } = await fromPi<FileLists>('core/compaction/utils.js');
  const files = createFileOps(), [head] = covered, text = head?.role === 'user' ? contentText(head.content, '') : '';
  if (text.startsWith(COMPACTION_WRAPPER[0]) && text.endsWith(COMPACTION_WRAPPER[1])) {
    const [, read, changed] = LISTS.exec(text.slice(0, -COMPACTION_WRAPPER[1].length)) ?? [];
    for (const path of read?.split('\n') ?? []) files.read.add(path);
    for (const path of changed?.split('\n') ?? []) files.edited.add(path);
  }
  for (const message of covered) {
    extractFileOpsFromMessage(message, files);
    // Durable lists the calls of a script in the details of its result.
    const calls = message.role === 'toolResult' && isRecord(message.details) && Array.isArray(message.details.calls) ? message.details.calls : [];
    for (const call of calls) if (isRecord(call) && isRecord(call.subject) && isString(call.subject.path)) {
      if (call.name === 'read') files.read.add(call.subject.path);
      if (call.name === 'write' || call.name === 'edit') files.edited.add(call.subject.path);
    }
  }
  const { readFiles, modifiedFiles } = computeFileLists(files);
  return formatFileOperations(readFiles, modifiedFiles);
}

const isSummary = ({ stopReason, content }: AssistantMessage): boolean => stopReason === 'stop' && !content.some(({ type }) => type === 'toolCall') && contentText(content, '').trim() !== '';

// The Harness calls completeSimple() only for a summary. `covered` gives the messages that it replaces.
export function summaryModels(models: ModelRuntime, covered: () => Promise<readonly Message[]>): ModelRuntime {
  const completeSimple: ModelRuntime['completeSimple'] = async (model, context, options) => {
    // As in pi, the model's own output limit holds.
    const { maxTokens: _limit, ...rest } = options ?? {};
    const message = await models.completeSimple(model, context, rest);
    if (!isSummary(message)) return message;
    const last = message.content.findLastIndex(({ type }) => type === 'text'), lists = await fileLists(await covered());
    return { ...message, content: message.content.map((block, at) => at === last && block.type === 'text' ? { ...block, text: block.text + lists } : block) };
  };
  return new Proxy(models, {
    get(target, key) {
      if (key === 'completeSimple') return completeSimple;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
