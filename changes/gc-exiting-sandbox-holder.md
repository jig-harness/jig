---
release:
  harness: patch
---

### Fixed

- `jig gc` no longer keeps a worktree as unverified because a sandboxed
  process of the same user ended while gc was checking it for holders. A
  process in a nested PID namespace (a bubblewrap sandbox or a container)
  whose threads are all exiting and have all closed their mount tables
  has released its files and working directory, so gc passes over it the way
  it passes over a zombie. A process with a thread that is not exiting, or
  whose own mount table still opens, still leaves the worktree without an
  answer.
