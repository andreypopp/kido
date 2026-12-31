import { watch } from "ko:app/data";

document.body.innerHTML = `<main style="font: 14px system-ui; margin: 24px"><h1>Contacts</h1><ol></ol></main>`;
const list = document.querySelector("ol")!;
const rows = watch<{ name: string; email: string }>(
  `SELECT name, email FROM "contacts.Contact" ORDER BY name, id`,
);
for await (const items of rows) {
  list.replaceChildren(...items.map(row => {
    const item = document.createElement("li");
    item.textContent = `${row.name}: ${row.email}`;
    return item;
  }));
}
