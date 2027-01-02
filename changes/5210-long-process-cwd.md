---
release:
  harness: patch
---

### Fixed

- On Linux, when a process's working directory path is too long for the
  kernel to return, `jig gc` and the other holder checks now name that process
  in the reason they keep a worktree unverified, regardless of the host
  locale. They keep the worktree because the process's directory may lie
  inside it.
