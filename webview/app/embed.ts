import { createConnection } from "node:net";
import type { Remote } from "../index.ts";

/** The dashboard shows this app in a frame: the app serves a socket, and the host at `path` is its view. */
function attach(path: string) {
  const ends: (() => void)[] = [];
  const socket = createConnection(path);
  let status: Parameters<Remote["onStatus"]>[0] | undefined;
  socket.on("error", () => {});
  socket.on("close", () => {
    // A build is running, so no view can end the app.
    if (!ends.length) process.exit(0);
    for (const end of ends) end();
  });
  socket.resume();
  const remote: Remote = {
    embedded: true,
    serve(served) {
      socket.write(`${JSON.stringify({ socket: served })}\n`);
      status!({ type: "surface", surface: { type: "page", serving: true, page: { path: "/" } } });
      status!({ type: "supported", supported: true });
    },
    onStatus(listener) { status = listener; },
    onEnd(listener) { ends.push(listener); },
    show() {},
    hide() {},
  };
  /** The host keeps the requests for the next process. Call this before the server closes. */
  function restarting() { socket.write(`${JSON.stringify({ restarting: true })}\n`); }
  return { path, remote, restarting };
}

const path = process.env.KO_APP_EMBED;
delete process.env.KO_APP_EMBED;

export const embed = path === undefined ? undefined : attach(path);
