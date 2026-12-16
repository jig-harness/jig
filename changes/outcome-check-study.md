### Added

- [M6](../modules/M6-feature-delivery-pipeline/README.md#where-the-delivery-goal-enters)
  says where a delivery goal and its owner enter delivery: the PRD names
  the intended effect and expected direction, the architecture fixes the
  scope, and the owner is named at shaping before the pull request opens.
  The PRD template's success metrics gain an owner column.
- [M7](../modules/M7-pr-lifecycle-review/README.md) distinguishes live
  verification from a later outcome measurement: live verification reports
  what the deployed environment did at the merge, while a delivery goal is
  read over its comparison window after delivery closes. Handing the goal
  once to the Procedures outcome record is proposed, not built. The
  post-merge template and the delivery lifecycle say the same.
- [M11](../modules/M11-process-observability/README.md) stays focused on
  delivery metrics and leaves a product outcome check to the Procedures
  outcome record.
- The [outcome check study](../design/outcome-check-study.md) designs the
  handoff from shaping through post-merge follow-up to an independent
  outcome check: capture before the intervention, one link to the outcome
  record, comparable windows through overlap-aware admission, a repeat
  observation reopening a finding without a fix, a historical replay that
  settles no live obligation, and a reviewer's retain, revisit or revert
  recommendation with no automatic reversal. An experimental, read-only
  tool ([tools/outcome-check/](../tools/outcome-check/README.md)) simulates
  the link and checks
  one handoff record and demonstrates the cases. The glossary defines a
  delivery goal and an outcome check.
