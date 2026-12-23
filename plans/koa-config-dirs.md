# koa: its own directories

Status: approved with changes (2026-12-23). The directories and the
migration are built now, in the trial of `koa-durable`. "At the merge"
has what waits. "(user)" marks the user's own decisions. Today's `koa`
and standalone pi stay on `~/.pi/agent` and notice nothing.

Agreed before: what the user writes is in `~/.config/koa`, what koa
writes is in `~/.local/state/koa`, and caches are in the XDG cache.
`[V]` marks what a run in `/tmp` showed. All other facts come from the
code. `pi/` below is
`koa/node_modules/@earendil-works/pi-coding-agent/dist/`, version
1.11.0. The user's installed pi has the same version.

## What goes where

CONFIG is `$XDG_CONFIG_HOME/koa`, else `~/.config/koa`. STATE is
`$XDG_STATE_HOME/koa`, else `~/.local/state/koa`. CACHE is
`$XDG_CACHE_HOME/koa`, else `~/.cache/koa`. An empty variable counts as
not set, as in ko (`ko_wire/src/local.rs:10`). OLD is `~/.pi/agent`.

| From | To | Who writes it | Migration |
| --- | --- | --- | --- |
| OLD`/settings.json` and OLD`/koa-durable/settings.json` | CONFIG`/settings.json` | user; koa (a changed setting, a package command) | joined into one file |
| OLD`/auth.json` (secret) | CONFIG`/auth.json` | `/login`, each token refresh | not read, not copied: `/login` again (user) |
| OLD`/models.json` (can hold a key) | CONFIG`/models.json` | user | copied |
| OLD`/mcp.json` (can hold a key) | CONFIG`/mcp.json` | user | copied |
| OLD`/mcp-auth.json` (secret; the user has none) | CONFIG`/mcp-auth.json`, with its lock files | koa, at a sign-in to an MCP server | left; sign in again |
| OLD`/trust.json` | CONFIG`/trust.json` | pi's trust question | copied |
| OLD`/AGENTS.md`, `SYSTEM.md`, `APPEND_SYSTEM.md` | CONFIG | user | copied, when present |
| OLD`/skills`, `prompts` | CONFIG | user | copied, when present |
| OLD`/extensions` | CONFIG`/extensions` | user | `pi-fetch.ts`, `pi-web-search.ts`, the package files and `node_modules` copied; `pi-idle-compact.ts` and `pi-minimalist.ts` left, because koa skips them (`koa/koa-extensions.ts:23`) |
| OLD`/npm` | CONFIG`/npm` | the package commands | cloned, because pi-claude-bridge has a local edit there |
| OLD`/git` | CONFIG`/git` | the package commands | left; koa's settings name no such package |
| OLD`/claude-bridge.json` | CONFIG | user | copied |
| OLD`/claude-bridge/`, `claude-bridge*.log`, `observational-memory/debug/` | CONFIG, same names | the plugins | `claude-bridge/` copied (23 MB); logs left |
| OLD`/koa-durable/sessions`, `agents`, `runs` | STATE, same names | koa | **moved**, no link |
| OLD`/koa-durable/skills` | STATE`/skills` | koa, at each start | left |
| OLD`/mcp.log` | STATE`/mcp.log` | koa | left |
| OLD`/koa-durable/mcp` (tool lists), `import` | CACHE, same names | koa | left; made again |
| OLD`/models-store.json` | CACHE`/models-store.json` | koa, new (decision 9) | copied, so the first start knows the models |
| OLD`/bin` (`fd`, `rg`) | nowhere | pi | left; koa uses `PATH` |
| OLD`/themes`, `keybindings.json`, `crashes.json`, `monitor/`, `cc-cli-logs/` | nowhere | user, pi | left |
| OLD`/sessions` (2.4 GB), OLD`/ko-subagents` (5.9 GB) | nowhere | pi, today's koa | left (decision 8) |
| `.pi/` of a project, `~/.agents/skills` | no change | user | none |

The migration only takes the three session directories out of
`koa-durable/`. All else of OLD stays as it is, for pi and today's koa.

## How the readers found the directory before

- **koa** gets one `agentDir` from `getAgentDir()` at
  `koa/koa-main.ts:192`, `koa/koa-main.ts:1130` and `koa/koa-sdk.ts:102`
  and passes it on as an argument. Its own paths are below
  `koa-durable/`: `koa/koa-store.ts:127` (sessions, agents),
  `koa/koa-agents.ts:252` (runs), `koa/koa-mcp.ts:63`,
  `koa/koa-extensions.ts:56`, `koa/koa-reload.ts:14` (the ko skill) and
  `koa/koa-sdk.ts:54` (settings).
- **pi's library** takes a path for each of these: `auth.json`,
  `models.json`, `models-store.json` (`pi/core/model-runtime.js:82-88`),
  `mcp-auth.json` and `mcp.log` (`koa/koa-mcp.ts:68-69`) and the
  directory of `trust.json` (`pi/core/trust-manager.js:179`).
- **It does not split** `npm/`, `git/`, `extensions/`, `skills/` and
  `prompts/`: one `agentDir` of the package manager
  (`pi/core/package-manager.js:763,1907,1983`). `AGENTS.md` and
  `SYSTEM.md` come from the one `agentDir` of the resource loader,
  `mcp.json` from that of `pi/extensions/mcp/config.js:106`.
- **The project directory** `.pi` is a constant of pi's own
  `package.json` (`pi/config.js`, `CONFIG_DIR_NAME`). A change needs a
  patch of pi.
- **The plugins** follow the environment variable
  `PI_CODING_AGENT_DIR`. None has a hard path.
  - `getAgentDir()`: pi-claude-bridge (`src/config.ts:53`,
    `src/log-paths.ts:14`, `src/session-store.ts:10`), the memory
    (`src/config.ts:443`, `src/debug-log.ts:48`,
    `src/hooks/project-context.ts:61`), pi-infer-questions
    (`extension.ts:387`).
  - The variable itself, else `~/.pi/agent`: `pi-web-search.ts:93`
    (reads `auth.json` and `settings.json`), `pi-fetch.ts:34`.

So no plugin breaks if koa sets `PI_CODING_AGENT_DIR` in its process.
All of them break in part (settings, login, logs) if it does not.

**Who inherits the variable.** In an installed koa many panes share one
host. The `bash` tool and the jobs get the environment of the pane
(`koa/koa-env.ts:44-53`), not that of the process, so a `pi` that the
agent starts does not see it. Without a shared host (a source run,
`--ko-browser`) both are the same object, and `pi` would see it.
Claude Code's child gets the environment of the process
(`src/cc-child.ts:72` of the bridge), but runs with `tools: []`, so it
starts no shell. A local MCP server and a command that a plugin starts
itself inherit the variable too; a `pi` started there would use koa's
directory, with the same login.

## Decisions

**1. koa is independent of pi (user).** CONFIG`/auth.json` is koa's own
file, and the user signs in again with `/login`. Nothing copies it: a
refresh returns a new refresh token
(`pi-ai/dist/auth/oauth/anthropic.js:227`), so two copies of one login
can end each other. *Rejected:* a link to pi's file (user).

**2. The MCP login is koa's own too.** The user has none stored.

**3. CONFIG is the agent directory for pi's library and the plugins;
STATE and CACHE get what koa can place itself.** So secrets, packages
and the plugins' logs are in CONFIG, against the rule that was agreed.
pi puts a `.gitignore` for all files into `npm/` `[V]`, so a dotfiles
repository does not take the packages. It would take `auth.json`: the
docs say so. *Rejected:* all in STATE (the user's files are then not in
`~/.config`); a split of the rest (needs a patch of pi).

**4. koa sets `PI_CODING_AGENT_DIR` to CONFIG in its own process, and
takes it out of the environment of commands** when it has that value. A
value that the user sets for pi does not move koa. *Rejected:* read the
user's value first, because then pi's setting moves koa's files.

**5. `settings.json` stays JSON with pi's keys, in one file.** Three
plugins and pi's settings manager read this file and these keys.
koa's second file and the code that joins the two go away; decision 29
of the trial goes away with them. *Rejected:* `config.yaml`: koa would
have to write a JSON copy for the plugins, two stores of one fact.

**6. koa has its own package commands (user):** `koa-durable install
SOURCE`, `remove SOURCE`, `update [SOURCE]` and `list`, on pi's package
manager, for CONFIG only. A start of koa still installs nothing. They
are a second part of this work, because they need subcommands in
`ko:app`. *Rejected:* `pi --agent-dir ~/.config/koa install`: koa must
not need pi for this.

**7. Skills, prompts and `AGENTS.md` are koa's own. `~/.agents/skills`
is the shared place,** because pi and koa already read it
(`pi/core/package-manager.js:2199`). *Rejected:* koa reads pi's
directory too: that is code that looks in the old place.

**8. Sessions are in STATE`/sessions` and STATE`/agents`, with the names
of today** (`--DIR--/ID.sqlite`). The files store no path of the agent
directory in their structure: a check of the user's 10 files found it
only in the text of the talks. ko's saved layout does name the session
file of an open koa pane. So the user leaves each koa with `/quit`
before the move, and the script refuses while one runs. No link stays in
the old place.
- The old JSONL sessions stay. `koa --import FILE` takes a root.
- koa no longer searches OLD`/sessions` and OLD`/ko-subagents`
  (`koa/koa-agent.ts:911`), so `spawn_agent` cannot continue an agent of
  the old koa by its id. `isOld` and its cases go away.
- `PI_CODING_AGENT_SESSION_DIR` goes away; the setting `sessionDir`
  stays. *Rejected:* keep it, because it is pi's.

**9. koa refreshes the model list itself.** Today only pi's TUI does it,
and koa reads the result: `koa/koa-sdk.ts:103` loads without the
network, and `koa/koa-agents.ts:403` too. Without pi's file koa would
never see a new model. Each start of a root asks for one in the
background, at most 15 s, and none with `PI_OFFLINE`, as pi does
(`pi/main.js:858`). *Rejected:* read pi's file.

**10. A project keeps `.pi/`.** pi and koa then load the same guard
`.pi/extensions/no-git-writes`. *Rejected:* `.koa/` (a patch of pi, and
two copies of each project file).

**11. koa says when it leaves out a project's extensions.** The guard
loads only in a trusted project. Today a missing decision is silent
(decision 31). The user's `trust.json` has `~/Workspace`, so all
worktrees are trusted, but only if the file comes along. New: one
warning when the directory has `.pi` resources and no trust, with the
command that decides it: `pi --agent-dir ~/.config/koa` in the project.
*Rejected:* a dialog in koa: a feature of its own.

**12. `fd` and `rg` come from `PATH`.** koa never installs them. The
user has both from Homebrew, and kow links `fd`. *Rejected:* a `bin/`
in STATE.

## Work

1. **The directories and the script** (`koa/` only). `Dirs` in
   `koa/koa-contract.ts` replaces `agentDir`; `koaDirs` in
   `koa/koa-sdk.ts` makes it from the environment.
2. **The package commands** (decision 6), with subcommands in
   `webview/app/`.

## Migration

`node koa/scripts/migrate.ts` prints each step and writes nothing.
`--apply` does the steps. The table says what each file gets. The script
prints names, never values, never opens a login file, deletes nothing,
and does nothing the second time.

- It refuses while a process has a file open in the directories that
  move, or while an installed `koa-durable` runs. A test server under
  `/tmp` does not count. It looks again before the move.
- A `settings.json` that koa already made gets only the keys that it does
  not have.
- Each copy gets a temporary name and then one rename, so a run that
  was cut does not count as done.
- A session moves with its `-wal`, `-shm` and `.lock` files or not at
  all.
- The way back is a move of the three directories to
  OLD`/koa-durable/` and the old build. No other file of OLD changed.

**Without the migration** koa starts as on a new machine: no packages,
an empty session list, and a notice that names `/login` and the
directory of the settings. Nothing is lost, and the script can run
later.

After the last machine is migrated, the script goes away.

## At the merge

- `kodiff/editor.ts:11`: `externalEditor` from CONFIG`/settings.json`;
  `kodiff/editor-float.test.ts`.
- `kow/kow:588` and `kow/kow:3489`: the reviewed settings file goes to
  `~/.config/koa/settings.json`, only if none is there, and
  provisioning installs the packages with koa's own command. Its
  package pins and its pi (1.5.2) must move to versions that the new koa
  can use.
- `website/shots/run.py:308`: drop the two pi variables; its `XDG_*`
  are already there, so its agent directory moves below them.
- Docs: `docs/kow.md` (208-226), and the skill by its name and not its
  path in `docs/review.md:10` and
  `docs/accepting-contributions-workflow.md:39`.
- No change: `website/demo/record.py` runs pi, not koa.
  `app/design/koa/*.html` are mockups. ko, Kido.app and the iPhone app
  name no path of pi. `.pi/`, `scripts/test-pi.sh` and
  `scripts/checks.sh` stay, by decision 10.

## Risks

- **The guard goes away silently** if `trust.json` is not copied.
  Decision 11 makes it loud.
- **Two extension files:** a fix in OLD`/extensions` does not reach koa.
  To share one, name its path in `extensions` of both settings files.
- **A plugin that reads `~/.pi/agent` directly** would miss koa's
  settings. None of the user's does.
- **An update of `pi-claude-bridge`** replaces the local edit in
  CONFIG`/npm`. Version 0.13.4 has the same models as the edit.
