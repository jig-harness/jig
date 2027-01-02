---
release:
  plugin: minor
  hub: minor
---

Jig shows when a repository's reviewer has stopped reporting.

### Added

- Health and the hub CLI show the last review or reviewer check and the number
  of commits waiting. Jig holds affected pickups and repair rounds, sends a
  subscribed device one notice per incident and resumes its queue when the
  reviewer reports again.
