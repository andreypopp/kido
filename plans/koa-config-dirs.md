# koa: its own directories

Status: a proposal for the user (2026-12-23). Nothing is built. The
change lands together with the change in which `koa-durable` takes the
place of `koa`. The trial that runs now keeps `~/.pi/agent`.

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
| OLD`/settings.json` and OLD`/koa-durable/settings.json` | CONFIG`/settings.json` | user; koa (a changed setting); `pi install` | joined into one file |
| OLD`/auth.json` (secret) | CONFIG`/auth.json` | `/login`, each token refresh | **link** to the old file |
| OLD`/models.json` (can hold a key) | CONFIG`/models.json` | user | copied |
| OLD`/mcp.json` (can hold a key) | CONFIG`/mcp.json` | user | copied |
| OLD`/mcp-auth.json` (secret; the user has none) | CONFIG`/mcp-auth.json`, with its lock files | koa, at a sign-in to an MCP server | left; sign in again |
| OLD`/trust.json` | CONFIG`/trust.json` | pi's trust question | copied |
| OLD`/AGENTS.md`, `SYSTEM.md`, `APPEND_SYSTEM.md` | CONFIG | user | copied, when present |
| OLD`/skills`, `prompts` | CONFIG | user | copied, when present |
| OLD`/extensions` | CONFIG`/extensions` | user | `pi-fetch.ts`, `pi-web-search.ts`, the package files and `node_modules` copied; `pi-idle-compact.ts` and `pi-minimalist.ts` left, because koa skips them (`koa/koa-extensions.ts:23`) |
| OLD`/npm`, OLD`/git` | CONFIG`/npm`, CONFIG`/git` | `pi install` | left; installed again |
| OLD`/claude-bridge.json` | CONFIG | user | copied |
| OLD`/claude-bridge/`, `claude-bridge*.log`, `observational-memory/debug/` | CONFIG, same names | the plugins | `claude-bridge/` copied (23 MB); logs left |
| OLD`/koa-durable/sessions`, `agents`, `runs` | STATE, same names | koa | **moved**, with a link in the old place |
| OLD`/koa-durable/skills` | STATE`/skills` | koa, at each start | left |
| OLD`/mcp.log` | STATE`/mcp.log` | koa | left |
| OLD`/koa-durable/mcp` (tool lists), `import` | CACHE, same names | koa | left; made again |
| OLD`/models-store.json` | CACHE`/models-store.json` | koa, new (decision 9) | left; made again |
| OLD`/bin` (`fd`, `rg`) | nowhere | pi | left; koa uses `PATH` |
| OLD`/themes`, `keybindings.json`, `crashes.json`, `monitor/`, `cc-cli-logs/` | nowhere | user, pi | left |
| OLD`/sessions` (2.4 GB), OLD`/ko-subagents` (5.9 GB) | nowhere | pi, today's koa | left (decision 8) |
| `.pi/` of a project, `~/.agents/skills` | no change | user | none |

Standalone pi needs all of OLD but `koa-durable/` and `ko-subagents/`.
So the migration takes nothing away from it.

## How the readers find the directory today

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

**1. koa is independent of pi, but shares the login file.** Two copies
are not safe: a refresh returns a new refresh token
(`pi-ai/dist/auth/oauth/anthropic.js:227`, `openai-codex.js:104`), and
pi warns that the provider may have made the old one invalid
(`pi-ai/dist/auth/resolve.js:53`). One file is safe: pi refreshes under
a lock, reads the token again inside it, and locks the file behind a
link (`pi/core/auth-storage.js:92`). It writes in place, so the link
stays. Two writers, one through the link, waited for each other `[V]`.
koa's code knows nothing of the link: it opens CONFIG`/auth.json`. On a
machine without pi that is a normal file.
- *What it means:* `/login` and `/logout` in koa also count for pi.
- *To separate later:* delete the link, `/login` in koa.
- *Rejected:* a copy (above); a move with a link in pi's place (the same
  result, but it touches pi while it can run); an own login for each
  (safe, but four logins and three keys again).

**2. The MCP login is not shared.** Its refresh lock is in the agent
directory and not at the file (`pi/extensions/mcp/oauth.js:76`), so
a link would not protect it. *Rejected:* a link.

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

**6. Packages are in CONFIG, installed by pi's own command.** koa still
installs nothing:

    pi --agent-dir ~/.config/koa install npm:NAME

This works today `[V]`; `remove`, `update --extensions` and `list`
too. koa's notice for a missing package gives the whole command. pi and
koa can then have different versions: at the merge the user's pi keeps
its memory and `pi-infer-questions` 0.1.7. *Rejected:* `koa install`
(koa ships without pi's command line, `koa/scripts/packages.ts:15`).

**7. Skills, prompts and `AGENTS.md` are koa's own. `~/.agents/skills`
is the shared place,** because pi and koa already read it
(`pi/core/package-manager.js:2199`). *Rejected:* koa reads pi's
directory too: that is code that looks in the old place.

**8. Sessions are in STATE`/sessions` and STATE`/agents`, with the names
of today** (`--DIR--/ID.sqlite`). The files store no path of the agent
directory in their structure: a check of the user's 10 files found it
only in the text of the talks. A page pane of ko does name its session
file, and an old message can name a log. The link in the old place
keeps both valid, and lets the trial's build open the sessions again.
- The old JSONL sessions stay. `koa --import FILE` takes a root.
- koa no longer searches OLD`/sessions` and OLD`/ko-subagents`
  (`koa/koa-agent.ts:911`), so `spawn_agent` cannot continue an agent of
  the old koa by its id. `isOld` and its cases go away.
- `PI_CODING_AGENT_SESSION_DIR` goes away; the setting `sessionDir`
  stays. *Rejected:* keep it, because it is pi's.

**9. koa refreshes the model list itself.** Today only pi's TUI does it,
and koa reads the result: `koa/koa-sdk.ts:103` loads without the
network, and `koa/koa-agents.ts:403` too. Without pi's file koa would
never see a new model. Each host does one refresh in the background
after its start, at most 15 s, and none with `PI_OFFLINE`, as pi does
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

One branch from `koa-durable`, after `/login` lands
(`~/Workspace/kd-login` changes `koa/koa-main.ts` at the same places;
its `koa-login.ts` names no path). It must not reach the build that the
user tries before the migration day.

**Unit 1: the directories** (`koa/` only; about 15 source files and 35
tests and fixtures, most of them one line).

```ts
export type Dirs = { config: string; state: string; cache: string };
export function koaDirs(env: NodeJS.ProcessEnv, home: string): Dirs;
```

- `Dirs` replaces `agentDir` in the plans of `koa/koa-contract.ts` and
  in `koa-agent`, `koa-agents`, `koa-context`, `koa-editor`,
  `koa-extensions`, `koa-main`, `koa-mcp`, `koa-reload`, `koa-session`,
  `koa-store` and `koa-tools`. The directory is always named `koa`, not
  after `programName`.
- `koa/koa-sdk.ts`: `loadSdk` sets the variable. `openSettings` and
  `ownSettingsPath` go; `settings` is `SettingsManager.create`.
  `modelRuntime` gets `modelsStorePath` and the refresh.
- `koa/koa-env.ts`: `getShellEnv` goes. `hostFacts` in
  `koa/koa-agents.ts` copies the environment and takes the variable out.
- `koa/koa-complete.ts`: `findFd` loses its `agentDir`.
- `koa/Makefile`: `--ko-shared` names `XDG_CONFIG_HOME`,
  `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `PI_OFFLINE`, so panes with
  other directories get another host.
- `koa/koa-session.ts:260`: "No model is available. Use /login. koa
  reads its settings from DIR."
- Fixtures: `koa-program-fixture`, `koa-shared-fixture`,
  `koa-tree-fixture`, `koa-session-fixture`, `koa-agent-fixture` set
  `XDG_*` below their scratch directory.
- New tests: `koaDirs` with set, empty and missing variables; no file
  is made outside the three directories in a run with a private `HOME`;
  `bash` does not see the variable, in a shared host and without one;
  a user's own value stays in `bash` and does not move koa; a plugin's
  `getAgentDir()` is CONFIG; a refresh through a linked `auth.json`
  keeps the link; the trust warning; the refresh of the model list and
  none with `PI_OFFLINE`.
- `koa/scripts/durable-check.ts:24-28` copies the user's `auth.json` to
  `/tmp`. By decision 1 this can log the user out when a token is
  refreshed in the copy. It must link the file. Fix this first, also
  if the plan is not accepted.

**Unit 2: the neighbours.**

- `kodiff/editor.ts:11`: `externalEditor` from CONFIG`/settings.json`;
  `kodiff/editor-float.test.ts`.
- `kow/kow:588` and `kow/kow:3489`: the reviewed settings file goes to
  `~/.config/koa/settings.json`, only if none is there, and
  provisioning runs `pi --agent-dir ~/.config/koa update --extensions`,
  because koa does not install. Its package pins and its pi (1.5.2)
  must move to versions with an entry for the new koa.
- `website/shots/run.py:308`: drop the two pi variables; its `XDG_*`
  are already there, so its agent directory moves below them.
- Docs: `docs/design-koa.md` (lines 48, 119-128, 141, 182-187, 458,
  576, 663, 4303), `docs/dev-koa.md` (103-108, 308-310, 441),
  `docs/kow.md` (208-226), and the skill by its name and not its path
  in `docs/review.md:10` and
  `docs/accepting-contributions-workflow.md:39`.
- No change: `website/demo/record.py` runs pi, not koa.
  `app/design/koa/*.html` are mockups. ko, Kido.app and the iPhone app
  name no path of pi. `.pi/`, `scripts/test-pi.sh` and
  `scripts/checks.sh` stay, by decision 10. `.github/workflows/ci.yml`
  changes only with the program's name.

**Unit 3: the migration script,** `koa/scripts/migrate.ts`, run with
`node`. One file, deleted at the next minor release. Its test runs it
twice on a made-up `HOME` and compares the trees.

## Migration

`node koa/scripts/migrate.ts` prints each step and changes nothing.
`--apply` does the steps. It prints names, never values.

1. It stops when a process of `share/koa-durable/` runs: `/quit` in
   each pane first. Today's koa and pi can stay open.
2. It joins the two settings files, koa's keys over the user's, into
   CONFIG`/settings.json`.
3. It copies the files of the table, with mode 0600 for `models.json`
   and `mcp.json`, and makes CONFIG with mode 0700.
4. It links CONFIG`/auth.json` to the old file. An existing file
   without a login (`{}`, which pi makes at a start) gives way; one
   with a login stays, and the script says so.
5. It moves `sessions`, `agents` and `runs`, those that exist, with
   a rename (one disk, so 839 MB take no time) and puts links in their place.
6. It runs `pi --agent-dir CONFIG update --extensions`. Without pi or
   the network it prints the command.

A target that exists is kept and named, so a second run does nothing.
The script deletes no file. The way back: today's koa and pi never lost
a file, and the trial's build works through the links.

**On the day:** land the program's name and this branch together; push
the memory's branch and set both packages to their released versions in
CONFIG`/settings.json` (decisions file, "At the merge"; `pi update` for
pi itself is not needed any more); install koa; run the script; open
one session of `ios` with `koa --resume`; look for the warnings.

**Without the migration** koa starts as on a new machine: no packages,
an empty session list, and the text of `koa/koa-session.ts:260` with
the directory. It does not mention `~/.pi/agent`. The release notes
name the script. Nothing is lost, and the script can run later.

## Risks

- **The guard goes away silently** if `trust.json` is not copied.
  Decision 11 makes it loud.
- **Two extension files:** a fix in OLD`/extensions` does not reach koa.
  To share one, name its path in `extensions` of both settings files.
- **`~/.pi` is deleted later:** the login goes with it. Move the file
  over the link first.
- **A plugin that reads `~/.pi/agent` directly** would miss koa's
  settings. None of the user's does.
- **A fresh install of `pi-claude-bridge` is the newest version,**
  because the settings name none. Pin 0.13.3 if the trial must not
  change that day.

## Questions for the user

1. Should koa and pi share one login, so that `/logout` in one counts
   for both? I recommend yes.
2. Can agents lose the way to continue an agent of the old koa by its
   id, with the 8.3 GB of old sessions left in place? I recommend yes;
   `--import` brings over the roots that you want.
3. Should I run the migration on your Mac and on each kow server, after
   you read its output? I recommend yes, the Mac first and the servers
   some days later.
