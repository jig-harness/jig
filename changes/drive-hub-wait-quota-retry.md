---
release: patch
---

### Fixed

- Drives waiting on the hub skip the forge poll when quota defers it past
  the deadline. If the hub call fails, the drive honors a longer retry time
  while continuing to poll the forge within its own quota.
- A hub refusal can name a retry time in its signed body, which the host
  transport carries onto the failure: a wait that meets it rests at least
  that long instead of falling back to the transport's unnamed hold. The
  hub's `too-many-held-calls` refusal names when its next held call ends.
