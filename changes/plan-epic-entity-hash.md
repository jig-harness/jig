---
release: patch
---

### Fixed

- `/plan-epic` no longer reports a freshly rendered plan as hand-edited, and `apply` no longer ends with a residue, when a step-table lane name, child title or blocker reason contains `&`, `<` or `>`. The planner writes those characters as entities in the step table and a tracker may save them decoded, so the render hash now reads both forms alike. A real edit to the section is still detected, and so is a tracker saving a `|` decoded, which splits the row and cannot be read back.
