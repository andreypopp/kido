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
source, custom domain `kido.tools`). It builds on pushes to main touching
the website, or on manual dispatch, then deploys `dist/`. The CNAME is
copied into the output.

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

`src/pages/docs/apps.astro` is the guide to `ko:app` and `koapp`. The
build takes it from `webview/app/README.md` of this checkout, without
that file's title and its list of sections, and points its links to
other files of the repository at GitHub.

`brand/float/` holds the app icon with this mark, light and dark, in the
macOS shape and full-bleed for iOS. The recordings in `public/media/`
and the `demo/` directory belong to the
recording workstream; the page does not use them.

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
