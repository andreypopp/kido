import { once } from "node:events";
import { readSync, writeFileSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { isatty } from "node:tty";
import { authorize, TrustError } from "./dashboard-trust.ts";

if (import.meta.main) {
  try {
    const socket = new Socket({ fd: 3, readable: true, writable: true, allowHalfOpen: true });
    let timeout: NodeJS.Timeout | undefined;
    const deadline = () => setTimeout(() => socket.destroy(new Error("Handoff timed out")), 3000);
    socket.on("error", () => { process.exitCode = 1; });
    try {
      const { XDG_STATE_HOME, HOME, KOAPP_ROOT_BIRTH_NS } = process.env;
      const decision = await authorize(process.cwd(), {
        stateHome: XDG_STATE_HOME || (HOME ? join(HOME, ".local/state") : ""),
        rootBirthNs: KOAPP_ROOT_BIRTH_NS,
        platform: process.platform,
        interactive: isatty(0) && isatty(1),
        async ask(prompt) {
          writeFileSync(1, Buffer.from(prompt));
          const bytes = Buffer.alloc(65536);
          const n = readSync(0, bytes);
          if (n <= 128 && bytes[n - 1] === 10) return bytes.toString("utf8", 0, n - 1);
        },
        notify(text) { writeFileSync(1, text + "\n"); },
        async handoff(approved) {
          const record = Buffer.from(JSON.stringify(approved) + "\n");
          if (record.length > 65536) throw new Error("Approval too large");
          timeout = deadline();
          socket.write(record);
          let acknowledged = false;
          for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
            if (acknowledged || chunk.length !== 1 || chunk[0] !== 1) throw new Error("Invalid acknowledgment");
            acknowledged = true;
          }
          if (!acknowledged) throw new Error("Missing acknowledgment");
        },
      });
      timeout ??= deadline();
      const flushed = once(socket, "finish");
      socket.end(decision.type === "approved" ? Buffer.of(1) : JSON.stringify(decision) + "\n");
      await flushed;
    } finally {
      clearTimeout(timeout);
      socket.destroy();
    }
  } catch (error) {
    process.exitCode = 1;
    writeSync(2, (error instanceof TrustError ? error.message : "Dashboard authorization failed.") + "\n");
  }
}
