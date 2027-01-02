---
release:
  plugin: patch
  harness: patch
---

### Added

- The audit's configuration check warns when a repository sets
  `pull_requests.merge.mode`, `pull_requests.merge.identity.app_id`,
  `pull_requests.merge.identity.installation_id` or
  `pull_requests.merge.classes`. Nothing reads them since release v0.442.6's
  dispatcher, because delegated merge is not built on the hosted Hub, so they
  were silently ignored. **Consumer action:** advised at configuration. Remove
  these keys from `.config/jig.yaml` unless a host still runs v0.442.6.
- The same check reports an error for a `pull_requests.merge` value that leaves
  the hosted Hub or its publisher unable to merge from the dashboard: a `null`
  section, `method` or `protected_paths`, more than 200 protected globs, or a
  malformed glob. **Consumer action:** advised at configuration. Correct the value
  that the audit names in `.config/jig.yaml`.

### Fixed

- The configuration reference and the audit's configuration schema now document
  `pull_requests.merge.when_ready` (repository-only, default `false`) with the
  hosted Hub as its reader on the base branch, and name the hosted Hub as the
  reader of `pull_requests.merge.check` and
  `pull_requests.merge.protected_paths` and the publisher as the reader of
  `pull_requests.merge.method`.
