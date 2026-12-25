---
release: patch
---

### Added

- The audit's configuration check warns when a repository sets
  `pull_requests.merge.mode`, `pull_requests.merge.identity.app_id`,
  `pull_requests.merge.identity.installation_id` or
  `pull_requests.merge.classes`. The hosted Hub does not read them yet — they
  belong to `main`'s delegated-merge policy — so before, they were silently
  ignored. **Consumer action:** none.

### Fixed

- The configuration reference and the audit's configuration schema now document
  `pull_requests.merge.when_ready` (repository-only, default `false`) with the
  hosted Hub as its reader on the base branch, and name the hosted Hub as the
  reader of `pull_requests.merge.check` and
  `pull_requests.merge.protected_paths` and the publisher as the reader of
  `pull_requests.merge.method`.
