---
release:
  harness: patch
  hub: patch
---

### Fixed

- Work orders now include the exact `git diff --cached --binary <commit> --` command with the starting commit hash (the pull request's head for repair rounds) and check patch applicability before the run ends—both in `jig check-handin` while the agent runs and in the harness's hand-in correction pass—so a patch made against the wrong base is caught and reported with the commit it must target instead of spending an attempt at publication.
- When a GitHub App installation lacks the `workflows` write permission (checked locally from the `<token>.permissions` metadata written by `renew-tokens` or from cached OAuth scopes, at zero extra GitHub requests per run), code-changing work orders warn the agent that `.github/workflows/` changes cannot be delivered and the publisher refuses any workflow-file change before attempting a push, naming the file, the missing right, and how to apply and push the kept patch from `unpublished/<lease>` by hand.
