---
type: regex
target: { source: file, path: docs/architecture.sdoc }
pattern: '\b64\s*KiB|\b20\s*ms'
match: not_contains
---
