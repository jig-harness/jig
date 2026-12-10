---
release: patch
---

### Fixed

- `drive-pr`'s fleet-health run no longer spends several hundred GitHub REST
  requests on pull requests it already read. Where the hub holds no usable
  copy, it reads each pull request's reviews, comments, changed files and
  body as conditional requests, kept in `fleet-health/` under the GitHub
  cache directory (`JIG_GH_CACHE_DIR`), so a run over a window an earlier
  run covered is answered `304 Not Modified` for every unchanged page,
  which costs no primary rate limit. A pull request's body is now read
  over REST rather than GraphQL.
