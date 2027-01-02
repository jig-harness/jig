---
release:
  harness: patch
---

### Fixed

- `jig topic wait` no longer says that your person answered when they only sent a
  message or asked for an explanation. It names what came, and says what was
  open and quiet as of the Hub's check, because what it prints can be newer. If
  the next write is refused as stale, it tells the agent to read the topic again.
