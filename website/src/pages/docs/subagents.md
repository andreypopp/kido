---
layout: ../../layouts/Docs.astro
title: Subagents
group: koa
order: 2
---

A subagent takes on part of a task so the main agent can work on something else at the same time. Ask the main agent to use one:

> Use a subagent to review the upload code for possible data loss while you add tests for failed uploads.

The main agent starts the subagent and gives it a task. Each subagent has its own conversation. By default, it works in the same directory as the main agent, so both see the same files and edits.

While it works, a subagent can send messages to its parent (the agent that started it), its peers, and its parent’s peers. For example, it can ask another subagent about a change without waiting for the main agent to pass the question along.

When the subagent finishes its task, it reports back to the main agent. The main agent decides what to share in the topic. It can give the subagent more work or stop it when it’s no longer needed.

## Follow a subagent

Select the subagent under its topic in koa or in the Kido.app sidebar. You can see what it’s doing and send it a message directly. Select the topic again to return to the main agent.
