/** Runs in the page. */
export function pageTitle(build: string) {
  // The dashboard has its own title, so the document of a frame sends none.
  if (globalThis.__koappFrame) return;
  addEventListener("DOMContentLoaded", () => {
    let latest = "", sent: string | undefined, sending = false;
    async function send() {
      latest = document.title.slice(0, 500);
      if (sending) return;
      sending = true;
      while (latest !== sent) {
        sent = latest;
        await fetch("/@rpc/@title", { method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": build },
          body: JSON.stringify(sent), signal: AbortSignal.timeout(3000) }).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      sending = false;
    }
    new MutationObserver(() => { void send(); }).observe(document.head, { childList: true, characterData: true, subtree: true });
    void send();
  }, { once: true });
}
