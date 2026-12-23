#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
profile=$(mktemp -d)
trap 'rm -rf "$profile"' EXIT
mkdir -p "$profile"/{.codex,project}
cd "$profile/project"
# Pass only executable lookup and clean profile paths. No host tokens or global settings.
host() {
  env -i PATH="$PATH" HOME="$profile" CODEX_HOME="$profile/.codex" \
    CLAUDE_CONFIG_DIR="$profile/.claude" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$@"
}
plugin=slingrun@slingrun-local
host codex plugin marketplace add "$root"
host codex plugin add "$plugin"
host codex plugin list | grep -F "$plugin" | grep -F 'installed, enabled'
cmp "$profile"/.codex/plugins/cache/slingrun-local/slingrun/*/skills/slingrun/SKILL.md \
  "$root/plugins/slingrun-codex/skills/slingrun/SKILL.md"
host codex plugin remove "$plugin"
host codex plugin marketplace remove slingrun-local
host claude plugin validate --strict "$root"
host claude plugin validate --strict "$root/plugins/slingrun"
host claude plugin marketplace add "$root"
host claude plugin install "$plugin"
installed="$profile/.claude/plugins/cache/slingrun-local/slingrun/1.1.0"
for file in .mcp.json .claude-plugin/plugin.json .claude-plugin/icon.png skills/slingrun/SKILL.md; do
  cmp "$installed/$file" "$root/plugins/slingrun/$file"
done
host claude plugin details "$plugin" | tee "$profile/details" | grep -E 'Skills \(1\).*slingrun'
grep -F "MCP servers (1)  planner" "$profile/details"
host claude plugin disable "$plugin"
host claude plugin uninstall "$plugin"
host claude plugin marketplace remove slingrun-local
