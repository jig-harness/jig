---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The Hub serves JSON Lines exports of work, attempts, results, usage, health,
  settings and teams scoped to the token's grant. Tokens and cost are included
  only for a token that also has `health.read`; otherwise the first and last
  lines say that usage was withheld and for which repositories, and any damaged
  earlier attempt is left out by name.
- A token exports only if whoever made it, the person or an administrator, named
  `hub.export` for it. `exports hub.json` lists who began an export, when, with which
  token and of which collections.
