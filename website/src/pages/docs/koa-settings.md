---
layout: ../../layouts/Docs.astro
title: Settings and shortcuts
group: koa
order: 6
---

To change the model or thinking level, click it below your draft. Or type `/model` or `/thinking` in the message field and press Return. The thinking levels depend on the model.

koa saves both choices for this session, across all its [topics](../koa-topics/). They don’t change your defaults. To change the model for a [subagent](../subagents/), select it first.

## Settings

Edit `~/.config/koa/settings.json` on the machine where koa runs. This example sets a low thinking level and turns off the separate model that names topics:

```json
{
  "defaultThinkingLevel": "low",
  "koa": { "topics": { "model": "off" } }
}
```

| Setting | What to use |
| --- | --- |
| `defaultProvider` | The provider shown next to the model in `/model`. |
| `defaultModel` | The model ID without the provider. Set it together with `defaultProvider`. |
| `defaultThinkingLevel` | A level from `/thinking`, such as `low`, `medium` or `high`. |
| `externalEditor` | The editor for drafts, such as `nvim`. Otherwise koa tries `VISUAL`, then `EDITOR`, then `nano`. |
| `koa.topics.model` | A `provider/model-id` or `"off"`. The default is `openai-codex/gpt-6-luna`. |
| `koa.memory` | Set to `false` to turn off koa’s built-in memory. |

A trusted project can override your defaults in `.pi/settings.json`, except for the `koa` section. Use `/trust` to decide whether to trust a project. Trust lets koa run the project’s [extensions](../koa-extensions/).

After a change, run `/reload` from the main agent. Start a new session with `/new` to try your model defaults.

## Configuration files

koa keeps `settings.json` and these files in `~/.config/koa/` by default. If you set `XDG_CONFIG_HOME`, it uses `$XDG_CONFIG_HOME/koa/` instead.

| File | What it contains |
| --- | --- |
| `AGENTS.md` | Instructions for the agent. Put project instructions in the project’s `AGENTS.md`. |
| `models.json` | Custom providers and models. |
| `mcp.json` | MCP servers. A trusted project can also use `.pi/mcp.json`. |
| `auth.json`, `mcp-auth.json` | Saved credentials. Keep these files private. |

For [Kido.app settings](../kido-settings/), use `app:` in `~/.config/ko/config.yaml`. For [ko server settings](../ko-settings/), use `server:` on the server’s host.

## Commands

Type `/` in the message field to see available commands. Press Tab to complete a command or Return to run it.

| Command | What it does |
| --- | --- |
| `/login`, `/logout` | Sign in to a provider or remove saved credentials. |
| `/session` | Show the current model, thinking level and usage. |
| `/name Uploads` | Name the session “Uploads”. |
| `/messages` | Show session notices. |
| `/copy` | Copy the last reply in the current topic. |
| `/compact` | Summarize earlier messages to make room for new ones. |
| `!pwd`, `!!pwd` | Run `pwd` in the agent’s shell. With `!!`, the model won’t see the command or its output. |

To open a saved session, use `/resume`. Like `/new`, `/trust`, `/reload`, `/restart` and `/quit`, it works only in the main agent’s chat.

## Keyboard shortcuts

These keys work in koa’s message field. On a PC keyboard, Option is Alt and Return is Enter.

| Keys | Action |
| --- | --- |
| Return | Send a message. If the agent is working, guide its current turn. |
| Shift-Return | Start a new paragraph or continue a list or quote. |
| Option-Return | Send a follow-up that waits until the agent answers. |
| Option-Up | Take waiting messages back into the draft. |
| Up, Down | Browse earlier prompts. Start at the beginning of the draft. |
| Control-G | In a ko pane outside a runtime, edit the draft in your external editor without sending it. |
| Control-C | Stop a running `!` command in this chat. Otherwise, stop the agent’s turn. |

**To read messages**, press Escape, then Up or Down. Escape again returns to the message field. If a completion list is open, Escape closes it first. Escape never stops the agent.

**To switch topics**, use Control-Tab or Control-Shift-Tab to cycle through the Inbox and unarchived topics.

**To browse the topic list**, press Tab from an empty message field, then Up or Down. Return opens a topic, F2 renames it and Delete archives or restores it.
