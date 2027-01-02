---
release:
  harness: patch
---

### Fixed

- **A refused `jig.policyRemote` says what is wrong with it.** A claim and
  `tracker start` gave one advice, to set the key, also to a person who had
  set it. They now say that the key is set more than once, names no remote of
  the clone (and which remotes there are) or starts with a dash, and show the
  value. What is refused stays the same.
