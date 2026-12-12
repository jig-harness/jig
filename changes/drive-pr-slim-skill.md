---
release: patch
---

### Changed

- `drive-pr`'s `SKILL.md` now holds only the operative loop: the pass role,
  the entry decision, the arm, the driver pass's rules, the end-state table
  and each round step's command and decisions. Its body comes in under
  24,000 bytes, so a harness that loads only the start of a long skill still
  sees the whole loop. Each step's full text, rationale and recovery detail
  moved unchanged into new files under
  [`references/`](../plugin/skills/drive-pr/references/), one link from the
  step that needs them. The protocol itself is unchanged.
