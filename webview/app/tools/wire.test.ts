import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeFrame, encodeFrame, MAX_FRAME_BYTES, MAX_REQUEST_ID, PRE_AUTH_BYTES, prepareOperationFrame } from "./wire.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Direction = Parameters<typeof decodeFrame>[0];
const vectors: { label: string; direction: Direction; valid: boolean; line: string }[] =
  JSON.parse(readFileSync(new URL("./wire.json", import.meta.url), "utf8"));

if (false) {
  const direction = true as boolean ? "clientHello" : "request";
  const bytes = new Uint8Array();
  // @ts-expect-error A possible request needs an explicit limit.
  decodeFrame(direction, bytes);
  decodeFrame(direction, bytes, "pre_auth");
  // @ts-expect-error The value must match the direction.
  encodeFrame(direction, { type: "ready", id: 1 }, "pre_auth");
  // @ts-expect-error A request needs an explicit limit.
  encodeFrame("request", { type: "ready", id: 1 });
}

function roundTrip(direction: Direction, bytes: Uint8Array): Uint8Array {
  switch (direction) {
    case "clientHello": return encodeFrame(direction, decodeFrame(direction, bytes));
    case "serverHello": return encodeFrame(direction, decodeFrame(direction, bytes));
    case "request": return encodeFrame(direction, decodeFrame(direction, bytes, "pre_auth"), "pre_auth");
    case "reply": return encodeFrame(direction, decodeFrame(direction, bytes, "established"), "established");
  }
}

for (const { label, direction, valid, line } of vectors) {
  test(label, () => {
    const bytes = encoder.encode(line);
    if (valid) {
      const encoded = roundTrip(direction, bytes);
      assert.equal(encoded.at(-1), 10);
      assert.deepEqual(JSON.parse(decoder.decode(encoded)), JSON.parse(line));
    } else {
      assert.throws(() => roundTrip(direction, bytes), { message: "invalid service frame" });
    }
  });
}

test("prepared transaction frames snapshot their payload before assigning a request ID", () => {
  const tx = "a".repeat(32);
  const request = { type: "transaction", op: { type: "commit", tx } } as const;
  const op = { ...request.op };
  const prepared = prepareOperationFrame({ ...request, op });
  op.tx = "b".repeat(32);
  assert.equal(prepared.bytes, prepared.encode(MAX_REQUEST_ID).length);
  assert.deepEqual(decodeFrame("request", prepared.encode(5), "established"), { ...request, id: 5 });
});

test("frame limits include LF", () => {
  const refused = '{"type":"refused","kind":"busy","message":"Busy"}';
  const handshake = encoder.encode(refused.padEnd(PRE_AUTH_BYTES - 1) + "\n");
  assert.equal(decodeFrame("serverHello", handshake).type, "refused");
  assert.throws(() => decodeFrame("serverHello", encoder.encode(refused.padEnd(PRE_AUTH_BYTES) + "\n")),
    { message: "service frame exceeds byte limit" });

  const row = {
    connection: "0".repeat(32), id: "00000000-0000-4000-8000-000000000000", name: "a", title: "a",
    description: "", connected_at: "2000-02-29T00:00:00.000Z", ready: true, tools: [],
  };
  for (const [phase, limit] of [["pre_auth", PRE_AUTH_BYTES], ["established", MAX_FRAME_BYTES]] as const) {
    const reply = { type: "services", id: 1, rows: [row] } as const;
    const base = JSON.stringify(reply).length;
    const tool = "a." + "A".repeat(48);
    const toolBytes = tool.length + 3;
    const extra = limit - base;
    const exact = { ...reply, rows: [{ ...row, description: "x".repeat(extra % toolBytes),
      tools: Array<string>(Math.floor(extra / toolBytes)).fill(tool) }] };
    const bytes = encodeFrame("reply", exact, phase);
    assert.equal(bytes.length, limit);
    assert.deepEqual(decodeFrame("reply", bytes, phase), exact);
    exact.rows[0].description += "x";
    assert.throws(() => encodeFrame("reply", exact, phase), { message: "service frame exceeds byte limit" });
    assert.throws(() => decodeFrame("reply", encoder.encode(JSON.stringify(exact) + "\n"), phase),
      { message: "service frame exceeds byte limit" });
  }
});

test("UTF-8 byte limits for metadata and messages", () => {
  const exact = { type: "enroll", id: 1, name: "notes", secret: "a".repeat(64),
    title: "é".repeat(128), description: "💾".repeat(1024) } as const;
  assert.deepEqual(decodeFrame("request", encodeFrame("request", exact, "pre_auth"), "pre_auth"), exact);
  for (const fields of [{ title: exact.title + "x" }, { description: exact.description + "x" }]) {
    const over = { ...exact, ...fields };
    assert.throws(() => encodeFrame("request", over, "pre_auth"), { message: "invalid service frame" });
    assert.throws(() => decodeFrame("request", encoder.encode(JSON.stringify(over) + "\n"), "pre_auth"),
      { message: "invalid service frame" });
  }
  const error = { type: "error", id: 1, kind: "internal", message: "é".repeat(512) } as const;
  assert.deepEqual(decodeFrame("reply", encodeFrame("reply", error, "pre_auth"), "pre_auth"), error);
  assert.throws(() => encodeFrame("reply", { ...error, message: error.message + "x" }, "pre_auth"),
    { message: "invalid service frame" });
});

test("invalid UTF-8 bytes cannot become replacement characters", () => {
  const bytes = encoder.encode('{"type":"refused","kind":"invalid","message":"?"}\n');
  bytes[bytes.indexOf(63)] = 0xff;
  assert.throws(() => decodeFrame("serverHello", bytes), { message: "invalid service frame" });
});
