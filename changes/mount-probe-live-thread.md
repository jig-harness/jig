---
release:
  harness: patch
---

### Fixed

- `jig gc` and the idle-worktree check no longer report an unused worktree as
  in use when a process in a nested PID namespace is ending. When the
  process's leader has exited and released its own mount table while a thread
  still runs, the process is judged by every thread's mount table that still
  opens; a thread whose table is refused because it has exited holds nothing,
  and a process whose mounts still cannot be read leaves the answer unknown.
  An ordinary process that is ending, whose working directory is already gone
  while it is still listed, is passed over once it proves to have exited.
