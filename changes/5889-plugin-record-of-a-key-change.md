---
release:
  plugin: patch
---

### Changed

- The plugin starts a `jig` whose release was signed after a change of keys. Its
  launcher reads the number of key changes in the
  [installation record](../plugin/RECORDS.md#the-standalone-harness-installation)
  and the key that signed a kept release.
