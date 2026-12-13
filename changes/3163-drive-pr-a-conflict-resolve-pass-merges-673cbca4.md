---
release: patch
---

### Fixed

- A conflict repair pass in `/jig:drive-pr` could end without trying to merge
  because the working tree was clean. It now attempts the merge whenever it
  successfully fetches an advanced base, even if the round has no other edits,
  and it makes that merge the way `/jig:resolve-conflicts` Step 1 does: the
  branch's changelog edits are converted and committed first where the
  repository opted in, and a pull request stacked on an earlier base that has
  since landed is merged from where it left that base.
