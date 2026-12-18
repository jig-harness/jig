---
release: minor
---

### Removed

- **Breaking:** `jig dispatch dashboard` (its foreground server, `--install`,
  `--uninstall`, `--status`, `--access` and `--snapshot`) and the page it
  served are gone from the `hub-1.0` line, with the dashboard's own timer job.
  The hosted hub's Relay page replaces them. **Consumer action:** none.
- The dashboard's `dashboard.*` machine settings are still read and checked,
  and nothing serves a dashboard from them. **Consumer action:** none.
