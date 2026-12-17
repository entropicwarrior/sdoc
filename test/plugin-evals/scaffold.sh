#!/bin/bash
# Seeds an eval run's empty workspace (the current directory) with the
# tidewater fixture. Each case's scaffold.sh calls this one.
#
#   scaffold.sh full       lexica/ (from fixture/knowledge), src/, README.md
#   scaffold.sh src-only   src/ and README.md, no lexica/ and nothing pointing to one
#   scaffold.sh docs       six of the knowledge files under docs/, no lexica/,
#                          with src/ and README.md pointing there
#
# The fixture is stored as fixture/knowledge, never as a directory named
# lexica/: the repository's own tests and knowledge index walk for lexica/.
#
# The workspace becomes a git repository with backdated commits, so that a
# file's age is the age of the last commit touching it:
#   lexica/glossary.sdoc, README.md                       400 days
#   every other knowledge file, src/                      75 days
#   (docs: every docs/ file, src/                         75 days)
#   lexica/decisions.sdoc                                 2 days
# The glossary is the one knowledge file no later commit touches: the freshness
# case asks for it.
# Every file is in the first commit, and the commit subjects say nothing about
# which file changed: Claude Code shows recent subjects in its system prompt,
# so a telling subject would answer the freshness case without the dates.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixture="$here/fixture"
mode="${1:-full}"

# README.md and src/ point at the knowledge: at docs/ in docs mode, and
# nowhere in src-only mode, whose project has none.
place() {
  local text
  case "$mode" in
    docs) text="$(cat "$1")"; printf '%s\n' "${text//lexica\//docs/}" > "$2" ;;
    src-only) text="$(grep -v 'lexica/' "$1")"; printf '%s\n' "$text" > "$2" ;;
    *) cp "$1" "$2" ;;
  esac
}
docs_files=(architecture.sdoc decisions.sdoc requirements.sdoc faq.sdoc
            runbooks/wal-recovery.sdoc design/wal-notes.sdoc)

mkdir -p src
place "$fixture/src/wal.go" src/wal.go
place "$fixture/README.md" README.md
if [ "$mode" = docs ]; then
  later=()
  for f in "${docs_files[@]}"; do
    mkdir -p "docs/$(dirname "$f")"
    cp "$fixture/knowledge/$f" "docs/$f"
    later+=("docs/$f")
  done
  later+=(src/wal.go)
  latest=()
elif [ "$mode" = full ]; then
  cp -R "$fixture/knowledge" ./lexica
  later=()
  while IFS= read -r f; do later+=("$f"); done < <(
    find lexica -name '*.sdoc' ! -path lexica/glossary.sdoc ! -path lexica/decisions.sdoc | sort)
  later+=(src/wal.go)
  latest=(lexica/decisions.sdoc)
else
  later=(src/wal.go)
  latest=()
fi

git_() {
  git -c user.name=eval -c user.email=eval@example.com \
      -c init.defaultBranch=main -c commit.gpgsign=false "$@"
}
# commit <days ago> <subject>: commits everything staged, dated that long ago.
commit() {
  local when=$(($(date +%s) - $1 * 86400))
  GIT_AUTHOR_DATE="$when +0000" GIT_COMMITTER_DATE="$when +0000" \
    git_ commit -q -m "$2"
}
# The first commit holds an earlier form of the files a later commit touches:
# the same text without its final newline.
strip_final_newline() {
  local f
  for f in "$@"; do
    printf '%s' "$(cat "$f")" > "$f.tmp" && mv "$f.tmp" "$f"
  done
}
restore() {
  local f
  for f in "$@"; do
    case "$f" in
      lexica/*) cp "$fixture/knowledge/${f#lexica/}" "$f" ;;
      docs/*) cp "$fixture/knowledge/${f#docs/}" "$f" ;;
      *) place "$fixture/$f" "$f" ;;
    esac
  done
  git_ add -- "$@"
}

git_ init -q
strip_final_newline "${later[@]}" ${latest[@]+"${latest[@]}"}
git_ add -A
commit 400 "Initial import"
restore "${later[@]}"
commit 75 "Update docs and code"
if [ ${#latest[@]} -gt 0 ]; then
  restore "${latest[@]}"
  commit 2 "Update docs"
fi
