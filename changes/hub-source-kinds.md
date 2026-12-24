### Changed

- The Hub, its dispatcher and Relay tell an issue's tracker by the kind its
  source ID names, no longer as "GitHub, else Linear". A host refuses an issue
  of a source it has no tracker for with the reason "Unsupported source".
  GitHub and Linear issues go through as before.
- A Linear `organizationId` with a dot is refused in the configuration of the
  Hub and of the dispatcher's publisher. Linear's own IDs are UUIDs, so only a
  made-up one must be corrected before the update.
- The Hub reads claim keys of tracker issues with and without the source
  instance, and stores them without it as before, so an earlier release can
  still open its database and recovery log. Set
  `"sourceInstanceClaimKeys": true` in the Hub configuration to store the
  source instance too, so two sources with the same IDs never block each other.
  Turn it on only when the release you may return to reads both keys: turning it
  off again does not change the keys already stored. A Hub with two sources of
  one kind does not start without it.
