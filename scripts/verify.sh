#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/.."
unset KO_STATE_DIR KO_PANE KO_PANE_TOKEN KO_SOCKET "${!KO_AGENT_@}"
IFS=: read -r -a entries <<< "$PATH"
PATH=
for entry in ${entries[@]+"${entries[@]}"}; do
  [[ ${entry%/} == *share/ko/bin ]] || PATH+="${PATH:+:}$entry"
done
export PATH KO_TS_TEST_REQUIRED=1
status=0
now() {
  perl -MTime::HiRes=time -e 'printf "%.6f", time'
}
stage() {
  local name=$1
  shift
  local start end elapsed result
  start=$(now)
  "$@"
  case $? in
    0) result=PASS ;;
    77) result=SKIP ;;
    *) result=FAIL; status=1 ;;
  esac
  end=$(now)
  elapsed=$(perl -e 'printf "%.1f", $ARGV[1] - $ARGV[0]' "$start" "$end")
  echo "$result: $name (${elapsed}s)"
}
for_stages=${STAGES:-build build-linux lint unit e2e ts verus}
skip_rest() {
  local seen=0 other
  for other in $for_stages; do
    if (( seen )); then echo "SKIP: $other (not run after a failure)"; fi
    [[ $other != "$1" ]] || seen=1
  done
}
# make verus prints SKIP: and succeeds when the Verus archive cannot be fetched.
verus() {
  local log rc
  log=$(mktemp)
  make verus 2>&1 | tee "$log"
  rc=${PIPESTATUS[0]}
  if (( rc == 0 )) && grep -q '^SKIP:' "$log"; then rc=77; fi
  rm -f "$log"
  return "$rc"
}
for name in $for_stages; do
  case $name in
    build) stage build make build ;;
    build-linux) stage build-linux make build-linux check-static ;;
    unit) stage unit make test ;;
    e2e) stage e2e make e2e E2E="${E2E:-}" ;;
    lint) stage lint make lint ;;
    lint-rs) stage lint-rs make lint-rs ;;
    lint-sh) stage lint-sh ./scripts/lint.sh ;;
    kow) stage kow bash -c './scripts/lint.sh docs && python3 -EB scripts/check-kow.py' ;;
    app) stage app make -C app test ;;
    ko-test) stage ko-test make -C app ko-test ;;
    visual) stage visual make -C app visual ONLY="${VISUAL_ONLY:-}" ;;
    koa-visual) stage koa-visual make -C koa visual ;;
    kodiff-visual) stage kodiff-visual make -C kodiff visual ;;
    kodiff-page) stage kodiff-page make -C kodiff page ;;
    ts) stage ts bash -c 'make -C webview/ui check && make -C koa typecheck test && make -C webview/app test-dashboard && make -C kodiff typecheck test && scripts/test-pi.sh' ;;
    verus) stage verus verus ;;
    *) echo "Unknown stage: $name" >&2; status=1 ;;
  esac
  if (( status )) && [[ ${KO_FAIL_FAST:-} == 1 ]]; then skip_rest "$name"; break; fi
done
exit "$status"
