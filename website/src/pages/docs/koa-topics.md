---
layout: ../../layouts/Docs.astro
title: Topics
group: koa
order: 1
---

You and the agent have agreed on when to retry a failed upload. To start a topic for the help page, send this in **New topic** at the top of the Inbox:

> Update the help page with the retry rules we agreed on. Tell users when they need to try again.

You don’t need to repeat the rules. In koa, one conversation can have many topics. You see the messages for each topic separately, but the same agent uses context from all of them. Start a new session for a separate conversation.

Each message you send from **New topic** opens a new topic. By default, koa names it from your first message. The agent can also start topics and reply in more than one topic.

## Follow a topic

The Inbox shows one thread per active topic, with the most recent activity first. Each thread shows your last message and any unread replies, or the latest reply if you’ve read them all. Browsing the Inbox doesn’t mark replies as read. To do that without opening the topic, select **mark read**.

Select a thread to see the full exchange and the steps the agent took. You can also open a topic from the Kido.app sidebar. In koa, [subagents](../subagents/) and [async jobs](../koa-async-jobs/) appear under the selected topic.

Reply at the bottom of the topic or under its thread in the Inbox. Sending a reply from the Inbox opens the topic.

## Organize topics

Use koa’s topic list:

- **Rename a topic.** Double-click its name, type a new one, and press Return.
- **Move a message.** Drag the destination topic onto the message. Move a question and its reply separately.
- **Merge two topics.** Drag one topic onto the one you want to keep.
- **Archive a topic.** Select **archive** to remove it from the Inbox. You can still read it under **Archived** or select **restore** to bring it back.
