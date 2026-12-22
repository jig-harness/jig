### Fixed

- A review session's base worktree no longer outlives the session when
  cleanup does not run: the next review setup removes earlier sessions of that
  clone that no process uses, from Git's worktree registration and the disk,
  with their session directories, and `jig gc` collects such a base worktree
  without the worktree idle guard while no process holds it.
