---
release:
  hub: patch
breaks_older_readers: true
---

### Changed

- The Hub keeps the hold of a source that is down, and the requests it has
  taken from the hour, in its storage and recovery log. A restart or a restore
  neither forgets an open hold nor starts the hour again. It can cost a source
  up to one block of `callsPerHour`, a twentieth rounded up to a whole request
  ([limits](../packages/hub/README.md#limits)).

### Fixed

- Stopping the Hub no longer counts the requests it breaks off as an outage of
  their source.
