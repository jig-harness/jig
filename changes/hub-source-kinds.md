### Changed

- The Hub, its dispatcher and Relay tell an issue's tracker by the kind its
  source ID names, no longer as "GitHub, else Linear". A host refuses an issue
  of a source it has no tracker for with the reason "Unsupported source".
  Nothing changes for GitHub and Linear.
- The Hub's lease on a tracker issue names the source instance as well as the
  workspace and the issue, so two sources with the same IDs never block each
  other. Leases and offers stored before the update keep counting.
