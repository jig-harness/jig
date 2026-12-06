---
release: patch
---

### Fixed

- A drive skips unreadable Linux processes when their ancestry rules out the
  review pass. If the process scan still cannot answer, Jig records the stop
  and retains both locks until a recheck clears the old pass. Dispatch
  reports an unanswered process scan or takeover doctor read as a read
  failure and shows how to retry.
- If a lock-detail update cannot record that retained pass, the drive keeps a
  token-bound local witness so a later driver still rechecks the pass before
  recovering the stale lock.
