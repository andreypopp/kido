import { setTimeout as delay } from "node:timers/promises";
import type { LaunchPlace, Opened, PlaceState } from "./dashboard-types.ts";

/** A pane which this run of the dashboard opened and which is not gone. */
export type PaneFacts = {
  pane: string; state: "starting" | "live"; beside: boolean; serving: boolean; closeable: boolean; children: boolean;
};

export type PlaceEdge = {
  panes(signal: AbortSignal): Promise<PaneFacts[]>;
  place(pane: string, over: string | undefined, signal: AbortSignal): Promise<boolean>;
  close(pane: string, signal: AbortSignal): Promise<boolean>;
};

export type PlaceApps = {
  name(id: string): string | undefined;
  open(id: string, signal: AbortSignal): Promise<string>;
};

export class NotStarted extends Error {}

const keep = (old: PaneFacts, oldName: string, name: string) => old.closeable
  ? `${oldName} asks before it closes. Close it, then open ${name} again.`
  : old.children ? `${oldName} has other panes open. Close them, then open ${name} again.` : undefined;

export function appLauncher(edge: PlaceEdge, apps: PlaceApps,
  clock = { pause: (signal: AbortSignal) => delay(10, undefined, { signal }), now: () => performance.now() }) {
  let slot: { appId: string; pane: string; name: string } | undefined;
  let starting: string | undefined;
  let launches = 0;
  // `pane` is the one the reason is about; with `beside` the reason ends also when it leaves the place.
  let kept: { id: string; reason: string; pane: string; beside: boolean } | undefined;
  const current = (panes: PaneFacts[]) => panes.find(row => row.pane === slot?.pane && row.state === "live" && row.beside);

  async function open(id: string, place: LaunchPlace, signal: AbortSignal): Promise<Opened> {
    signal.throwIfAborted();
    const name = apps.name(id) ?? id;
    if (place === "tab") return { pane: await apps.open(id, signal) };
    kept = undefined;
    const launch = ++launches;
    const read = async () => {
      const panes = await edge.panes(signal);
      signal.throwIfAborted();
      return panes;
    };
    const keeping = (pane: string, reason: string, about = pane, beside = false): Opened => {
      kept = { id, reason, pane: about, beside };
      return { pane, kept: reason };
    };
    const old = slot && current(await read());
    if (old) {
      if (slot!.appId === id) return { pane: old.pane };
      const reason = keep(old, slot!.name, name);
      if (reason) return keeping(old.pane, reason, old.pane, true);
    }
    const pane = await apps.open(id, signal);
    const put = async (over?: string) => {
      signal.throwIfAborted();
      const done = await edge.place(pane, over, signal);
      signal.throwIfAborted();
      // An edit can be done and still be answered with an error.
      return done || (await read()).some(row => row.pane === pane && row.beside);
    };
    const take = async (): Promise<Opened> => {
      if (!await put()) return keeping(pane, `${name} is open in its own tab.`);
      slot = { appId: id, pane, name };
      return { pane };
    };
    if (!old) return take();
    const oldName = slot!.name;
    const deadline = clock.now() + 60_000;
    for (;;) {
      const panes = await read();
      const made = panes.find(row => row.pane === pane);
      if (!made) throw new NotStarted(`${name} did not start.`);
      const before = current(panes);
      if (!before) return take();
      if (made.serving) {
        const reason = keep(before, oldName, name);
        if (reason) {
          signal.throwIfAborted();
          const closed = await edge.close(pane, signal);
          return keeping(before.pane, closed ? reason : `${reason} ${name} is open in its own tab.`, before.pane, true);
        }
        if (!await put(before.pane)) return keeping(pane, `${name} is open in its own tab.`);
        slot = { appId: id, pane, name };
        // The new app is in place, so the answer does not wait for the old one to close.
        void edge.close(before.pane, signal).then(closed => {
          if (!closed && launch === launches) keeping(pane, `${oldName} could not be closed. It is in its own tab.`, before.pane);
        }).catch(() => {});
        return { pane };
      }
      if (clock.now() >= deadline) return keeping(pane, `${name} is still starting in its own tab.`);
      await clock.pause(signal);
      signal.throwIfAborted();
    }
  }

  return {
    async open(id: string, place: LaunchPlace, signal: AbortSignal) {
      if (place === "beside") starting = id;
      try { return await open(id, place, signal); }
      finally { starting = undefined; }
    },
    async state(signal: AbortSignal): Promise<PlaceState> {
      // A launch can set a new reason while the panes are read.
      const before = kept;
      const panes = slot || before ? await edge.panes(signal) : [];
      const shown = current(panes);
      if (kept === before && before && !panes.some(row => row.pane === before.pane && (!before.beside || row.beside))) kept = undefined;
      return { ...(shown && { open: slot!.appId }), ...(starting !== undefined && { starting }),
        ...(kept && { kept: { id: kept.id, reason: kept.reason } }) };
    },
  };
}
