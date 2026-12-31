export type DashboardApp = { kind: "file" | "directory"; id: string; name: string; description: string };
export type DashboardService = {
  kind: "connected" | "ready"; key: string; id?: string; name: string;
  title?: string; description?: string; connectedAt: number; tools: readonly string[];
} | { kind: "failed"; path: string; error: string; stack?: string }
  | { kind: "starting"; path: string; step: string };

/** A table of the database, by the name of its service and its own name. */
export type DashboardTable = { service: string; name: string };

/** The rows of one file, or of the service of a connection. */
export type LogTarget = { file: string } | { name: string };
export type LogEntry = { time: number; level: "debug" | "info" | "warn" | "error"; file: string; text: string };

/** A new read of `.koapp/apps`. */
export type AppList = Pick<DashboardSnapshot, "apps" | "issues"> | { error: string };

/** Beside the dashboard, or a new tab. */
export type LaunchPlace = "beside" | "tab";
export type Opened = { pane: string; kept?: string };
/** The app beside the dashboard, the app which is starting for that place, and why the last one stayed. */
export type PlaceState = { open?: string; starting?: string; kept?: { id: string; reason: string } };

export type DashboardSnapshot = {
  project: string;
  place?: PlaceState;
  apps: readonly DashboardApp[];
  issues: readonly { id: string; message: string }[];
  services:
    | { kind: "live"; rows: readonly DashboardService[] }
    | { kind: "connecting" }
    | { kind: "unavailable" | "disconnected" | "reconnecting" | "failed"; reason: string };
};
