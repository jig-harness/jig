---
release:
  hub: patch
---

### Fixed

- Running `provision` for a release with a newer schema while an older Hub
  served the database advanced the schema in place and left that Hub unable to
  start again. `provision` now refuses while a Hub of the same machine runs on
  the database, and it refuses before it changes anything. With the database in
  PostgreSQL it also sees a Hub on another machine while that Hub holds the
  session for its decisions. After the database server restarts or a standby
  takes over, a Hub can be without it for about a minute, so stop every Hub yourself before you
  upgrade. When there is nothing to upgrade, `provision` still only checks and
  leaves a serving Hub alone. When a killed Hub left an administration socket
  that belongs to another account, `provision` refuses, names the file and says
  what to do.
