import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { enrollAndConnect } from "ko:app/tools";
import type { Calendar } from "./calendar.ts";
import type { TodoClient } from "./todo.ts";

function expectEqual(actual: unknown, expected: unknown) {
  assert.deepStrictEqual(structuredClone(actual), structuredClone(expected));
}

export async function main() {
  const planner = await enrollAndConnect("planner");
  try {
    await planner.ready();
  } catch (error) {
    await planner.close();
    throw error;
  }

  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, planner.signal, AbortSignal.timeout(15_000)]);
  const close = () => { void planner.close(); };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  const result = (async () => {
    let stage = "catalog";
    const check = async () => {
      const options = { signal };
      let rows = await planner.listServices(options);
      while (!["calendar", "todo"].every(name => rows.some(row => row.name === name && row.ready))) {
        await delay(50, undefined, options);
        rows = await planner.listServices(options);
      }
      const calendarService = rows.find(row => row.name === "calendar" && row.ready);
      const todoService = rows.find(row => row.name === "todo" && row.ready);
      assert.ok(calendarService);
      assert.ok(todoService);
      assert.equal(calendarService.title, "Calendar");
      expectEqual(calendarService.tools, ["calendar.list", "calendar.schedule"]);
      expectEqual(todoService.tools, ["todo.add", "todo.complete", "todo.list"]);
      assert.notEqual(todoService.id, planner.identity.id);
      assert.ok((await planner.search("todo.add", options)).some(tool => tool.name === "todo.add"));

      const eventQuery = 'SELECT id, title, "startsAt", "createdBy" FROM "calendar.event" ORDER BY title';
      const todoQuery = 'SELECT id, title FROM "todo.todo" WHERE done = false AND "createdBy" = $1 ORDER BY title';
      const dueTo = "2031-06-07T08:09:10Z";
      const dated = { title: "Dated todo", dueTo };
      const caller = [planner.identity.id];
      const todos = planner.client<TodoClient>("todo");
      const calendar = planner.client<Calendar>("calendar");

      stage = "initial";
      expectEqual(await todos.list(), []);
      expectEqual((await planner.execute(eventQuery, [], options)).rows, []);
      expectEqual((await planner.execute(todoQuery, caller, options)).rows, []);

      stage = "explicit_rollback";
      const rollback = new Error("Roll back the dated todo.");
      let nestedTodoId: string | undefined;
      let nestedEventId: string | undefined;
      await assert.rejects(planner.transact(async tx => {
        const row = await tx.client<TodoClient>("todo").add(dated);
        assert.ok(row.eventId);
        assert.equal(row.createdBy, planner.identity.id);
        expectEqual((await tx.execute(todoQuery, caller)).rows, [{ id: row.id, title: dated.title }]);
        const { rows } = await tx.execute(eventQuery);
        assert.equal(rows.length, 1);
        const [event] = rows;
        assert.ok(event);
        assert.equal(event.id, row.eventId);
        assert.equal(event.title, dated.title);
        assert.equal(event.createdBy, todoService.id);
        nestedTodoId = row.id;
        nestedEventId = row.eventId;
        throw rollback;
      }, options), error => error === rollback);
      const afterRollback = {
        todos: (await todos.list()).length,
        events: (await planner.execute(eventQuery, [], options)).rows.length,
      };
      expectEqual(afterRollback, { todos: 0, events: 0 });
      expectEqual((await planner.execute(todoQuery, caller, options)).rows, []);
      assert.ok(nestedTodoId);
      assert.ok(nestedEventId);

      stage = "commit";
      const added = await todos.add(dated);
      assert.equal(added.title, dated.title);
      assert.equal(added.createdBy, planner.identity.id);
      assert.equal(added.done, false);
      assert.equal(Date.parse(added.dueTo ?? ""), Date.parse(dueTo));
      const eventId = added.eventId;
      assert.ok(eventId);
      expectEqual(await todos.list(), [added]);
      expectEqual((await planner.execute(todoQuery, caller, options)).rows, [
        { id: added.id, title: dated.title },
      ]);
      const events = (await planner.execute<{ id: string; title: string; startsAt: string; createdBy: string }>(
        eventQuery, [], options,
      )).rows;
      assert.equal(events.length, 1);
      const [event] = events;
      assert.ok(event);
      assert.equal(event.id, added.eventId);
      assert.equal(event.title, dated.title);
      assert.equal(event.createdBy, todoService.id);
      const listed = await calendar.list();
      assert.equal(listed.length, 1);
      const [listedEvent] = listed;
      assert.ok(listedEvent);
      assert.equal(listedEvent.id, added.eventId);
      assert.equal(listedEvent.tripId, null);
      assert.equal(Date.parse(event.startsAt), Date.parse(dueTo));
      assert.equal((await todos.complete({ id: added.id })).done, true);
      expectEqual((await planner.execute(todoQuery, caller, options)).rows, []);

      stage = "undated";
      const undated = await todos.add({ title: "No deadline" });
      assert.equal(undated.eventId, null);
      assert.equal(undated.dueTo, null);
      expectEqual((await planner.execute(eventQuery, [], options)).rows, events);
      const before = await todos.list();
      assert.equal(before.length, 2);
      assert.equal(before.find(row => row.id === added.id)?.done, true);
      assert.ok(before.some(row => row.id === undated.id));

      stage = "sql_schedule";
      let statementError: unknown;
      let kind: "invalid" | "conflict" | undefined;
      let scheduledEventId: string | undefined;
      await assert.rejects(planner.transact(async tx => {
        const scheduled = await tx.client<Calendar>("calendar").schedule({ title: "SQL failure", startsAt: dueTo });
        assert.ok(scheduled.id);
        assert.equal(scheduled.createdBy, planner.identity.id);
        const { rows } = await tx.execute(eventQuery);
        assert.equal(rows.length, 2);
        assert.ok(rows.some(row => row.id === scheduled.id));
        scheduledEventId = scheduled.id;
        const update = 'UPDATE "calendar.event" SET id = $1 WHERE id = $2';
        stage = "sql_valid_update";
        assert.equal((await tx.execute(update, [eventId, eventId])).rowCount, 1);
        stage = "sql_statement";
        try {
          await tx.execute(update, ["not-a-uuid", eventId]);
        } catch (error) {
          if (typeof error === "object" && error !== null && "message" in error) {
            if (error.message === "Service broker rejected the operation (invalid).") kind = "invalid";
            if (error.message === "Service broker rejected the operation (conflict).") kind = "conflict";
          }
          statementError = error;
          throw error;
        }
      }, options), error => kind !== undefined && error === statementError);
      assert.ok(kind);
      assert.ok(scheduledEventId);
      stage = "sql_rollback";
      const finalEvents = (await planner.execute(eventQuery, [], options)).rows;
      const finalTodos = await todos.list();
      expectEqual(finalEvents, events);
      expectEqual(await calendar.list(), listed);
      expectEqual(finalTodos, before);
      return {
        ok: true,
        explicitRollback: { nestedTodoId, nestedEventId, ...afterRollback },
        committed: { todoId: added.id, eventId: event.id, title: event.title, dueTo: added.dueTo,
          startsAt: event.startsAt, todoCreatedBy: added.createdBy, eventCreatedBy: event.createdBy,
          plannerId: planner.identity.id, todoServiceId: todoService.id, done: true, undatedEventId: undated.eventId },
        sqlRollback: { kind, scheduledEventId, todos: finalTodos.length, events: finalEvents.length },
      } as const;
    };

    let report: Awaited<ReturnType<typeof check>> | { ok: false; stage: string };
    try {
      report = await check();
      signal.throwIfAborted();
    } catch {
      report = { ok: false, stage };
    } finally {
      signal.removeEventListener("abort", close);
    }
    if (stop.signal.aborted) return;
    const marker = "dashboard-parity.json";
    const temporary = `${marker}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(report)}\n`, { flag: "wx", mode: 0o600 });
      if (!stop.signal.aborted) await rename(temporary, marker);
    } catch {
      console.error("Cannot publish the dashboard parity result.");
      await planner.close();
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  })();
  void result.catch(() => {});
  return {
    ...planner,
    async close() {
      stop.abort();
      await planner.close();
      await result;
    },
  };
}
