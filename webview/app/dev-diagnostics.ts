export type Diagnostic = { location: string; message: string; excerpt?: string };
export type Diagnostics = { source: "type check" | "build"; items: Diagnostic[] };
