---
layout: ../../layouts/Docs.astro
title: Dashboard
group: 'koapp: data'
order: 0
---

The dashboard is a program that you start in a project directory. While it runs, it does three things for that project:

- It runs your **services**. A service is a TypeScript file that owns tables and gives functions, named tools, to pages and agents.
- It keeps the data of the services in one database file in the project.
- It shows your **apps**, the pages of the project, and opens them in new tabs.

A page reads and changes the data only through the dashboard, so the dashboard must run while you use an app with data. [Your first data app](../koapp-data-tutorial/) builds a small project step by step.

## Start the dashboard

Open a terminal pane in Kido.app, go to the project directory and run:

```sh
cd ~/planner
koapp dashboard
```

The dashboard shows in this pane, in place of the terminal. It opens no browser and no network port. The command takes no arguments.

Start it from a terminal that you type in. The dashboard refuses to start from a script, in the background, or outside a pane of Kido.app.

## The approval question

Before the dashboard reads any file of the project, it asks in the terminal:

```
Trust this directory? "/Users/ada/planner"
Service modules run as your user. This includes future edits.
Pages, apps and agents in this session have unrestricted read and write access to the data.
They can run transactions and use tools.
[o] Once, [a] Always, [c] Cancel (default):
```

The question tells you what approval means. A service is ordinary code that runs with your user's rights, as a script does. It is not in a sandbox. Each page, app and agent in the same ko session can then read and change all data of the project.

| Answer | Result |
| --- | --- |
| `o` or `once` | The dashboard starts. It asks again at the next start. |
| `a` or `always` | The dashboard starts and does not ask again for this directory. |
| Any other input, or Return | The dashboard does not start. Nothing of the project runs. |

**Always** applies to this directory only. It does not apply to the parent directory, to a directory in it, or to a new directory that later gets the same path. koapp saves the answer outside the project, below `~/.local/state/koapp`. If your disk cannot tell when the directory was made, the question offers only Once and Cancel.

If `.koapp/services` is a link to a directory outside the project, the dashboard asks a second question for that directory at each start. For this one, you can answer only Once or Cancel.

## The `.koapp` directory

All files of the dashboard are in `.koapp` in the project directory:

```
planner/
  .koapp/
    apps/
      todos.ts          a page in one file
      trips/
        page.ts         a page in a directory
        app.json        optional: name and description
    services/
      todo.ts           one service
      calendar.ts       one more service
    db                  the data
    logs/
      services.log      the output of the services
    .gitignore          keeps the data and the logs out of git
```

If the project has no `.koapp` directory, the dashboard makes it. It also makes `.koapp/.gitignore`, if there is none, with entries for the data and the logs. Commit `.koapp/apps` and `.koapp/services`: they are your source code.

### `.koapp/apps`

Each entry is one app. There are two forms:

- A file `NAME.ts` is an app of one page. It has no other file. It can use [data and tools](../koapp-data-pages/), but it has no server functions.
- A directory with a `page.ts` is a full koapp app, as in [Getting started](../koapp-getting-started/). An optional `app.json` gives the tile its text: `{ "name": "Trips", "description": "Plan a trip." }`.

The dashboard looks at this directory again and again while it runs. A new, changed or removed app shows in the **Apps** view after a moment, without a restart. A link in place of a file or a directory is not accepted.

### `.koapp/services`

Each `.ts` file directly in this directory is one service. Put shared code in a subdirectory: the dashboard does not start the files there as services, but a service can import them. A file whose name starts with a period and a `.d.ts` file are not services.

The dashboard starts each service at its own start. When you save a service file, or a file that it imports, the dashboard stops that service and starts the new code. You do not have to start the dashboard again. If one service fails to load, the others still start.

[Services and tools](../koapp-services/) tells you what such a file contains.

### `.koapp/db`

The dashboard keeps all tables of all services in this one file. It is a SQLite database. Beside it you can see `db-wal` and `db-shm`, which belong to it. Do not delete only one of the three files and do not open them with another program while the dashboard runs.

The data is not source code. The `.gitignore` that the dashboard makes keeps these files out of git.

Only the user who made the files can read them.

## The Apps and Services views

The dashboard starts on **Apps**. Each tile is one app of `.koapp/apps`. Select a tile to open the app in a new tab of the same ko session. The dashboard stays open.

**Services ›** at the top shows the services. For each service you see its name, its tools, and when it connected. A service that takes long to start shows its present step, such as `Define table "Todo" and its indexes`. A service that failed is in the list with its error: the message, the file and the part, and for an error of your code the stack with the positions in the source.

Select a service to see its log: the errors of the service and each line that its code writes with `console`, with the time and the level. The log opens at its newest entries. The same text is in the file `.koapp/logs/services.log`. When that file reaches 5 MiB, the dashboard renames it to `services.log.1` and starts a new one. The word at the top right tells you the state of the list: **Live** means that the list is current.

Both views have a filter. Press `/` to type in it and Escape to clear it. The arrow keys move between tiles or rows, and Return opens an app or selects a service.

## One dashboard for each session

One ko session has at most one dashboard. If you start a second one in the same session, it does not start. To work on two projects at the same time, use two sessions.

One project also has at most one dashboard: the dashboard that runs locks `.koapp`, and a second one for the same directory, from another session, does not get the data.

Pages, agents and the [commands for the data](../koapp-data-commands/), such as `koapp query`, find the dashboard through their session. Thus an app that you open in another session does not see this project's data.

## Stop, close and crash

Press Control-D in the dashboard to stop it. The terminal returns to the shell. The same happens when you close the pane.

When the dashboard stops:

- The services stop. Their tools are not available.
- An open app stays open, but each call of a tool and each SQL statement fails with an error of the kind `unavailable`. A live query ends with an error.
- A transaction that did not commit is not saved.
- All data that was saved before stays in `.koapp/db`.

Start the dashboard again to continue. The services start again, and the apps can call them again. A page does not connect its live queries again by itself: reload the page, or start the watch again in your code.

After a crash, or after the computer lost power, start the dashboard as usual. Each change that was committed is in the file. A change whose reply the app did not get can be saved or not saved: read the data to find out. [Services and tools](../koapp-services/#errors) describes this error kind, `unknown_outcome`.
