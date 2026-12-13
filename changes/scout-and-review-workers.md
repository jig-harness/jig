---
release: minor
---

### Added

- `/jig:do-item` runs its read-only scouts (a route's pre-flight scouts,
  the bug pattern pre-scout, the footprint scout and `/jig:do-item scout`)
  on the host's `jig worker` role `scout` where the host admits it, from
  self-contained briefs in one parallel read-only run. A refused or failing
  role, or a scout the worker does not answer, runs on the session's own
  subagents; a run that changes the repository's tree stops the pickup.
- `shared/worker-delegation.ts` decides whether a skill's read-only passes
  go to a worker role (`admit`, over `jig worker check`) and reads a
  finished `jig worker run` into the answers to read and the briefs to run
  natively (`settle`); a manifest that does not say the tree it read stayed
  clean runs every brief natively, and `settle` needs the run's briefs and
  role (`--role`, with `--model` for the model the caller resolved).

### Fixed

- A routine `/jig:review` now runs its lens and design reviewers on an
  admitted `review` worker role even when the repository's
  `routing.subagents.review_standard` resolves to a tier such as `standard`
  or a native model name that differs from the worker's model; before, such
  reviews always fell back to the session's own subagents. A high-risk
  review still uses `review-high-risk` only when the host configures it on
  the model the review resolved: a run may lease a slot from another of
  that role's accounts, so a pass whose brief ran on another model is
  never read and stays in the session.
