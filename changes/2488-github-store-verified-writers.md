---
release: patch
---

### Fixed

- The GitHub reflection store now verifies an author's effective repository
  write permission before reading their issue or comment as a record, instead
  of trusting GitHub's author association alone, so a read-only organization
  member or collaborator can no longer add or redirect records. The signed-in
  account's own records still count, and an author whose permission cannot be
  verified is ignored and reported by `diagnose`. **Consumer action:** none.
