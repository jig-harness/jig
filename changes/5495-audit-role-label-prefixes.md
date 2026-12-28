---
release: patch
---

### Fixed

- The offline `/jig:audit` configuration check (`config-fit`) now warns on
  configured role labels
  (`issue_tracker.labels.{epic,hitl,manual_ops,followup,bug,extractable_tails}`,
  legacy `review.taxonomy.{epic_label,provenance_label}`, and
  `issue_tracker.types.*`) that previously passed only by prefix/suffix
  matching when either:
  (a) nothing but whitespace follows the last colon (such as `hitl:`,
  `hitl: `, or `hitl::`) and the label is not written as a whole elsewhere in
  the settings, or
  (b) the label passed only because the part after the first colon is a
  defined taxonomy label and its trimmed, case-folded prefix is unknown (not
  a declared flag, group, category, built-in facet name `type`/`priority`/`size`,
  or prefix before a colon anywhere in the taxonomy or the rest of
  `issue_tracker`).
  Every warning previously emitted on `main` is preserved unchanged, and the
  warning-only exit status remains `0`.
  The unknown-prefix check (b) is intentionally silent whenever prefixes can
  arise outside the literal text (Jira `field_labels`, any facet `store: field`,
  Jira's native `type` fallback, or an unreadable `issue_tracker` section),
  and the check does not report cross-family labels using a known prefix
  (such as `type:epic` or `size:bug`), non-empty flag facets containing spaces
  or extra colons (such as `hitl: legal` or `hitl:legal:eu`), or prefixes
  that appear in `issue_tracker.types` itself; `batch_sizes` continues to
  check declared group labels directly.
