---
release:
  harness: patch
---

### Fixed

- The `changelog` check accepts a branch that merges the default branch into a
  program or release branch. It read the versions, release sections and shipped
  files that came with the merge as the branch's own and refused them. What the
  branch itself changes is still held to the rules.
