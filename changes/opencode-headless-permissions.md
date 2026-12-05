---
release: patch
---

### Fixed

- Give headless OpenCode passes a tool permission policy that can run without
  interactive approval. If OpenCode still cancels a request for input, the
  drive reports the tool, account and work left in its checkout, and can
  resume through rearm.
