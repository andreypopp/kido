import { watch } from "ko:app/data";
import "../../page.css";

const when = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

document.title = "Calendar";
document.body.innerHTML = `<main><h1>Calendar</h1><ul></ul></main>`;
const list = document.querySelector("ul")!;
const rows = watch<{ title: string; startsAt: string }>(
  `SELECT title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
);
for await (const items of rows) {
  list.replaceChildren(...items.map(row => {
    const item = document.createElement("li");
    const title = document.createElement("span");
    title.textContent = row.title;
    const time = document.createElement("time");
    time.dateTime = row.startsAt;
    time.textContent = when.format(new Date(row.startsAt));
    item.append(title, time);
    return item;
  }));
}
