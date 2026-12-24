---
release: minor
---

### Added

- An agent that posts review findings under a person's GitHub login can now
  close them. `/jig:resolve-review-comments` has a new `open-thread` script that
  opens a thread with the agent's signed marker, and `reply-to-thread` takes
  `--fix-commit` and `--failing-test` to answer it. `resolve-thread` resolves
  such a thread only when every comment that login wrote in it is marked, and
  the commit is on the pull request, came after the finding and changes the
  named test. A thread a person wrote in, a copied or edited marker, and an
  answer without that proof are still refused.
