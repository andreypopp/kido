import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { components } from "../ko-api.d.ts";
import { listApps } from "./dashboard-apps.ts";
import { type Approved, checkProject } from "./dashboard-trust.ts";

type NewWindow = components["schemas"]["NewWindow"];
type Placement = components["schemas"]["Placement"];

export function wireId(value: unknown, prefix: string): value is string {
  if (typeof value !== "string" || !value.startsWith(prefix)) return false;
  const digits = value.slice(prefix.length);
  return /^(0|[1-9][0-9]*)$/.test(digits)
    && (digits.length < 20 || (digits.length === 20 && digits <= "18446744073709551615"));
}

function checkDirectory(path: string): void {
  if (!lstatSync(path).isDirectory() || !realpathSync.native(path, "buffer").equals(Buffer.from(path))) {
    throw new Error("Unsafe app directory.");
  }
}

export async function appView(project: Approved, edge: {
  session: string;
  owner: string;
  postIfCurrent(body: NewWindow, signal?: AbortSignal): Promise<Placement>;
}) {
  const { session, owner } = edge;
  if (!wireId(session, "session_") || !wireId(owner, "pane_")) {
    throw new Error("Invalid app launch binding.");
  }
  const postIfCurrent = edge.postIfCurrent.bind(edge);
  const byId = (apps: Awaited<ReturnType<typeof listApps>>["apps"]) => new Map(apps.map(app => [app.id, { ...app }]));
  const inventory = await listApps(project);
  // `open` takes the apps of the last list which the view got.
  let listed = byId(inventory.apps);
  return {
    ...inventory,
    async list() {
      const next = await listApps(project);
      listed = byId(next.apps);
      return next;
    },
    name: (id: string) => listed.get(id)?.name,
    /** Gives the pane of the new app. */
    async open(id: string, signal?: AbortSignal): Promise<string> {
      signal?.throwIfAborted();
      if (typeof id !== "string" || !id || id === "." || id === ".." || id.includes("/") || id.includes("\0")) {
        throw new Error("Invalid app ID.");
      }
      const kind = listed.get(id)?.kind;
      if (!kind) throw new Error("App was not in this view.");
      const { apps } = await listApps(project);
      const app = apps.find(app => app.id === id && app.kind === kind);
      if (!app) throw new Error("App is no longer available in this view.");

      const cwd = project.root;
      const config = join(cwd, ".koapp");
      const root = join(config, "apps");
      const path = join(root, app.id);
      const entry = app.kind === "directory" ? join(path, "page.ts") : path;
      checkProject(project);
      try {
        checkDirectory(config);
        checkDirectory(root);
        if (app.kind === "directory") {
          checkDirectory(path);
          const html = lstatSync(join(path, "page.html"), { throwIfNoEntry: false });
          if (html && !html.isFile()) throw new Error();
        }
        if (!lstatSync(entry).isFile()) throw new Error();
      } catch {
        throw new Error("Cannot use the app launch paths.");
      }
      const argv = [
        process.execPath, "--require", join(import.meta.dirname, "start.cjs"), join(import.meta.dirname, "cli.ts"), "run", entry,
      ];
      if (app.kind === "file") argv.push("--ko-page-only");
      argv.push("--ko-watch");
      const placement = await postIfCurrent({
        session, parent: owner, name: app.name, cwd, command: { type: "page", argv },
        env: [{ name: "NODE_OPTIONS", value: "" }, { name: "NODE_PATH", value: "" }],
      }, signal);
      if (!placement || placement.session !== session || !wireId(placement.window, "window_") || !wireId(placement.pane, "pane_")) {
        throw new Error("Invalid app placement.");
      }
      return placement.pane;
    },
  };
}
