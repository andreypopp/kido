import { arr, id, nullable, obj, opt, service, str, tool, type Static } from "ko:app/tools";

const fields = {
  title: str({ minLength: 1, pattern: "\\S" }),
  startsAt: str({ format: "date-time" }),
  tripId: opt(nullable(str())),
};
const event = obj({ ...fields, id: id("Event"), createdBy: str() });
type Event = Static<typeof event>;

const schedule = tool({
  description: "Schedule an event in the workspace calendar.",
  input: obj(fields),
  output: event,
  async run({ title, startsAt, tripId }, ctx) {
    const { rows } = await ctx.execute<Event>(
      `INSERT INTO "calendar.Event" (title, "startsAt", "tripId", "createdBy")
         VALUES ($1, kodb_timestamp($2), $3, $4) RETURNING *`,
      [title, startsAt, tripId ?? null, ctx.caller.id]);
    return rows[0]!;
  },
});
const list = tool({
  description: "List all workspace events in time order.",
  input: obj({}),
  output: arr(event),
  async run(_args, ctx) {
    return (await ctx.execute<Event>(`SELECT * FROM "calendar.Event" ORDER BY "startsAt", id`)).rows;
  },
});

export default service("calendar", {
  title: "Calendar",
  description: "Schedule and list workspace events.",
  // The index is the order of the list of events.
  tables: { Event: { schema: event, indexes: [["startsAt", "id"]] } },
  tools: { schedule, list },
});
