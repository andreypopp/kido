#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
repo=$(cd .. && pwd)
mode=$1
shift
failed=0
if [ "$mode" = lint ]; then python3 scripts/lint.py || failed=1; fi
. ./scripts/node.sh
if node_ok text-imports; then
	:
else
	status=$?
	if [ "$status" = 2 ]; then failed=1; fi
	exit "$failed"
fi
make --no-print-directory node_modules/.package-lock.json
export NODE_COMPILE_CACHE="$repo/build/koa-test-cache"
case "$mode" in
typecheck)
	make --no-print-directory -C ../webview/app typecheck
	make --no-print-directory koapp-check
	exec ./node_modules/.bin/tsc --build .
	;;
schema)
	scratch=$(mktemp)
	trap 'rm -f "$scratch"' EXIT
	make -s --no-print-directory koapp-schema > "$scratch"
	cp "$scratch" openapi.json
	exit 0
	;;
lint|prompts)
	scratch=$(mktemp)
	trap 'rm -f "$scratch"' EXIT
	if ! ../scripts/quiet-limit 180 -- node --experimental-import-text scripts/dump-prompts.ts > "$scratch"; then
		failed=1
	elif [ "$mode" = prompts ]; then
		cp "$scratch" testdata/ko-prompts.txt
	else
		diff -u testdata/ko-prompts.txt "$scratch" || {
			echo 'koa/testdata/ko-prompts.txt:1: prompt snapshot differs; regenerate: make -C koa prompts'
			failed=1
		}
	fi
	if [ "$mode" = lint ]; then
		if ! make -s --no-print-directory koapp-schema > "$scratch"; then
			failed=1
		elif ! cmp -s openapi.json "$scratch"; then
			echo 'koa/openapi.json:1: schema differs; regenerate: make -C koa schema'
			failed=1
		fi
		knip='./node_modules/.bin/knip --config scripts/knip.ts --treat-config-hints-as-errors'
		$knip || { echo 'koa: remove what knip lists above, or its export'; failed=1; }
		$knip --production || { echo 'koa: only tests use what knip lists above; remove it'; failed=1; }
		if [ "$failed" = 0 ]; then echo 'koa lint: PASS'; fi
	fi
	exit "$failed"
	;;
visual)
	./node_modules/.bin/playwright install webkit
	exec node --experimental-import-text visual/main.ts
	;;
measure)
	if [ -n "${KOA_MEASURE_SESSION:-}" ]; then
		exec node --experimental-import-text scripts/measure-feed.ts --out ../build/koa-measure
	fi
	;;
test) ;;
*) echo "unknown check: $mode" >&2; exit 1 ;;
esac
make --no-print-directory -C ../webview/app node_modules/.package-lock.json
make --no-print-directory -C "$repo" build-fake-ko
KO_FAKE_KO="$repo/target/debug/fake_ko"
export KO_FAKE_KO
make --no-print-directory build
if [ "$mode" = measure ]; then
	if [ "${KOA_MEASURE_CASE:-}" != S ]; then ./node_modules/.bin/playwright install webkit; fi
	exec node --experimental-import-text scripts/measure-feed.ts --out ../build/koa-measure
fi
# A test that has no directories of its own writes into these, and not into those of the user.
net=$(mktemp -d /tmp/koa-net.XXXXXX)
trap 'rm -rf "$net"' EXIT
export XDG_CONFIG_HOME="$net/config" XDG_STATE_HOME="$net/state" XDG_CACHE_HOME="$net/cache"
status=0
if [ "$#" -gt 0 ]; then
	../scripts/quiet-limit 180 -- node --experimental-import-text --test --test-timeout=60000 --test-concurrency=4 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./testdata/start-reporter.mjs --test-reporter-destination=stdout "$@" || status=$?
else
	set -- koa-program-topics.test.ts koa-program-topic-model.test.ts koa-program-reminders.test.ts koa-program-agents.test.ts koa-program-editor.test.ts koa-program-session.test.ts koa-program-real.test.ts koa-program-job-view.test.ts koa-agent-runtime.test.ts koa-program-reload.test.ts koa-program-seen.test.ts koa-program-restore.test.ts koa-webview-sdk.test.ts koa-dom.test.ts ../webview/app/app.test.ts ../webview/app/control-d.test.ts ../webview/app/build.test.ts ../webview/app/schema.test.ts ../webview/app/dev.test.ts ../webview/app/dev-page.test.ts ../webview/app/shelf.test.ts ../webview/app/shared.test.ts ../webview/app/run.test.ts ../webview/app/metadata.test.ts visual/pixels.test.ts
	for file in koa-*.test.ts agents.test.ts; do
		case " $* " in *" $file "*) ;; *) set -- "$@" "$file" ;; esac
	done
	../scripts/quiet-limit 180 -- node --experimental-import-text ./testdata/run-tests.mjs "$@" || status=$?
fi
stray=$(find "$net"/*/koa -type f 2>/dev/null || true)
if [ -n "$stray" ]; then
	echo "koa: a test has no directories of its own and wrote:" "$stray"
	status=1
fi
exit "$status"
