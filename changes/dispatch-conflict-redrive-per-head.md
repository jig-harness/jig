---
release: patch
---

### Fixed

- `jig dispatch` no longer re-drives a pull request that stopped on a merge conflict (exit `9`, or a failure or a park while it conflicts) each time its base branch takes another merge. While the forge still reports the pull request conflicting, the re-drives [`dispatch.redrive.conflict`](../plugin/CONFIGURATION.md#dispatch) allows are counted at its head commit across every base, for this host's launches, another host's claims and the conflict handoff alike; once they are spent the pull request goes to a person, who is told, not again for a base that moves (a standing notice still repeats at `dispatch.renotify_after`), until its head moves, the base clears the conflict, or a person asks for a rearm.
