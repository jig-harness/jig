---
release: patch
---

### Fixed

- A tracker issue read now accepts the caller's abort signal and passes it to the GitHub, Jira and Linear transports, so stopping a run cancels an issue read that is still in flight instead of waiting for it to finish.
