---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- A Hub can [coordinate a rolling upgrade](../packages/hub/README.md#rolling-upgrades):
  the administrator brings signed release files and moves the Hub and its hosts
  one after the other, and only packages that were tested together get work. It
  is off until `rollout` in the Hub's configuration names a release key.

### Changed

- **Upgrading a Hub:** the first `provision` of this release moves the database
  to schema 8, which the release before it cannot open. Until you use a rollout,
  `provision <configuration> --schema 7`
  [gives it back](../packages/hub/README.md#go-back-to-the-release-before-schema-8).
