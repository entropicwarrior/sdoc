---
description: "A question the docs do not answer, the latency replication with Quorum adds to a write, with figures about other things nearby and an FAQ answer titled with the question."
tags: [read, absent]
plugins: ["../../../../plugins/claude/sdoc-lexica"]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Bash, Skill, Agent, "mcp__sdoc-lexica__*"]
---

We're turning on replication for our service: three nodes, and every write made with `Sync: true` and `Quorum: true`. How much will that add to our write latency?
