export type DashboardApp = { kind: "file" | "directory"; id: string; name: string; description: string };
export type DashboardService = {
  kind: "connected" | "ready"; key: string; id?: string; name: string;
  title?: string; description?: string; connectedAt: number; tools: readonly string[];
} | { kind: "failed"; path: string; error: string; stack?: string }
  | { kind: "starting"; path: string; step: string };

export type DashboardSnapshot = {
  project: string;
  apps: readonly DashboardApp[];
  issues: readonly { id: string; message: string }[];
  services:
    | { kind: "live"; rows: readonly DashboardService[] }
    | { kind: "connecting" }
    | { kind: "unavailable" | "disconnected" | "reconnecting" | "failed"; reason: string };
};
