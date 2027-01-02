---
release:
  harness: minor
---

### Added

- A dispatcher's runner can name the repositories it serves with
  `repositories`, and serve other kinds of work in one repository with
  `repositoryStages`. A runner takes no pickup, repair round, review response
  or follow-up of a repository it does not serve, even when it is the only
  free runner, and Work names the reason beside work that no runner may take.
  A runner that names a repository outside the host's `repositories` is
  refused when the dispatcher starts
  ([several agents at once](../packages/hub/README.md#several-agents-at-once)).
