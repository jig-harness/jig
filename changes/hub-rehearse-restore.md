---
release:
  hub: minor
---

### Added

- `rehearse-restore <configuration> <database> <recovery log>` tells before a
  switch whether a Hub release can replay the recovery log that another release
  wrote onto a backup. It works on private copies, only reads the files
  you name, and prints the first entry that the release can't apply. Run it
  with the older release to know whether
  [a way back](../packages/hub/README.md#rehearse-a-way-back) exists.
- The release notes of a Hub release that moves the database's schema say "Way
  back after serving: yes" or "no".

### Fixed

- A Hub `restore` or `start` that meets a recovery entry it can't apply no
  longer stops at `invalid-database`: `hub.recovery-failure` also names the
  entry's `kind`, an event's `family`, and the `problem`, such as an unknown
  table or a column that the schema lacks. A value that the schema refuses now
  ends as `recovery-unsafe` instead of `recovery-unavailable`, since trying
  again can't help.
