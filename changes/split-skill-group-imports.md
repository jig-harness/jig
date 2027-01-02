---
unreleased: "internal code reorganization and repository gate scripts/check-skill-groups.ts, no user-facing behavior changed"
---

### Changed

- Code that several skills used now lives in `plugin/shared/`, one folder per
  area (the tracker adapters, the pickup and drive libraries, the change-note
  tools, the follow-up arms, the label taxonomy, the change-area readers, the
  conflict tools, the review-thread tools, the review lenses and the
  reflection journal), so no skill's scripts import another group's scripts.
  Every skill command keeps its path and its behaviour; the commands that
  other skills also call in process are now thin entries over the shared code.
- A new check, `scripts/check-skill-groups.ts`, runs with the gates and fails
  when a skill's scripts import another move group's files, when shared code,
  `jig gc` or `jig budget` import any file of a skill, when a skill is listed
  in two groups, or when a skill with `scripts/` is unnamed. The import reader
  it shares with the retiring-boundary check resolves relative paths as Bun's
  local module resolver does (an explicit `.js` finds its `.ts` target, and an
  extensionless path tries `.tsx` first) and refuses a linked directory. The
  gates share one import graph per run, so one run parses the sources once.
