---
release: minor
---

`/jig:plan-epic` orders an epic's sub-issues and keeps that order current, on GitHub Issues, Linear and Jira alike.

### Added

- The `plan-epic` skill. It reads an epic and its children through the tracker interface, finds what is wrong (cycles, stale or reversed blockers, missing sizes, a plan out of date), records each real dependency as the tracker's own `blocks` relation (a conflict between two children stays in the plan and its block, never a relation), derives priorities from one rule, and writes the epic's plan section with the `execution-plan-v1` block that `/jig:do-item` and the dispatcher read. Plans are parallel by default: an edge is written only for a real dependency or a severe overlap. Run again when the epic's shape moves, it applies the mechanical changes on its own and asks one approval, as a digest of the rows shown, for closures, priority changes and dropped blockers. `sweep` ranks every open epic of the tracker's scope by plan health without writing. See the [plan-epic README](../plugin/skills/plan-epic/README.md). **Consumer action:** advised at instructions. A repository that kept its own copy of the planner deletes it and points its instructions, and anything that reads the planner's exit codes, at `/jig:plan-epic`.
- The `plan_epic.ops_check_command` setting: a command, run without a shell with a child's key as its one argument, that prints `{"complete": true|false, "evidence": "..."}` for a child waiting on an operator step. Only a complete answer with evidence lets the planner propose closing that child; without the command it never does. The `plan_epic.max_plan_age_days` setting (default 30) sets the age after which `lint` calls a plan old. See [CONFIGURATION.md](../plugin/CONFIGURATION.md). **Consumer action:** none.
- The audit gains the `M9/epic-plan-kept-current` criterion (`since: next`): it observes whether a repository's epics keep an execution plan the tracker holds — real dependencies as native relations, the plan block in the epic's description re-worked when the epic's shape moves — and a re-audit reports it as added since the prior audit, not as a regression. **Consumer action:** none.
- The execution-plan format module now holds the writer beside the reader, and the writer refuses a plan the reader would refuse. **Consumer action:** none.

### Changed

- `/jig:do-item` and `tracker.ts sync-plan-blocks` leave a plan that carries the planner's stamp alone: the pickup runs `/jig:plan-epic` on such an epic, so a relation a person removed is not written back from the block. `sync-plan-blocks` still writes the dependency edges of a plan the planner did not write. **Consumer action:** none.
