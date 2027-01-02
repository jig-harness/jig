---
unreleased: "repository documentation and internal tooling (.config, modules, scripts)"
---

### Fixed

- The reference ratchet's `Ratchet-Loosen` trailer reader no longer takes an
  indented continuation line as a trailer of its own: git folds a long trailer
  that way, so a name tucked under another trailer's value accepts nothing.
  **Consumer action:** none.
