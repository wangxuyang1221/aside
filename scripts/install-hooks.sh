#!/bin/sh
set -eu

cd "$(git rev-parse --show-toplevel)"
for tool in node gitleaks; do
  command -v "$tool" >/dev/null || {
    echo "Install $tool and make it available on PATH before enabling the hooks." >&2
    exit 1
  }
done
previous=$(git config --get core.hooksPath || true)
if [ -n "$previous" ] && [ "$previous" != .githooks ]; then
  echo "A different core.hooksPath is configured. Review it before installing." >&2
  exit 1
fi
for hook in pre-commit commit-msg pre-push pre-merge-commit; do
  test -x ".githooks/$hook" || { echo "Missing executable hook: $hook" >&2; exit 1; }
done
node .githooks/guard.mjs check
git config --local core.hooksPath .githooks
echo "Git hooks enabled for this checkout."
