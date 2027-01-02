---
release:
  harness: patch
---

### Fixed

- `jig gc` no longer fails a run because a scratch directory or worktree was
  deleted after the run listed it. The receipt records the resource with the
  new outcome `gone`, and the exit status stays 0. An entry deleted while its
  directory is read is skipped and counts as recent activity. A directory
  that exists but cannot be read still fails the run, as does a worktree
  proof's error other than a missing path.
