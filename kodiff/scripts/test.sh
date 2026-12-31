#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mode=$1
shift
. ../koa/scripts/node.sh
if node_ok; then :; else status=$?; test "$status" != 2; exit; fi
make --no-print-directory node_modules/.package-lock.json
case "$mode" in
  typecheck) exec ./node_modules/.bin/tsc -p . ;;
  lint) exec python3 ../koa/scripts/lint.py ;;
  page) make --no-print-directory -C ../koa node_modules/.package-lock.json; make --no-print-directory -C ../webview/ui node_modules/.package-lock.json; ./node_modules/.bin/playwright install webkit; node --test --test-timeout=60000 ../webview/app/base.test.ts; node visual/markup.ts; node visual/tree-presentation.ts "$@"; node visual/lines.ts "$@"; node visual/tree-gap.ts "$@"; node visual/file-order.ts "$@"; node visual/wrap.ts "$@"; node visual/compact.ts "$@"; node visual/surfaces.ts "$@"; node visual/page-close.ts "$@"; node visual/pins.ts "$@"; node visual/comments.ts "$@"; node visual/keys.ts "$@"; node visual/cursor.ts "$@"; node visual/review.ts "$@"; exec node visual/review-regressions.ts "$@" ;;
  visual) ./node_modules/.bin/playwright install webkit; exec node visual/states.ts ;;
  test) if [ "$#" = 0 ]; then set -- *.test.ts; fi; exec node --test --test-timeout=10000 "$@" ;;
  *) echo "unknown check: $mode" >&2; exit 1 ;;
esac
