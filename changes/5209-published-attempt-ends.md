---
release:
  hub: patch
---

### Fixed

- **An open attempt no longer keeps repair rounds from its own pull request.** When a machine opened a pull request for an issue and went away before it reported the end, the attempt stayed open: the pull request got no repair round, and nobody was told. The Hub now ends such an attempt as `published` an hour after its lease ended. An attempt with another write of unknown outcome stays open until that is settled, and one Inbox card then tells people who may see its machine that it is away, and what to do.
