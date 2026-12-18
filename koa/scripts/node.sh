unset KO_STATE_DIR KO_PANE KO_PANE_TOKEN KO_SOCKET
for name in $(env | sed -n 's/^\(KO_AGENT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$name"; done

node_ok() {
	if [ "${1:-}" = text-imports ]; then
		minimum="Node 24.19+ on 24.x, Node 26.5+ on 26.x, or Node 27+"
	else
		minimum="Node 24 or later"
	fi
	if ! command -v node >/dev/null 2>&1; then
		reason="node not found on PATH (need $minimum)"
	elif node -e '
		const [major, minor] = process.versions.node.split(".").map(Number);
		const supported = process.argv[1] === "text-imports"
			? (major === 24 && minor >= 19) || (major === 26 && minor >= 5) || major > 26
			: major >= 24;
		process.exit(supported ? 0 : 1);
	' "${1:-}"; then
		return 0
	else
		reason="node $(node --version) cannot run this suite (need $minimum)"
	fi
	if [ "${KO_TS_TEST_REQUIRED:-}" = "1" ]; then
		echo "koa: $reason" >&2
		return 2
	fi
	echo "koa: skipping, $reason" >&2
	return 1
}
