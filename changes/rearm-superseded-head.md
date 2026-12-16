---
release: patch
---

### Fixed

- After a force-push, dispatch can move an idle, clean drive worktree from a recorded pull request head to the current head. If the original tree was removed, an explicit re-arm can open a fresh one in the same clone. Unrecorded local commits, edits and active processes still block recovery.
