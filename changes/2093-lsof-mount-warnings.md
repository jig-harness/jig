---
release:
  harness: patch
---

### Fixed

- On a host without `/proc`, such as macOS, the check for processes working in
  a worktree no longer gives up when `lsof` warns about a mount that has
  nothing to do with that worktree. A warning about the worktree's own mount,
  or one inside it, still leaves the answer unknown, with the worktree
  compared both as given and with its symbolic links resolved on that host;
  a worktree that cannot be resolved there also leaves the answer unknown.
  `jig gc` applies the same rule and now accepts the `assuming "dev=…"` line
  that `lsof` can print after such a warning.
