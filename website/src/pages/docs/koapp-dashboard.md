---
layout: ../../layouts/Docs.astro
title: Getting started
group: 'koapp: data'
order: 0
shot:
  name: koapp-dashboard
  alt: 'The Kido.app window: in the sidebar the dashboard of the project planner with its open app Todos, and at the right that app inside the dashboard, with a list of four todos, two of them with a due date, and the events of the calendar below'
---

The koapp SDK provides a database and a remote procedure call framework so that
applications can share data and collaborate.

An application called **dashboard** (you start it with the command `koapp dashboard`) runs
a database service (on top of SQLite) and orchestrates:

- **services**: Node.js programs without a UI. A service defines tables for
  its data, and tools, which are operations on that data: "add a todo item",
  "schedule an event".
- **apps**: webview applications which can call services' tools or query data
  directly from the database.

Additionally, **agents** can connect to the dashboard and also have access to tools and data.

All parties see one database and one set of tools. A todo app, a calendar app
and an agent thus work on the same rows: when one of them changes a row, the
others see the change, and an app with a live query shows it at once.

The dashboard also provides a simple app launcher UI.

## Start the dashboard

Run the command `koapp dashboard` in a project directory:

```sh
cd ~/planner
koapp dashboard
```

At its first start in a directory, the dashboard asks if you trust the directory, because a service is ordinary code that runs with your user's rights.

Your services are the files in `.koapp/services` of the project, and your apps
are the files in `.koapp/apps`. [Implementation
details](../koapp-implementation/) describes these files and the page of the
dashboard.

## One dashboard for each session

One ko session has at most one dashboard, and one project has at most one dashboard. Pages, agents and the [commands for the data](../koapp-data-commands/), such as `koapp query`, find the dashboard through their session, so an app that you open in another session does not see this project's data.

## Stop, close and crash

Press Control-D in the dashboard, or close its pane, to stop it. The services then stop, and each tool call, SQL statement and live query of an open app fails with the kind `unavailable`. All data that was committed before stays in the project, also after a crash or a loss of power; a transaction that did not commit is not saved. Start the dashboard again to continue. If an app is still open in a tab or a floating window, reload it so that its live queries start again.
