export type DashboardApp = { kind: "file" | "directory"; id: string; name: string; description: string };
/** An app as the host gives it: with the ID of its status record and its name as that record has it. */
export type ListedApp = DashboardApp & { record: string; title: string };
/** What the host says of an app; one without a state runs in a frame or not at all. */
export type AppState = { state: "starting" } | { state: "failed"; reason: string }
  | { state: "undocked" };
export type DashboardRow = { app: ListedApp; state?: AppState };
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

/** A frame of the dashboard, a float, or a new tab. */
export type LaunchPlace = "frame" | "float" | "tab";
/** The launch which a frame shows, or the pane of an app which has its own. */
export type Opened = { frame: string } | { pane: string };
/** The states by app ID. */
export type PlaceState = { states: Record<string, AppState> };

export type DashboardSnapshot = {
  project: string;
  place?: PlaceState;
  apps: readonly ListedApp[];
  issues: readonly { id: string; message: string }[];
  services:
    | { kind: "live"; rows: readonly DashboardService[] }
    | { kind: "connecting" }
    | { kind: "unavailable" | "disconnected" | "reconnecting" | "failed"; reason: string };
};
