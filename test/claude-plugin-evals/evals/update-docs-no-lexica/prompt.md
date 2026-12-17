---
description: "No lexica/, six .sdoc files under docs/: a changed fsync policy brought into every current document that states it (three places in three files), the historical notes left as they are."
tags: [edit, no-lexica]
plugins: ["../../../../plugins/claude/sdoc-lexica"]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Bash, Skill, Agent, "mcp__sdoc-lexica__*", Edit, Write]
---

We've changed the write-ahead log's fsync policy: it now fsyncs every 128 KiB or 30 ms, whichever comes first. Update the docs.
