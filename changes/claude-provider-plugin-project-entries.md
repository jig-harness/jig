---
release: patch
---

### Fixed

- A `claude-code` provider account no longer refuses every launch after one pass ran in a repository whose settings enable `jig@jig`. Claude Code adds a project-scoped `jig@jig` entry to the profile's `plugins/installed_plugins.json` for that repository, which Jig read as someone else's declaration. Jig now accepts project-scoped entries that name an install it made, moves them to the new install with its own entry on an upgrade, and still refuses an entry naming another install, an entry of another scope, or a second user-scoped entry. **Consumer action:** none.
