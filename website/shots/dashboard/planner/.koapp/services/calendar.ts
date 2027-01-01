// .koapp/services/calendar.ts
import { arr, obj, service, str, table, tool, type Static } from "ko:app/data";

const fields = {
  title: str({ minLength: 1, pattern: "\\S" }),
  startsAt: str({ format: "date-time" }),
};
const event = table("Event", fields, { indexes: [["startsAt"]] });
type Event = Static<typeof event>;

const tools = {
  schedule: tool({
    description: "Schedule an event in the calendar.",
    input: obj(fields),
    output: event,
    async run(args, ctx) {
      const { rows } = await ctx.execute<Event>(
        `INSERT INTO "calendar.Event" (title, "startsAt")
           VALUES ($1, to_timestamp($2))
           RETURNING id, title, "startsAt"`,
        [args.title, args.startsAt],
      );
      if (!rows[0]) throw new Error("The insert did not return an event.");
      return rows[0];
    },
  }),
  list: tool({
    description: "List all events in time order.",
    input: obj({}),
    output: arr(event),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Event>(
        `SELECT id, title, "startsAt" FROM "calendar.Event" ORDER BY "startsAt", id`,
      );
      return rows;
    },
  }),
};

export default service("calendar", {
  title: "Calendar",
  description: "Schedule and list events.",
  tables: [event],
  tools,
});
