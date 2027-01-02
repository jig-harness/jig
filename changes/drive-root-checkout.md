---
release:
  harness: patch
---

### Fixed

- When `JIG_CONSUMER_ROOT` names a folder below the top of a checkout, a drive
  finds the base branch's configuration through the checkout that holds the
  folder, as git lists it. A drive now stops where git is older than 2.36, the
  version the plugin's README asks for.
