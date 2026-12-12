#!/usr/bin/env bash
set -euo pipefail

# Sync each packages/<name> directory to a root-level git branch pkg-<name>
# so Magpie can install directly via:
#   magpie plugin add github:superhuangzy/magpie-plugins#pkg-<name>
#
# Usage:
#   bash scripts/sync-pkg-branch.sh            # sync all packages locally
#   bash scripts/sync-pkg-branch.sh --push     # sync and push to origin
#   bash scripts/sync-pkg-branch.sh zen-free --push

PUSH=false
TARGETS=()
for arg in "$@"; do
  if [[ "$arg" == "--push" ]]; then
    PUSH=true
  else
    TARGETS+=("$arg")
  fi
done

if [[ ${#TARGETS[@]} -eq 0 ]]; then
  for dir in packages/*/; do
    [[ -f "${dir}package.json" ]] || continue
    TARGETS+=("$(basename "$dir")")
  done
fi

MAIN_SHA="$(git rev-parse --short HEAD)"

for name in "${TARGETS[@]}"; do
  pkg_path="packages/${name}"
  branch="pkg-${name}"
  tree="$(git rev-parse "HEAD:${pkg_path}")"

  if git show-ref --verify --quiet "refs/heads/${branch}"; then
    prev_tree="$(git rev-parse "${branch}^{tree}")"
    if [[ "$prev_tree" == "$tree" ]]; then
      echo "${branch}: unchanged (${MAIN_SHA})"
      continue
    fi
    commit="$(git commit-tree "$tree" -p "refs/heads/${branch}" -m "chore(${branch}): sync ${pkg_path} from main (${MAIN_SHA})")"
  elif git show-ref --verify --quiet "refs/remotes/origin/${branch}"; then
    prev_tree="$(git rev-parse "origin/${branch}^{tree}")"
    if [[ "$prev_tree" == "$tree" ]]; then
      git branch -f "${branch}" "refs/remotes/origin/${branch}"
      echo "${branch}: unchanged (${MAIN_SHA})"
      continue
    fi
    commit="$(git commit-tree "$tree" -p "refs/remotes/origin/${branch}" -m "chore(${branch}): sync ${pkg_path} from main (${MAIN_SHA})")"
  else
    commit="$(git commit-tree "$tree" -m "chore(${branch}): initial sync ${pkg_path} from main (${MAIN_SHA})")"
  fi

  git update-ref "refs/heads/${branch}" "$commit"
  echo "${branch}: updated -> ${commit:0:10} (from main ${MAIN_SHA})"

  if [[ "$PUSH" == "true" ]]; then
    git push origin "refs/heads/${branch}:refs/heads/${branch}"
  fi
done
