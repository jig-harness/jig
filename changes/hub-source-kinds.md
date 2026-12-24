### Changed

- The Hub, its dispatcher and Relay tell an issue's tracker by the kind its
  source ID names, no longer as "GitHub, else Linear". A host refuses an issue
  of a source it has no tracker for with the reason "Unsupported source".
  GitHub and Linear issues go through as before.
- A Linear `organizationId` with a dot is refused in the configuration of the
  Hub and of the dispatcher's publisher. Linear's own IDs are UUIDs, so only a
  made-up one must be corrected before the update.
- The Hub's lease on a tracker issue names the source instance as well as the
  workspace and the issue, so two sources with the same IDs never block each
  other. Leases and offers stored before the update keep counting.
