---
release: minor
---

Serve a multi-host dispatch dashboard through the hub's source feed (`/feed`), filtered per viewer grant, showing every host's work stamped with its host and the hub's health beside its enrolled hosts.

### Added

- Serve `/feed` on the hub's feed listener (its private Unix socket or secret-guarded loopback port, never the webhook tunnel) with per-host-partition cached projections (`hub_feed_projections`), `hello`, `snapshot`, `changes`, `log.rows`, `receipt.get` and `thread.get`, and per-viewer repository grants (`feed.grants`) applied and audited in `hub_enrollment_audit` when the hub starts. **Consumer action:** advised at machine. No viewer is granted by default, so to use the feed name each viewer in the hub settings' `feed.grants` and restart the hub.
- Add `dashboard.hub` (`socket` or `url`, optional `secret_file` and `viewer`) to `jig dispatch dashboard` so a dashboard server can read every enrolled host through the hub without a local dispatcher database, forwarding each viewer's front identity on `dashboard.socket`. **Consumer action:** none.
- Display each fact's reporting host stamp across Needs you, Merge, Running, Queue, Settled and History, merge Needs you across hosts, show hub health beside enrolled hosts, and enforce `http:`/`https:` scheme checks on reported links while keeping reported comment markup inert. **Consumer action:** none.
