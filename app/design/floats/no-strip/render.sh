#!/bin/sh
# Renders the sections of index.html into shots/, light and dark, at 2x.
cd "$(dirname "$0")" || exit 1
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
shot() { "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 --window-size="$3,$4" --virtual-time-budget=3000 --screenshot="$PWD/shots/$1.png" "file://$PWD/index.html$2" 2>/dev/null; }
for t in light dark; do
  h=""; [ "$t" = dark ] && h="#dark"
  shot "today-$t" "?only=today$h" 1000 1500
  shot "rest-$t" "?only=rest$h" 1000 1900
  shot "move-$t" "?only=move$h" 1000 2750
  shot "parts-$t" "?only=parts$h" 1000 2900
done
