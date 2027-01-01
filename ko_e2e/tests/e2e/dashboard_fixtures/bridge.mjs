// A browser view of the pages of ko. `socket` and `headers` are those of a ko client.
import { createServer, request } from "node:http";

let socket, headers;
export function connect(input) {
  ({ socket, headers } = input);
}

let most = 0;
/** The largest number of requests which waited for their turn. */
export const waited = () => most;

const streams = new Set();
let gate;
/** Ends the shared stream of the page; the next one waits until the caller of the result lets it go. */
export function cut() {
  const { promise, resolve } = Promise.withResolvers();
  gate = promise;
  for (const stream of streams) stream.destroy();
  return () => { gate = undefined; resolve(); };
}

// A page of Kido.app has at most six requests open; the others wait.
function limited(serve) {
  let running = 0;
  const queue = [];
  function next() {
    while (running < 6 && queue.length) {
      const [incoming, outgoing] = queue.shift();
      if (outgoing.destroyed) continue;
      running++;
      outgoing.once("close", () => { running--; next(); });
      serve(incoming, outgoing);
    }
  }
  return (incoming, outgoing) => {
    queue.push([incoming, outgoing]);
    next();
    most = Math.max(most, queue.length);
  };
}

// A page of ko has its pane as its origin and its paths under the pane's webview. A browser cannot
// speak to a unix socket, so each pane gets a server of its own on 127.0.0.1.
// The page tools run only at a `ko:` address, which no script can fake, so the bridge changes that one
// comparison in the document. All else that the page sends stays.
export async function bridge(pane, servers, optional = false) {
  let address;
  const server = createServer(limited(async function serve(incoming, outgoing) {
    if (incoming.method === "GET" && incoming.url.startsWith("/@app/@streams?")) {
      await gate;
      streams.add(outgoing);
      outgoing.once("close", () => streams.delete(outgoing));
      if (outgoing.destroyed) return;
    }
    const { host, origin } = incoming.headers;
    if (host !== address || origin !== undefined && origin !== `http://${address}`) return outgoing.writeHead(403).end();
    const sent = { ...incoming.headers, ...Object.fromEntries(headers), host: "ko" };
    delete sent.connection;
    if (sent.origin !== undefined) sent.origin = `ko://${pane}`;
    const forwarded = request({ socketPath: socket, method: incoming.method, headers: sent,
      path: `/panes/${pane}/webview${incoming.url}` }, reply => {
      // The dashboard's own document has no such check; the documents of the apps do.
      if (reply.headers["content-type"]?.startsWith("text/html")) return rewrite(reply, outgoing, optional && !incoming.url.startsWith("/@app/"));
      outgoing.writeHead(reply.statusCode, reply.headers);
      outgoing.flushHeaders();
      reply.pipe(outgoing);
    });
    forwarded.on("error", () => outgoing.destroy());
    outgoing.on("close", () => forwarded.destroy());
    incoming.pipe(forwarded);
  }));
  servers.push(server);
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  address = `127.0.0.1:${server.address().port}`;
  return `http://${address}/`;
}

async function rewrite(reply, outgoing, optional) {
  const chunks = [];
  for await (const chunk of reply) chunks.push(chunk);
  const source = Buffer.concat(chunks).toString();
  const check = /(protocol\s*!==?\s*)"ko:"/g;
  if ((source.match(check)?.length ?? 0) !== (optional ? 0 : 1)) {
    console.error("the document does not have one check of the ko: protocol");
    return outgoing.destroy();
  }
  const body = source.replace(check, '$1"http:"');
  outgoing.writeHead(reply.statusCode, { ...reply.headers, "content-length": Buffer.byteLength(body) });
  outgoing.end(body);
}
