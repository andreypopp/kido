import { harness, source } from "../../../../kodiff/visual/harness.ts";
import { ready } from "../../../../koa/visual/capture.ts";
import { initial, type Review } from "../../../../kodiff/review.ts";

export type Scheme = "light" | "dark";
export const comments: Review["comments"] = [
  { id: "first", file: 4, place: { type: "lines", side: "new", first: 115, last: 117 }, text: "`waiting` is read before the clients get their last frame. Count after the flush, or pass the list and let `stop::begin` decide." },
  { id: "router", file: 4, place: { type: "file" }, text: "Keep the router free of stop logic: this arm should only call `stop::begin`." },
  { id: "stop", file: 5, place: { type: "lines", side: "new", first: 6, last: 6 }, text: 'The refusal text goes to the CLI. Say what to do: "detach the clients or pass --force".' },
  { id: "main", file: 3, place: { type: "lines", side: "new", first: 391, last: 392 }, text: "Do not swallow other errors here. Print them and return 1." },
];
export async function start() {
  const run = await harness("mockup");
  const state = await fetch(`${run.url}state`).then(response => response.json());
  const realSource = state.input.source;
  async function open(options: { width: number; height: number; scheme: Scheme; css?: string; review?: Partial<Review>; send?: unknown; failure?: unknown }) {
    const page = await run.browser.newPage({ viewport: { width: options.width, height: options.height }, colorScheme: options.scheme, timezoneId: "UTC", deviceScaleFactor: 2 });
    await page.clock.setFixedTime(new Date("2026-12-08T14:02:00Z"));
    await page.addInitScript("const timeout=window.setTimeout;window.setTimeout=(fn,ms,...args)=>timeout(fn,ms===5000?600000:ms,...args)");
    if (options.css) await page.addInitScript(`{const sheet=new CSSStyleSheet();sheet.replaceSync(${JSON.stringify(options.css)});document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet]}`);
    const review: Review = { ...initial, comments, ...options.review };
    let revision = 0;
    await page.route("**/state", route => route.fulfill({ json: { input: options.failure ? { type: "failed", label: source.label, failure: options.failure } : { type: "diff", source: { ...realSource, label: source.label, directory: source.directory, home: source.home } }, review, revision } }));
    await page.route("**/review", route => { revision++; return route.fulfill({ json: { revision } }); });
    if (options.send) await page.route("**/send", route => route.fulfill({ json: options.send }));
    page.setDefaultTimeout(5000);
    await page.goto(run.url);
    await page.waitForFunction("document.documentElement.dataset.ready === 'true'");
    await page.addStyleTag({ content: "*{caret-color:transparent!important}" });
    if (options.failure) return page;
    await page.waitForFunction("window.kodiff.view.getRenderedItems().some(i=>i.element.shadowRoot?.querySelector('[data-line]'))");
    await settle(page);
    await page.waitForFunction("document.querySelector('#send-button button')?.textContent==='Send to @kido-main'");
    return page;
  }
  return { run, open };
}
export async function settle(page: import("playwright").Page) {
  if (await page.evaluate("!window.kodiff?.pool")) { await ready(page); return; }
  await page.waitForFunction("(()=>{const pool=window.kodiff.pool,stats=pool.getStats();return pool.isWorkingPool()&&!pool.shouldUseLocalFallback()&&stats.readyWorkers>0&&!stats.workersFailed&&stats.queuedTasks===0&&stats.activeTasks===0&&stats.busyWorkers===0})()");
  await page.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  await ready(page);
}
// Adds a sheet to every open shadow root of the page (the diff's and the tree's).
export async function shadowCss(page: import("playwright").Page, css: string) {
  await page.evaluate(`(()=>{const walk=root=>{for(const e of root.querySelectorAll('*'))if(e.shadowRoot){const s=document.createElement('style');s.dataset.sync='';s.textContent=${JSON.stringify(css)};e.shadowRoot.append(s);walk(e.shadowRoot)}};walk(document)})()`);
}
