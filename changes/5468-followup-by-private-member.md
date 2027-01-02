---
release:
  harness: patch
  hub: patch
---

### Fixed

- A follow-up that somebody recorded by hand on a merged pull request counts as
  made when GitHub says that the comment's author can write to the repository.
  The Hub and its hosts ask for that permission instead of trusting the stated
  association, which can hide a private organization member and can name a member
  who may only read. While GitHub does not answer, nothing counts and nothing is
  written, and the pull request is read again later.
