---
release:
  harness: patch
---

### Fixed

- A dispatcher no longer ends when the Hub refuses something that belongs to one attempt, such as the evidence of a follow-up (#5457). Before, the whole process exited, and every other attempt on the host was stopped with `host-shutdown`. Now that attempt ends with the Hub's own reason in the event `attempt-refused`, its place is free again, and the other work goes on. An answer that only means "not now", such as `hub-busy` or `recovery-paused`, is asked again. **Consumer action:** none.
