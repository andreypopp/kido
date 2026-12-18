import { RpcError } from '../webview/app/server.ts';
import type { Subscriber } from './koa-feed.ts';
import type { FeedCursor, Refusal, Session } from './koa-records.ts';

export type Api = typeof import('./koa-api.ts');
type Rpc = Omit<Api, 'agentStart'> & typeof import('./koa-files.ts');
export type Access = 'ready' | 'session' | 'alive' | 'dialog' | 'failed' | 'any';
type Scope = { scope: 'root' } | { scope: 'agent' | 'job'; access: Access };
export type Program<Req> = {
  enter(session: Partial<Session>, scope: Scope): Req;
  closeDialog(request: Parameters<Api['dialog']>[0]): { token?: string } | undefined;
  agentStart: Api['agentStart'];
  api: { [K in keyof Rpc]: (req: Req, ...args: Parameters<Rpc[K]>) => ReturnType<Rpc[K]> };
  events(subscriber: Subscriber, view: string | null, cursor: FeedCursor | null): void;
};

type Bound = Pick<Program<never>, 'closeDialog' | 'events' | 'agentStart'> & { run: typeof run };
let bound: Bound | undefined;

export function bind<Req>(p: Program<Req>): void {
  bound = {
    closeDialog: p.closeDialog, events: p.events, agentStart: p.agentStart,
    run(name, scope, ...args) {
      const request = args[0];
      const session = scope.scope === 'root' ? {} : { view: 'view' in request ? request.view : undefined, sessionId: 'sessionId' in request ? request.sessionId : undefined };
      return p.api[name](p.enter(session, scope), ...args);
    },
  };
}

export function program(): Bound {
  if (!bound) throw new Error('koa program is not bound');
  return bound;
}

export function run<K extends keyof Rpc>(name: K, scope: Scope, ...args: Parameters<Rpc[K]>): ReturnType<Rpc[K]> {
  return program().run(name, scope, ...args);
}

export function refuse(message: string, refusal: Refusal): RpcError { return new RpcError(message, refusal); }
