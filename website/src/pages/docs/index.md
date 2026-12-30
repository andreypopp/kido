---
layout: ../../layouts/Docs.astro
title: Install
group: Start
order: 1
---

Install the Kido packages you need. To set up your own remote server, see [Deploy with kow](./kow/).

## Packages

| Package | Command | Contents |
| --- | --- | --- |
| ko | `brew install andreypopp/tap/ko` | The server and the terminal client |
| Kido.app | `brew install --cask andreypopp/tap/kido-app` | The macOS client |
| koa | `brew install andreypopp/tap/koa` | The agent harness, built on pi |
| kow | `brew install andreypopp/tap/kow` | Deploy and maintain a remote ko server. See [Deploy with kow](./kow/). |
| koapp | `brew install andreypopp/tap/koapp` | Build and run TypeScript apps that show in a pane. See [koapp](./koapp-getting-started/). |

> **Note.** A note is a band with a bar at its left edge. Use it for a fact that the reader must not miss.

## Start the server

Install ko, then start it:

```sh
brew install andreypopp/tap/ko
ko
```

The first `ko` starts the server and attaches the terminal client to it.

### Inside a pane

A list looks like this:

- Sessions hold windows.
- Windows hold panes.
- A pane is a split or a float.

A numbered list looks like this:

1. Install the package.
2. Start the server.
3. Open Kido.app.

### A longer code block

```ts
const response = await fetch('http://localhost/panes', { method: 'POST' });
const pane = await response.json(); // the new pane
console.log(pane.id);
```

## Next steps

Read [Quick start](./quick-start/) for the first session.
