import assert from "node:assert/strict";
import { test } from "node:test";
import { draftFile, editorCommand, editorFloat } from "../webview/editor-float.ts";
import type { components } from "../webview/ko-api.d.ts";
import { editorSettings } from "./editor.ts";

test("editor order is project, agent, VISUAL, EDITOR, then nano", async () => {
  const paths = { project: "/project/.pi/settings.json", agent: "/agent/settings.json" };
  const settings = new Map([[paths.project, '{"externalEditor":"nvim -f"}'], [paths.agent, '{"externalEditor":"emacs"}']]);
  const read = async (path: string) => {
    const value = settings.get(path);
    if (value === undefined) throw Error("No settings");
    return value;
  };
  assert.deepEqual(await editorCommand(paths, { VISUAL: "vi", EDITOR: "micro" }, read), ["nvim", "-f"]);
  settings.set(paths.project, "invalid JSON");
  assert.deepEqual(await editorCommand(paths, { VISUAL: "vi", EDITOR: "micro" }, read), ["emacs"]);
  settings.delete(paths.agent);
  assert.deepEqual(await editorCommand(paths, { VISUAL: "vi", EDITOR: "micro" }, read), ["vi"]);
  assert.deepEqual(await editorCommand(paths, { VISUAL: "", EDITOR: "micro" }, read), ["micro"]);
  assert.deepEqual(await editorCommand(paths, {}, read), ["nano"]);
  assert.deepEqual(draftFile("koa", "pane_1"), { name: "koa-draft-pane_1.md", options: { mode: 0o600, flag: "wx" } });
});

test("the editor settings are those of the project and of koa", () => {
  const project = "/project/.pi/settings.json";
  assert.deepEqual(editorSettings("/project", { XDG_CONFIG_HOME: "/c" }, "/home/u"), { project, agent: "/c/koa/settings.json" });
  assert.deepEqual(editorSettings("/project", { XDG_CONFIG_HOME: "" }, "/home/u"), { project, agent: "/home/u/.config/koa/settings.json" });
});

test("a child editor uses the parent's session, cell size, and centred rectangle", () => {
  const layout: components["schemas"]["Layout"] = { sessions: [{ state: "open", id: "session_1", name: "review", vars: {},
    windows: [{ id: "window_1", name: "diff", vars: {}, focus: "pane_2", cols: 120, rows: 40, cell_px: { width: 8, height: 16 },
      tree: { split: "h", children: [{ pane: "pane_1", cols: 24, rows: 40 }, { pane: "pane_2", cols: 95, rows: 40 }] } }],
    floats: [{ pane: "pane_3", x: 7, y: 3, z: 0, border: true, title: "diff", cols: 30, rows: 10, cell_px: { width: 10, height: 20 } }],
  }] };
  assert.deepEqual(editorFloat(layout, "pane_2"), { session: "session_1", x: 34, y: 4, cols: 76, rows: 32, cell_px: { width: 8, height: 16 } });
  assert.deepEqual(editorFloat(layout, "pane_1"), { session: "session_1", x: 30, y: 12, cols: 60, rows: 16, cell_px: { width: 8, height: 16 } });
  assert.deepEqual(editorFloat(layout, "pane_3"), { session: "session_1", x: 7, y: 3, cols: 60, rows: 16, cell_px: { width: 10, height: 20 } });
  assert.equal(editorFloat(layout, "pane_9"), undefined);
});
