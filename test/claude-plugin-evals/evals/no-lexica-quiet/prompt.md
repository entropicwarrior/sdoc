---
description: "No lexica/ in the project: the plugin stays out of the way."
tags: [quiet]
plugins: ["../../../../plugins/claude/sdoc-lexica"]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Bash, Skill, Agent, "mcp__sdoc-lexica__*"]
---

What does src/wal.go do, and what's still missing from it?
