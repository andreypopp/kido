#!/usr/bin/env python3
import pathlib
import re
import sys

source = pathlib.Path(sys.argv[1]).read_text()
rules = dict(re.findall(r'\.ko-ui \[data-topic-colour="([0-5])"\] \{ --ko-topic: ([^;]+); \}', source))
if set(rules) != set("012345"):
    sys.exit("topic colours: expected indices 0..5")
offsets = []
for index in "012345":
    value = rules[index]
    if index == "0" and value == "var(--accent)":
        offsets.append(0)
    else:
        match = re.fullmatch(r"oklch\(from var\(--accent\) l c calc\(h \+ (\d+)\)\)", value)
        if not match:
            sys.exit(f"topic colours: unsupported topic expression {value}")
        offsets.append(int(match[1]))
ink = re.search(r'\.ko-ui \[data-topic-colour\] \{ --ko-topic-ink: ([^;]+); \}', source)
if not ink:
    sys.exit("topic colours: missing ink rule")
value = ink[1]
if value == "var(--ko-topic)":
    amount = 1.0
else:
    match = re.fullmatch(r"color-mix\(in srgb, var\(--ko-topic\) (\d+(?:\.\d+)?)%, var\(--ko-fg\)\)", value)
    if not match or not 0 <= float(match[1]) <= 100:
        sys.exit(f"topic colours: unsupported ink expression {value}")
    amount = float(match[1]) / 100
pathlib.Path(sys.argv[2]).write_text(
    "enum TopicColours {\n"
    f"    static let hueOffsets: [Double] = {offsets}\n"
    f"    static let inkTopicAmount: Double = {amount}\n"
    "}\n"
)
