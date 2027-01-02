---
release:
  harness: patch
---

### Fixed

- The GitHub reflection store now verifies an author's effective repository
  write permission before reading their issue or comment as a record, instead
  of trusting GitHub's author association alone, so a read-only organization
  member or collaborator can no longer add or redirect records. The signed-in
  account's own records still count. Permissions are read afresh on every
  read, so a revoked writer's records stop counting at once; a lookup that
  still fails after its retries (GitHub cannot answer, refuses it, or names
  no definite permission) fails the read instead of silently dropping
  records; an author GitHub cannot vouch for (an app's bot) is ignored and
  reported by `diagnose`; and an issue opened by someone who cannot write
  gets no decision written to it and keeps its own title and description.
  **Consumer action:** none.
