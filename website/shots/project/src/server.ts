import { createServer } from "node:http";
import { harbours, predict } from "./tides.ts";

const port = Number(process.env.PORT ?? 4100);
const json = { "content-type": "application/json" };

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const name = url.pathname.slice(1);
  const harbour = harbours.get(name);
  if (!harbour) {
    res.writeHead(404, json);
    res.end('{"error":"unknown harbour"}');
    return;
  }
  const query = url.searchParams;
  const at = new Date(query.get("at") ?? Date.now());
  const hours = Number(query.get("hours") ?? 24);
  res.writeHead(200, json);
  res.end(JSON.stringify({
    harbour: harbour.name,
    datum: harbour.datum,
    levels: predict(harbour, at, hours),
  }));
});

server.listen(port, () => {
  console.log(`tides: http://localhost:${port}`);
});
