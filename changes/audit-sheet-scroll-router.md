---
release:
  harness: patch
---

### Fixed

- The audit sheet's scroll router no longer evicts unsaved scroll positions that remain reachable through browser Forward navigation. It now tracks the entries you can still reach with Back or Forward and drops entries only when their history state has caught up, a new navigation discards them from history, or live history reports them disposed, so stepping Forward after more than twenty immediate Back departures restores each entry's last position. It also keeps unkeyed entries reachable after failed `replaceState`, preserves legacy entries whose direction cannot be established, tracks pending arrivals separately from restore offsets, validates finite offsets and safe-integer orders, and commits `leave()` updates only after `pushState` succeeds.
