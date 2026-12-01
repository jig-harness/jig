---
release: minor
---

### Added

- `jig:ready` is the merge signal: where the pull request state labels are
  on (`dispatch.labels.enabled`), the dispatcher's tick grants it from facts
  read on a pull request's head, whatever route finished it (a converged
  drive, or work finished by hand): no conflict, every required check green,
  no unresolved review thread, no park or need waiting on a person, not a
  draft, the named reviewer app's check on the head neither missing nor
  failed, and no drive running. It is exactly the dispatch board's Ready to
  merge, which `jig ask` and the merge-ready announcement read too, and the
  board's cards name the route. It is withdrawn when a fact stops holding (a
  push, a conflict, a failed required check, a new thread or park, a return
  to draft), never because the pull request only fell behind its base.
  `jig:converged` is unchanged and still means only that the drive
  converged; a pull request a drive finished carries both
  ([labels chapter](../plugin/protocol/pr-labels.md#readiness-label),
  [ADR-0029](../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)).
  **Consumer action:** advised at instructions. Merge from `jig:ready` rather
  than `jig:converged`; a repository that copied drive-pr's optional
  `state-labels.yml` workflow copies it again, so a push removes `jig:ready`
  before the next tick. **Detect:** `file:.github/workflows/state-labels.yml`,
  `text:jig:converged`.

### Changed

- A person's `jig:hold` label means only "don't drive": it no longer keeps a
  pull request out of the board's Ready to merge, and the card shows it as a
  fact. On a held pull request the tick adds no `jig:stale` and no
  `jig:driving` that no live drive backs, and granting `jig:ready` removes
  `jig:parked`, `jig:stale` and `jig:driving`. **Consumer action:** none.
- A drive the dispatcher re-arms is labelled `jig:stale` (the dispatcher
  re-drives or re-arms it), never `jig:driving`, which a live drive alone
  backs. `jig:converged` turns blue; green is `jig:ready`'s alone, and
  `jig dispatch labels --yes` updates the colors. **Consumer action:** none.
- A failing check that is not required no longer keeps a pull request out of
  Ready to merge where the forge lets it merge (`UNSTABLE`), and
  `ci.required_checks`, where it is set, decides which checks are required
  there as it does for the drive. **Consumer action:** none.
