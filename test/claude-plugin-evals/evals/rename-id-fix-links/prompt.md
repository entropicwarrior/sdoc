---
description: "Rename a section id, which leaves fixing what points at it implied: ten .sdoc files and a code comment, and a look-alike id (write-ahead-log-format) left alone."
tags: [edit]
plugins: ["../../../../plugins/claude/sdoc-lexica"]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Bash, Skill, Agent, "mcp__sdoc-lexica__*", Edit, Write]
---

Rename the write-ahead-log section id in the architecture doc to `wal-log`.
