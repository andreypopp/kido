// .koapp/services/todo.ts
import { arr, bool, id, nullable, obj, opt, service, str, table, tool, type Static } from "ko:app/data";
import type calendar from "./calendar.ts";

const title = str({ minLength: 1, pattern: "\\S" });
const todo = table("Todo", {
  title,
  dueTo: nullable(str({ format: "date-time" })),
  done: bool(),
  eventId: nullable(id("Event")),
}, { indexes: [["done", "dueTo"]] });
type Todo = Static<typeof todo>;

const columns = `id, title, "dueTo", done, "eventId"`;

const tools = {
  add: tool({
    description: "Add a todo item. Schedule an event if the item has a due date.",
    input: obj({ title, dueTo: opt(str({ format: "date-time" })) }),
    output: todo,
    async run(args, ctx) {
      return ctx.transact(async tx => {
        let eventId: string | null = null;
        if (args.dueTo !== undefined) {
          const event = await tx.client<typeof calendar>("calendar")
            .schedule({ title: args.title, startsAt: args.dueTo });
          eventId = event.id;
        }
        const { rows } = await tx.execute<Todo>(
          `INSERT INTO "todo.Todo" (title, "dueTo", done, "eventId")
             VALUES ($1, to_timestamp($2), false, $3)
             RETURNING ${columns}`,
          [args.title, args.dueTo ?? null, eventId],
        );
        if (!rows[0]) throw new Error("The insert did not return a todo item.");
        return rows[0];
      });
    },
  }),
  list: tool({
    description: "List all todo items. Open items come first.",
    input: obj({}),
    output: arr(todo),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `SELECT ${columns} FROM "todo.Todo" ORDER BY done, "dueTo" NULLS LAST, id`,
      );
      return rows;
    },
  }),
  complete: tool({
    description: "Mark a todo item as complete.",
    input: obj({ id: id("Todo") }),
    output: todo,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `UPDATE "todo.Todo" SET done = true WHERE id = $1 RETURNING ${columns}`,
        [args.id],
      );
      if (!rows[0]) throw new Error("Todo item not found.");
      return rows[0];
    },
  }),
};

export default service("todo", {
  title: "Todo",
  description: "Add, list and complete todo items.",
  tables: [todo],
  tools,
});
