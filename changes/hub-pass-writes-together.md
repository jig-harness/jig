---
release: patch
---

### Fixed

- The Hub keeps the answers of one shared read of pull requests, and the due
  pulls a spent quota skipped, as one recorded decision per partition instead
  of one per pull. Such a pass now waits for the disk three times instead of
  three times per pull, so a slow disk holds up the Hub's page for less time.
  Each answer still keeps its own outcome, and a crash still leaves at most one
  decision for the next start to replay.
