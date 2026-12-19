---
release: patch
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
  when one group of skills imports another group's scripts, or when shared
  code, `jig gc` or `jig budget` imports a skill's scripts.
