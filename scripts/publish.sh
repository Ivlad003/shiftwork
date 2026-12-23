#!/usr/bin/env bash
# Publishes the Shiftwork packages to npm: `shiftwork` (packages/cli: the CLI, the core library and
# the pi extension in one package) and the `opencode-shiftwork` stub.
# A version that is already on npm is skipped, so running it again is safe.
#
# By hand: `npm login`, then `npm run publish:all`.
# On GitHub Actions (.github/workflows/publish.yml) npm signs in by itself through trusted
# publishing, so there is no login to check: `npm whoami` fails there even when publishing works.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
  echo "GitHub Actions: npm signs in through trusted publishing"
else
  user=$(npm whoami) || { echo "Not logged in to npm: run 'npm login' first"; exit 1; }
  echo "npm user: $user"

  # A name that already exists must be ours; otherwise npm answers with a confusing 403/404.
  for pkg in cli opencode; do
    name=$(node -p "require('./packages/$pkg/package.json').name")
    owners=$(npm owner ls "$name" 2>/dev/null || true)
    if [[ -n "$owners" ]] && ! grep -q "^$user " <<<"$owners"; then
      echo "$name already belongs to: $owners"; exit 1
    fi
  done
fi

# One line per package on the run's page, where GitHub shows a summary.
note() {
  echo "$1"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then echo "- $1" >>"$GITHUB_STEP_SUMMARY"; fi
}

for pkg in cli opencode; do
  name=$(node -p "require('./packages/$pkg/package.json').name")
  version=$(node -p "require('./packages/$pkg/package.json').version")
  # Published only when npm answers with this very version: an error or an empty answer is not a yes.
  if [[ "$(npm view "$name@$version" version 2>/dev/null || true)" == "$version" ]]; then
    note "skip $name@$version (already published)"
    continue
  fi
  echo "publish $name@$version"
  npm publish --workspace "packages/$pkg" --access public "$@"
  note "published $name@$version"
done
