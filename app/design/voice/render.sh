#!/bin/sh
# Renders the sections of index.html into shots/, light and dark, at 2x.
cd "$(dirname "$0")" || exit 1
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
shot() { "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 --window-size="$3,$4" --screenshot="$PWD/shots/$1.png" "file://$PWD/index.html$2" 2>/dev/null; }
for t in light dark; do
  h=""; [ "$t" = dark ] && h="#dark"
  shot "today-$t" "?only=today$h" 1000 400
  shot "card-$t" "?only=card$h" 1409 1700
  shot "heads-$t" "?only=heads$h" 760 800
  shot "dict-$t" "?only=dict$h" 1409 2500
done
