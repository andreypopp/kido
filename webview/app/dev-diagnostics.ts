export type Diagnostic = { location: string; message: string; code?: number; excerpt?: string };
export type Diagnostics = { source: "type check" | "build"; items: Diagnostic[] };

export function formatCheck(items: Diagnostic[]): string {
  return items.map(({ location, code, message }) =>
    `${location ? location + ": " : ""}error${code === undefined ? "" : ` TS${code}`}: ${message}`).join("\n");
}
