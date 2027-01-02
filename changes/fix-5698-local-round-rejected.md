---
release:
  harness: patch
---

### Fixed

- Local review rounds (`drive-local` and `round-task.ts`) no longer refuse a round that has both a commit and a `rejected` reply (for example when the commit fixes a person's comment left open, repairs a failed check in a Hub review order, or updates a generated file); a `rejected` reply still always produces the `rejected` outcome, never `fixed`.
- When a local round task refuses a proposal after a commit, it leaves the checkout untouched and appends the staying commit's full id (`git show <full id>`), notes that the next start needs a clean checkout at the pull request's full head id, and warns to save local work including ignored files first because changing commits can overwrite them.
