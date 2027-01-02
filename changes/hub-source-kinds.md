---
release:
  hub: minor
breaks_older_readers: true
---

### Changed

- The Hub and Relay tell an issue's tracker by the kind its source ID names, no
  longer as "GitHub, else Linear". GitHub and Linear issues go through as before.
- A Linear `organizationId` with a dot is refused in the Hub's configuration.
  Linear's own IDs are UUIDs, so only a made-up one must be corrected before
  the update.
- The Hub reads claim keys of tracker issues with and without the source
  instance, and stores them without it as before, so an earlier release can
  still open its database and recovery log. Set
  `"sourceInstanceClaimKeys": true` in the Hub configuration to store the
  source instance too, so two sources with the same IDs never block each other.
  Turn it on only when the release you may return to reads both keys: turning it
  off again does not change the keys already stored. A Hub with two sources of
  one kind does not start without it.
