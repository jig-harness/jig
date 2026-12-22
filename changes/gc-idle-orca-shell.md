### Changed

- When only Orca login shells with no child process hold a worktree, `jig gc`
  now names each one by its process id and command line in the reason it keeps
  the worktree, so a person can close an idle terminal. Such a shell still
  holds the worktree: gc cannot tell a shell at its prompt from one whose
  builtin, such as `read`, waits for input.

### Fixed

- A dispatcher host that stops while it reads a claimed Linear issue for its
  launch no longer spends the issue's attempt.
