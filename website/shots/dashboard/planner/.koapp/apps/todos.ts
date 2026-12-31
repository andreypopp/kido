// .koapp/apps/todos.ts
import { client, watch } from "ko:app/data";
import type todo from "../services/todo.ts";

type Row = { id: string; title: string; dueTo: string | null; done: boolean };

const todos = client<typeof todo>("todo");

document.body.innerHTML = `
  <main style="font: 14px system-ui; max-width: 480px; margin: 24px">
    <h1>Todos</h1>
    <form>
      <input name="title" placeholder="What to do" required>
      <label><input name="due" type="checkbox"> Tomorrow, on the calendar</label>
      <button>Add</button>
    </form>
    <p id="error" style="color: #c33"></p>
    <ul style="list-style: none; padding: 0"></ul>
    <h2>Calendar</h2><ol></ol>
  </main>`;
const form = document.querySelector("form")!;
const list = document.querySelector("ul")!;
const events = document.querySelector("ol")!;
const error = document.querySelector("#error")!;

async function attempt(work: () => Promise<unknown>) {
  error.textContent = "";
  try {
    await work();
  } catch (e) {
    error.textContent = String(e);
  }
}

form.onsubmit = event => {
  event.preventDefault();
  const data = new FormData(form);
  const dueTo = data.has("due") ? new Date(Date.now() + 86_400_000).toISOString() : undefined;
  void attempt(async () => {
    await todos.add({ title: String(data.get("title")), dueTo });
    form.reset();
  });
};

async function show() {
  const rows = watch<Row>(
    `SELECT id, title, "dueTo", done FROM "todo.Todo" ORDER BY done, "dueTo" NULLS LAST, id`,
  );
  for await (const items of rows) {
    list.replaceChildren(...items.map(row => {
      const item = document.createElement("li");
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = row.done;
      box.disabled = row.done;
      box.onchange = () => void attempt(() => todos.complete({ id: row.id }));
      label.append(box, ` ${row.title}${row.dueTo ? ` (due ${new Date(row.dueTo).toLocaleString()})` : ""}`);
      item.append(label);
      return item;
    }));
  }
}

async function showEvents() {
  const rows = watch<{ title: string; startsAt: string }>(
    `SELECT title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
  );
  for await (const items of rows) {
    events.replaceChildren(...items.map(row => {
      const item = document.createElement("li");
      item.textContent = `${new Date(row.startsAt).toLocaleString()}: ${row.title}`;
      return item;
    }));
  }
}

void attempt(show);
void attempt(showEvents);
