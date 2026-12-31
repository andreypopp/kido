import { client, watch } from "ko:app/data";
import type todo from "../../services/todo.ts";
import "../../page.css";

type Row = { id: string; title: string; dueTo: string | null; done: boolean };

const todos = client<typeof todo>("todo");

const when = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

document.title = "Todos";
document.body.innerHTML = `
  <main>
    <h1>Todos</h1>
    <form>
      <input name="title" placeholder="What to do" aria-label="What to do" required>
      <label><input name="due" type="checkbox">Tomorrow, on the calendar</label>
      <button>Add</button>
    </form>
    <p class="error" role="alert"></p>
    <ul id="todos"></ul>
    <h2>Calendar</h2>
    <ul id="events"></ul>
  </main>`;
const form = document.querySelector("form")!;
const list = document.querySelector("#todos")!;
const events = document.querySelector("#events")!;
const error = document.querySelector(".error")!;

function time(at: string) {
  const node = document.createElement("time");
  node.dateTime = at;
  node.textContent = when.format(new Date(at));
  return node;
}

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
      label.className = row.done ? "done" : "";
      label.append(box, row.title);
      item.append(label);
      if (row.dueTo) item.append(time(row.dueTo));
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
      const title = document.createElement("span");
      title.textContent = row.title;
      item.append(title, time(row.startsAt));
      return item;
    }));
  }
}

void attempt(show);
void attempt(showEvents);
