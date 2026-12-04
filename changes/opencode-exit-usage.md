---
release: patch
---

### Fixed

- The dispatcher keeps the tokens OpenCode reported for completed model steps
  when a pass exits with an error. Flat-rate passes record zero cost.
  For metered passes that may have left a model step unfinished, the daily
  spend cap still counts the reservation alongside the known cost. The
  outbound ledger records that known portion while retaining the unknown-cost
  marker when a stream cannot be fully drained.
