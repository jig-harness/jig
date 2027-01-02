---
release:
  harness: patch
---

### Fixed

- On Linux, `jig gc`, the idle-worktree check and the check for a gone drive no
  longer treat a worktree as unused while a container that mounts it runs as
  the same user with its working directory hidden. Such a process now leaves
  the answer unknown for the worktrees its mounts show, whether it mounts the
  worktree, a directory holding it or one inside it, and at whatever path. A
  container that mounts none of them still changes nothing. The answer is also
  unknown when it cannot be told whether a hidden process is a container's, and
  for a worktree that no longer exists while such a container runs.
