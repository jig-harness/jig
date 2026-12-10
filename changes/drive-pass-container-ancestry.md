---
release: patch
---

### Fixed

- A review drive can continue when a same-user process with an unreadable
  environment sits below a container runtime whose chain reaches an ancestor
  older than the pass, or a readable ancestor outside the pass's process
  group and cgroup. Such a process is no longer mistaken for a background
  task a pass left behind. An unreadable environment is never proof by
  itself, and neither is a chain that ends at the init process, which can
  adopt a pass descendant whose parent exited.
