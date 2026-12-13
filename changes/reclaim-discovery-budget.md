---
release: minor
---

### Changed

- Marked the explicit-only `audit`, `capacity`, `design-brief-builder`, `orchestrate`, `plan-epic`, and `review-reflections` skills with `disable-model-invocation: true` (removing redundant `user-invocable: true` on `design-brief-builder`) so they stay invocable by `/jig:<name>` and routable via `/jig:jig` without consuming the always-loaded session discovery listing. This is Claude Code frontmatter only; Codex keeps its own control. **Consumer action:** advised at instructions. Claude Code no longer selects these skills on its own, so invoke them explicitly with `/jig:<name>`.
- Tightened always-loaded discovery descriptions across shipped plugin skills and the `review-arbiter` agent (cutting the aggregate skill listing from 7,688 to 4,110 characters and `review-arbiter` from 447 to 180 characters) and added explicit negative triggers to `descar`, `promote-memory`, and `work-batch`. **Consumer action:** none.
