---
release:
  harness: minor
---

### Added

- `jig clients update` records every candidate check in `check-results.jsonl`, bound to the program's digest, the machine's platform and the client contract's revision, and switches a client only through a passing record for exactly that program. A missing, failing or differently bound record keeps the client in use until the next run.
