---
release:
  plugin: minor
  harness: minor
---

### Added

- An agent that posts review findings under a person's GitHub login can now
  close them. `/jig:resolve-review-comments` has a new `open-thread` script that
  opens a thread, and `reply-to-thread` takes `--fix-commit` and
  `--failing-test` to answer it. Both leave a receipt for each comment on the
  machine. `resolve-thread` resolves such a thread only when the receipts cover
  every comment that login wrote in it, and the last one names a commit that is
  on the pull request, follows the finding and changes the named test. A thread
  a person wrote in, a copied marker, an edited comment and an answer without
  that proof are still refused.
