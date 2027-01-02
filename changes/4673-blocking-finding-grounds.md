---
release:
  plugin: minor
  harness: minor
---

Triage now records the four grounds a blocking finding must show, beside
the severity it read, without changing any outcome or verdict.

### Added

- M7 states the four finding grounds (where, what, when, so what), the
  question and one-way-door rules in its README and its copyable lifecycle
  template, and the glossary terms
  ([M7](../modules/M7-pr-lifecycle-review/README.md),
  [glossary](../GLOSSARY.md)).
- The round record holds the grounds reading for every severe (`high` or
  `blocker`) finding, and the triaging pass records its reading beside the
  severity in the drive's ladder verdicts, for
  a finding it did not accept through `drive-state record-grounds`
  ([triage rubric](../plugin/skills/resolve-review-comments/references/triage-rubric.md#finding-grounds)).
- The loop-economy report prints the grounded share per reviewer with
  denominators, unreadable counted apart, and a declared simulation of the
  ladder's answer had ungrounded severe claims been read one severity lower,
  over inline review threads and summary-only findings; the churn brake is not
  simulated
  ([loop cost](../plugin/skills/drive-pr/references/loop-cost.md)).
- The reviewer mapping table carries a finding-grounds column saying whether
  each reviewer emits the grounds as fields or the pass judges them from
  prose ([M7 mappings](../modules/M7-pr-lifecycle-review/mappings.md#review-bots--harness-the-tool-registry)).
- `/jig:audit` scores the written rule at M7's Standard level, for any review
  process; Jig's own records and reports are optional evidence
  ([M7 criteria](../plugin/skills/audit/criteria/M7-pr-lifecycle-review.yaml)).
