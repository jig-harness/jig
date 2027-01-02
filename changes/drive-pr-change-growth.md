---
release:
  plugin: minor
  harness: minor
---

### Added

- `drive-pr`'s gate report now measures a change's growth after review
  begins: the authored changed lines and files at the round's head against
  the head at which the pull request became ready for review, by the size
  budget's counting rule, with test lines reported apart and base merges and
  conflict-repair rounds adding no growth. The report carries the figures as
  `growth` and an advisory `growthEscalationDue` signal, like
  `structuralEscalationDue`: it raises when grown non-test lines cross the
  configured ratio and floor after the configured rounds, and it changes no
  drive state and no exit code. The pass steps back before patching as
  [the growth advisory](../plugin/skills/drive-pr/references/round-triage.md#the-growth-advisory)
  describes. The settings are `drive.growth_rounds`, `drive.growth_ratio`
  and `drive.growth_floor_lines`. **Consumer action:** none.
- `pull_requests.size_budget` is rechecked each counting round and at the
  convergence boundary. Where a budget is set and the head has crossed it
  since the pull request opened, the report carries `sizeBudget` and the pass
  either brings the change back under the budget or parks the framed scope
  decision with `drive-state park-budget` (under `scope`, falling back to
  `human-decision` when custom `autonomy.park_classes` omits `scope`), which
  blocks live work until answered and persists what the person authorized.
  Without a budget nothing changes. **Consumer action:** none.
- New `growth-replay` command prints the distribution of growth over a
  window of merged pull requests with cohort window, cap metadata,
  denominators and coverage, and how growth relates to rounds spent and to
  post-merge repair. A park on growth alone stays future until its result is
  read. **Consumer action:** none.
