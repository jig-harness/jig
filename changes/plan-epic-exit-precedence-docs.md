---
release:
  plugin: patch
---

### Fixed

- [`plan-epic` `SKILL.md`](../plugin/skills/plan-epic/SKILL.md) now documents
  that `apply` exit code `15` (render read-back mismatch) takes precedence over
  exit code `14` (audit-comment failure), along with other stop errors and
  residue: the audit-comment failure warning is still printed, and `14` is
  returned only when no stop error or residue occurred. **Consumer action:**
  none.
