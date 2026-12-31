import { watch } from "ko:app/data";
import "../../page.css";

document.title = "Contacts";
document.body.innerHTML = `<main><h1>Contacts</h1><ul></ul></main>`;
const list = document.querySelector("ul")!;
const rows = watch<{ name: string; email: string }>(
  `SELECT name, email FROM "contacts.Contact" ORDER BY name, id`,
);
for await (const items of rows) {
  list.replaceChildren(...items.map(row => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = row.name;
    const email = document.createElement("span");
    email.className = "secondary";
    email.textContent = row.email;
    item.append(name, email);
    return item;
  }));
}
