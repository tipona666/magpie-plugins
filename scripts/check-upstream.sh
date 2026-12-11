#!/usr/bin/env bash
set -euo pipefail

# Check upstream commits for all forked packages that declare "upstream" in package.json.
# Requires `gh` CLI and `node` or `bun`.

for pkg in packages/*/package.json; do
  [[ -f "$pkg" ]] || continue
  info="$(node -e '
    const fs = require("fs");
    const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const u = p.upstream;
    if (!u || !u.repository || !u.commit) process.exit(0);
    const repo = u.repository.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "");
    console.log(JSON.stringify({ name: p.name, repo, dir: u.directory || "", commit: u.commit, version: u.version || "" }));
  ' "$pkg")"
  [[ -n "$info" ]] || continue

  name="$(node -e 'console.log(JSON.parse(process.argv[1]).name)' "$info")"
  repo="$(node -e 'console.log(JSON.parse(process.argv[1]).repo)' "$info")"
  dir="$(node -e 'console.log(JSON.parse(process.argv[1]).dir)' "$info")"
  commit="$(node -e 'console.log(JSON.parse(process.argv[1]).commit)' "$info")"
  version="$(node -e 'console.log(JSON.parse(process.argv[1]).version)' "$info")"

  echo "=== ${name} ==="
  echo "Upstream: https://github.com/${repo}${dir:+/tree/main/${dir}} (base ${version} @ ${commit:0:10})"

  gh api "repos/${repo}/compare/${commit}...main" \
    --jq ".files | map(select(.filename | startswith(\"${dir}/\"))) | if length == 0 then \"Status: up to date with upstream main\" else \"Changed upstream files (\" + (length | tostring) + \"):\n\" + (map(\"  - \" + .status + \" \" + .filename) | join(\"\n\")) end"
done
