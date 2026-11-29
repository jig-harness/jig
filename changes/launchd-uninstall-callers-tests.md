---
release: patch
---

### Changed

- The uninstall commands for the dispatcher, its dashboard reader, resource
  collection and the hub are now covered by tests that remove a launchd job
  whose plist is not UTF-8, and that check a failed removal puts the plist
  back byte for byte.
