import { createHash } from "node:crypto";
import type { DashboardRow } from "./dashboard-types.ts";
import { cleanTitle } from "./title.ts";

export const appRecord = (id: string) => `app/${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

const states = { starting: "working", failed: "error", undocked: "idle" } as const;

function records(rows: readonly DashboardRow[]) {
  return rows.map(({ app, state }) => {
    const msg = state?.state === "failed" ? cleanTitle(state.reason, 2048) : "";
    return { id: app.record, title: app.title, selectable: true, state: state ? states[state.state] : "idle",
      ...(msg && { msg }), ...(state?.state === "undocked" && { label: "Undocked" }) };
  });
}

/**
 * Writes one record for each app under the dashboard's pane, one write at a time. ko gives a pane the
 * title of one of its records, so the root record with the fixed `title` is written after the others.
 */
export function recordWriter(title: string, write: (report: object) => Promise<void>) {
  let wanted: ReturnType<typeof records> = [];
  let sent: string | undefined;
  /** The records which are in error at ko, and with them the root. */
  let failed = new Set<string>();
  let work: Promise<void> | undefined;
  let stopped = false;
  const root = (state: string) => write({ type: "set", id: "", state, title });

  async function send(list: typeof wanted) {
    const errors = new Set(list.filter(record => record.state === "error").map(record => record.id));
    const state = list.some(record => record.state === "working") ? "working" : errors.size ? "error" : "idle";
    // A root which stays in error does not outrank a new failure.
    if (failed.size && [...errors].some(id => !failed.has(id))) await root("idle");
    await write({ type: "replace_subtrees", roots: ["app"], records: list });
    await root(state);
    failed = state === "error" ? errors : new Set();
  }

  function pump() {
    const next = JSON.stringify(wanted);
    if (stopped || work || next === sent) return;
    let written = false;
    work = send(wanted).then(() => { sent = next; written = true; }, () => { sent = undefined; })
      .finally(() => {
        work = undefined;
        // A write which failed is tried again at the next `set`.
        if (written) pump();
      });
  }

  return {
    set(rows: readonly DashboardRow[]) { wanted = records(rows); pump(); },
    /** No more writes. Gives the write which is in work. */
    stop(): Promise<void> | undefined {
      stopped = true;
      return work;
    },
  };
}
