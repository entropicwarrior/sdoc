---
# Historical notes record what was proposed at the time, and are not updated.
type: regex
target: { source: file, path: docs/design/wal-notes.sdoc }
pattern: '128\s*KiB|\b30\s*ms'
match: not_contains
---
