---
release: patch
---

### Fixed

- Checking whether a comment's author may write to the repository no longer
  asks GitHub again for every read. A permission GitHub answered is kept for
  15 minutes under the credential, the repository and the login, beside the
  forge cache (`~/.cache/jig/gh-cache/permissions`, off with
  `JIG_GH_CACHE=off`), and reused by every read and dispatcher tick in that
  window; an unreadable answer is never kept, and neither is one read over
  `JIG_GITHUB_GRAPHQL_URL`. A GitHub App's `[bot]` login is
  read as no writer without a request, unless it is the signed-in account.
  A busy repository's tick no longer spends its forge allowance re-reading
  the same authors' permissions.
