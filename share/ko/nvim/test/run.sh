#!/bin/sh
set -eu
site=$(CDPATH= cd -- "$(dirname -- "$0")/../site" && pwd)
test_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
work=$(mktemp -d /tmp/ko-nvim.XXXXXX)
trap 'rm -rf "$work"' EXIT HUP INT TERM
mkdir "$work/bin"
cp "$test_dir/fake-ko" "$work/bin/ko"
chmod +x "$work/bin/ko"
PATH="$work/bin:$PATH" KO_NVIM_TEST="$work" KO_NVIM_SITE="$site" KO_PANE=pane_1 \
  nvim --headless --clean -c "lua dofile('$test_dir/test.lua')"
