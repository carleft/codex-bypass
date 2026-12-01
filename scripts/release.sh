#!/usr/bin/env bash
# Release a new version: bump, tag, push, create the GitHub release.
#   npm run release                 # patch bump
#   npm run release -- minor        # or major/minor/specific version
#   npm run release -- patch "notes"
set -euo pipefail
cd "$(dirname "$0")/.."

bump="${1:-patch}"
notes="${2:-}"

npm version "$bump" --no-git-tag-version >/dev/null
ver="$(node -p "require('./package.json').version")"

node -e '
const fs = require("fs");
const m = JSON.parse(fs.readFileSync("runtime-manifest.json", "utf8"));
m.version = process.argv[1];
fs.writeFileSync("runtime-manifest.json", JSON.stringify(m, null, 2) + "\n");
' "$ver"

git add -A
git commit -m "v$ver"
git tag "v$ver"
git push origin HEAD --tags

if [[ -n "$notes" ]]; then
  gh release create "v$ver" --title "v$ver" --notes "$notes"
else
  gh release create "v$ver" --title "v$ver" --generate-notes
fi

echo "released v$ver"
