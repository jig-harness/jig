---
release:
  plugin: patch
  harness: minor
  hub: patch
---

### Changed

- A drive works again in a repository whose tickets are in Linear or Jira, or on a
  GitHub project board. A push and a write to a pull request now need the proof
  that no hub manages the repository, and no longer fail because of the tracker's
  setting. A write to the tracker itself is still refused, and so is `jig run`. If
  a hub works your tracker but not the repository, `jig` doesn't notice it, and
  Linear can move a ticket by itself when a branch or a pull request names it. So
  don't push for a ticket that hub may pick up
  ([how it works](../packages/README.md#the-skills-scripts)). **Consumer action:**
  none.

### Security

- A script's change of a GitHub project board is now refused in every repository,
  as the documentation says: a `gh project` command that writes, and `gh pr` or
  `gh issue` with a project option. Before, it was sent where no board was
  configured. Reading a board still works.
- A script's write to GitHub is now refused when its address isn't written in its
  plain form or is on another host.
