---
layout: ../../layouts/Docs.astro
title: Webview SDK
group: Kido.app
order: 2
---

A program in a pane can show an HTML page in place of its terminal output. The program is an HTTP server on a private Unix socket. ko brings the page's requests to it, also when the server is remote, so the program opens no port.

This page describes that interface for a program in any language, and its Node SDK.

> **Note.** To write an app in TypeScript with a build, typed calls from the page to Node and a watch mode, use [koapp](../koapp-getting-started/). It is built on this interface.

## A first page

```ts
// hello.ts
import { createServer } from "node:http";
import { webview } from "./webview/index.ts";

const page = `<!doctype html>
<meta charset="utf-8">
<title>Hello</title>
<style>
  body {
    margin: 2rem;
    background: var(--ko-bg, white);
    color: var(--ko-fg, black);
    font: var(--ko-font-size, 13px) var(--ko-font-family, monospace);
  }
</style>
<p>Hello from <span id="pane">a browser</span></p>
<script type="module">
  if (window.ko) document.querySelector("#pane").textContent = window.ko.pane;
</script>
`;

const server = createServer((request, response) => {
  if (request.url !== "/") { response.writeHead(404).end(); return; }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page);
});

const browser = process.argv.includes("--browser");
const view = await webview(server, { target: browser ? "browser" : "pane" });
if (!view) {
  console.error("hello: run it in a Kido.app pane, or pass --browser");
  process.exit(1);
}

const quit = () => { void view.close().then(() => process.exit(0)); };
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, quit);
view.on("end", quit);

if (view.url) console.log(view.url);
if (view.supported) await view.show();
view.on("supported", supported => { if (supported && !view.shown) void view.show(); });
```

Get the SDK ([The Node SDK](#the-node-sdk)) and run the program in a shell of a Kido.app pane:

```sh
cp -R "$(brew --prefix)/share/ko/webview" .
node hello.ts
```

The page shows over the terminal. Control-C ends the program, and the terminal is back. `node hello.ts --browser` opens the same page in your browser.

## Two ways to show a page

**Webview mode.** A program in a terminal pane shows its page over the terminal, as the example does. The terminal stays under the page with its content. The page goes when the program leaves the mode, when the program ends and the shell prompt returns, and when the terminal resets.

**A page pane.** A pane can have a page and no terminal. Its command has the type `page`, and the page shows for the whole life of the program. For example, this request makes a window with one page pane:

```sh
echo '{"command": {"type": "page", "argv": ["/opt/homebrew/bin/node", "/Users/ada/hello.ts"]}}' \
  | ko api -X POST /panes --input -
```

A split or a float of the [layout document](../ko-api/#PutLayout) takes the same command.

| | Webview mode | Page pane |
| --- | --- | --- |
| The pane | A terminal | A page only |
| The page shows | Between enter and leave | From the start to the end of the program |
| The program starts | From a shell in the pane | As the pane's command, with the environment of the ko server |
| Its output | In the terminal, under the page | Not shown |
| The page's address | Not kept | Kept with the session |

A program for a page pane must follow these rules:

- **Give absolute paths.** The program does not have the `PATH` and the directory of your shell.
- **End when stdin ends.** The program's stdin is a pipe that ko closes when the pane goes. That is the reliable sign to exit.
- **Put the view's state into the address.** ko keeps the path and the query of the page, at most 2048 bytes, and starts the program with them after a restart of the server. Every client of the user can read the address, so it holds no secret.

The same program can serve both: it reads which pane it has from ko ([`view.surface`](#properties)).

## Serve a page from any program

The SDK is a wrapper of three commands of `ko`. A program in another language runs them itself:

```python
#!/usr/bin/env python3
import http.server, os, socketserver, subprocess, tempfile

PAGE = b"<!doctype html><meta charset=utf-8><title>Hello</title><p>Hello</p>"

class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(PAGE)))
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self, *args):
        pass

path = os.path.join(tempfile.mkdtemp(), "page.sock")
server = socketserver.UnixStreamServer(path, Page)

# 1. Forward the pane's requests to the socket.
bridge = subprocess.Popen(["ko", "webview", "serve", "--socket", path],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
print(bridge.stdout.readline(), end="")  # {"type":"surface",...}
print(bridge.stdout.readline(), end="")  # {"type":"supported",...}

# 2. Show the page over the terminal.
subprocess.run(["ko", "webview", "enter"], check=True)
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
finally:
    # 3. Show the terminal again, and end the forward.
    subprocess.run(["ko", "webview", "leave"])
    bridge.stdin.close()
    bridge.wait()
```

**`ko webview serve --socket PATH`** forwards each request of the page to the Unix socket as HTTP/1.1, one connection for each request. A WebSocket of the page is an HTTP/1.1 upgrade on its own connection.

- Listen on the socket before you start the command. Put the socket into a directory that only you can read.
- The command runs until its stdin closes, so give it a pipe and keep the pipe open. It exits with 6 when the program is not in a ko pane.
- It writes JSON lines to its stdout. The first line is the pane's surface: `{"type":"surface","surface":{"type":"terminal"}}` or, in a page pane, `{"type":"surface","surface":{"type":"page","serving":true,"page":{"path":"/"}}}`. Then comes `{"type":"supported","supported":true}`, and again at each change.
- `supported` tells if a connected client can show pages. Kido.app can. The terminal client of ko cannot: it shows the terminal content. A program that also has a terminal interface enters only while `supported` is true.
- The request has the method, the path with its query and the headers that the page sent. A request body is at most 1 MiB.

**`ko webview enter [--path P]`** shows the page at the path `P`, `/` by default. **`ko webview leave`** shows the terminal again. Both write an escape sequence to their stdout, which must be the pane's terminal. In a page pane they have no effect.

## The Node SDK

The SDK is one TypeScript file with no dependencies. It is not on npm. ko installs it with its types:

```sh
$(brew --prefix)/share/ko/webview/                              # Homebrew's ko
/Applications/Kido.app/Contents/Resources/ko/share/ko/webview/  # Kido.app
```

In the repository it is [`webview/`](https://github.com/andreypopp/kido/tree/main/webview), with `example/hello.ts`.

Copy the directory into your project, or import `index.ts` by its path. Node 24 runs it as it is. The file belongs to its version of ko: when you upgrade ko, take the new file.

### `webview(server, options)`

```ts
import { webview } from "./webview/index.ts";

const view = await webview(server, { target: "pane" });
```

`server` is a `node:http` server that does not listen yet. The SDK makes it listen on a private Unix socket, starts `ko webview serve`, and closes the server at `view.close()`. Request handlers and WebSocket upgrades of the server work as usual.

The promise resolves to a view. With the target `pane`, it resolves to `null` when the program is not in a ko pane or `ko` is not installed. It rejects when ko fails or does not answer in time.

| Option | Default | Meaning |
| --- | --- | --- |
| `target` | `"pane"` | `"pane"` or `"browser"` ([The browser target](#the-browser-target)) |
| `port` | a free port | The preferred port of the browser target |
| `timeoutMs` | `5000` | The limit for the start and for each `ko` command |
| `ko` | `"ko"` | The `ko` executable |
| `env`, `cwd` | the process's | The environment and the directory of the `ko` commands |

### Properties

| Property | Value |
| --- | --- |
| `view.supported` | `true` while a client can show the page |
| `view.surface` | The pane's surface: `{ type: "terminal" }`, or `{ type: "page", page: { path } }` with the address that ko kept. `undefined` in a browser |
| `view.shown` | `true` in a page pane, and after `show()` until `hide()`. It is the SDK's own record, not what the user sees |
| `view.ended` | `true` after the `end` event |
| `view.url` | The page's URL with the browser target, else `undefined` |

### Methods

| Method | Effect |
| --- | --- |
| `view.show(path?)` | Shows the page at `path`, `/` by default. In a terminal pane, stdout must be the terminal. In a page pane it does nothing. In a browser it opens the URL |
| `view.hide()` | Shows the terminal again. In a page pane and in a browser it does nothing |
| `view.status(record)` | Sets the pane's own status record ([Status records](#status-records)). In a browser it does nothing |
| `view.close(leave = true)` | Hides the page, ends the forward and closes the server. With `false` the page stays, for a program that replaces its own process |
| `view.on(event, listener)`, `view.off(event, listener)` | Add and remove a listener |

Calls of `show` and `hide` run in order.

### Events

| Event | When |
| --- | --- |
| `supported` | `view.supported` changed. The listener gets the new value |
| `end` | The pane of a page pane is gone: stdin ended. Stop the whole program |
| `close` | The user closes the pane, and the program has asked for this event |

By default Kido.app asks the user and then removes the pane. To take the close yourself, for example to store a draft, add a `close` listener and then set `closeable` on the pane's record:

```ts
view.on("close", async () => {
  await save();
  await view.close();
  process.exit(0);
});
await view.status({ state: "idle", title: "Notes", closeable: true });
```

After the event, the pane stays until the program ends.

## Status records

Kido.app shows a title, a state and a message for each pane in its sidebar. A program sets them with status records. The record with the empty id is the pane's own:

```ts
await view.status({ state: "working", title: "Import", msg: "3 of 10 files", progress: 30 });
```

A record with another id is a row under the pane's row. The SDK has no method for these. Post them to the server, from any language:

```sh
echo '{"type": "set", "id": "notes/7", "state": "idle", "title": "Shopping", "selectable": true}' \
  | ko api -X POST /panes/$KO_PANE/status --input -
echo '{"type": "clear", "id": "notes/7"}' | ko api -X POST /panes/$KO_PANE/status --input -
```

| Field | Value |
| --- | --- |
| `id` | Up to 8 parts of letters, digits and `_.+-`, joined with `/`. A part has at most 32 characters. The empty id is the pane |
| `state` | `idle`, `working`, `done`, `blocked` or `error` |
| `title` | At most 192 bytes. The title of the root record is the pane's title |
| `msg` | At most 2048 bytes |
| `label` | At most 16 bytes |
| `progress` | 0 to 100, with `working` and `blocked` |
| `kind` | With `blocked`: `permission`, `question` or `auth` |
| `colour` | 0 to 5 |
| `closeable` | The program takes the close of this record |
| `selectable` | The page can show this record ([Sidebar rows](#sidebar-rows)) |

A `set` replaces the whole record. The route is [`POST /panes/{id}/status`](../ko-api/#SetStatus).

## What the page can use

The page is an ordinary document in a WebKit view. It loads its scripts, styles and images from the program with relative URLs, and calls the program with `fetch` or a `WebSocket`.

In Kido.app, `window.ko` exists before the first script of the page runs. In a browser it does not exist, so test for it.

| Member | Value |
| --- | --- |
| `ko.pane` | The pane's id, such as `"pane_12"` |
| `ko.theme` | The theme: an object of CSS property names and values |
| `ko.cell` | `{ width, height }` of one terminal cell, in CSS pixels |
| `ko.select(target)`, `ko.selected`, `ko.onSelect(listener)` | The record that the page shows ([Sidebar rows](#sidebar-rows)) |
| `ko.contextMenu(event, items)` | A native menu ([Context menus](#context-menus)) |
| `ko.preview(url)` | Opens Quick Look for a URL of the page's own program |
| `ko.focus(pane, record)` | Focuses another pane of the window, as a click on its sidebar row does. With the id of one of that pane's status records, as a click on the record's row does |

### The theme

Kido.app sets the user's terminal theme on the root element as CSS properties:

```css
body {
  background: var(--ko-bg, white);
  color: var(--ko-fg, black);
  font: var(--ko-font-size, 13px) var(--ko-font-family, monospace);
}
a { color: var(--ko-color-4, blue); }
```

| Property | Value |
| --- | --- |
| `--ko-bg`, `--ko-fg` | The pane's background and text colour |
| `--ko-cursor` | The cursor colour |
| `--ko-selection-bg`, `--ko-selection-fg` | The selection colours |
| `--ko-color-0` to `--ko-color-15` | The 16 colours of the terminal palette |
| `--ko-appearance` | `dark` or `light` |
| `--ko-font-family`, `--ko-font-size` | The terminal font, as a CSS font list, and its size |
| `--ko-cell-width`, `--ko-cell-height` | The size of one terminal cell |

The properties change when the user changes the theme or the font size. Styles follow by themselves. A script that reads `ko.theme` listens for the `ko-theme` event on `window`.

A browser sets none of them. Give each `var()` a fallback.

### Sidebar rows

The page tells Kido.app which status record it shows, and Kido.app marks that row. When the user clicks a row of a `selectable` record, the page gets the click:

```js
const ko = window.ko;
ko?.onSelect(async ({ id }) => { await show(id); });
if (ko?.selected) await show(ko.selected.id);

async function show(id) {
  await open(id);
  ko?.select(id);
}
```

- `ko.select(id)` marks the row of that record. The empty id is the pane's own row, and `undefined` means that the page shows no record.
- `ko.select({ id, title, … })` also draws a row for a record that the program did not set, while the page shows it. A record of the program wins.
- `ko.selected` is the record that the page shows, or `undefined`. A new document can start with one: the record that the user picked.
- Add the `onSelect` listener before the first `await` of the page. A click with no listener is refused. `onSelect` returns the function that removes the listener.
- A row needs the pane's root record, so set it first.

### Context menus

```js
paragraph.addEventListener("contextmenu", async event => {
  if (!window.ko?.contextMenu) return;
  event.preventDefault();
  const choice = await window.ko.contextMenu(event, [
    { id: "copy", title: "Copy Paragraph" },
    { id: "comment", title: "Add Comment…" },
  ]);
  if (choice === "comment") addComment(paragraph);
});
```

Call `ko.contextMenu` once, in the handler of a real right-click or Control-click, before the first `await`, with the event itself. A menu has 1 to 32 items. Each item has a unique `id` and a `title` of one line. The promise resolves to the chosen id, or to `null` when the user dismisses the menu or Kido.app refuses the request. Without the call, the page has WebKit's standard menu.

## The sandbox

Kido.app treats each page as untrusted code. The page's origin is its pane, `ko://pane_N`, and the page reaches nothing else.

- **No network.** A `fetch`, an image, a script, a font or a frame from another origin fails. The program does such work and gives the result to the page.
- **No frames and no `eval`.** The content security policy is `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`. Inline scripts and styles are permitted, so a page can be one document. The program can send a stricter policy in its response, not a weaker one.
- **No new windows.** `window.open`, downloads, `alert`, `confirm` and `prompt` do nothing. Kido.app opens a link to another site as it opens a link in a terminal, and only on a real click.
- **No devices.** The camera, the microphone, the location, notifications and service workers are refused. The clipboard needs a user gesture.
- **Storage ends with the pane.** `localStorage` and the other stores are private to the pane. They are not written to disk, and they end when the pane closes or Kido.app quits.

The transport also has limits:

- A request body is a string or bytes, at most 1 MiB. A `Blob` or a `FormData` body arrives empty: read it into an `ArrayBuffer` first.
- A pane has at most 16 requests and WebSockets open. The next one gets the status 429.
- A WebSocket message is at most 64 KiB, and a WebSocket takes no subprotocol. Its URL has the page's own scheme: `new WebSocket(new URL("/events", location.href))`.
- Send responses without compression. The page gets a 502 for a response with a `Content-Encoding`.
- Nothing is cached. ko sets `Cache-Control: no-store` on each response.
- When the document itself fails or has a status that is not 2xx, Kido.app shows "The page did not load." and a Reload button, not the response body.

Because of these limits:

- **Keep the state in the program.** Kido.app can release a hidden page and load it again when the pane shows. The user can also reload it. Keep in the page only what the address or the program can give back.
- **Do not wait for a frame in a hidden page.** A hidden page gets no `requestAnimationFrame`, and its timers are slow.
- **Answer old addresses.** A page pane can start at an address that an older version of the program set.

## Keys

The page has the keyboard while it shows, with these exceptions:

- **Command keys of Kido.app's menus** go to Kido.app. For example, Command-F opens the find bar for the page, and Command-R reloads the page.
- **The font size keys** change the font of the session, and `--ko-font-size` with it.
- **Control-C** goes to the page first. If the page does not call `preventDefault()` on the keydown, a terminal pane gets it as its terminal does, so it interrupts the program.

Every other key goes to the page, Escape included.

## The browser target

With `target: "browser"`, the SDK serves the page at `http://127.0.0.1:PORT/` and needs no ko:

```ts
const view = await webview(server, { target: "browser", port: 8123 });
console.log(view.url);
await view.show("/notes?id=7");
```

`show` opens the URL in the system browser. If the port is taken, the SDK takes a free one. The listener answers only requests for its own host and origin. It does not identify the caller, so every process of the computer can reach it.

Use it to develop with the browser's tools and to run browser tests. It is not a test of the pane:

- No sandbox applies, so a request to the network works in the browser and fails in the pane.
- `window.ko` and the `--ko-*` properties do not exist.
- `view.status` does nothing, and no `end` or `close` event comes.

## Debug a page

`ko page` works on the page as Kido.app shows it. `$PANE` is the pane's id, which `ko panes` lists:

```sh
ko page list $PANE                       # the views of the page
ko page picture $PANE /tmp/page.png      # a PNG of the page
ko page console $PANE                    # the console messages that the page kept
ko page eval $PANE 'return document.title'
```

`eval` runs the body of an async function in the page and prints its value as JSON. These commands need a Kido.app that is connected to the server. They do not change the user's window.

For breakpoints and the network, hold a session in the background and send it messages of the WebKit Inspector Protocol:

```sh
ko page debug $PANE &
ko page send $PANE '{"method":"Network.enable"}'
ko page send $PANE --until Network.responseReceived --for 30
```

`ko page --help` has the full manual.

In Kido.app, Edit → Reload Page loads the page again. To open WebKit's own inspector on a page, set [`webview.inspector`](../kido-settings/#webview) to `true`.

In a page pane the program's output is not shown. If the program ends with a failure, Kido.app shows a notice with the end of its output. For more, write a log file.
