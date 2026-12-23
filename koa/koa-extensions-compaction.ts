import type { Context } from '@earendil-works/chord/context';
import type { SessionBeforeCompactResult, SessionEntry } from '@earendil-works/pi-coding-agent';
import { CompactionEntry, CompactionTask, hook, InboxDoc, LiveDoc, type CompactionReason, type EntryId, type EntryRecord, type HookApi, type RunEndApi, type TaskId } from '@earendil-works/pi-durable';
import { sessionEntry } from './extension/entries.ts';
import { guarded, type Emit, type History, type Notices, type Plugin } from './koa-extensions-context.ts';

export type Compaction = ReturnType<typeof createCompaction>;

const newestCompaction = async (api: HookApi | RunEndApi, after: EntryId, context: Context): Promise<EntryRecord | undefined> => {
  let cursor: Awaited<ReturnType<typeof api.entries>>['next'];
  do {
    const page: Awaited<ReturnType<typeof api.entries>> = await api.entries({ minEntryId: after }, 100, cursor, context);
    const found = page.items.find(entry => entry.id > after && entry.kind === CompactionEntry.kind);
    if (found) return found;
    cursor = page.next;
  } while (cursor);
};

export function createCompaction({ plugins, branch, notices: { once, unsupported }, emit, tokens }: { plugins(): readonly Plugin[]; branch: History['branch']; notices: Notices; emit: Emit; tokens(): number }) {
  let compaction: { taskId: TaskId; reason: CompactionReason; after: EntryId; fromExtension: boolean; tokensBefore: number } | undefined;
  let settling = Promise.resolve();
  const announce = (entry: SessionEntry) => {
    if (!compaction || entry.type !== 'compaction' || Number(entry.id) <= compaction.after) return;
    const { reason, fromExtension, tokensBefore } = compaction;
    compaction = undefined;
    settling = settling.then(() => emit({ type: 'session_compact', reason, fromExtension, willRetry: reason === 'overflow', compactionEntry: { ...entry, tokensBefore, fromHook: fromExtension } }, undefined));
  };
  // An extension hears of a compaction before the next request, also when the events of the session are late.
  const settleCompaction = async (api: HookApi | RunEndApi, context: Context) => {
    if (compaction) {
      const { taskId, after } = compaction;
      const [status, inbox] = await Promise.all([api.snapshot(LiveDoc, api.conversationId, context), api.snapshot(InboxDoc, api.conversationId, context)]);
      if (!status?.compactions?.some(status => status.taskId === taskId)) {
        const entry = await newestCompaction(api, after, context);
        if (entry) announce(sessionEntry(entry));
        else if (compaction?.taskId === taskId && !inbox?.items.some(item => item.mode === 'write' && item.entry.kind === CompactionEntry.kind)) compaction = undefined;
      }
    }
    await settling;
  };
  const summaries = hook(CompactionTask, {
    async beforeCompact({ reason, messages, firstKept, instructions }, api, context) {
      const { items: [newest] } = await api.entries({}, 1, undefined, context);
      let result: SessionBeforeCompactResult | undefined;
      const preparation = (name: string) => { for (const { source, extension } of plugins()) if (extension.handlers.has('session_before_compact')) unsupported(source, `preparation.${name}`); };
      await emit<SessionBeforeCompactResult>({
        type: 'session_before_compact', reason, willRetry: reason === 'overflow', signal: context.abortSignal, branchEntries: branch(), ...(instructions === undefined ? {} : { customInstructions: instructions }),
        preparation: guarded({ firstKeptEntryId: String(firstKept), messagesToSummarize: [...messages], turnPrefixMessages: [], isSplitTurn: false }, preparation),
      }, context.abortSignal, (next, source) => {
        if (next.compaction && next.compaction.firstKeptEntryId !== String(firstKept)) once(`${source.name} returns another first kept entry of a compaction. koa cannot use it: durable chooses the entry before a plugin hears of the compaction.`);
        else result = next;
        if (next.compaction?.details !== undefined) unsupported(source, 'details of a compaction');
        return next.cancel;
      });
      if (result?.cancel) return { kind: 'decline' };
      compaction = { taskId: api.taskId, reason, after: newest?.id ?? firstKept, fromExtension: result?.compaction !== undefined, tokensBefore: tokens() };
      return result?.compaction ? { kind: 'summary', summary: result.compaction.summary } : undefined;
    },
  });

  return { announce, settle: settleCompaction, fromExtension: () => compaction?.fromExtension ?? false, summaries };
}
