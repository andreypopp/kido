---
layout: ../../layouts/Docs.astro
title: Getting started
group: koa
order: 0
---

On a Mac with Apple silicon and macOS 27 or later, install Kido.app and koa with Homebrew:

```sh
brew install --cask andreypopp/tap/kido-app
brew install andreypopp/tap/koa
```

Homebrew installs Node with koa. You don’t need to install ko or pi separately.

## Open koa in your project

Open Kido.app. In a terminal pane, go to your project directory and run `koa`. For example:

```sh
cd ~/Projects/shop && koa
```

koa opens the Inbox in the same pane. To run a slash command, type it in **New topic** and press Return.

If koa warns that it skipped the project’s settings or extensions, you can continue without them. To load them, enter `/trust`. Select **Trust** only if you’re willing to run code from the directory shown. Then enter `/reload`.

## Sign in

If there’s no model below **New topic**, enter `/login`. Select your model provider and follow the instructions. If you use an API key, paste it into the key field, not the chat.

koa selects a model for this session. Use `/model` to choose another. To set a default for new sessions, see [Settings](../koa-settings/).

## Ask about your project

In **New topic**, type a request and press Return:

> Find a test that covers an error case. Show me where the code handles that error and how to run just that test. Don’t change any files.

koa opens a [topic](../koa-topics/) for your request. Continue in the same topic:

> What change to the code would make this test fail?
