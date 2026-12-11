---
release: patch
---

### Fixed

- `jig dispatch` takes a Codex account's usage reading only from rollouts its own login created: the login a rollout's `session_meta` record names must be the one the account's `auth.json` signs in as. Two accounts whose `sessions` resolve to one directory no longer show each other's usage, so a shared account's reserve is judged on its own login. An account whose line reports its usage — a shared account, or one with a reserve — whose own login has no reading there, whose rollouts name no creating login, or whose `auth.json` cannot be read is unread, held at its reserve, and the line says why ([configuration reference](../plugin/CONFIGURATION.md)).
