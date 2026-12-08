---
release: patch
---

### Fixed

- The hub's hourly sweep no longer reports unchanged work as changed on an active repository, so its `sweep-drift` health stops reading red there. A pull request's thread inventory now leaves out what GitHub embeds of its repositories (`pushed_at`, `open_issues_count`, `size`), so a push or an issue elsewhere in the repository no longer re-reads its review threads through GraphQL; and a repository whose merges did not change keeps its `mergesSince` instead of moving it with the clock, still covering every merge since that start. **Consumer action:** none.
