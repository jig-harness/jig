---
release:
  harness: patch
---

### Fixed

- A process changes its identity at most once, from an empty start time to the one it reads when the process table recovers, and still knows records it wrote before as its own, so its spend attempts and fixture acknowledgements stay its own and scratch scopes it makes after the recovery can be collected once it exits. Its host name is read once with it. **Consumer action:** none.
