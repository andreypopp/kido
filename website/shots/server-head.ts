import { createServer } from "node:http";
import { harbours, predict } from "./tides.ts";

const port = Number(process.env.PORT ?? 4100);
const json = { "content-type": "application/json" };

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://x");
  const harbour = harbours.get(url.pathname.slice(1));
  if (!harbour) {
    response.writeHead(404, json);
    response.end('{"error":"unknown harbour"}');
    return;
  }
  const query = url.searchParams;
  const at = new Date(query.get("at") ?? Date.now());
  const hours = Number(query.get("hours") ?? 24);
  response.writeHead(200, json);
  response.end(JSON.stringify({
    harbour: harbour.name,
    datum: harbour.datum,
    levels: predict(harbour, at, hours),
  }));
});

server.listen(port, () => {
  console.log(`tides: http://localhost:${port}`);
});
