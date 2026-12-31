// Drives the pages of the planner app in WebKit. Argument: JSON with `koa` (the directory with Playwright),
// `socket`, `headers` (of the ko client) and `panes` (`todos`, `calendar`, `contacts`).
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

const { koa, socket, headers, panes } = JSON.parse(process.argv[2]);
const limit = 15_000;
const servers = [];
let browser;

const install = `Run "npm ci" and "npx playwright install webkit" in ${koa}.`;

// A page of ko has its pane as its origin and its paths under the pane's webview. A browser cannot
// speak to a unix socket, so each pane gets a server of its own on 127.0.0.1.
// The page tools run only at a `ko:` address, which no script can fake, so the bridge changes that one
// comparison in the document. All else that the page sends stays.
async function bridge(pane) {
  let address;
  const server = createServer((incoming, outgoing) => {
    const { host, origin } = incoming.headers;
    if (host !== address || origin !== undefined && origin !== `http://${address}`) return outgoing.writeHead(403).end();
    const sent = { ...incoming.headers, ...Object.fromEntries(headers), host: "ko" };
    delete sent.connection;
    if (sent.origin !== undefined) sent.origin = `ko://${pane}`;
    const forwarded = request({ socketPath: socket, method: incoming.method, headers: sent,
      path: `/panes/${pane}/webview${incoming.url}` }, reply => {
      if (reply.headers["content-type"]?.startsWith("text/html")) return rewrite(reply, outgoing);
      outgoing.writeHead(reply.statusCode, reply.headers);
      outgoing.flushHeaders();
      reply.pipe(outgoing);
    });
    forwarded.on("error", () => outgoing.destroy());
    outgoing.on("close", () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
  servers.push(server);
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  address = `127.0.0.1:${server.address().port}`;
  return `http://${address}/`;
}

async function rewrite(reply, outgoing) {
  const chunks = [];
  for await (const chunk of reply) chunks.push(chunk);
  const source = Buffer.concat(chunks).toString();
  const check = /(protocol\s*!==?\s*)"ko:"/g;
  if (source.match(check)?.length !== 1) {
    console.error("the document does not have one check of the ko: protocol");
    return outgoing.destroy();
  }
  const body = source.replace(check, '$1"http:"');
  outgoing.writeHead(reply.statusCode, { ...reply.headers, "content-length": Buffer.byteLength(body) });
  outgoing.end(body);
}

async function open(name) {
  const page = await browser.newPage();
  page.setDefaultTimeout(limit);
  page.on("pageerror", error => console.error(`${name}: ${error}`));
  await page.goto(await bridge(panes[name]));
  return page;
}

function check(value, what) {
  if (!value) throw new Error(what);
}

async function add(page, title, due) {
  await page.getByLabel("What to do").fill(title);
  if (due) await page.getByLabel("Tomorrow, on the calendar").check();
  await page.getByRole("button", { name: "Add" }).click();
  const row = page.locator("ul li", { hasText: title });
  // An error of the page ends the wait as a new row does.
  await row.or(page.locator("[role=alert]:not(:empty)")).first().waitFor();
  await noError(page);
  await page.waitForFunction(() => {
    const form = document.querySelector("form");
    return form.elements.title.value === "" && !form.elements.due.checked;
  });
  return row;
}

async function noError(page) {
  const error = await page.locator("[role=alert]").textContent();
  check(error === "", `the page shows: ${error}`);
}

async function run() {
  let webkit;
  try {
    ({ webkit } = createRequire(join(koa, "package.json"))("playwright"));
    browser = await webkit.launch({ timeout: limit });
  } catch (error) {
    throw new Error(`Playwright with WebKit is missing. ${install}`, { cause: error });
  }
  const todos = await open("todos");
  await todos.getByRole("button", { name: "Add" }).waitFor();
  const plain = await add(todos, "Plain row", false);
  check(await plain.locator("time").count() === 0, "a row without a date has a time");
  const dated = await add(todos, "Dated row", true);
  await dated.locator("time").waitFor();
  await todos.locator("ol li", { hasText: "Dated row" }).waitFor();
  await plain.getByRole("checkbox").check();
  await plain.locator("s", { hasText: "Plain row" }).waitFor();
  check(await plain.getByRole("checkbox").isDisabled(), "the done row can be ticked");
  await noError(todos);

  const calendar = await open("calendar");
  await calendar.locator("li", { hasText: "Dated row" }).locator("time").waitFor();

  const contacts = await open("contacts");
  // The row of the first reply of the watch. The test adds the next contact after it.
  await contacts.locator("li", { hasText: "ada@example.com" }).waitFor();
  console.log("CONTACTS-OPEN");
  await contacts.locator("li", { hasText: "grace@example.com" }).waitFor();
}

const deadline = setTimeout(() => {
  console.error("the pages did not finish in time");
  process.exit(1);
}, 60_000);
try {
  await run();
} finally {
  clearTimeout(deadline);
  await browser?.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
}
