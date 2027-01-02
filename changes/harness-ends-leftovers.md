---
release:
  harness: patch
---

### Fixed

- A standalone harness that is killed by force no longer leaves its managed
  agent running. The agent, what it started and its temporary directory are
  ended as soon as the harness is gone, and the next start ends whatever is
  still left before it takes new managed work. It refuses to start, and names
  the process, when something cannot be ended
  ([how](../packages/README.md#when-the-harness-is-killed)).
