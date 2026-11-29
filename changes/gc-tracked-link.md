---
release: patch
---

### Fixed

- `jig gc`'s `worktrees` kind no longer keeps a worktree for an ignored
  symbolic link whose target, resolved without leaving the worktree, is a
  path Git tracks there at HEAD, such as a second agent's skills folder
  linked into the tracked one. The link holds no data and its target comes
  back with a checkout; the receipt lists it in `details.setAside` with the
  rule `tracked-link`. A link to an ignored or untracked path, out of the
  worktree, or to nothing still keeps the worktree.
