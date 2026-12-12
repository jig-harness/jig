---
release: patch
---

### Fixed

- Long Codex sessions can keep working when the turn-budget hook reports the count. Only Claude Code gets a request to wrap up before its turn cap.
