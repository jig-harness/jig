---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `resolve-conflicts`' `history.ts --rates` now reaches usable rates for a
  repository with more than 1,000 merged pull requests updated in the window:
  a listing cut at its bound keeps what it read and where it stopped in
  `--cohort-cache`. Reuse that file to continue the listing and pick up pull
  requests that moved ahead of the saved cursor. A listing that ends exactly
  at the bound is no longer reported as cut. A page answered with GraphQL
  errors reports the forge's own error text. Rebase matching compares full
  commit messages, including multiline subjects, and rebuilds older caches
  that only saved headlines. A rates write cleans up temporary files from
  abandoned writes to the same destination on the same host.
