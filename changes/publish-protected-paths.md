---
release:
  plugin: minor
  harness: minor
---

### Added

- `pull_requests.publish.protected_paths` in `.config/jig.yaml` (repository-only,
  optional): lists extra path globs that ask for the host owner's approval before
  the hosted Hub's publisher pushes a branch or opens a draft pull request.
  **Consumer action:** none.

### Changed

- The hosted Hub's publisher no longer reads `pull_requests.merge.protected_paths`
  to decide whether to ask before publishing a draft pull request. Publishing now
  waits only for its fixed approval list — automation and forge files that can
  act or alter gates on a push or checkout (`.github/**`, `.config/**`, any
  `CODEOWNERS`, any `action.yml` or `action.yaml`, `.gitmodules`, and any
  symbolic link or submodule) plus checked-in hook paths (any `hooks/`,
  `.githooks/`, `.husky/` or `.lefthook/` directory, Lefthook's configuration
  files, and `.pre-commit-config.yaml`) and the settings from which an agent runs
  commands when it opens the checkout (`.claude/settings.json`,
  `.claude/settings.local.json`, `.codex/config.toml`, `.codex/hooks.json` and
  `.mcp.json`, in any directory) —
  plus `pull_requests.publish.protected_paths` when set on the base branch
  (absent means the fixed list alone; a missing, symlinked, unreadable or
  malformed `.config/jig.yaml` still protects every changed file).
  `pull_requests.merge.protected_paths` continues to guard merges unchanged.
  **Consumer action:** advised at configuration. Before upgrading, copy any
  `pull_requests.merge.protected_paths` entries or workflow-invoked scripts that
  should still require publish approval into
  `pull_requests.publish.protected_paths` on each base branch. An older Jig
  refuses `pull_requests.publish`, so upgrade every Jig that reads the branch
  before the key lands there.
  **Detect:** `config:pull_requests.merge.protected_paths`.
