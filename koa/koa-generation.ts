import { randomUUID } from 'node:crypto';
import timers from 'node:timers/promises';
import type { Drain, MovableTree, MoveKind, Problem } from './koa-contract.ts';
import { errorText } from './text.ts';

const DIALOG_POLL_MS = 200;
const DRAIN_MS = 60_000;
const CLOSE_MS = 10_000;

type Participant = {
  lifetime: AbortSignal;
  label(): string;
  tree(): MovableTree;
  check(id: string): Promise<Problem[]>;
  prepare(id: string, handover: { kind: MoveKind; notify: boolean }): () => void;
  endLogin(): void;
  tell(text: string, level: 'info' | 'warning' | 'error'): void;
};
type Operation = { kind: MoveKind; cancel: AbortController; hurry: AbortController; committed: boolean };
const participants = new Set<Participant>();
let current: Operation | undefined;

export function moveParticipant(participant: Participant) {
  const changed = (what: string) => {
    if (current && !current.committed) current.cancel.abort(`${participant.label()} ${what}`);
  };
  return {
    join() {
      if (participants.has(participant) || participant.lifetime.aborted) return;
      participants.add(participant);
      changed('joined the process');
      participant.lifetime.addEventListener('abort', () => {
        participants.delete(participant);
        changed('left the process');
      }, { once: true });
    },
    request: (kind: MoveKind) => move(participant, kind),
    get moving() { return current !== undefined; },
  };
}

async function move(requester: Participant, kind: MoveKind) {
  if (!participants.has(requester)) return;
  if (current) {
    if (current.committed) return;
    if (kind === 'reload') current.cancel.abort('');
    else { current.kind = 'restart'; current.hurry.abort(); }
    return;
  }
  const op: Operation = { kind, cancel: new AbortController(), hurry: new AbortController(), committed: false };
  current = op;
  const id = randomUUID(), { signal } = op.cancel;
  const hurry = AbortSignal.any([signal, op.hurry.signal]);
  const drains: { label: string; drain: Drain }[] = [];
  const release = () => { for (const { drain } of drains.splice(0)) drain.release(); };
  const report = (reason: unknown) => { process.stderr.write(`koa reload: ${errorText(reason)}\n`); };
  try {
    const roots = [...participants].map(participant => {
      const label = participant.label();
      const describe = (error: unknown) => participants.size > 1 ? `${label}: ${errorText(error)}` : errorText(error);
      let tree: MovableTree;
      try { tree = participant.tree(); }
      catch (error) { throw Error(`${label}: ${errorText(error)}`); }
      const validate = () => {
        try {
          if (participant.tree() !== tree) throw Error('the session changed');
          tree.checkDirectory();
        } catch (error) { throw Error(describe(error)); }
      };
      return { participant, tree, notify: tree.working(), label, describe, validate };
    });
    const checks = roots.map(async root => {
      const { participant, tree, describe } = root;
      try {
        tree.checkDirectory();
        const found = await participant.check(id), present = tree.problems();
        const problems = found.filter(({ path, message }) => !present.some(known => known.path === path && known.message === message));
        return problems.length ? [describe(['the new koa cannot start', ...problems.map(({ path, message }) => `${path}: ${message}`)].join('\n'))] : [];
      } catch (error) { return [describe(error)]; }
    });
    const cancelled = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
    const failures = (await Promise.race([Promise.all(checks), cancelled]))?.flat();
    if (!failures || signal.aborted) return;
    if (failures.length) throw Error(failures.join('\n'));
    for (const { validate } of roots) validate();
    for (const { participant } of roots) participant.endLogin();
    const blockers = () => roots.flatMap(({ tree, describe }) => tree.dialogs().map(describe)).join(', ');
    let remaining = DRAIN_MS;
    for (;;) {
      let waiting = '';
      while (op.kind === 'reload' && !hurry.aborted) {
        const open = blockers();
        if (!open) break;
        if (waiting !== open) requester.tell(`the reload waits for a dialog or an editor of ${open} · /reload cancels it, /restart does it now`, 'warning');
        waiting = open;
        await timers.setTimeout(DIALOG_POLL_MS, undefined, { signal: hurry }).catch(() => {});
      }
      if (signal.aborted) return;
      const start = performance.now();
      for (const { tree, label, describe } of roots) {
        try { drains.push({ label, drain: tree.drain() }); }
        catch (error) {
          for (const { drain } of drains) void drain.safe.catch(report);
          throw Error(describe(error));
        }
      }
      const safe = Promise.all(drains.map(({ label, drain }) => drain.safe.catch(error => { throw Error(`${label}: ${errorText(error)}`); })));
      if (op.kind === 'restart' || remaining <= 0) void safe.catch(report);
      else {
        const clock = new AbortController();
        const timeout = timers.setTimeout(remaining, undefined, { signal: AbortSignal.any([hurry, clock.signal]) }).then(() => { remaining = 0; }, () => {});
        try { await Promise.race([safe, timeout]); } finally { clock.abort(); }
        remaining -= performance.now() - start;
      }
      if (signal.aborted) return;
      if (op.kind === 'restart' || !blockers()) break;
      release();
    }
    const launch = roots.map(({ participant, notify, label, validate, describe }) => {
      validate();
      try { return { label, go: participant.prepare(id, { kind: op.kind, notify }) }; }
      catch (error) { throw Error(describe(error)); }
    });
    if (signal.aborted) return;
    op.committed = true;
    const closed = new AbortController(), closing = new Set(roots);
    await Promise.race([
      Promise.all(roots.map(async root => {
        try { await root.tree.close('reload'); }
        catch (error) { report(`${root.label}: ${errorText(error)}`); }
        finally { closing.delete(root); }
      })),
      timers.setTimeout(CLOSE_MS, undefined, { signal: closed.signal }).then(() => report(`the agents did not close in 10 s: ${[...closing].map(root => root.label).join(', ')}`), () => {}),
    ]);
    closed.abort();
    for (const { label, go } of launch) { try { go(); } catch (error) { report(`${label}: ${errorText(error)}`); } }
  } catch (error) {
    if (!signal.aborted) requester.tell(`/${kind}: ${errorText(error)}`, 'error');
  } finally {
    op.hurry.abort();
    if (!op.committed) release();
    current = undefined;
    if (signal.aborted && !requester.lifetime.aborted) requester.tell(`${kind} cancelled${signal.reason ? `: ${signal.reason}` : ''}`, 'info');
  }
}
