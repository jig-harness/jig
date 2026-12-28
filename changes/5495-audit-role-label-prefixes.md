---
release: patch
---

### Fixed

- The offline `/jig:audit` configuration check (`config-fit`) now warns on
  configured tracker role labels and `issue_tracker.types` labels that carry an
  undeclared prefix (such as `bogus:bug`), a prefix from another family, or an
  empty or malformed flag facet (such as `hitl:`). Declared labels, valid
  `<flag>:<facet>` forms, `type:<type>`, and `<group>:<label>` forms stay
  accepted, and the warning-only exit status remains `0`.
