---
release:
  harness: patch
---

### Changed

- The dispatcher tells an issue's tracker by the kind its source ID names, no
  longer as "GitHub, else Linear", and refuses an issue of a source it has no
  tracker for with the reason "Unsupported source".
- A Linear `organizationId` with a dot is refused in the dispatcher's publisher
  configuration. Linear's own IDs are UUIDs, so only a made-up one must be
  corrected before the update.
