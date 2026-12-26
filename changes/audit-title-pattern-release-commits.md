---
release: patch
---

### Fixed

- `pull_requests.title_pattern` fit checks in `/jig:audit` and Conventional Commits inference (`inferTitleFormat`) no longer count automated release commits (`chore(release): <version>`) or changelog Unreleased commits (`docs(changelog): write <n> change note(s) under Unreleased`) against recent pull-request title shares.
