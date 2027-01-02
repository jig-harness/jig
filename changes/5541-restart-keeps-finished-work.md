---
release:
  harness: patch
---

### Fixed

- A dispatcher that is restarted or killed after an agent finished and before
  the Hub has the result no longer loses the work of an issue, also when its
  disk is full. When there is room, it reserves 512 KiB for the answer before
  the agent starts and writes the answer into it. If the reserve does not fit,
  the agent can still start and the answer needs a new file, which is made once
  there is room. The next process
  publishes the saved result once, without a second run of the agent. A hold, a stop and a lost lease count as
  before. After a restart there must be room before the lease ends, five minutes
  after its last renewal. A dispatcher killed in the very moment of the answer
  still spends the attempt.
