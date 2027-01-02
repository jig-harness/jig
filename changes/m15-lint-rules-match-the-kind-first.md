---
unreleased: repository documentation/modules only (modules)
---

### Changed

- The [M15](../modules/M15-contracts-errors/README.md) reference lint rules
  `no-message-branch` and `no-bare-throw-error` take less processor time: they
  check the kind of node before they try their syntax patterns.

### Fixed

- `no-message-branch` finds a message folded to one case wherever it finds a
  plain one: on either side of a comparison, strict or loose, and in each
  string method and regular expression test it lists. `no-bare-throw-error`
  finds `throw new Error` without parentheses.
