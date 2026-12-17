import { homedir } from "node:os";
import { resolve } from "node:path";


export function sessionDir(args: { sessionDir?: string }, configuredDir: () => string | undefined): string | undefined {
  const configured = args.sessionDir || process.env.PI_CODING_AGENT_SESSION_DIR;
  return configured ? resolve(configured.replace(/^~(?=\/|$)/, homedir())) : configuredDir();
}
