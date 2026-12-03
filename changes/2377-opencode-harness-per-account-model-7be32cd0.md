---
release: minor
---

### Added

- OpenCode provider accounts can set a default model for dispatched passes.

### Fixed

- Dispatched OpenCode drives use the admitted provider's model and record it with pass usage when OpenCode omits it.
- An OpenCode pass with priced and unpriced steps keeps the reported costs and prices only the unpriced tokens; with no matching price, the day's spend counts the reported cost beside the pass's reservation.
- An OpenCode pass started on no model, whose usage names none, is no longer priced from an account's only `models` entry; its cost is unknown unless the provider reports it.
- Isolated OpenCode accounts discover Jig's skills from their own configuration directory.
