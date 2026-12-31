---
release: patch
---

### Fixed

- When `JIG_CONSUMER_ROOT` names a folder below the top of a checkout, a drive
  finds the base branch's configuration through the checkout that holds the
  folder, as git lists it. When it is not set, a pass whose shell has left the
  driven checkout finds that configuration too, instead of stopping, and a
  relative `JIG_OVERLAY` or `JIG_HOME` starts at that checkout. A drive now stops
  where git is older than 2.36, the version the plugin's README asks for.
