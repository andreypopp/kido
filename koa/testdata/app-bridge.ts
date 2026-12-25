import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { ko, type ShownRecord } from '../../webview/app/client.ts';

type Message = { document: number; after: number; selected: string | null };
type Scope = { ko?: object; __koPick?: (document: number, serial: number, id: string) => Promise<ShownRecord | undefined>; reportError(error: unknown): void };

// The page's half of Kido.app's selection (docs/design-app.md, "The selection of a page"). Its source goes into visual pages, so it uses no name of this module.
function installSelection(scope: Scope, document: number, serial: number, seed: string | undefined, post: (message: Message) => void, check: (target: string | ShownRecord | undefined) => ShownRecord | undefined): void {
  const listeners = new Set<(selected: ShownRecord) => unknown>();
  let selected: ShownRecord | undefined = seed === undefined ? undefined : { id: seed }, given = false;
  Object.defineProperties(scope.ko ??= {}, {
    selected: { configurable: true, get: () => selected },
    select: { configurable: true, value(target: string | ShownRecord | undefined) {
      selected = check(target);
      given = true;
      post({ document, after: serial, selected: selected === undefined ? null : JSON.stringify(selected) });
    } },
    onSelect: { configurable: true, value(listener: (selected: ShownRecord) => unknown) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    } },
  });
  scope.__koPick = async (generation, pick, id) => {
    if (generation !== document) return;
    const repeated = pick <= serial;
    if (!repeated) serial = pick;
    if (!listeners.size) {
      if (!given) selected = undefined;
    } else if (!repeated) {
      if (selected?.id !== id) { selected = { id }; given = false; }
      const shown = selected;
      await Promise.all([...listeners].map(listener => new Promise(resolve => resolve(listener(shown))).catch(error => scope.reportError(error))));
    }
    return selected;
  };
}

const check = (target: string | ShownRecord | undefined) => { ko.select(target); return ko.selected; };

/** The script of a visual page. It bundles the SDK, so the page half checks a record with the SDK's rules. */
export function visualApp(): string {
  const sdk = buildSync({ entryPoints: [fileURLToPath(new URL('../../webview/app/client.ts', import.meta.url))], bundle: true, format: 'iife', globalName: 'sdk', define: { __APP_BUILD__: '""' }, write: false }).outputFiles[0].text;
  // The select before the install makes the bundled SDK keep its own selection, whose check it is.
  return `(()=>{${sdk}sdk.ko.select(undefined);(${installSelection})(window,1,0,undefined,()=>{},t=>{sdk.ko.select(t);return sdk.ko.selected});let serial=0;window.koaPick=id=>window.__koPick(1,++serial,id)})()`;
}

/** The app's half for one view: its serial, the pick that it holds and the records that reached it. */
export function fakeApp(scope: Scope, seed?: string) {
  let serial = 0, held: number | undefined;
  const selects: (ShownRecord | undefined)[] = [];
  installSelection(scope, 1, serial, seed, message => {
    if (message.document !== 1 || held !== undefined && message.after < held) return;
    selects.push(message.selected === null ? undefined : JSON.parse(message.selected));
    if (message.after === held) held = undefined;
  }, check);
  return {
    selects,
    async pick(id: string): Promise<ShownRecord | undefined> {
      const mine = held = ++serial;
      const record = await scope.__koPick!(1, mine, id);
      if (mine === serial) held = undefined;
      return record && JSON.parse(JSON.stringify(record));
    },
  };
}
