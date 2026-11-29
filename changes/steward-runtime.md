---
release: patch
---

### Fixed

- Keep the steward's instructions and commands in one private copy of the
  dispatcher release for the duration of the pass. Report a runtime
  installation failure when its required files are unavailable.
- Check that every file the steward's commands import is in the copy before the
  vendor starts, keep the copy while the pass's process tree is unconfirmed,
  and reclaim copies an interrupted supervisor left behind.
