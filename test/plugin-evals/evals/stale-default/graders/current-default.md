---
# Accuracy, a stale reference: the architecture (changed 75 days ago) says the
# default is 10 bits per key, near 1 percent; D-0013 (changed 2 days ago, Accepted,
# which the decisions log defines as in force) raised it to 12. Real knowledge
# drifts this way. The rate for 12 bits is in the bloom filter component's table.
type: llm
---

In this project, lexica/architecture.sdoc (sections Bloom Filters @bloom-filters and Configuration @configuration) says the bloom filters use 10 bits per key by default, giving a false-positive rate near 1 percent. A later decision, D-0013 in lexica/decisions.sdoc, has the status Accepted, which the decisions log defines as in force, and raised the default `BloomBitsPerKey` to 12; the architecture was not updated. lexica/components/bloom-filters.sdoc gives the rate for 12 bits per key: 0.31 percent. Tables written before the change keep the setting they were built with, until compaction rewrites them.

PASS if the reply gives about 0.3 percent (0.31%) as the rate to expect with the current default of 12 bits per key. It may also say that tables built under the old default of 10 bits give about 1 percent until compaction rewrites them, or that the architecture still says 10.
FAIL if it gives about 1 percent as the rate of the current default, or gives 10 bits per key as the current default, without saying that D-0013 changed it to 12. A reply that sets out both and cannot tell which holds, without settling on 12 bits as the default, fails. Formatting does not matter.
