---
release: patch
---

### Fixed

- The offline `/jig:audit` configuration check (`config-fit`) now warns on
  configured role labels (`issue_tracker.labels.{epic,hitl,manual_ops,followup,bug,extractable_tails}`,
  legacy `review.taxonomy.{epic_label,provenance_label}`, and
  `issue_tracker.types.*`) that carry an undeclared prefix (such as
  `bogus:bug`), a prefix from another family, or an empty or malformed flag
  facet (such as `hitl:`). Declared labels, valid `<flag>:<facet>` forms,
  `type:<type>`, `<group>:<label>`, and type labels declared by a `store: label`
  entry under `issue_tracker.facets.type` stay accepted (matched
  case-sensitively, as `batch_sizes` continues to check declared group labels
  directly). Duplicate taxonomy group IDs now report the taxonomy as unchecked,
  and the warning-only exit status remains `0`.
