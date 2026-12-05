---
release: minor
---

### Added

- Filter the dispatcher's ready pool by issue type, included labels and excluded labels.

### Changed

- **Breaking:** GitHub Issues ready pools in labels mode must use a labeled state or explicitly set `dispatch.pool.allow_implicit_todo: true` to keep admitting newly filed issues without a state label. **Consumer action:** required at configuration. If you use GitHub Issues in labels mode, check `dispatch.pool.states`: when it includes the implicit `todo` state, choose a labeled state or set `dispatch.pool.allow_implicit_todo: true`.
