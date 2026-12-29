---
release: patch
---

### Added

- `jig hub export` copies what the Hub has and the token may read, as JSON Lines:
  work, attempts, results, usage, health, settings and teams, or the collections
  named with `--collections`. The first line names what is left out, and a copy
  without the closing line is incomplete. A damaged earlier attempt is
  left out by name.
- Tokens and cost are in an export only for a token that also has `health.read`.
  Otherwise its first and last line say that usage was withheld, and for which
  repositories.
- A token exports only if whoever made it, the person or an administrator, named
  `hub.export` for it. `exports hub.json` lists who began an export, when, with which
  token and of which collections.
