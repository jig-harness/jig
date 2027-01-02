---
release:
  hub: patch
---

### Fixed

- **The Inbox card of a write with an unknown outcome stays after a person stops the work.** When a machine went away with such a write, a Stop took the card away, although the write was still not settled and kept the pull request waiting. The card now stays, also after the stopped attempt ended and across a restart, for people who may see the machine, until the write is settled or the machine is revoked.
