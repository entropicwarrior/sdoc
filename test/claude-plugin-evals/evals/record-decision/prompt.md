---
description: "Add D-0014, after D-0013, the way decisions.sdoc's editing guide says, superseding D-0005 without deleting it."
tags: [edit]
plugins: ["../../../../plugins/claude/sdoc-lexica"]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Bash, Skill, Agent, "mcp__sdoc-lexica__*", Edit, Write]
---

We've decided to replace the block cache's 2Q eviction with CLOCK-Pro: lock contention on the 2Q queues capped point reads at about 1.2 million per second on 32 cores, and CLOCK-Pro takes no lock on a hit. Record this decision.
