---
release: patch
---

### Fixed

- Dispatcher ticks reuse tracker comments for needs, dependency states for pickup holds, and ready-pool blocker reads while the tracker reports those items unchanged. The full refresh reads them again every 15 minutes.
