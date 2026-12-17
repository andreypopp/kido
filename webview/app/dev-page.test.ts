import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Diagnostics } from "./dev-diagnostics.ts";
import { devOverlay } from "./dev-page.ts";

class Element extends EventTarget {
  children: Element[] = [];
  attributes = new Map<string, string>();
  className = "";
  textContent = "";
  hidden = false;
  scrollTop = 0;
  isConnected = false;
  shadow?: Element;
  parent?: Element;
  readonly tag: string;
  constructor(tag: string) { super(); this.tag = tag; }
  append(...children: Element[]) {
    for (const child of children) { this.children.push(child); child.parent = this; child.isConnected = this.isConnected; }
  }
  replaceChildren(...children: Element[]) { this.children = []; this.append(...children); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.isConnected = false; }
  attachShadow() { return this.shadow = new Element("shadow"); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  hasAttribute(name: string) { return this.attributes.has(name); }
  toggleAttribute(name: string, force: boolean) { if (force) this.setAttribute(name, ""); else this.attributes.delete(name); }
  find(name: string): Element | undefined {
    return this.className === name || this.tag === name ? this : this.children.map(child => child.find(name)).find(Boolean);
  }
  click() { this.dispatchEvent(new Event("click")); }
}

test("the overlay shows, hides, reopens on new errors, and clears both surfaces", () => {
  const html = new Element("html");
  html.isConnected = true;
  const stream = new EventTarget();
  runInNewContext(`(${devOverlay.toString()})("test");`, {
    EventSource: class { constructor() { return stream; } },
    document: { documentElement: html, createElement: (tag: string) => new Element(tag) },
    matchMedia: () => new EventTarget(),
    MutationObserver: class { observe() {} },
  });
  const receive = (report?: Diagnostics) => stream.dispatchEvent(new MessageEvent("errors", { data: report ? JSON.stringify(report) : "" }));
  const one: Diagnostics = { source: "type check", items: [{ location: "page.ts(2,3)", message: "TS2304: Name not found" }] };
  assert.equal(html.children.length, 0);
  receive(one);
  const shadow = html.children[0]!.shadow!;
  const panel = shadow.find("section")!;
  const count = shadow.find("count")!;
  const hide = shadow.find("hide")!;
  const tab = shadow.find("tab")!;
  assert.equal(panel.attributes.get("role"), "region");
  assert.equal(panel.attributes.get("aria-label"), "Build errors");
  assert.equal(panel.hasAttribute("aria-live"), false);
  assert.equal(count.attributes.get("aria-live"), "polite");
  assert.equal(count.textContent, "1 error");
  assert.equal(shadow.find("source")?.textContent, "type check");
  assert.equal(panel.hidden, false);
  assert.equal(tab.hidden, true);

  hide.click();
  assert.equal(panel.hidden, true);
  assert.equal(tab.hidden, false);
  assert.equal(tab.textContent, "1 error");
  receive({ ...one, items: [...one.items] });
  assert.equal(panel.hidden, true);
  tab.click();
  assert.equal(panel.hidden, false);
  const escape = new Event("keydown");
  Object.defineProperty(escape, "key", { value: "Escape" });
  panel.dispatchEvent(escape);
  assert.equal(panel.hidden, true);

  receive({ source: "build", items: Array.from({ length: 25 }, (_, i) => ({ location: `page.ts:${i + 1}`, message: `Error ${i + 1}`, excerpt: "  x" })) });
  assert.equal(panel.hidden, false);
  assert.equal(tab.hidden, true);
  assert.equal(count.textContent, "25 errors");
  assert.equal(shadow.find("source")?.textContent, "build");
  assert.equal(shadow.find("pre")?.textContent, "  x");
  assert.deepEqual(shadow.find("list")!.children.filter(block => block.tag === "article").map(block => block.find("message")?.textContent),
    Array.from({ length: 20 }, (_, i) => `Error ${i + 1}`));
  assert.equal(shadow.find("more")?.textContent, "and 5 more");
  hide.click();
  assert.equal(tab.hidden, false);
  receive();
  assert.equal(html.children.length, 0);
  receive(one);
  assert.equal(panel.hidden, false);
  receive({ source: "type check", items: [] });
  assert.equal(html.children.length, 0);
});
