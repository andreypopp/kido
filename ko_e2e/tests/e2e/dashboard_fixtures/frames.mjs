// Drives the dashboard page in WebKit. Argument: JSON with `koa` (the directory with Playwright),
// `socket`, `headers` (of the ko client) and `pane` (of the dashboard). A `STEP name` line on stdout
// asks the test for an action; it answers with a line on stdin.
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { bridge, connect, cut, waited } from "./bridge.mjs";

const { koa, socket, headers, pane } = JSON.parse(process.argv[2]);
const limit = 15_000;
const servers = [];
let browser;
connect({ socket, headers });
const answers = createInterface({ input: process.stdin })[Symbol.asyncIterator]();

async function step(name) {
  console.log(`STEP ${name}`);
  await answers.next();
}

function check(value, what) {
  if (!value) throw new Error(what);
}

async function run() {
  let webkit;
  try {
    ({ webkit } = createRequire(join(koa, "package.json"))("playwright"));
    browser = await webkit.launch({ timeout: limit });
  } catch (error) {
    throw new Error(`Playwright with WebKit is missing. Run "npm ci" and "npx playwright install webkit" in ${koa}.`, { cause: error });
  }
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(limit);
  page.on("pageerror", error => console.error(`page: ${error}`));
  // A frame sends no title: the dashboard has its own.
  const titles = [];
  page.on("request", sent => {
    const { pathname } = new URL(sent.url());
    if (pathname.startsWith("/@rpc/@title") || pathname.endsWith("/@rpc/@title")) titles.push(pathname);
  });
  // `window.ko` of Kido.app, as `selectionScript` of app/App/WebviewPaneView.swift has it.
  await page.addInitScript(pane => {
    if (window !== window.top) return;
    const listeners = new Set();
    const seed = sessionStorage.getItem("seed") ?? undefined;
    let selected = seed === undefined ? undefined : { id: seed };
    const kept = window.kido = { selects: [], focused: [], focus: true };
    document.hasFocus = () => kept.focus;
    window.ko = {
      pane,
      get selected() { return selected; },
      select(target) { selected = { ...target }; kept.selects.push(selected); },
      onSelect(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      focus(pane) { if (kept.focus) kept.focused.push(pane); },
    };
    window.pick = async id => {
      if (!listeners.size) return undefined;
      if (selected?.id !== id) selected = { id };
      const shown = selected;
      await Promise.all([...listeners].map(listener => listener(shown)));
      return selected.id;
    };
    // A pick before the page has its first answer of the host.
    const early = sessionStorage.getItem("early");
    if (early !== null) window.addEventListener("DOMContentLoaded", () => { kept.early = window.pick(early); }, { once: true });
  }, pane);
  await page.goto(await bridge(pane, servers, true));
  const documents = [];
  page.on("request", sent => { if (/^\/@app\/[^/]+\/$/.test(new URL(sent.url()).pathname)) documents.push(sent.url()); });
  const tile = name => page.locator(".dashboard .launch", { hasText: name });
  const frames = page.locator("iframe");
  const area = name => page.locator(".app-area", { has: page.locator(`h2:text-is("${name}")`) });
  const frameOf = name => area(name).frameLocator("iframe");
  const front = ".app-area:not([inert]) iframe";
  const app = page.frameLocator(front);
  const shows = text => app.getByText(text, { exact: true }).waitFor();
  const shown = page.locator(".app-area:not([inert])");
  const dashboard = page.locator(".dashboard");
  async function home() {
    if (await shown.count()) await shown.locator(".home-link").click();
    await dashboard.and(page.locator(":not([inert])")).waitFor();
  }
  async function select(name, ...texts) {
    await home();
    await tile(name).click();
    await area(name).and(shown).waitFor();
    for (const text of texts) await shows(text);
  }
  const undock = () => shown.locator("button.undock").click();
  const mark = () => app.locator("body").evaluate(body => { body.dataset.mark = "1"; });
  const marked = name => frameOf(name).locator("body").getAttribute("data-mark").then(value => value === "1");
  async function live(name, text) {
    await mark();
    await step(name);
    await shows(text);
    check(await app.locator("body").getAttribute("data-mark") === "1", `${name}: the frame loaded again`);
  }
  const kido = () => page.evaluate(() => ({ selects: window.kido.selects, focused: window.kido.focused }));
  const last = async () => (await kido()).selects.at(-1);
  const focused = locator => locator.evaluate(element => element === element.ownerDocument.activeElement);
  const pick = id => page.evaluate(id => window.pick(id), id);

  await tile("zeta").waitFor();
  check((await last()).id === "", "home is not the selection at the start");
  await page.setViewportSize({ width: 700, height: 800 });
  const end = await page.locator(".dashboard .launch").evaluateAll(nodes => Math.max(...nodes.map(node => node.getBoundingClientRect().right)));
  const edge = await page.locator(".dashboard").evaluate(node => node.clientWidth - parseFloat(getComputedStyle(node.querySelector("header")).paddingRight));
  check(Math.abs(end - edge) < 1, `the tiles end at ${end}, not at ${edge}`);

  // The arrows go by the columns of the layout.
  const tiles = page.locator(".dashboard .launch");
  const count = await tiles.count();
  const at = async (index, what) => check(await focused(tiles.nth(index)), what);
  for (const width of [700, 500]) {
    await page.setViewportSize({ width, height: 800 });
    const tops = await tiles.evaluateAll(nodes => nodes.map(node => node.offsetTop));
    const columns = tops.filter(top => top === tops[0]).length;
    check(columns > 1 && columns < count, `${width}: ${columns} columns`);
    await tiles.nth(0).focus();
    await page.keyboard.press("ArrowRight");
    await at(1, `${width}: Right`);
    await page.keyboard.press("ArrowLeft");
    await at(0, `${width}: Left`);
    await page.keyboard.press("ArrowDown");
    await at(columns, `${width}: Down`);
    await page.keyboard.press("ArrowUp");
    await at(0, `${width}: Up`);
    if (count % columns) {
      await tiles.nth(count - count % columns - 1).focus();
      await page.keyboard.press("ArrowDown");
      await at(count - 1, `${width}: Down into a short row does not take its last tile`);
    }
  }
  await page.setViewportSize({ width: 700, height: 800 });
  await tiles.nth(0).focus();
  await page.keyboard.press("m");
  const filter = page.getByRole("textbox", { name: "Filter" });
  check(await filter.inputValue() === "m", "a letter does not filter");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  check(await focused(filter), "Up from the top row does not go to the filter");
  await page.keyboard.press("Escape");

  await select("list", "PAGE-ONE", "ada@example.com");
  const list = await last();
  check(/^app\/[0-9a-f]{32}$/.test(list.id) && list.title === "list", `the selection is ${JSON.stringify(list)}`);
  await live("grace", "grace@example.com");
  await select("board", "GREETING-ONE", "grace@example.com");
  const board = await last();
  await live("linus", "linus@example.com");
  await select("list", "PAGE-ONE", "linus@example.com");
  check(documents.length === 2, `a return to an app asked for its document: ${documents.length}`);

  // A pick of the sidebar selects no other id.
  const before = (await kido()).selects.length;
  check(await pick("") === "" && await shown.count() === 0, "a pick of home does not show home");
  check(await pick(board.id) === board.id, "the pick of an app changed the id");
  await area("board").and(shown).waitFor();
  check((await kido()).selects.length === before, "a pick made a select call");

  // Undock shows only with the pointer in the page or the focus of the keyboard, and moves nothing.
  const button = shown.locator("button.undock");
  const opacity = () => button.evaluate(node => getComputedStyle(node).opacity);
  await page.mouse.move(600, 400);
  check(await opacity() === "1", "no Undock with the pointer over the app");
  const title = await shown.locator("h2").boundingBox();
  await page.mouse.move(-10, -10);
  check(await opacity() === "0", "Undock shows at rest");
  check(JSON.stringify(await shown.locator("h2").boundingBox()) === JSON.stringify(title), "the title moved");
  await shown.locator(".home-link").focus();
  await page.keyboard.press("Tab");
  check(await focused(button) && await opacity() === "1", "the keyboard does not reach a visible Undock");
  await page.setViewportSize({ width: 260, height: 600 });
  const { x, width } = await button.boundingBox();
  check(x + width <= 260 - 179, `Undock is under the toolbar: ${x}`);
  check(await shown.locator(".short").isVisible() && !await shown.locator(".long").isVisible(), "a narrow area has the project's name");

  // The top line: the name is cut at the line's end, and Undock stays clear of Kido.app's toolbar.
  const header = shown.locator("header");
  const name = shown.locator("h2");
  const box = locator => locator.boundingBox();
  await button.evaluate(node => node.blur());
  const real = await name.textContent();
  for (const width of [1200, 420, 300, 260, 230]) {
    await page.setViewportSize({ width, height: 600 });
    for (const text of [real, "a name which is much too long for a narrow line of a pane, and for a wide one ".repeat(3)]) {
      await name.evaluate((node, text) => { node.textContent = text; }, text);
      await page.mouse.move(-10, -10);
      const rest = await box(name);
      const what = `${width}, ${text.slice(0, 4)}`;
      check(await opacity() === "0", `${what}: Undock shows at rest`);
      check(await button.evaluate(node => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2) !== node;
      }), `${what}: a hidden Undock takes a click`);
      await page.mouse.move(width / 2, 300);
      check(await opacity() === "1", `${what}: no Undock with the pointer in the page`);
      check(JSON.stringify(await box(name)) === JSON.stringify(rest), `${what}: the name moved`);
      const side = await header.evaluate(node => parseFloat(getComputedStyle(node).paddingLeft));
      check(rest.x + rest.width <= width - side + 0.5, `${what}: the name ends at ${rest.x + rest.width}`);
      if (text !== real) check(Math.abs(rest.x + rest.width - (width - side)) < 1, `${what}: the name is cut before the line's end`);
      const home = await box(shown.locator(".home-link"));
      const undockAt = await box(button);
      const wanted = Math.max(home.x + home.width + 4, Math.min(rest.x + rest.width + 2.5, width - 187 - undockAt.width));
      check(Math.abs(undockAt.x - wanted) < 1, `${what}: Undock is at ${undockAt.x}, not ${wanted}`);
      if (undockAt.x >= rest.x + rest.width) {
        check((await box(button)).x >= rest.x + rest.width, `${what}: Undock covers the name`);
      }
      await page.mouse.move(-10, -10);
      await shown.locator(".home-link").focus();
      await page.keyboard.press("Tab");
      check(await opacity() === "1" && JSON.stringify(await box(button)) === JSON.stringify(undockAt), `${what}: Undock moves with the keyboard's focus`);
      await button.evaluate(node => node.blur());
    }
    await name.evaluate((node, text) => { node.textContent = text; }, real);
  }

  // The app of the default style and the top line have one left edge.
  for (const [width, size] of [[559], [561], [1200], [600, "16px"]]) {
    await page.setViewportSize({ width, height: 600 });
    await page.evaluate(size => size ? document.documentElement.style.setProperty("--ko-font-size", size)
      : document.documentElement.style.removeProperty("--ko-font-size"), size);
    await page.waitForFunction(([front, size]) => document.querySelector(front).contentDocument.documentElement.style.getPropertyValue("--ko-font-size") === (size ?? ""), [front, size]);
    const edges = [(await box(shown.locator(".home-link"))).x, (await box(app.locator("h1"))).x];
    check(Math.abs(edges[0] - edges[1]) < 0.5, `${width} ${size ?? ""}: the left edges are ${edges}`);
  }
  // The Undock glyph is small and stands on the middle of the name's lowercase letters.
  for (const size of [13, 16]) {
    await page.setViewportSize({ width: 600, height: 600 });
    await page.evaluate(size => document.documentElement.style.setProperty("--ko-font-size", `${size}px`), size);
    const glyph = await box(button.locator("svg"));
    check(Math.abs(glyph.width - 11 * size / 13) < 0.1 && Math.abs(glyph.height - 9 * size / 13) < 0.1, `${size}px: the glyph is ${glyph.width} by ${glyph.height}`);
    const middle = await name.evaluate(node => {
      const probe = node.appendChild(document.createElement("span"));
      probe.style.display = "inline-block";
      const baseline = probe.getBoundingClientRect().bottom;
      probe.remove();
      const context = document.createElement("canvas").getContext("2d");
      const style = getComputedStyle(node);
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return baseline - context.measureText("x").actualBoundingBoxAscent / 2;
    });
    const off = glyph.y + glyph.height / 2 - middle;
    check(Math.abs(off) <= 0.5, `${size}px: the glyph is ${off} off the middle of the lowercase letters`);
  }
  await page.evaluate(() => document.documentElement.style.removeProperty("--ko-font-size"));

  // Home keeps its scroll and focus under an app.
  await home();
  await page.setViewportSize({ width: 260, height: 160 });
  await tile("zeta").focus();
  const scroll = await dashboard.evaluate(node => node.scrollTop);
  check(scroll > 0, "home does not scroll in a narrow pane");
  await tile("zeta").press("Enter");
  await shows("ZETA");
  await home();
  check(await dashboard.evaluate(node => node.scrollTop) === scroll && await focused(tile("zeta")), "home lost its scroll or focus");
  await page.setViewportSize({ width: 1200, height: 800 });

  // An edit of a hidden app loads only that one again.
  await select("board", "GREETING-ONE");
  await mark();
  await step("edit-page");
  await frameOf("list").getByText("PAGE-TWO").waitFor({ state: "attached" });
  check(await marked("board"), "an edit of another app loaded the shown one again");
  await step("edit-server");
  await shows("GREETING-TWO");
  const others = ["m1", "zeta"];
  for (const name of others) await select(name, name.toUpperCase(), "linus@example.com");
  check(await frames.count() === 4, `not four iframes: ${await frames.count()}`);
  // With eight live queries, a call of an app and one of the dashboard still answer.
  await select("board", "GREETING-TWO");
  await app.getByRole("button", { name: "Again" }).click();
  await app.getByText("again GREETING-TWO", { exact: true }).waitFor({ timeout: 2000 });
  await page.waitForResponse(response => response.url().endsWith("/@rpc/dashboard/services"), { timeout: 2000 });
  const asked = documents.length;
  await step("margaret");
  await shows("margaret@example.com");
  await select("m1", "M1", "margaret@example.com");
  check(documents.length === asked, "a return to an app asked for its document");

  // What the reader did in an app stays.
  const iframe = await page.locator(front).elementHandle();
  await app.locator("input").fill("hello");
  await app.locator("input").evaluate(input => {
    input.setSelectionRange(2, 2);
    window.scrollTo(0, 500);
    window.kept = true;
  });
  await select("zeta", "ZETA");
  await select("m1", "M1");
  check(await page.evaluate(([node, front]) => node === document.querySelector(front), [iframe, front]), "the app has another iframe");
  const state = await app.locator("body").evaluate(() => [document.activeElement.tagName, document.activeElement.selectionStart,
    document.activeElement.value, window.scrollY, window.kept]);
  check(JSON.stringify(state) === JSON.stringify(["INPUT", 2, "hello", 500, true]), `the app lost its state: ${JSON.stringify(state)}`);

  await select("list", "PAGE-TWO");
  const names = ["board", ...others];
  for (const name of names) await frameOf(name).locator("body").evaluate(body => { body.dataset.mark = "1"; });
  await step("undocking");
  await undock();
  await tile("list").getByText("Undocked").waitFor();
  check(await shown.count() === 0, "home does not show after Undock");
  check(await frames.count() === 3, "the iframe of an undocked app stays");
  await step("undocked");
  for (const name of names) check(await marked(name), `${name} loaded again at the undock of another app`);
  await select("board", "again GREETING-TWO");
  await step("alan");
  await shows("alan@example.com");
  await home();
  await tile("list").click();
  await page.waitForFunction(() => window.kido.focused.length === 2);
  check(await frames.count() === 3 && await shown.count() === 0, "an undocked app has a frame");

  // A pick of an undocked app keeps its id, and the focus goes when the page has it.
  await page.evaluate(() => { window.kido.focus = false; });
  check(await pick(list.id) === list.id, "the pick of an undocked app changed the id");
  await page.evaluate(() => { window.kido.focus = true; window.dispatchEvent(new Event("focus")); });
  await page.waitForFunction(() => window.kido.focused.length === 3);
  await page.evaluate(() => {
    window.kido.focus = false;
    window.dispatchEvent(new Event("blur"));
    window.kido.focus = true;
    window.dispatchEvent(new Event("focus"));
  });
  check((await last()).id === "", "home is not selected again after the float");

  const answer = name => page.waitForResponse(response => response.url().endsWith(`/@rpc/dashboard/${name}`));
  // A newer selection, and 5 seconds, end the wait for the focus.
  const focuses = (await kido()).focused.length;
  async function unfocusedPick() {
    await home();
    await page.evaluate(() => { window.kido.focus = false; });
    const opened = answer("open");
    await pick(list.id);
    await (await opened).finished();
    await answer("place");
  }
  const focus = () => page.evaluate(() => { window.kido.focus = true; window.dispatchEvent(new Event("focus")); });
  await unfocusedPick();
  await select("board");
  await focus();
  check((await kido()).focused.length === focuses, "a focus was asked for after a newer selection");
  await page.clock.install();
  await unfocusedPick();
  await page.clock.fastForward(5001);
  await focus();
  check((await kido()).focused.length === focuses, "a focus was asked for after 5 seconds");

  // A pick after the pick of an undocked app stays when the page gets the focus again.
  await page.evaluate(() => { window.kido.focus = true; });
  await home();
  const floated = answer("open");
  await pick(list.id);
  await (await floated).finished();
  await page.evaluate(() => { window.kido.focus = false; window.dispatchEvent(new Event("blur")); });
  await pick(board.id);
  await area("board").and(shown).waitFor();
  await focus();
  check(await page.evaluate(() => window.ko.selected.id) === board.id, "the focus took back a newer pick");

  // An answer to an older launch does not replace a newer choice.
  await home();
  let held;
  await page.route("**/@rpc/dashboard/open", route => { held = route; });
  const launching = page.waitForRequest("**/@rpc/dashboard/open");
  await tile("list").click();
  await launching;
  await select("board");
  const placed = answer("place");
  await held.fulfill({ json: { frame: "gone" } });
  await placed;
  await page.unroute("**/@rpc/dashboard/open");
  check(await area("board").and(shown).count() === 1, "an older launch replaced a newer choice");

  // A page which loads with a pick of an undocked app, as an early call or as `ko.selected`.
  for (const name of ["seed", "early"]) {
    await page.evaluate(([name, id]) => { sessionStorage.clear(); sessionStorage.setItem(name, id); }, [name, list.id]);
    await page.reload();
    await page.waitForFunction(() => window.kido.focused.length === 1).catch(async () => {
      throw new Error(`${name}: the float got no focus, and the page selected ${JSON.stringify((await kido()).selects)}`);
    });
    await answer("place");
    const { selects } = await kido();
    check(selects.length === 0 && await page.evaluate(() => window.ko.selected.id) === list.id, `${name}: the picked id changed: ${JSON.stringify(selects)}`);
    check(await shown.count() === 0 && await frames.count() === 0, `${name}: home does not show`);
  }
  await page.evaluate(() => sessionStorage.clear());
  await step("close");
  await select("list", "PAGE-TWO");

  // A page which loads again shows the app of the sidebar, and takes a pick which comes early.
  await page.reload();
  await shows("PAGE-TWO");
  check(await frames.count() === 1, "a page which loads again does not have one app");
  const reload = async items => {
    await page.evaluate(items => {
      sessionStorage.clear();
      for (const [name, value] of Object.entries(items)) sessionStorage.setItem(name, value);
    }, items);
    await page.reload();
    await tile("zeta").waitFor({ state: "attached" });
  };
  await reload({ seed: board.id });
  await shows("GREETING-TWO");
  await reload({ seed: "app/unknown" });
  check(await shown.count() === 0, "an unknown key does not show home");
  await reload({ early: board.id });
  await shows("GREETING-TWO");
  check(await page.evaluate(() => window.kido.early) === board.id, "an early pick changed the id");
  await page.evaluate(() => sessionStorage.clear());
  // A pick of a record which the list does not have yet shows its app at the next list.
  await select("m1", "M1");
  const m1 = (await last()).id;
  for (const call of ["snapshot", "apps"]) await page.route(`**/@rpc/dashboard/${call}`, async route => {
    const response = await route.fetch();
    const body = await response.json();
    const find = value => value && typeof value === "object" ? value.apps ? value : Object.values(value).map(find).find(Boolean) : undefined;
    find(body).apps = find(body).apps.filter(app => app.name !== "m1");
    await route.fulfill({ response, body: JSON.stringify(body) });
  });
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await tile("zeta").waitFor();
  check(await pick(m1) === m1, "the pick of an unlisted record changed the id");
  await page.unrouteAll({ behavior: "wait" });
  await area("m1").and(shown).waitFor();
  check(await page.evaluate(() => window.ko.selected.id) === m1, "the late app has another id");
  await select("board", "GREETING-TWO");
  await select("m1", "M1");

  // The event of a new theme reaches a frame once, with the cell.
  await app.locator("body").evaluate(body => { addEventListener("ko-theme", () => {
    body.dataset.themed = `${body.dataset.themed ?? ""}${window.ko.cell.width}`;
  }); });
  await page.evaluate(() => { window.ko.theme = {}; window.ko.cell = { width: 9, height: 18 }; window.dispatchEvent(new Event("ko-theme")); });
  check(await app.locator("body").getAttribute("data-themed") === "9", "the frame got no theme event with the cell");


  // A hidden app which ends has its problem on its tile, shows its error when selected, and starts again.
  await select("list", "PAGE-TWO");
  await app.locator("input").fill("typed");
  await mark();
  await frameOf("board").getByRole("button", { name: "Quit", includeHidden: true }).dispatchEvent("click");
  await area("board").getByRole("alert", { includeHidden: true }).waitFor({ state: "attached" });
  await tile("board").getByText("Problem").waitFor({ state: "attached" });
  check(await app.locator("input").inputValue() === "typed" && await marked("list"), "the end of another app changed the shown one");
  await select("board");
  await area("board").getByRole("alert").waitFor();
  const again = area("board").getByRole("button", { name: "Start again" });
  await area("board").locator(".home-link").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  check(await focused(again), "Tab does not reach Start again");
  await again.press("Enter");
  await shows("GREETING-TWO");
  await step("bob");
  await shows("bob@example.com");
  await select("list", "bob@example.com");
  check(await app.locator("input").inputValue() === "typed" && await marked("list"), "the new start of another app changed this one");
  // A lost shared stream comes back, with the writes and the build of the time without it.
  await select("m1", "M1", "bob@example.com");
  const base = await app.locator("body").evaluate(() => window.__koappFrame.base);
  await select("board", "bob@example.com");
  await mark();
  const kept = await Promise.all(["list", "board"].map(name => area(name).locator("iframe").elementHandle()));
  const restore = cut();
  await step("down");
  await page.waitForFunction(async url => (await (await fetch(url)).text()).includes("M1-TWO"), `${base}/`);
  restore();
  await shows("carol@example.com");
  await frameOf("list").getByText("carol@example.com").waitFor({ state: "attached" });
  await frameOf("m1").getByText("M1-TWO").waitFor({ state: "attached" });
  for (const iframe of kept) check(await iframe.evaluate(node => node.isConnected), "an iframe went away");
  check(await marked("board") && await marked("list"), "an app loaded again");
  check(await frameOf("list").locator("input").inputValue() === "typed", "the typed text is gone");
  await app.getByRole("button", { name: "Again" }).click();
  await app.getByText("again GREETING-TWO", { exact: true }).waitFor({ timeout: 2000 });
  check(waited() === 0, `${waited()} requests waited`);

  // A failed read of the services is made again, and one of a dashboard which is gone is not.
  const reads = [], waiting = [];
  await page.route("**/@rpc/dashboard/services", route => { (waiting.shift() ?? (route => reads.push(route)))(route); });
  const read = () => reads.shift() ?? new Promise(resolve => waiting.push(resolve));
  const foot = page.locator(".dashboard .foot");
  await page.reload();
  // The page opens the app again which it showed.
  await shown.waitFor();
  await home();
  await (await read()).abort();
  await foot.getByText("Services do not run. koapp starts them again…").waitFor();
  await page.clock.fastForward(1000);
  await (await read()).fulfill({ json: { kind: "live", rows: [] } });
  await foot.waitFor({ state: "detached" });
  // A read which hangs shows after 3 seconds, and ends after 19 for the next one.
  await page.clock.fastForward(1000);
  await read();
  await page.clock.fastForward(3000);
  await foot.getByText("Services do not run. koapp starts them again…").waitFor();
  await page.clock.fastForward(16_000);
  await page.clock.fastForward(1000);
  await (await read()).fulfill({ status: 409, json: { reload: true } });
  await foot.getByText("This dashboard no longer has a service feed.").waitFor();
  await page.clock.fastForward(20_000);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  check(reads.length === 0, "the services are read again after 409");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await dashboard.waitFor({ state: "detached" });
  check(titles.length === 0, `a frame sent its title to ${[...new Set(titles)].join(", ")}`);
}

const deadline = setTimeout(() => {
  console.error("the pages did not finish in time");
  process.exit(1);
}, 90_000);
try {
  await run();
  await step("stop");
} finally {
  clearTimeout(deadline);
  await browser?.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  process.stdin.destroy();
}
