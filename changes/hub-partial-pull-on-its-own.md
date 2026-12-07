---
release: patch
---

### Fixed

- An enrolled dispatcher tick no longer reads a whole repository's open pull
  requests on the forge because the hub's copy holds one of them only in part
  or out of date (its checks or threads past a page of the query, a read held
  at its limits, a mergeability read for an earlier head). Such a pull request
  is read on its own on the forge, with its comments, and the rest come from
  the copy, up to the same five pull requests as those without a copy inside
  their bound; past five together, the whole repository is read on the forge
  as before. The receipt's `hubNotServed` names each one.
- The hub's copy of a pull request is no longer refused for its checks because
  a check or status kept for an earlier head lacks its link or suite: only the
  current head's are read. A check or status the copy holds that does not read
  at all is now reported as `malformed` rather than as a copy held in part.
