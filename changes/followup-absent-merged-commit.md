---
release: patch
---

### Fixed

- A follow-up no longer waits indefinitely on a workspace whose branch name or Orca link matches a merged pull request when the clone never fetched that pull request's commit: a clone with its whole history (not shallow, not partial) that lacks the commit rules the workspace out, so the follow-up opens its own. A shallow or partial clone, or a check that times out or cannot read the repository, still reads as unverifiable, and the report names which of these kept it so. Ruling a workspace out also needs every commit in its history to read, so a damaged object store never passes for a missing commit.
