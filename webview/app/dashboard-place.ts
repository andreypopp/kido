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
  clock: { pause(signal: AbortSignal, ms: number): Promise<void>; now(): number } =
    { pause: (signal, ms) => delay(ms, undefined, { signal }), now: () => performance.now() }) {
  let slot: { appId: string; pane: string; name: string } | undefined;
  let starting: string | undefined;
  let launches = 0;
  let restoring: Promise<void> | undefined;
  // `pane` is the one the reason is about; with `beside` the reason ends also when it leaves the place.
  let kept: { id: string; reason: string; pane: string; beside: boolean } | undefined;
  const current = (panes: PaneFacts[]) => panes.find(row => row.pane === slot?.pane && row.state === "live" && row.beside);

  async function retire(old: NonNullable<typeof slot>, id: string, pane: string, name: string, launch: number, signal: AbortSignal) {
    // An app serves before its onInit can fail, and nobody waits here.
    await clock.pause(signal, 500);
    if (launch === launches) {
      let panes = await edge.panes(signal);
      // An app which fails closes its view some time before its process ends.
      const deadline = clock.now() + 60_000;
      while (launch === launches && clock.now() < deadline && panes.some(row => row.pane === pane && !row.serving)) {
        await clock.pause(signal, 100);
        panes = await edge.panes(signal);
      }
      if (launch === launches && !panes.some(row => row.pane === pane) && panes.some(row => row.pane === old.pane && row.state === "live")) {
        // A launch from here on waits for this, and finds the old app in the slot.
        restoring = (async () => {
          const back = await edge.place(old.pane, undefined, signal)
            || (await edge.panes(signal)).some(row => row.pane === old.pane && row.beside);
          if (back) slot = old;
          if (launch === launches) kept = { id, reason: `${name} did not start.`, pane: old.pane, beside: back };
        })();
        return restoring;
      }
    }
    if (!await edge.close(old.pane, signal) && launch === launches) {
      kept = { id, reason: `${old.name} could not be closed. It is in its own tab.`, pane: old.pane, beside: false };
    }
  }

  async function open(id: string, place: LaunchPlace, signal: AbortSignal): Promise<Opened> {
    signal.throwIfAborted();
    const name = apps.name(id) ?? id;
    if (place === "tab") return { pane: await apps.open(id, signal) };
    kept = undefined;
    const launch = ++launches;
    // The slot is not right while an old app goes back to its place.
    await restoring?.catch(() => {});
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
        const previous = slot!;
        slot = { appId: id, pane, name };
        // The new app is in place, so the answer does not wait for the old one.
        void retire(previous, id, pane, name, launch, signal).catch(() => {});
        return { pane };
      }
      if (clock.now() >= deadline) return keeping(pane, `${name} is still starting in its own tab.`);
      await clock.pause(signal, 10);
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
