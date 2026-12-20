import { RpcError } from '../webview/app/types.ts';
import { program } from './koa-main.ts';
import type { Subscriber } from './koa-feed.ts';
import type { FeedCursor, Refusal, Session } from './koa-records.ts';

export { program };
export type Api = typeof import('./koa-api.ts');
type PickerRpc = Pick<Api, 'sessionsList' | 'sessionsSwitch' | 'sessionsNew'>;
type Rpc = Omit<Api, keyof PickerRpc | 'agentStart'> & typeof import('./koa-files.ts');
export type Access = 'ready' | 'session' | 'alive' | 'dialog' | 'failed' | 'any';
export type Scope = { scope: 'root' } | { scope: 'agent' | 'job'; access: Access };
export type PickerScope = { scope: 'picker'; access: 'ready' | 'session' };
type Handlers<R extends Record<keyof R, (...args: never[]) => unknown>, Req> = { [K in keyof R]: (req: Req, ...args: Parameters<R[K]>) => ReturnType<R[K]> };
export type Program<Req, Picker> = {
  enter(session: Partial<Session>, scope: Scope): Req;
  enter(session: Session, scope: PickerScope): Picker;
  agentStart: Api['agentStart'];
  closeDialog(request: Parameters<Api['dialog']>[0]): { token?: string } | undefined;
  api: Handlers<Rpc, Req>;
  picker: Handlers<PickerRpc, Picker>;
  events(subscriber: Subscriber, view: string | null, cursor: FeedCursor | null): void;
};

type Bound = Pick<Program<never, never>, 'agentStart' | 'closeDialog' | 'events'> & { run: typeof run; runPicker: typeof runPicker };

export function bind<Req, Picker>(p: Program<Req, Picker>): Bound {
  return {
    agentStart: p.agentStart, closeDialog: p.closeDialog, events: p.events,
    run(name, scope, ...args) {
      const request = args[0];
      const session = scope.scope === 'root' ? {} : { view: 'view' in request ? request.view : undefined, sessionId: 'sessionId' in request ? request.sessionId : undefined };
      return p.api[name](p.enter(session, scope), ...args);
    },
    runPicker(name, scope, ...args) {
      return p.picker[name](p.enter(args[0], scope), ...args);
    },
  };
}

function signalOf(args: readonly unknown[]): AbortSignal {
  const signal = args.at(-1);
  if (!(signal instanceof AbortSignal)) throw new Error('RPC has no signal');
  return signal;
}

export function run<K extends keyof Rpc>(name: K, scope: Scope, ...args: Parameters<Rpc[K]>): ReturnType<Rpc[K]> {
  return program(signalOf(args)).run(name, scope, ...args);
}

export function runPicker<K extends keyof PickerRpc>(name: K, scope: PickerScope, ...args: Parameters<PickerRpc[K]>): ReturnType<PickerRpc[K]> {
  return program(signalOf(args)).runPicker(name, scope, ...args);
}

export function refuse(message: string, refusal: Refusal): RpcError { return new RpcError(message, refusal); }
