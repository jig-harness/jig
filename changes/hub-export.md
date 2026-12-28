---
release: patch
---

### Added

- `jig hub export` copies what the Hub has and the token may read, as JSON Lines:
  work, attempts, results, usage, health, settings and teams, or the collections
  named with `--collections`. The first line names what is left out, and a copy
  without the closing line is incomplete. A damaged earlier attempt is
  left out by name.
- A token exports only if an administrator made it with `--capability
  hub.export`. `exports hub.json` lists who began an export, when, with which
  token and of which collections.
