---
release:
  harness: patch
---

### Changed

- A dispatcher still claims work at once and prepares one workspace after the
  other. A repair round that waits for its turn now goes before pickups and
  follow-ups that wait.
  While repair rounds keep coming, new issues can wait a long time for their
  workspace.
  This does not lower how much is written to the disk in a short time:
  one install still follows right after the other.
  **Consumer action:** none.

### Fixed

- Stopping the dispatcher no longer uses up the try of a pickup that
  was still waiting to have its workspace prepared, unless an earlier
  interruption already gave that work a try back.
- A slow `git fetch` for one attempt no longer holds up the checkout of another
  one in the same clone, and with it every other workspace of the host.
