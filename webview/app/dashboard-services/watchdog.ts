import { Socket } from "node:net";
import { parentPort } from "node:worker_threads";
import { endOwnGroup } from "../signals.ts";

// Longer than the cleanup of the main thread (closeMs in process.ts), which ends the group itself.
const graceMs = 4000;

// Only the broker holds the write end, until it has reaped this process. Thus the pipe ends only if
// the broker is dead. This thread acts also while a service blocks the main thread.
new Socket({ fd: 4, readable: true, writable: false }).on("error", () => {})
  .on("close", () => setTimeout(endOwnGroup, graceMs)).resume();
parentPort!.postMessage("ready");
