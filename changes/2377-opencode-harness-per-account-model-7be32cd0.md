---
release: minor
---

### Added

- OpenCode provider accounts can set a default model for dispatched passes.

### Fixed

- Dispatched OpenCode drives use the admitted provider's model and record it with pass usage when OpenCode omits it.
- An OpenCode pass with priced and unpriced steps keeps the reported costs and prices only the unpriced tokens.
- Isolated OpenCode accounts discover Jig's skills from their own configuration directory.
