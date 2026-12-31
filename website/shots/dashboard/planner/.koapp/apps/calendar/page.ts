import { watch } from "ko:app/data";

document.body.innerHTML = `<main style="font: 14px system-ui; margin: 24px"><h1>Calendar</h1><ol></ol></main>`;
const list = document.querySelector("ol")!;
const rows = watch<{ title: string; startsAt: string }>(
  `SELECT title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
);
for await (const items of rows) {
  list.replaceChildren(...items.map(row => {
    const item = document.createElement("li");
    item.textContent = `${new Date(row.startsAt).toLocaleString()}: ${row.title}`;
    return item;
  }));
}
