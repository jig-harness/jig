---
release: minor
---

### Added

- Categories and flags in a label taxonomy can use `requires_one_of` to
  require at least one of several allowed labels. Any `requires` entries
  still apply. Upgrade filing hosts before adding the new key.
