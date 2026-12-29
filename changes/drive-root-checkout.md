---
release: patch
---

### Fixed

- When `JIG_CONSUMER_ROOT` names a folder below the top of a checkout, a drive
  finds the base branch's configuration through the checkout that holds the
  folder, as git lists it.
