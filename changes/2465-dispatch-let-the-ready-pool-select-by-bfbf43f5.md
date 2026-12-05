---
release: minor
---

### Added

- Filter the dispatcher's ready pool by issue type, included labels and excluded labels.

### Changed

- **Breaking:** GitHub Issues ready pools in labels mode must use a labeled state or explicitly set `dispatch.pool.allow_implicit_todo: true` to keep admitting newly filed issues without a state label. **Consumer action:** required at configuration. For a GitHub labels-mode ready pool on todo, choose a labeled state or set `dispatch.pool.allow_implicit_todo: true`. **Detect:** `config:dispatch.pool.states`, `config:!dispatch.pool.allow_implicit_todo`
