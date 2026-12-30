// The one module of webview/app that sends a signal.

/** Ends this process and the rest of its process group. Does nothing if it does not lead a group. */
export function endOwnGroup() {
  // The kernel finds a group with this ID only if this process leads it. So this can never reach
  // the group of a parent, such as the pane's group.
  try { process.kill(-process.pid, "SIGKILL"); } catch {}
}
