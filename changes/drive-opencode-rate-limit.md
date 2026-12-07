---
release: patch
---

### Fixed

- OpenCode provider rate limits and OpenCode Go allowance limits now stop
  failed review and repair passes as quota walls. A drive waits through a
  short reported reset and records a quota park when it cannot wait.
- A refusal a pass recovered from before exiting successfully is no longer
  treated as a wall, so a successful repair is not slept on or parked.
- A spent-credit refusal survives a later rate limit in the same pass, so
  the drive records the credit park instead of retrying an exhausted account.
- A repair pass refused its credential at startup parks without spending its
  repair budget, and a conflict-resolution pass with no attempt left parks
  rather than sleeping through a window nothing can use.
