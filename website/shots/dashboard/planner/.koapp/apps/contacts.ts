// .koapp/apps/contacts.ts
import { watch } from "ko:app/data";

export const app = { title: "Contacts", description: "Names and email addresses" };

document.body.innerHTML = `<main><h1>Contacts</h1><ul role="list" data-empty="No contacts."></ul></main>`;
const list = document.querySelector("ul")!;
const rows = watch<{ name: string; email: string }>(
  `SELECT name, email FROM "contacts.Contact" ORDER BY name, id`,
);
for await (const items of rows) {
  list.replaceChildren(...items.map(row => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = row.name;
    const email = document.createElement("small");
    email.textContent = row.email;
    item.append(name, email);
    return item;
  }));
}
