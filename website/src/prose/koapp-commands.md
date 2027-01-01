`koapp` runs, checks and installs an app. Each command takes the page's file:

```sh
koapp run hello/page.ts --ko-watch                     # develop
koapp check hello/page.ts                              # build and check the types
koapp build hello/page.ts --out ~/.local --name hello  # install as a command
```

Six more commands take no page. They use the services and the data of a running [dashboard](../koapp-dashboard/), and [Data from a terminal](../koapp-data-commands/) describes the first five:

| Command | What it does |
| --- | --- |
| `koapp search [TEXT]` | Finds tools and tables. |
| `koapp describe NAME` | Shows one tool or one table. |
| `koapp call TOOL [JSON]` | Calls a tool. |
| `koapp query SQL [PARAM...]` | Runs one SQL statement. |
| `koapp watch SQL [PARAM...]` | Prints the rows of a query when they change. |
| `koapp migrate [FILE.sql]` | Changes the fields of tables, with a backup. [Tables](../koapp-tables/#change-the-fields-of-a-table) describes it. |
