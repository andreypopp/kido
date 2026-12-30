koapp is a command-line tool for apps that show in a pane of Kido.app. You write a page in TypeScript and, beside it, functions that run in Node. The page imports the functions and calls them. koapp builds both sides, checks the types and runs the app.

An app has no configuration file and installs no package to start. The same app also opens in a browser.

## Install

```sh
brew install andreypopp/tap/koapp
```

koapp needs Node 24 or later. To show an app in a pane, you also need [Kido.app](../). Without it, the app opens in your browser.

`koapp --version` prints the version. `koapp --help` lists the commands and prints the path of the installed guide. The files that these pages name, such as `examples/shelf/`, are beside that guide.
