---
release: patch
---

### Fixed

- Read large changelogs in the branch check, release tag planner and status report, and report Git read failures with their diagnostics.
- Clear the caller's pathspec settings (`GIT_LITERAL_PATHSPECS` and its kin) around the revision lookups, so an environment that exports them no longer reads the base's changelog configuration as missing.
