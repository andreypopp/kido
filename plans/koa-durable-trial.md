# Try koa-durable

## 1. What it is

`koa-durable` is a second koa. It looks and works like yours, but a large
session opens fast, and the work goes on after a crash or a reload.

Your `koa`, your pi sessions, your settings, ko and Kido.app stay as they are.
`koa-durable` uses your login, settings, skills and extensions, and works on
your real files. What it stores is in `~/.pi/agent/koa-durable`.

## 2. Install and start

The agent `ko` builds it into `~/Workspace/koa-durable-trial`. Then do this once:

    ln -s ~/Workspace/koa-durable-trial/link/koa-durable ~/bin/koa-durable
    mkdir -p ~/.pi/agent/koa-durable
    cp -n ~/Workspace/kido-durable/plans/koa-durable-settings.json ~/.pi/agent/koa-durable/settings.json

Open a terminal pane in ko, go to your project and type `koa-durable`. The page
replaces the terminal, as with `koa`. `koa-durable --continue` opens the last
session of the directory, and `koa-durable --resume` shows the list. When `ko`
has made a newer build, type `/reload` in each pane.

## 3. Bring over an old session

The best time is when the session does not work. You can leave it open, but what
comes later is not in the copy. Go to its project, because the copy works where
you start it:

    cd ~/Workspace/kido-ios
    koa-durable --import ~/.pi/agent/sessions/--Users-andrepopp-Workspace-kido-ios--/2026-11-10T21-18-02-251Z_7bf463fb49d095bec8616efaff42f8cf.jsonl

The other two are in `~/.pi/agent/sessions/--Users-andrepopp-Workspace-kido--/`,
so start them in `~/Workspace/kido`. The name of the file begins with
`2026-10-05T18-26-56` for `kido-app-design` and with `2026-10-29T13-24-02` for
`ko`. A copy of 300 MB takes 5 to 13 seconds.

- **Comes over:** the messages, topics, read marks and the memory.
- **Does not:** the old subagents. Start new ones.
- The original file does not change, and new work in one does not reach the
  other. A second import of the same session opens the first copy.

## 4. What to try first

1. Start a new session in a small project and ask for something real.
2. Start a subagent and a background job, then type `/reload`. Both go on.
3. Send a prompt while the agent works, then press Stop. Its text comes back to the field.
4. Use a tool of `chrome-devtools` and one web search.
5. Import `ios`, and look at the topics, the unread marks and the memory.
6. Type `/quit`, then `koa-durable --continue`. The session is there again.

## 5. What is different each day

1. `/reload` also works while agents work. It waits for them, at most a minute.
2. `/restart` moves only its own pane, and the work goes on.
3. After a crash or a restart of ko, the turn and the jobs go on by themselves.
4. After `/new`, `/resume` or `/reload`, Enter does not send until the session is ready. Your text stays, so press Enter again.
5. Only one koa can have a session open.
6. The session list shows only sessions of `koa-durable`.
7. Changed extension code or a changed `mcp.json` needs `/reload`. A new session is not enough.
8. A browser of `chrome-devtools` starts at its first use. It closes at a `/reload` and after 10 minutes without use.
9. Output of `/session` and warnings go away at a `/reload`.
10. There is no `/export`.

## 6. Known limits

- "New Agent" in Kido.app starts your old `koa`. Type `koa-durable` instead.
- An imported session is new for Claude, so its first request reads the whole context once and costs more.
- If koa loses a running command, the command can still run. The agent is told to check.
- With koa inside a runtime, jobs go on after you close the pane. Stop them first.
- With your ko 0.7.10, a `ko prompt` cannot name a topic.

## 7. How to go back

Type `/quit` in each `koa-durable` pane. This also ends its jobs. Then:

    rm ~/bin/koa-durable
    rm -r ~/Workspace/koa-durable-trial

Your old sessions are in `koa` as before. Work from `koa-durable` cannot go back
into them. It stays in `~/.pi/agent/koa-durable` until you delete it.
