---
release:
  hub: patch
---

### Changed

- The dashboard's Merge page marks an open pull request that the hub neither opened nor took over as "Outside Jig", and shows how long each ready pull request has been ready and the longest of those waits. A new commit, a blocker, a hold, a stop or a running attempt starts the wait again. After an update of the hub, waits begin with its first read of each pull request.
