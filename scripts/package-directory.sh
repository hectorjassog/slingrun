#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./integrations/openai/plugin.json").version')
output="$PWD/.slingrun/slingrun-codex-$version.zip"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p .slingrun
cp LICENSE "$stage/"
cp -R integrations/openai/{plugin.json,mcp.json,README.md,assets,skills} "$stage/"
cd "$stage"
zip -X "$stage/plugin.zip" plugin.json mcp.json README.md LICENSE assets/icon.png skills/slingrun/SKILL.md
mv "$stage/plugin.zip" "$output"
echo "$output"
