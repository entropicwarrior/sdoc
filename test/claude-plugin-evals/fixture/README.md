# tidewater

An embedded key-value storage library for Go: a log-structured merge tree with a
write-ahead log, leveled compaction and optional leader-follower replication.

    db, err := tidewater.Open("data", &tidewater.Options{})

The design is documented in `lexica/`: before tuning write amplification, read [Compaction](lexica/architecture.sdoc#compaction).
