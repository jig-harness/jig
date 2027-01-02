---
release:
  harness: patch
---

### Fixed

- A GitHub App bot that a GraphQL comment or review-thread listing names
  without its `[bot]` suffix, marked as a `Bot` account, no longer costs a
  repository permission request: its author trust reads unreadable, as the
  suffixed login already did. A user account, and an author whose account
  type is missing, are still looked up, and the account the credential signs
  in as stays trusted.
- An app that has the same name as a person is no longer read as that person.
  GitHub lists both under one login, so an app's comment could count as the
  signed-in account's own, or be given the write permission of the person with
  its name: in review threads, issue comments, a held reply that is read again
  before its thread is resolved, and `**deferred**` replies. Each of these now
  reads the account's type. **Consumer action:** none.
