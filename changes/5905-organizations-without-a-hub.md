---
release: minor
---

### Changed

- `jig` also works in an organization without a hub and in another person's
  repository. Where GitHub shows no registry for the owner, your entry for that
  owner under `ownersWithoutRegistry` in `~/.jig/harness/registries.json` now
  decides, as it already did for your own account. Working on your fork of
  somebody else's repository needs an entry for both owners. A GitHub App's token
  is still refused.

### Security

- An entry under `ownersWithoutRegistry` states that **nobody runs a hub for this
  owner**, so ask the owner first. `jig` cannot check it: GitHub also answers "not
  found" for a private registry that your token may not see. If a hub does work
  there, your run and the hub can work the same issue and push over each other.
  A registry that GitHub shows, a record that says `managed` and one of the
  newest 100 open pull requests that a hub opened from a branch of the repository
  itself are still refused, whatever the entry says
  ([how it works](../packages/README.md#without-a-hub)). **Consumer action:**
  none.
