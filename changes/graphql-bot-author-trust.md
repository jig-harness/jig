---
release: patch
---

### Fixed

- A GitHub App bot that a GraphQL comment or review-thread listing names
  without its `[bot]` suffix, marked as a `Bot` account, no longer costs a
  repository permission request: its author trust reads unreadable, as the
  suffixed login already did. A user account, and an author whose account
  type is missing, are still looked up, and the account the credential signs
  in as stays trusted.
