---
release:
  harness: patch
---

### Fixed

- The configuration audit rejects schema definitions that use `min` or
  `max` on types other than `integer` or `number`, including nested types.
  It also rejects `items` on fields whose type is anything other than `list`.
