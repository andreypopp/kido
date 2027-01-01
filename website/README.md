# kido website

Astro, built as static files. Requires Node 22.12+ (Node 24 recommended).
`make website` from the repository root installs dependencies and starts
the dev server.

```sh
make -C website dev            # the dev server
make -C website build          # the static files, in website/dist
make -C website preview        # build, then serve the build
make -C website clean
make -C website shots-check    # "Screenshots" below
make -C website shots
make -C website shots-install
```

A target installs the npm packages when `package-lock.json` changed.

The landing page is `src/pages/index.astro`.

## Deployment

`site.config.mjs` is the one-place site/base configuration. Defaults:
`https://kido.tools`, base `/`. For a project Pages preview, build with
`SITE_URL=https://andreypopp.github.io SITE_BASE=/kido npm run build`.
Internal links and media follow the base. For a domain change, update
the config and `public/CNAME`.

`.github/workflows/website.yml` deploys to GitHub Pages (GitHub Actions
source, custom domain `kido.tools`). It builds on manual dispatch and on
pushes to `main` that change the site or its inputs, including
`koa/skills/koa-extension/`. It tests the extension reference and download
before it deploys `dist/`. The output includes the CNAME.

## Design

The site follows the look of Kido.app: the backgrounds and the text
colours of its standard light and dark themes, its six topic colours,
the system font, and no decoration. `src/styles/base.css` holds these
as custom properties (`--bg`, `--fg`, `--t0` to `--t5`), and the
landing page and the documentation share it. An element with
`data-t="N"` takes topic colour N. The mark is a small figure that jumps
on a yellow field. The bar is its body, the chevron is its arm and leg,
and the circle is its head. The header, the favicons and the link preview
use the yellow tile in both colour schemes. The touch icon uses the
full-bleed light art.

The landing page is one centred column: the statement, the install
command and one screenshot, then one section for each part. Every
screenshot is wider than the column, at the size of its window. A
section is a heading in its topic colour and paragraphs: the first is
a band with a bar at its left edge, as a selected row of the app, and
each next one has a dot. `src/components/Shot.astro` shows a
screenshot of `src/assets/`, one file for light and one for dark mode.
The four pairs (`shot-hero`, `shot-ko`, `shot-app`, `shot-koa`) are
captures of one Kido.app window of 1200 by 760 points, with its
shadow, on an invented project. The agent's text in them is scripted;
the float of `shot-app` is a second capture, pasted at its position.
"Screenshots" below tells how to make them again.

The documentation is the markdown pages in `src/pages/docs/`, in the
layout `src/layouts/Docs.astro`: the sidebar at the left, the page in
the middle and the headings of the page at the right. A page names its
`title`, its `group` and its `order` in its frontmatter;
`src/lib/docs.ts` holds the groups and builds the sidebar from the
pages, with the topic colour of each group. The markdown pages are
placeholders.

A docs page can show one screenshot after its first paragraph: the frontmatter
key `shot` has the `name` of a pair `src/assets/shot-NAME-light.png` and
`-dark.png`, and the `alt` text. The picture is wider than the text, up
to the right edge of the layout, and the "On this page" list then starts
below it.

`src/pages/docs/ko-api.astro` is the reference of the server's HTTP API,
in the same layout. The build generates it from `share/ko/openapi.json`
of this checkout: `src/lib/openapi.ts` reads the description and turns
a schema into a type expression, and `src/components/Schema.astro`
shows one schema. The page has one section for each first path segment,
one entry for each operation, and every named type at the end.

`src/pages/docs/kido-settings.astro` and `src/pages/docs/ko-settings.astro`
list the settings of Kido.app and of the server in the same way, from
the `app` and `server` keys of `share/ko/config-schema.json`:
`src/lib/settings.ts` resolves the references and gives one entry for
each setting, with its full name, and `src/components/Settings.astro`
shows them.

The text before the generated part of these three pages is markdown:
`src/prose/ko-api.md`, `src/prose/kido-settings.md` and
`src/prose/ko-settings.md`. A page imports its file and shows it, and its
headings go into the list at the right. The files are not in
`src/pages/`, because Astro makes a page of each markdown file there.

The pages of the group "koapp: apps" (`src/pages/docs/koapp-*.astro`) are the
guide to `koapp` and `ko:app`. Each one shows its introduction,
`src/prose/koapp-*.md`, and then sections of `webview/app/README.md` of
this checkout, the guide that koapp installs. `src/lib/koapp.ts` names
the sections of each page, points their links to other files of the
repository at GitHub, and replaces a reference to
`docs/design-webview.md` with a link to the site. The build fails when
a named section is missing, and when the guide has a `##` section that
has no page and is not in `omitted` there. So a new section of the
guide needs one line in that file.

The pages of the group "koapp: data" (`src/pages/docs/koapp-*.md`) are the
guide to the dashboard, to services and to `ko:app/data`. They are
written by hand. Both groups use the topic colour of koapp. When one of
their sources changes (`webview/app/tools/`, `webview/app/row-id.ts`,
the dashboard files of `webview/app/`, the service SQL of
`ko_app_broker/`), update them. A `ts` example whose first line is a
comment with a path below `.koapp/` is a complete file: check it with
`koapp check` in a scratch project. "Services and tools", "Data from a terminal" and "Data in pages" replace
the sections "Write a dashboard service" (with "Use the data from a
terminal") and "Call dashboard services from a page" of the guide, which are in `omitted` in `src/lib/koapp.ts`.

`src/pages/docs/apps.md` is the page "Webview SDK" of the group
Kido.app: `ko webview`, the Node SDK `webview/index.ts` and
`window.ko`, without koapp. It is written by hand. When one of its
sources changes (`webview/index.ts`, `ko/src/webview.rs`, the scripts
of `app/App/WebviewPaneView.swift` and `app/App/WebviewTheme.swift`,
the `CSP` of `ko_wire/src/http.rs`), update it.

`brand/float/` holds the app icon with this mark, light and dark, in the
macOS shape and full-bleed for iOS. The recordings in `public/media/`
and the `demo/` directory belong to the
recording workstream; the page does not use them.

## The extension guide and API of koa

The site and the installed skill use the same files from
`koa/skills/koa-extension/`:

- Edit `GUIDE.md` for the text of `src/pages/docs/koa-extensions.astro`.
- `src/pages/docs/koa-api.astro` shows `API.md`. Its download is
  `koa-extension.d.ts`. Keep these two files together so the link also
  works offline.

The site builds from the files in the checkout. It does not run the
reference generator. To check both generated files without changing them,
run `npm --prefix scripts ci` and `npm --prefix scripts run check` from
`website/`. The check and the generator both download the npm archives.

When `koa/extension/index.ts`, `koa/extension/test.ts` or their package
pins change, run these commands from `website/` and commit both generated
files. Change the groups and the introductory text in
`scripts/reference.mjs`, not in the generated Markdown.

```sh
npm --prefix scripts ci
npm --prefix scripts run generate
npm ci
npm run build
npm --prefix scripts test
```

The generator checks the npm archives against `koa/package-lock.json`.
It checks the exports of both modules and the types of the SDK options.
The test checks the links and compiles the examples against the download
in `dist/`. If you set `SITE_BASE` for the build, use the same value for
the test.

At a pi update, check `scripts/pi-LICENSE` against `LICENSE` at the
matching tag of `earendil-works/pi` and update the version check in
`scripts/generate.mjs`. The TypeBox notice comes from `pi-schema`. The
Anthropic and OpenAI notices come from the SDK archives.

## Screenshots

`shots/run.py` makes the four pairs again. It needs a build of
KidoDev.app (`make -C app demo-build`) and of koa (`make -C koa
build`) in this checkout, and `node`, `nvim`, `kitten`, `jq`, `git`,
`swiftc` and `curl`. `shots/run.py check` checks these and opens no
window. `shots/run.py` starts a private ko server with its home, its
koa directories and the project `shots/project` in
`/tmp/kido-shots-run`, and a fake model that answers from
`shots/script.json`. It opens KidoDev windows on the screen, once in
light and once in dark mode for each scene, so do not use the Mac
while it runs, and do not lock the screen. It writes the captures to
`/tmp/kido-shots/out/website` and a page that shows the old and the
new pictures side by side to `/tmp/kido-shots-review/index.html`.
`shots/run.py install` copies the captures to `src/assets`. A run
writes its window frame and its session into KidoDev's defaults.

The captures come from a helper app, KidoShots.app, because only an
app that has the Screen Recording permission can capture a window.
The helper is not in the repository: `shots/run.py` opens
`/tmp/kido-shots/helper/KidoShots.app`, or `$KIDO_SHOTS_HELPER`;
macOS can delete `/tmp` at a restart. The
helper runs `screencapture` for each request file in
`/tmp/kido-shots/req` and writes only to `/tmp/kido-shots/out`. To
make it again, compile `shots/helper/main.swift` to
`KidoShots.app/Contents/MacOS/KidoShots`, copy
`shots/helper/Info.plist` to `KidoShots.app/Contents/`, sign the
bundle with `codesign -s - KidoShots.app`, and give it Screen
Recording in System Settings, Privacy & Security. A new build is a
new identity for macOS, so it needs the permission again.

`shots/dashboard/run.py` makes a fifth pair in the same way, but in the
visual-test VM (docs/build.md): `koapp dashboard` with the project
`shots/dashboard/planner` and its todos app open in the dashboard, light
and dark. The row of the dashboard in the sidebar stays folded. It builds what it needs, opens no window on the Mac, and writes
`/tmp/koapp-dashboard-shots/shot-koapp-dashboard-light.png` and
`-dark.png`. The font of `shots/config.yaml` must be in
`~/Library/Fonts`; the script copies it into the VM and removes it
after the run. It needs no helper and no Screen Recording permission:
`shots/dashboard/capture.m` is inserted into KidoDev, and the app takes
the picture of its own window. The planner's services `todo`
and `calendar` and its app `todos` are the complete files of the page
`koapp-data-tutorial`: change them in both places.
