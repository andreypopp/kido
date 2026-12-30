import { arr, bool, nullable, obj, opt, str, type Static, enrollAndConnect, tool, type ClientOf } from "ko:app/tools";
import type { Calendar } from "./calendar.ts";

const id = str({ format: "uuid" });
const title = str({ minLength: 1, pattern: "\\S" });
const dueTo = nullable(str({ format: "date-time" }));
const newTodo = obj({ title, dueTo: opt(dueTo) });
const todo = obj({ id, title, dueTo, done: bool(), createdBy: str(), eventId: nullable(id) });
type Todo = Static<typeof todo>;

const tools = {
  add: tool({
    description: "Add a todo item. Schedule an event if the item has a due date.",
    input: newTodo,
    output: todo,
    async run(args, ctx) {
      const { title, dueTo } = args;

      return ctx.transact(async (tx) => {
        let eventId: string | null = null;
        if (dueTo != null) {
          const calendar = tx.client<Calendar>("calendar");
          const event = await calendar.schedule({ title, startsAt: dueTo });
          if (typeof event.id !== "string") throw new Error("Calendar did not return an event ID.");
          eventId = event.id;
        }

        const { rows } = await tx.execute<Todo>(
          `INSERT INTO "todo.todo" (id, title, "dueTo", done, "createdBy", "eventId")
               VALUES (gen_random_uuid(), $1, kodb_timestamp($2), false, $3, $4)
               RETURNING id, title, "dueTo", done, "createdBy", "eventId"`,
          [title, dueTo ?? null, ctx.caller.id, eventId],
        );
        if (!rows[0]) throw new Error("The insert did not return a todo item.");
        return rows[0];
      });
    },
  }),
  list: tool({
    description: "List all todo items in the workspace. Show open items first.",
    input: obj({}),
    output: arr(todo),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Todo>(
        `SELECT id, title, "dueTo", done, "createdBy", "eventId"
             FROM "todo.todo"
             ORDER BY done, "dueTo" NULLS LAST, id`,
      );
      return rows;
    },
  }),
  complete: tool({
    description: "Mark a todo item as complete.",
    input: obj({ id }),
    output: todo,
    async run(args, ctx) {
      const { id } = args;
      return ctx.transact(async (tx) => {
        const { rows } = await tx.execute<Todo>(
          `UPDATE "todo.todo" SET done = true WHERE id = $1
               RETURNING id, title, "dueTo", done, "createdBy", "eventId"`,
          [id],
        );
        if (!rows[0]) throw new Error("Todo item not found.");
        return rows[0];
      });
    },
  }),
};

export type TodoClient = ClientOf<typeof tools>;

export async function main() {
  const service = await enrollAndConnect("todo", {
    title: "Todo",
    description: "Add, list, and complete todo items.",
  });
  try {
    if (service.identity.name !== "todo") throw new Error("Unexpected service identity.");
    await service.register(tools);
    await service.define("Todo", todo);
    await service.ready();
    return service;
  } catch (error) {
    await service.close();
    throw error;
  }
}
