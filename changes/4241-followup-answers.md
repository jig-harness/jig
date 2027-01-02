---
release:
  plugin: minor
  harness: minor
  hub: minor
---

### Added

- An agent that follows up on a merged pull request can ask a person through
  the hub, as an agent that works on an issue can. The question waits in the
  Inbox and costs no try. An answer that waits (`hold`) or leaves the next step
  to a person (`person`) starts no further follow-up until someone releases the
  hold, and Work says so. Any other answer goes to the next follow-up with its
  note. It needs `agentQuestions` and a verified host, as before, and a hub,
  dispatcher and harness of this release.
