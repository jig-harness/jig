---
release: patch
---

### Fixed

- `pull_requests.title_pattern` fit checks in `/jig:audit` and Conventional Commits inference (`detectTitleFormat`) now share one history reader that excludes only commits verified against the repository's configured `changelog:` release step: exact release-step subject (`chore(release): <x.y.z>`, with optional ` (#<n>)` only in `pull-request` mode, or `docs(changelog): write <n> change note(s) under Unreleased` when `unreleased` writes directly), release-only changed files (changelog, resolved version files, deleted change notes, configured consumer-actions record, and configured placeholder files whose diff is solely the placeholder replacement), a single-step SemVer bump with no other edits to version files, and the matching new top changelog heading. Commits without `changelog.file` configured, commits carrying only tags or unverified diffs, and commits at a shallow boundary stay in the sample as ordinary, with a shallow-boundary note reported once.
