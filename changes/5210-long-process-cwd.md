---
release: patch
---

### Fixed

- On Linux, when a process's working directory path is too long for the
  kernel to return, `jig gc` and the other holder checks now name that process
  in the reason they keep a worktree unverified. They still refuse, since the
  process's directory may lie inside the worktree, so a worktree it uses is
  never removed.
