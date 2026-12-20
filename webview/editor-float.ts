import type { components } from "./ko-api.d.ts";

type Schema = components["schemas"];
type Rect = { x: number; y: number; cols: number; rows: number };

export async function editorCommand(paths: { project: string; agent: string }, env: { VISUAL?: string; EDITOR?: string }, read: (path: string) => Promise<string>): Promise<string[]> {
  for (const path of [paths.project, paths.agent]) {
    try {
      const config: unknown = JSON.parse(await read(path));
      if (config && typeof config === "object" && !Array.isArray(config) && "externalEditor" in config && typeof config.externalEditor === "string" && config.externalEditor.trim()) return config.externalEditor.split(" ");
    } catch { continue; }
  }
  return (env.VISUAL || env.EDITOR || "nano").split(" ");
}

export function draftFile(program: string, pane: string) {
  return { name: `${program}-draft-${pane}.md`, options: { mode: 0o600, flag: "wx" } };
}

function measure(node: Schema["LeafNode"], pane: string): { cols: number; rows: number; match?: Rect } {
  if ("pane" in node) return { cols: node.cols, rows: node.rows, ...(node.pane === pane ? { match: { x: 0, y: 0, cols: node.cols, rows: node.rows } } : {}) };
  const horizontal = node.split === "h";
  let cols = 0, rows = 0, match: Rect | undefined;
  for (const child of node.children) {
    const size = measure(child, pane);
    if (size.match) match = { ...size.match, x: size.match.x + (horizontal ? cols : 0), y: size.match.y + (horizontal ? 0 : rows) };
    cols = horizontal ? cols + size.cols + 1 : Math.max(cols, size.cols);
    rows = horizontal ? Math.max(rows, size.rows) : rows + size.rows + 1;
  }
  return { cols: horizontal ? cols - 1 : cols, rows: horizontal ? rows : rows - 1, match };
}

export function editorFloat(layout: Schema["Layout"], pane: string): (Rect & { session: string; cell_px?: Schema["CellPixels"] }) | undefined {
  for (const session of layout.sessions) {
    if (session.state !== "open") continue;
    let window: Schema["Window"] | undefined, rect: Rect | undefined;
    for (const current of session.windows) {
      rect = measure(current.tree, pane).match;
      if (rect) { window = current; break; }
    }
    const floating = session.floats.find(float => float.pane === pane);
    const parent = rect ?? floating;
    if (!parent) continue;
    const cell = window?.cell_px ?? floating?.cell_px;
    const basis = { session: session.id, ...(cell ? { cell_px: cell } : {}) };
    const small = parent.cols < 60 || parent.rows < 16;
    if (!window && small) return { ...basis, x: parent.x, y: parent.y, cols: 60, rows: 16 };
    const over = window && small ? { x: 0, y: 0, cols: window.cols, rows: window.rows } : parent;
    const fit = (room: number, min: number, whole?: number) => {
      const size = small ? min : Math.max(min, Math.floor(room * 0.8));
      return whole === undefined ? size : Math.max(1, Math.min(size, whole - 2));
    };
    const cols = fit(over.cols, 60, window?.cols), rows = fit(over.rows, 16, window?.rows);
    const center = (at: number, room: number, size: number, whole?: number) => {
      const start = at + Math.floor((room - size) / 2);
      return whole === undefined ? start : Math.max(1, Math.min(start, whole - size - 1));
    };
    return { ...basis, x: center(over.x, over.cols, cols, window?.cols), y: center(over.y, over.rows, rows, window?.rows), cols, rows };
  }
}
