export type DashboardApp = { kind: "file" | "directory"; id: string; name: string; description: string };
export type DashboardService = {
  kind: "connected" | "ready"; key: string; id?: string; name: string;
  title?: string; description?: string; connectedAt: number; tools: readonly string[];
} | { kind: "failed"; path: string; error: string; stack?: string }
  | { kind: "starting"; path: string; step: string };

/** The rows of one file, or of the service of a connection. */
export type LogTarget = { file: string } | { name: string };
export type LogEntry = { time: number; level: "debug" | "info" | "warn" | "error"; file: string; text: string };

/** A new read of `.koapp/apps`. */
export type AppList = Pick<DashboardSnapshot, "apps" | "issues"> | { error: string };

export type DashboardSnapshot = {
  project: string;
  apps: readonly DashboardApp[];
  issues: readonly { id: string; message: string }[];
  services:
    | { kind: "live"; rows: readonly DashboardService[] }
    | { kind: "connecting" }
    | { kind: "unavailable" | "disconnected" | "reconnecting" | "failed"; reason: string };
};
