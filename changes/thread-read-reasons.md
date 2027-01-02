---
release:
  harness: patch
---

### Fixed

- When `drive-pr` cannot read a review thread, its message now says why:
  GitHub's own GraphQL error text, a thread with more comments than one page
  holds, a malformed comment, or a thread of another repository. Before, the
  reason was dropped, and an answer that carried GraphQL errors was taken for a
  thread of another repository. A thread that did not read is still never acted
  on.
- The re-arm and the provisional-decision sweep also say why the pull
  request's conversation did not read, and the re-arm names the reason for
  each parked item it could not read in full: an unknown park time, or an
  answer whose author could not be verified as a repository writer.
