---
release: minor
---

### Added

- `pull_requests.publish.protected_paths` in `.config/jig.yaml` (repository-only,
  optional): lists extra path globs that ask for the host owner's approval before
  the hosted Hub's publisher pushes a branch or opens a draft pull request.
  **Consumer action:** none.

### Changed

- The hosted Hub's publisher no longer reads `pull_requests.merge.protected_paths`
  to decide whether to ask before publishing a draft pull request. Publishing now
  waits only for files that can act or change a gate on a push alone (`.github/**`,
  `.config/**`, any `CODEOWNERS`, any `hooks/`, `.githooks/`, `.husky/` or
  `.lefthook/` directory, `lefthook.{yml,yaml}`/`.lefthook.{yml,yaml}`,
  `.pre-commit-config.yaml`, any `action.yml` or `action.yaml`, `.gitmodules`,
  and any symbolic link or submodule) plus `pull_requests.publish.protected_paths` when set on the
  base branch (absent means the fixed list alone; a missing, unreadable or
  malformed `.config/jig.yaml` still protects every changed file).
  `pull_requests.merge.protected_paths` continues to guard merges unchanged.
  **Consumer action:** none.
