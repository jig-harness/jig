---
release:
  plugin: minor
  harness: minor
---

### Added

- The [standalone harness](../GLOSSARY.md#standalone-harness) starts an agent
  in a worktree whose dependencies a dispatcher installed beforehand.
  `jig install --dependencies <directory name>` (repeatable) names the
  directories, such as `node_modules`, whose ignored contents a worktree may
  hold; the installation record gains the optional `dependencyDirs` field, and
  the launcher reads it. A named directory is accepted at any depth when git
  ignores it, the index names nothing below it and every link and file below
  it stays inside the worktree. A file ignored by git anywhere else now
  refuses the order with a reason that says so, and an untracked file that git
  does not ignore refuses it as before. A read-only agent that changes
  anything below a dependency directory is refused. The
  [rule for a dispatcher](../packages/README.md#installed-dependencies) says
  how to install with copies. **Consumer action:** none.
