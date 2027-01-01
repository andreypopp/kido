// .koapp/apps/calendar.ts
import { watch } from "ko:app/data";

export const app = { title: "Calendar", description: "Events in the order of their time" };

document.body.innerHTML = `<main><h1>Calendar</h1><ul role="list" data-empty="No events."></ul></main>`;

function time(at: string) {
  const node = document.createElement("time");
  node.textContent = new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return node;
}

const list = document.querySelector("ul")!;
const rows = watch<{ title: string; startsAt: string }>(
  `SELECT title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
);
for await (const items of rows) {
  list.replaceChildren(...items.map(row => {
    const item = document.createElement("li");
    const title = document.createElement("span");
    title.textContent = row.title;
    item.append(title, time(row.startsAt));
    return item;
  }));
}
