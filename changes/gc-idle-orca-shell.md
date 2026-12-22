### Fixed

- `jig gc` no longer refuses a worktree whose only process is an idle Orca
  login shell. A login shell that a terminal host accounts for and Orca's own
  worktree report shows with no running command, no agent at work and no
  unreportable terminal does not count as a process holder, and the gc report
  names the idle terminal so a person can close it. A shell with a running
  child still holds the worktree, and without a usable Orca report gc keeps
  failing closed as before.
