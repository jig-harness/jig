---
release:
  hub: patch
---

### Fixed

- Viewer `work.list` and `work.show` include work from repositories that only an
  [enrolled private connector](../packages/hub/README.md#private-connectors)
  reports when the viewer's grant covers them, with the same filtering, paging
  and cursors as the Hub's own repositories. Pull requests are scoped to their
  forge across work reads, native-only feeds and `work.rounds`, existing
  configurations with numeric IDs or grant names that coincide across forges
  remain accepted for startup and connector intake, viewer reads omit a
  connector binding whose grant name collides (ignoring case) with another
  binding and native bindings whose names collide with each other, and
  connector-only `github.com` repositories honor the viewer's configured GitHub
  login in `Mine`.
- Measurement rows check the forge of the work's offered inputs. Measurement
  totals exclude unauthorized forge partitions and withhold figures whose
  stored repository IDs could refer to an unauthorized forge. Fleet-wide
  usage and priorities require unambiguous native repository names.
