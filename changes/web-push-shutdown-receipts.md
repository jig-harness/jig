---
release:
  hub: patch
---

### Fixed

- A clean Hub restart preserves Web Push acceptances that arrive during
  shutdown, so the Hub does not send those notifications again.
- A Hub shutdown no longer waits for a slow Web Push service past its
  shutdown limit, and keeps notices it had not queued yet for the restart.
