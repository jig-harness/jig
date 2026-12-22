### Fixed

- `jig gc` no longer refuses a worktree whose only process is an idle Orca
  login shell. When the machine configures Orca's command, a login shell that
  an Orca terminal host started, that holds only its working directory in the
  worktree, waits at its prompt with no child, and that Orca's own report shows
  with no other live terminal, no agent at work and no unreportable terminal
  does not count as a process holder. gc reads the holders again after asking
  Orca, and its report names each idle shell so a person can close it. A shell
  running a command or holding an open file still holds the worktree, and
  without a configured Orca or a usable report gc keeps failing closed as
  before.
