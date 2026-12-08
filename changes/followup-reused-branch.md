---
release: patch
---

### Fixed

- A merged pull request's follow-up uses a workspace matched by branch name
  only when its checkout contains that pull request's head commit. When a
  recurring branch still has an older checkout, Jig opens a separate workspace.
