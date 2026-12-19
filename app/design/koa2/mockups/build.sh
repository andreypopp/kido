#!/bin/sh
# Builds a component mockup. UI is the webview/ui to compose from; OUT is never committed.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
UI=${UI:-$here/../../../../webview/ui}
OUT=${OUT:-/tmp/kido-design-mockups/koa2}
name=${1:-inbox}
css=$name; [ -f "$here/$name-page.css" ] && css=$name-page
mkdir -p "$OUT"
NODE_PATH="$UI/node_modules" "$UI/node_modules/.bin/esbuild" "$here/$name.tsx" "$here/$css.css" "$here/$name.html" \
  --loader:.html=copy --bundle --format=esm --jsx=automatic --alias:@ui="$UI" \
  --define:process.env.NODE_ENV='"production"' --outdir="$OUT"
echo "$OUT/$name.html"
