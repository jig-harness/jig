---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- A person who uses another GitHub login for some repository owners can merge
  from the dashboard for all of them. The scope file of `allow` takes
  `forgeLogins`, one login for each owner, in place of `forgeLogin`, which
  keeps working. Before each merge the publisher checks the login for the
  repository's owner
  ([setup](../packages/hub/README.md#let-a-viewer-in)).
