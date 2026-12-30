import { arr, bool, id, nullable, obj, opt, service, str, tool, type Static } from "ko:app/tools";
import type calendar from "./calendar.ts";

const todoId = id("Todo");
const title = str({ minLength: 1, pattern: "\\S" });
const dueTo = nullable(str({ format: "date-time" }));
const todo = obj({ id: todoId, title, dueTo, done: bool(), createdBy: str(), eventId: nullable(id("Event")) });
type Todo = Static<typeof todo>;

const add = tool({
  description: "Add a todo item. Schedule an event if the item has a due date.",
  input: obj({ title, dueTo: opt(dueTo) }),
  output: todo,
  async run({ title, dueTo }, ctx) {
    return ctx.transact(async tx => {
      const event = dueTo == null ? null
        : await tx.client<typeof calendar>("calendar").schedule({ title, startsAt: dueTo });
      const { rows } = await tx.execute<Todo>(
        `INSERT INTO "todo.Todo" (title, "dueTo", done, "createdBy", "eventId")
           VALUES ($1, kodb_timestamp($2), false, $3, $4) RETURNING *`,
        [title, dueTo ?? null, ctx.caller.id, event?.id ?? null]);
      return rows[0]!;
    });
  },
});
const list = tool({
  description: "List all todo items in the workspace. Show open items first.",
  input: obj({}),
  output: arr(todo),
  async run(_args, ctx) {
    return (await ctx.execute<Todo>(`SELECT * FROM "todo.Todo" ORDER BY done, "dueTo" NULLS LAST, id`)).rows;
  },
});
const complete = tool({
  description: "Mark a todo item as complete.",
  input: obj({ id: todoId }),
  output: todo,
  async run({ id }, ctx) {
    const { rows } = await ctx.execute<Todo>(`UPDATE "todo.Todo" SET done = true WHERE id = $1 RETURNING *`, [id]);
    if (!rows[0]) throw new Error("Todo item not found.");
    return rows[0];
  },
});

export default service("todo", {
  title: "Todo",
  description: "Add, list, and complete todo items.",
  tables: { Todo: todo },
  tools: { add, list, complete },
});
