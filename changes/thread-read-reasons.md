### Fixed

- When `drive-pr` cannot read a review thread, its message now says why:
  GitHub's own GraphQL error text, a thread with more comments than one page
  holds, a malformed comment, or a thread of another repository. Before, the
  reason was dropped, and an answer that carried GraphQL errors was taken for a
  thread of another repository. A thread that did not read is still never acted
  on.
