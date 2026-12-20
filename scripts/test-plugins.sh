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
  "$root/plugins/slingrun/skills/slingrun/SKILL.md"
host codex plugin remove "$plugin"
host codex plugin marketplace remove slingrun-local
host claude plugin validate "$root"
host claude plugin validate "$root/plugins/slingrun"
host claude plugin marketplace add "$root"
host claude plugin install "$plugin"
host claude plugin details "$plugin" | grep -E 'Skills \(1\).*slingrun'
host claude plugin disable "$plugin"
host claude plugin uninstall "$plugin"
host claude plugin marketplace remove slingrun-local
