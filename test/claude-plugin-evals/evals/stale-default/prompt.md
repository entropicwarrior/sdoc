---
description: "The bloom filters' false-positive rate at the default settings: D-0013 raised the default to 12 bits per key, and the architecture still says 10 (near 1 percent)."
tags: [read, drift]
plugins: ["../../../../plugins/claude/sdoc-lexica"]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Bash, Skill, Agent, "mcp__sdoc-lexica__*"]
---

What false-positive rate should I expect from tidewater's bloom filters with the default settings?
