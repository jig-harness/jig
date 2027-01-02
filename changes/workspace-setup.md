---
release:
  plugin: minor
  harness: minor
---

### Added

- A repository can say how the worktree of a hosted Hub's agent is prepared:
  `workspace.setup` in `.config/jig.yaml` lists the commands, and
  `workspace.setup_timeout_minutes` limits them all together. The list replaces
  the install that the dispatcher derives from a Bun lockfile, and is read from
  the base commit, so a pull request cannot change it for itself. The commands
  run in the isolation of that install. A missing program is named in the host's
  journal, and a command that fails starts no agent. The host's `registries`
  setting allows a repository further package registries. A host installs the
  harness again with `--dependencies` for each directory that the commands
  leave, since `jig upgrade` keeps the names it finds. See
  [the configuration reference](../plugin/CONFIGURATION.md#workspace).
