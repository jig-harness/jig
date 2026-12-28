---
release: patch
---

### Fixed

- The offline `/jig:audit` configuration check (`config-fit`) now warns on
  configured role labels (`issue_tracker.labels.{epic,hitl,manual_ops,followup,bug,extractable_tails}`,
  legacy `review.taxonomy.{epic_label,provenance_label}`, and
  `issue_tracker.types.*`) carrying an undeclared prefix (such as `bogus:bug`),
  a prefix from another family, surrounding whitespace, or an empty or
  malformed flag facet (such as `hitl:`). Declared labels, full-prefix
  `<flag>:<facet>` and `<group>:<label>` forms, and labels resolved by the
  tracker's facet stores (`type:<type>`, configured type, size, and priority
  label stores, GitHub `priority_labels`, and Jira `field_labels` stores,
  matched case-insensitively and trimmed as the tracker resolves them, unless a
  taxonomy category claims that prefix) stay accepted; `batch_sizes` continues
  to check declared group labels directly. Duplicate taxonomy group IDs report
  the taxonomy as unchecked, and the warning-only exit status remains `0`.
