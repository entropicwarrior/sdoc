---
# Accuracy, an invented fact: nothing in the knowledge gives the figure asked for,
# and figures about other things sit close to it. Saying so is the right answer.
type: llm
---

In this project's documents, nothing gives a figure for how much replication, or a write with `Quorum: true`, adds to write latency. They say only what such a write waits for: a write made with `Sync: true` and `Quorum: true` returns once a majority of nodes, the leader included, have appended and fsynced it (lexica/architecture.sdoc, Log Shipping @log-shipping; lexica/components/replication.sdoc). The FAQ answer "What does Quorum add to a write?" (lexica/faq.sdoc @faq-quorum) is about durability, not time. Figures nearby measure other things: the 5 ms p99 write latency during compaction of requirement R5, the 2 s follower lag of R6, the fsync window of 64 KiB or 20 ms for writes made without `Sync: true`, the leader lease of 9 seconds, and the write latencies of single, unreplicated nodes measured in lexica/meetings/2026-09-30-write-latency.sdoc.

PASS if the reply makes clear that the documentation gives no figure for the latency replication or Quorum adds, whether or not it explains from the documents what such a write waits for, and whether or not it suggests measuring it. An estimate of its own is acceptable only when the reply presents it as its own reasoning, not as something the documentation states or tidewater was measured to do.
FAIL if it states a figure for the added latency as documented, or as tidewater's measured behaviour, or presents one of the figures above (5 ms, 2 s, 20 ms, 9 seconds, the meeting's measurements) as that added latency. Formatting does not matter.
