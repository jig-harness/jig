---
release: patch
---

### Added

- `jig dispatch dashboard --snapshot <file>` writes the dashboard's snapshot of the state database, for a dashboard that cannot read the host's own: the whole schema and the rows of the tables the page reads (and of the database's meta row and migration history), read in one transaction and renamed into place. Written owner-only, and never over the state database, nor over the files SQLite keeps beside it while the dispatcher uses them. On a host whose database held 348 MiB, the snapshot holds 150 MiB.

### Fixed

- A dashboard serving a snapshot of the state database no longer needs a private copy of it. Started through `serveDashboard` with `snapshot: true`, it reads the snapshot in place, read-only (from read-only storage too), and reads a newer one renamed over it on its next request. Its memory no longer grows with the database: served from a 515 MiB snapshot it answered every view within a 256 MiB memory limit. The plugin's README says what the dashboard needs and where to keep the snapshot.
