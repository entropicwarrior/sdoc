#!/bin/bash
# Runs the evals: npm run eval:claude-plugin -- [claude plugin eval options].
#
# Both arms must be able to run git, as they can in a normal Claude Code
# session: several cases turn on how old a file is. Every Bash command of a run
# goes through the eval's sandbox, which no setting reaches. On macOS,
# /usr/bin/git is xcrun's launcher, which the sandbox stops (it cannot write its
# cache), and the binary it launches, under the developer tools, cannot be read
# there either; the plugin's own git, outside the sandbox, still works, so only
# one arm would see the dates. The binary is copied here, where the sandbox
# reads it, and put first on PATH, which each run inherits. Elsewhere git is
# used as it is.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$(uname)" = Darwin ] && real="$(xcrun --find git 2>/dev/null)"; then
  mkdir -p "$here/.bin"
  cmp -s "$real" "$here/.bin/git" || cp "$real" "$here/.bin/git"
  export PATH="$here/.bin:$PATH"
fi

# The target is the repository root: a case may load only plugins under it.
cd "$here/../.."
exec claude plugin eval . --eval-dir test/claude-plugin-evals/evals \
  --trust-plugin --scaffold --no-publish --threshold 0 --judge-model sonnet \
  --allow-tools Bash Edit Write 'mcp__sdoc-lexica__*' "$@"
