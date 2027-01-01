import { onProgress, url } from "ko:app";
import { add, changes, image, list, remove } from "./shelf.ts";
import "./page.css";

if (!("ko" in window)) {
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const theme = () => document.documentElement.toggleAttribute("data-browser-dark", scheme.matches);
  scheme.addEventListener("change", theme);
  theme();
}

const root = document.querySelector<HTMLDivElement>("#root")!;
root.innerHTML = `
  <main>
    <header><h1>Image shelf</h1><button id="updates">Pause updates</button></header>
    <label id="drop">Drop images here or choose files
      <input id="files" type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/avif" multiple>
    </label>
    <p id="status" role="status"></p>
    <ul id="uploads" role="list" aria-label="Uploads"></ul>
    <ul id="images" role="list" aria-label="Images"></ul>
  </main>`;
const files = root.querySelector<HTMLInputElement>("#files")!;
const drop = root.querySelector<HTMLLabelElement>("#drop")!;
const uploads = root.querySelector<HTMLUListElement>("#uploads")!;
const images = root.querySelector<HTMLUListElement>("#images")!;
const updates = root.querySelector<HTMLButtonElement>("#updates")!;
const status = root.querySelector<HTMLParagraphElement>("#status")!;
const report = (error: unknown) => { status.textContent = error instanceof Error ? error.message : String(error); };

function button(text: string, action: () => void) {
  const element = document.createElement("button");
  element.textContent = text;
  element.onclick = action;
  return element;
}

const pageSignal = new AbortController().signal;
let revision = 0;
async function refresh() {
  const request = ++revision;
  const rows = await list(pageSignal);
  if (revision !== request) return;
  images.replaceChildren(...rows.map(({ id, name, size }) => {
    const row = document.createElement("li");
    const preview = document.createElement("img");
    preview.src = url(image, id);
    preview.alt = name;
    const title = document.createElement("span");
    title.textContent = `${name} · ${size.toLocaleString()} bytes`;
    row.append(preview, title, button("Copy size", () => {
      try {
        const text = image(id, pageSignal).then(blob => new Blob([String(blob.size)], { type: "text/plain" }));
        void navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]).then(() => {
          status.textContent = "Size copied";
        }).catch(report);
      } catch (error) { report(error); }
    }), button("Remove", () => { void remove(id, pageSignal).then(() => { if (!subscription) return refresh(); }).catch(report); }));
    return row;
  }));
}

async function upload(file: File) {
  const stop = new AbortController();
  const row = document.createElement("li");
  const label = document.createElement("span");
  label.textContent = `${file.name} · ${uploads.childElementCount ? "Waiting" : "Uploading"}`;
  const progress = document.createElement("progress");
  progress.max = file.size || 1;
  progress.value = 0;
  progress.setAttribute("aria-label", file.name);
  row.append(label, progress, button("Cancel", () => stop.abort()));
  uploads.append(row);
  onProgress(file, sent => {
    label.textContent = `${file.name} · Uploading`;
    progress.value = sent;
  });
  try { await add(file, stop.signal); if (!subscription) await refresh(); }
  catch (error) { if (!stop.signal.aborted) report(error); }
  finally { row.remove(); }
}

let subscription: AbortController | undefined;
async function resume() {
  const stop = new AbortController();
  subscription = stop;
  updates.textContent = "Pause updates";
  try {
    for await (const _ of changes(stop.signal)) {
      if (stop.signal.aborted) break;
      await refresh();
    }
  } catch (error) { if (!stop.signal.aborted) report(error); }
  finally {
    if (subscription === stop) {
      subscription = undefined;
      updates.textContent = "Resume updates";
    }
  }
}

updates.onclick = () => {
  if (!subscription) { void resume(); return; }
  subscription.abort();
  subscription = undefined;
  updates.textContent = "Resume updates";
};
files.onchange = () => {
  for (const file of files.files ?? []) void upload(file);
  files.value = "";
};
drop.ondragover = event => { event.preventDefault(); drop.classList.add("dragging"); };
drop.ondragleave = () => drop.classList.remove("dragging");
drop.ondrop = event => {
  event.preventDefault();
  drop.classList.remove("dragging");
  for (const file of event.dataTransfer?.files ?? []) void upload(file);
};
void resume();
