import type {} from "./client.ts";

export function controlD(build: string, scope?: "build") {
  const scoped = scope === "build";
  const saved = scoped ? `ko.control-d.${build}` : "ko.control-d";
  const path = scoped ? "/@rpc/@stop-build" : "/@rpc/@stop";
  let sending = false;
  async function stop(until: number) {
    if (sending) return;
    sending = true;
    // The document can load again before the next process has the key.
    try { sessionStorage.setItem(saved, String(until)); } catch {}
    const ready = window.__koBeforeStop;
    if (ready) await Promise.race([(async () => ready())().catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))]);
    while (Date.now() < until) {
      const ended = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": build }, signal: AbortSignal.timeout(3000) })
        .then(({ status }) => status === 204 || (scoped && (status === 404 || status === 409)), () => false);
      if (ended) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    try { sessionStorage.removeItem(saved); } catch {}
    sending = false;
  }
  addEventListener("keydown", event => {
    if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || window.__koKeepsControlD) return;
    if (event.key.toLowerCase() !== "d" && !(event.code === "KeyD" && /[^\x00-\x7f]/.test(event.key))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) void stop(Date.now() + 10_000);
  }, { capture: true });
  let until = 0;
  try { until = Number(sessionStorage.getItem(saved)); } catch {}
  if (until > Date.now()) void stop(until);
}
