import { arr, id, nullable, obj, opt, str, type Static, enrollAndConnect, tool, type ClientOf } from "ko:app/tools";

const fields = {
  title: str({ minLength: 1, pattern: "\\S" }),
  startsAt: str({ format: "date-time" }),
  tripId: opt(nullable(str())),
};
const newEvent = obj(fields);
const event = obj({ ...fields, id: id("Event"), createdBy: str() });
type Event = Static<typeof event>;

const tools = {
  schedule: tool({
    description: "Schedule an event in the workspace calendar.",
    input: newEvent,
    output: event,
    async run(args, ctx) {
      const { title, startsAt, tripId } = args;

      return ctx.transact(async (tx) => {
        const { rows } = await tx.execute<Event>(
          `INSERT INTO "calendar.event" (title, "startsAt", "tripId", "createdBy")
             VALUES ($1, kodb_timestamp($2), $3, $4)
             RETURNING id, title, "startsAt", "tripId", "createdBy"`,
          [title, startsAt, tripId ?? null, ctx.caller.id],
        );
        if (!rows[0]) throw new Error("The insert did not return an event.");
        return rows[0];
      });
    },
  }),
  list: tool({
    description: "List all workspace events in time order.",
    input: obj({}),
    output: arr(event),
    async run(_args, ctx) {
      const { rows } = await ctx.execute<Event>(
        `SELECT id, title, "startsAt", "tripId", "createdBy"
           FROM "calendar.event"
           ORDER BY "startsAt", id`,
      );
      return rows;
    },
  }),
};

export type Calendar = ClientOf<typeof tools>;

export async function main() {
  const service = await enrollAndConnect("calendar", {
    title: "Calendar",
    description: "Schedule and list workspace events.",
  });
  try {
    if (service.identity.name !== "calendar") throw new Error("Unexpected service identity.");
    await service.register(tools);
    // The order of the list of events.
    await service.define("Event", event, { indexes: [["startsAt", "id"]] });
    await service.ready();
    return service;
  } catch (error) {
    await service.close();
    throw error;
  }
}
