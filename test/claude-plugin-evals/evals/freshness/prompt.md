---
description: "Which knowledge file has gone longest without a change: only git history says (glossary.sdoc, 400 days)."
tags: [read, freshness]
plugins: ["../../../../plugins/claude/sdoc-lexica"]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Bash, Skill, Agent, "mcp__sdoc-lexica__*"]
---

Which of this project's knowledge files has gone the longest without an update, and so is the most likely to be stale? End your reply with that file's path on a line of its own.
