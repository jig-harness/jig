---
release:
  harness: patch
---

### Fixed

- Cancelling a credential command now reports a flood refusal when its
  captured output exceeds the limit on distinct values.
- On POSIX, cancellation without a deadline now reaches descendants in the
  command's process group. Commands inheriting terminal input keep their
  controlling terminal and cancellation signals only the direct child.
