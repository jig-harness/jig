---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- The plugin's GitHub owner tests no longer fail on a loaded host when a carry the lock refused is completed at the next resolve: the refused-carry cases with a 60 ms deadline now run it on a pinned clock, so a slow runner cannot spend it before the identity lookup answers. Nothing the plugin runs has changed. **Consumer action:** none.
