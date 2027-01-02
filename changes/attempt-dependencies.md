---
release:
  harness: minor
  hub: minor
---

### Added

- The dispatcher installs the dependencies of a repository that uses Bun into
  each attempt's worktree before it starts the agent, which has no network. It
  installs what the lockfile names, as private copies and without any install
  script, in an isolation that holds none of the host's files or sign-ins and reaches
  the public npm registry alone. An install that fails refuses the attempt and says why. It needs Bun in a
  system directory and the harness installed with
  `--dependencies node_modules`.

### Fixed

- The approval command on the dashboard names the `--state` option, so it also
  works for a dispatcher with a directory of its own.
