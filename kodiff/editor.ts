import { constants } from "node:fs";
import { mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { draftFile, editorCommand } from "../webview/editor-float.ts";
import type { agentAccess } from "./agents.ts";
import type { DraftEditorState, EditorOpen, EditorResult, FileOpen } from "./records.ts";

export const editorSettings = (cwd: string, { XDG_CONFIG_HOME }: NodeJS.ProcessEnv, home: string) =>
  ({ project: join(cwd, ".pi/settings.json"), agent: join(XDG_CONFIG_HOME || join(home, ".config"), "koa/settings.json") });
const command = (cwd: string, env: NodeJS.ProcessEnv) => editorCommand(editorSettings(cwd, env, homedir()), env, path => readFile(path, "utf8"));

export function fileEditor(agent: ReturnType<typeof agentAccess>, env: NodeJS.ProcessEnv, now = Date.now) {
  const previews = new Map<string, { path: string; name: string; until: number }>();
  return {
    async open(directory: string, entry: string, line?: number): Promise<FileOpen> {
      const path = join(directory, entry);
      try {
        if ((await stat(path)).isFile()) {
          const target = await realpath(path);
          const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
          try {
            if ((await handle.stat()).isFile()) {
              const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
              const bytes = buffer.subarray(0, bytesRead);
              let binary = bytes.includes(0);
              try { new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: bytesRead === 8192 }); } catch { binary = true; }
              if (binary) {
                const time = now();
                for (const [token, item] of previews) if (item.until <= time) previews.delete(token);
                if (previews.size >= 8) { const first = previews.keys().next().value; if (first) previews.delete(first); }
                const token = randomUUID();
                previews.set(token, { path: target, name: basename(entry), until: time + 60_000 });
                return { type: "preview", token };
              }
            }
          } finally { await handle.close(); }
        }
        const argv = await command(directory, env);
        if (line !== undefined && ["vi", "vim", "nvim", "nano", "emacs", "micro"].includes(basename(argv[0]))) argv.push(`+${line}`);
        return await agent.openFile(directory, entry, [...argv, path]);
      } catch (error) {
        return { type: "refused", message: `${entry}: ${error instanceof Error && "code" in error && error.code === "ENOENT" ? "no such file" : "could not open the file"}` };
      }
    },
    async preview(token: string): Promise<{ name: string; bytes: Buffer<ArrayBuffer> } | undefined> {
      const preview = previews.get(token);
      if (!preview || preview.until <= now()) return;
      const limit = 64 * 1024 * 1024;
      try {
        const handle = await open(preview.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size > limit) return;
          const bytes = Buffer.alloc(info.size + 1);
          let size = 0;
          while (size < bytes.length) {
            const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
            if (!bytesRead) break;
            size += bytesRead;
          }
          if (size > info.size) return;
          return { name: preview.name, bytes: bytes.subarray(0, size) };
        } finally { await handle.close(); }
      } catch { return; }
    },
  };
}

export function draftEditor(agent: ReturnType<typeof agentAccess>, from: string | undefined, cwd: string, env: NodeJS.ProcessEnv, changed: () => void) {
  type Stage = { type: "editing"; opener: string; abort: AbortController; opened: Promise<EditorOpen>; done: Promise<void>; pane?: string }
    | { type: "finished"; opener: string; result: EditorResult };
  let stage: Stage | undefined;
  const clean = (text: string) => text.replace(/^\uFEFF/, "").replace(/\n$/, "");
  return {
    open(opener: string, text: string): Promise<EditorOpen | { type: "busy" }> {
      if (stage?.type === "editing" && stage.opener === opener) return stage.opened;
      if (stage) return Promise.resolve({ type: "busy" });
      if (!from) return Promise.resolve({ type: "refused", message: "Open the editor from a ko pane." });
      const pane = from;
      const abort = new AbortController();
      const opened = Promise.withResolvers<EditorOpen>(), done = Promise.withResolvers<void>();
      const current: Extract<Stage, { type: "editing" }> = { type: "editing", opener, abort, opened: opened.promise, done: done.promise };
      stage = current;
      changed();
      void (async () => {
        let dir: string | undefined;
        let result: EditorResult | undefined;
        try {
          dir = await mkdtemp(join(tmpdir(), "kodiff-editor-"));
          const { name, options } = draftFile("kodiff", pane);
          const path = join(dir, name);
          await writeFile(path, text, options);
          const link = await agent.openDraft(cwd, [...await command(cwd, env), path], abort.signal);
          if (link.type === "refused") { opened.resolve(link); return; }
          current.pane = link.pane;
          opened.resolve({ type: "opened", pane: link.pane });
          changed();
          try {
            const end = await link.ended;
            result = { type: "unchanged" };
            if (end.type === "dead") {
              if (end.cause.type === "exited" && end.cause.code === 0) {
                const edited = clean(await readFile(path, "utf8"));
                if (edited !== clean(text)) result = { type: "changed", text: edited };
              } else if (end.cause.type !== "exited") result = { type: "failed", message: "The editor failed; the draft is unchanged." };
            } else if (end.type === "lost") result = { type: "failed", message: "The editor link closed; the draft is unchanged." };
          } catch { result = { type: "failed", message: "The editor result is not readable; the draft is unchanged." }; }
          finally { await link.close(); }
        } catch { opened.resolve({ type: "refused", message: "Could not open the draft editor." }); }
        finally {
          if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
          stage = result ? { type: "finished", opener, result } : undefined;
          done.resolve();
          changed();
        }
      })();
      return current.opened;
    },
    status(opener: string): DraftEditorState | { type: "busy" } {
      if (!stage) return { type: "idle" };
      if (stage.opener !== opener) return { type: "busy" };
      return stage.type === "finished" ? { type: "finished", result: stage.result } : { type: "editing", ...(stage.pane ? { pane: stage.pane } : {}) };
    },
    acknowledge(opener: string): boolean {
      if (!stage) return true;
      if (stage.opener !== opener || stage.type !== "finished") return false;
      stage = undefined;
      return true;
    },
    async cancel() {
      if (stage?.type === "editing") { stage.abort.abort(); await stage.done; }
    },
  };
}
