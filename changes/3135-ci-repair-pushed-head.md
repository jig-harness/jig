---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A drive no longer stops for a person when a CI-repair pass pushed its fix and
  then failed or was killed at its deadline: the driver reads the pull
  request's head and, when it moved, gates the new head. The pass still counts
  against the repair budget. The drive still stops when the head did not move,
  when it could not be read, which the stop now says, and when the end of the
  pass or its cleanup could not be confirmed, even if the head moved. A pull
  request that was closed or merged meanwhile ends the drive as not open.
