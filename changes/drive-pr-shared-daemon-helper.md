---
release:
  harness: patch
---

### Fixed

- On Linux, a `drive-pr` start after a killed driver no longer waits for a
  process of another remote login that it cannot read, when both logins came
  through the same older daemon of another user and that daemon still runs the
  other login itself. Processes it cannot place, such as those of a container,
  still make the start wait until they have ended. **Consumer action:** none.
