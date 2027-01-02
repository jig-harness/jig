---
release:
  hub: patch
---

### Fixed

- **A webhook delivery whose sender hung up leaves the queue at its deadline
  (jig#5305).** While the disk hangs, a complete delivery keeps its place in the
  queue although its sender is gone, because doing it saves the retry. But it
  also kept the place after its 45 seconds, when the Hub would no longer do it,
  and could so make the Hub answer `hub-busy` to senders that still waited. It
  now gives the place back at its deadline. A delivery that has started is
  finished as before. **Consumer action:** none.
