---
release:
  harness: minor
  hub: minor
---

### Changed

- Health says why an account shows no usage: its provider names no limit, its
  sign-in may not read usage, the sign-in has ended, the provider gave no
  answer, or it was not read yet. A figure always shows how old it is. A runner
  behind an OpenScale, Melious or OpenCode address is shown under that provider
  without an `account` entry. A Claude sign-in that may not read its usage is
  asked once and again when its file changes. An
  older Hub or dashboard goes on without the reason. **Consumer action:**
  none.
