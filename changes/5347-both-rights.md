---
release:
  hub: patch
---

### Changed

- **Retry, hold, release and stop ask for both rights in the hub:** to read the
  work of the repository (`work.read`) and to act on it (`work.operate`), as
  starting work, publishing and answering a question already did. This holds on
  the dashboard, with a token, for an agent and in a chat. Who has both rights
  notices nothing, and requests already recorded stay. A person or token with
  `work.operate` alone is now refused: add `work.read` to the grant, or issue
  the token with both.

### Fixed

- The dashboard offers retry, hold, release and stop only in the repositories
  where the person may both read and act. Before, a right to act in one
  repository showed the buttons in every repository the person could read.
- A repeated chat press gets its earlier answer only while the person still has
  both rights in the repository.
- A request from a chat counts only the rights that a person's groups give in
  the repository of the work. Before, a right to act in one repository also
  counted in another that the person could only read.
