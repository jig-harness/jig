---
release: patch
---

### Fixed

- `pull_requests.title_pattern` fit checks in `/jig:audit` and Conventional Commits inference (`detectTitleFormat`) exclude `chore(release): <version>` commits from recent pull-request title shares only when history provides evidence beyond the subject: a release tag on the commit (`<tag_prefix><semver>`, default `v?<semver>`), or a diff that changes both a configured or root version file and the changelog with no other substantive files. Commits without that evidence, or whose file evidence cannot be read across a shallow boundary, still count as ordinary, and `/jig:audit` reports a shallow-boundary fallback once.
