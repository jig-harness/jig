---
release:
  hub: patch
---

### Added

- The dashboard's menu of epics finds an epic by name, ID or repository, or by
  the ID of an issue in it. Each epic shows its repository, ID, priority and,
  on a wide page, how much of it is done. The `e` key opens the menu.
- Epic progress says which repository, ID and priority the epic has, and leads
  to it. The details of an issue or pull request lead to its epic.

### Changed

- The dashboard marks each repository with a sign of its own beside its name.
  Lists leave out the owner, which stays on hover and for screen readers.
