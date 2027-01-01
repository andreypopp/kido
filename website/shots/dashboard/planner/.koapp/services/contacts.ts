// .koapp/services/contacts.ts
import { arr, obj, service, str, table, tool, type Static } from "ko:app/data";

const fields = { name: str({ minLength: 1, pattern: "\\S" }), email: str({ minLength: 1 }) };
const contact = table("Contact", fields, { indexes: [["name"]] });
type Contact = Static<typeof contact>;

const tools = {
  add: tool({
    description: "Add a contact.",
    input: obj(fields),
    output: contact,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Contact>(
        `INSERT INTO "contacts.Contact" (name, email) VALUES ($1, $2) RETURNING id, name, email`,
        [args.name, args.email],
      );
      if (!rows[0]) throw new Error("The insert did not return a contact.");
      return rows[0];
    },
  }),
  list: tool({
    description: "List all contacts by name.",
    input: obj({}),
    output: arr(contact),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Contact>(`SELECT id, name, email FROM "contacts.Contact" ORDER BY name, id`);
      return rows;
    },
  }),
};

export default service("contacts", {
  title: "Contacts",
  description: "Add and list contacts.",
  tables: [contact],
  tools,
});
