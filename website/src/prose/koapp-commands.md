`koapp` runs, checks and installs an app. Each command takes the page's file:

```sh
koapp run hello/page.ts --ko-watch                     # develop
koapp check hello/page.ts                              # build and check the types
koapp build hello/page.ts --out ~/.local --name hello  # install as a command
```
