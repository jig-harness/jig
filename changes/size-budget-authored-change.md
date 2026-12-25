---
release: minor
---

### Added

- `pull_requests.size_ranges` maps each issue size to its expected authored
  changed lines, drawn from the repository's own merged history. Filing and
  planning warn before code is written when an item's size implies a pull
  request over `pull_requests.size_budget`.
- `do-item size-distribution` prints a window of merged pull requests'
  authored size by issue size and kind of work with the share over a budget,
  and suggests `size_ranges`; `do-item size-check` checks one issue size.

### Changed

- **Breaking:** `pull_requests.size_budget` counts authored change: paths the
  repository declares derived or generated, lock files and vendored paths are
  left out and named beside the size, and a pure rename counts only its changed
  lines. A drive's size recheck, its `park-budget` check and its growth figures
  count the same way, by the paths the base commit declares. When those
  exclusions cannot be read in full, including a malformed section, a
  configured size budget withholds convergence. `park-budget` refuses a count
  it cannot verify, also when a commit is missing from the checkout. An
  accepted oversize must name a reason class from the closed list (mechanical
  rewrite, generated output outside the declared paths, indivisible change)
  beside its free-text reason, readable from the pull request.
  **Consumer action:** required at instructions. Update callers and
  runbooks that pass `--accept-oversize <reason>` to supply a closed-list
  reason class via `--accept-oversize "<class>: <reason>"` or
  `--accept-oversize-class <class>`. **Detect:** `text:--accept-oversize`.
