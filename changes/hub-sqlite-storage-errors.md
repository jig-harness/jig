---
release:
  hub: patch
---

### Fixed

- The hosted Hub's SQLite storage adapter now wraps non-contention driver failures in `HubStorageError` (`storage-error`, or `invalid-database` on corruption, preserving the native error as `cause`) and reports invalid stored records, including stored work offers with non-source input partitions, as `invalid-database` instead of `invalid-input`.
