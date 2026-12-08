import { execFileSync } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import files from "./files.json" with { type: "json" };

export async function repository(directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!directory.startsWith("/tmp/")) throw Error("Fixture repository must be under /tmp");
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, env: gitEnv, stdio: "pipe" });
  await mkdir(directory, { recursive: true });
  git("init", "-b", "main");
  git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  for (const file of files) {
    if (file.old === undefined && file.type !== "binary") continue;
    const path = join(directory, file.prevName ?? file.name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.type === "binary" ? Buffer.from([0, 1, 2]) : file.old ?? "");
  }
  git("add", "."); git("commit", "-m", "Old"); git("tag", "old");
  for (const file of files) {
    if (file.prevName || file.new === undefined && file.type !== "binary") await rm(join(directory, file.prevName ?? file.name));
    if (file.new === undefined && file.type !== "binary") continue;
    const path = join(directory, file.name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.type === "binary" ? Buffer.from([0, 3, 4, 5]) : file.new ?? "");
  }
  git("add", "."); git("commit", "-m", "New");
}
