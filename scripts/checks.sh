#!/usr/bin/env bash
set -euf -o pipefail
cd "$(dirname "$0")/.."
dry=0
if [[ ${1:-} == --dry-run ]]; then dry=1; shift; fi
if (( $# > 1 )) || [[ ${1:-} == -* ]]; then
  echo 'Usage: scripts/checks.sh [--dry-run] [BASE]' >&2
  exit 1
fi
base=${1:-}
if [[ -z $base ]]; then
  upstream=$(git rev-parse --abbrev-ref '@{upstream}' 2>/dev/null) || upstream=origin/main
  base=$(git merge-base HEAD "$upstream")
fi
if [[ ${KO_CHECKS_PATHS+x} ]]; then
  paths=$KO_CHECKS_PATHS
else
  changed=$(git diff --name-only --no-renames "$base")
  untracked=$(git ls-files --others --exclude-standard)
  paths=$(printf '%s\n%s\n' "$changed" "$untracked" | sort -u)
fi
printf 'Base: %s\n' "$base"
if [[ -z $paths ]]; then echo 'no changes'; exit 0; fi
all='build build-linux lint unit e2e ts verus app ko-test visual koa-visual kodiff-visual kodiff-page'
stages=' '
e2e=' '
visual=' '
e2e_all=0
visual_all=0
visual_file() {
  local names
  names=$(awk '
    /final class [A-Za-z_][A-Za-z_0-9]*: (VisualTestCase|AppWindowCase)/ {
      line = $0; sub(/.*final class /, "", line); sub(/:.*/, "", line); print line
    }
  ' "$1" 2>/dev/null) || names=
  if [[ -z $names ]]; then visual_all=1; fi
  for name in $names; do
    if [[ $visual != *" $name "* ]]; then visual+="$name "; fi
  done
}
while IFS= read -r path; do
  [[ -n $path ]] || continue
  while IFS='|' read -r patterns adds; do
    matched=0
    for pattern in $patterns; do
      if [[ $path == $pattern ]]; then matched=1; break; fi
    done
    (( matched )) || continue
    printf '%s -> %s\n' "$path" "$patterns"
    case $adds in
      all) adds=$all; e2e_all=1; visual_all=1 ;;
      module)
        module=${path##*/}; module=${module%.rs}
        case $module in
          main|harness|outer|sshd) adds='build lint unit e2e'; e2e_all=1 ;;
          *) adds='build lint-sh lint-rs e2e';
             if [[ $e2e != *" $module:: "* ]]; then e2e+="$module:: "; fi ;;
        esac ;;
      page|replay) adds='build lint ts koa-visual' ;;
      snapshot)
        adds=visual; name=${path#app/VisualTests/__Snapshots__/}; name=${name%%/*}
        visual_file "app/VisualTests/$name.swift" ;;
      swift) adds=visual; visual_file "$path" ;;
      planner)
        adds='build e2e'
        if [[ $e2e != *" dashboard:: "* ]]; then e2e+="dashboard:: "; fi ;;
      website) adds=; echo '  no check covers it' ;;
      *)
        [[ " $adds " != *' e2e '* ]] || e2e_all=1
        [[ " $adds " != *' visual '* ]] || visual_all=1 ;;
    esac
    stages+="$adds "
    break
  done <<'TABLE'
third_party/ghostty Makefile app/Makefile app/project.yml rust-toolchain.toml Cargo.toml Cargo.lock .cargo/* scripts/install-zig.sh scripts/verify.sh scripts/checks.sh .github/*|all
kow/* docs/kow.md|kow
docs/* plans/* *.md|build lint-sh
ko_e2e/tests/e2e/*.rs|module
ko_e2e/*|build lint unit e2e
ko_pane_wire/* ko_server/* ko_wire/* ko_client/*|build lint unit e2e verus app ko-test
share/ko/*.json|build lint unit e2e app ko-test
ko_sys/* ko_vt_sys/*|build build-linux lint unit e2e
ko/* ko_*/* fuzz/* share/ko/*|build lint unit e2e
kodiff/*|lint-sh ts kodiff-page kodiff-visual ko-test
koa/testdata/theme-*.json|ko-test koa-visual
koa/visual/*|lint ts koa-visual kodiff-visual
koa/page/*|page
koa/testdata/replay.ts koa/testdata/scenario.ts koa/testdata/scenario-parts.ts koa/testdata/scenarios/*|replay
webview/theme.css|build lint ts koa-visual kodiff-page kodiff-visual
webview/ui/*|build lint ts koa-visual kodiff-page kodiff-visual
webview/app/*|build lint ts kodiff-page
koa/* webview/* .koa/* .pi/* koa/scripts/* scripts/test-pi.sh|build lint ts
app/VisualTests/__Snapshots__/*/*|snapshot
app/VisualTests/*.swift|swift
app/VisualTests/*|visual
app/App/* app/Resources/* app/Packages/*|app ko-test visual
app/*|app ko-test
website/shots/dashboard/planner/*|planner
website/*|website
scripts/* bench/*|build lint-sh lint-rs
*|all
TABLE
done <<< "$paths"
selected=
for stage in build build-linux lint lint-rs lint-sh kow unit e2e ts verus app ko-test visual koa-visual kodiff-visual kodiff-page; do
  [[ $stages == *" $stage "* ]] || continue
  case $stage in
    lint-rs|lint-sh) [[ $stages != *' lint '* ]] || continue ;;
  esac
  selected+="${selected:+ }$stage"
done
if (( e2e_all )); then e2e=; fi
if (( visual_all )); then visual=; fi
if [[ -n ${KO_CHECKS_VISUAL:-} ]]; then visual=$KO_CHECKS_VISUAL; fi
e2e=${e2e# }; e2e=${e2e% }
visual=${visual# }; visual=${visual% }
printf 'STAGES=%s\nE2E=%s\nVISUAL_ONLY=%s\n' "$selected" "$e2e" "$visual"
if (( dry )) || [[ -z $selected ]]; then exit 0; fi
KO_FAIL_FAST=1 STAGES=$selected E2E=$e2e VISUAL_ONLY=$visual bash scripts/verify.sh
