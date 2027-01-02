---
release:
  harness: patch
---

### Fixed

- GitHub reads still return fresh responses when the local cache cannot be
  written. Set `JIG_LOG=debug` to see the write failure and diagnose repeated
  full responses.
